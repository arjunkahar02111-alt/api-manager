import crypto from 'node:crypto';
import { request } from 'undici';
import {
  Customer,
  ApiKey,
  ApiCatalog,
  WalletTransaction,
  PaymentOrder,
} from '../database/models/index.js';
import { NotFoundError, ValidationError, UnauthorizedError, generateApiKey, timingSafeCompare } from '@arjun/shared';
import { safeRedisDel } from './redis.service.js';
import { SettingsService } from './settings.service.js';
import { NotificationService } from './notification.service.js';
import { SocketService } from './socket.service.js';

export class BillingService {
  static buildUpiUri(vpa: string, payeeName: string, amount: number, orderId: string): string {
    const params = new URLSearchParams({
      pa: vpa.trim(),
      pn: (payeeName || 'Karvion Technologies').trim(),
      am: Number(amount).toFixed(2),
      cu: 'INR',
      tr: orderId,
      tn: `Karvion ${orderId}`,
    });
    return `upi://pay?${params.toString()}`;
  }

  private static async invalidateCustomerKeyCache(customerId: string): Promise<void> {
    const activeKey = await ApiKey.findOne({ customerId, status: 'active' }).lean();
    if (activeKey) {
      await safeRedisDel(`auth:key:${activeKey.keyHash}`);
    }
  }

  static async adjustWallet(params: {
    customerId: string;
    amount: number;
    type: 'credit' | 'debit' | 'refund' | 'razorpay_topup' | 'webhook_topup';
    description: string;
    createdBy: string;
    referenceId?: string;
    apiId?: string;
    costPerHit?: number;
    enablePaidMode?: boolean;
  }) {
    const customer = await Customer.findById(params.customerId);
    if (!customer || customer.status === 'deleted') {
      throw new NotFoundError('Customer not found');
    }

    let apiSlug: string | undefined;
    let resolvedCost = params.costPerHit && params.costPerHit > 0 ? params.costPerHit : undefined;
    if (params.apiId) {
      const apiDoc = await ApiCatalog.findById(params.apiId).lean();
      if (apiDoc) {
        apiSlug = apiDoc.slug;
        if (!resolvedCost && apiDoc.pricePerCall && apiDoc.pricePerCall > 0) {
          resolvedCost = apiDoc.pricePerCall;
        }
      }
    }

    const creditsGranted =
      params.type !== 'debit' && resolvedCost && resolvedCost > 0
        ? Math.floor(Math.abs(params.amount) / resolvedCost)
        : undefined;

    const delta = params.type === 'debit' ? -Math.abs(params.amount) : Math.abs(params.amount);
    const currentBal = Number(customer.walletBalance || 0);
    const nextBal = Number((currentBal + delta).toFixed(2));
    if (nextBal < 0) {
      throw new ValidationError('Insufficient wallet balance for debit');
    }

    customer.walletBalance = nextBal;
    if (params.type !== 'debit' && params.enablePaidMode !== false && (!customer.billingMode || customer.billingMode === 'quota')) {
      customer.billingMode = 'hybrid';
    }
    await customer.save();
    await this.invalidateCustomerKeyCache(customer._id.toString());

    const enrichedDesc =
      creditsGranted !== undefined && resolvedCost
        ? `${params.description} (${creditsGranted} credits @ ${customer.currency || 'INR'} ${resolvedCost}/hit${apiSlug ? ` for ${apiSlug}` : ''})`
        : params.description;

    const tx = await WalletTransaction.create({
      customerId: customer._id.toString(),
      type: params.type,
      amount: Math.abs(params.amount),
      balanceAfter: nextBal,
      currency: customer.currency || 'INR',
      description: enrichedDesc,
      referenceId: params.referenceId,
      apiId: params.apiId,
      apiSlug,
      costPerHit: resolvedCost,
      creditsGranted,
      createdBy: params.createdBy,
    });

    SocketService.broadcastToAdmin('client:updated', {
      customerId: customer._id.toString(),
      action: 'wallet_updated',
      walletBalance: nextBal,
    });

    return { customer, transaction: tx, creditsGranted, costPerHit: resolvedCost, apiSlug };
  }

  static async listTransactions(customerId?: string, limit = 50) {
    const query = customerId ? { customerId } : {};
    return WalletTransaction.find(query).sort({ createdAt: -1 }).limit(limit).lean();
  }

  static async listOrders(limit = 50) {
    return PaymentOrder.find().sort({ createdAt: -1 }).limit(limit).lean();
  }

  static async createPaymentOrder(
    params: {
      customerId?: string;
      customerUsername?: string;
      planId?: string;
      amount: number;
      currency?: string;
      purpose: 'wallet_topup' | 'plan_renewal' | 'new_key_provision';
      extendDays?: number;
      metadata?: Record<string, any>;
    },
    createdBy: string
  ) {
    const currency = (params.currency || 'INR').toUpperCase();
    const orderId = `ord_${crypto.randomBytes(8).toString('hex')}`;
    const rzpCfg = await SettingsService.getRazorpayConfig();

    let paymentLinkUrl = '';
    let razorpayPaymentLinkId: string | undefined;
    let upiUri: string | undefined;
    let provider: 'razorpay' | 'razorpay_me' | 'generic_webhook' = 'generic_webhook';

    if (rzpCfg.upiVpa && currency === 'INR') {
      upiUri = this.buildUpiUri(rzpCfg.upiVpa, rzpCfg.upiPayeeName, params.amount, orderId);
    }

    if (rzpCfg.keyId && rzpCfg.keySecret) {
      try {
        const auth = Buffer.from(`${rzpCfg.keyId}:${rzpCfg.keySecret}`).toString('base64');
        const resp = await request('https://api.razorpay.com/v1/payment_links', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Basic ${auth}`,
          },
          body: JSON.stringify({
            amount: Math.round(params.amount * 100), // paise / cents
            currency,
            description: `Karvion API Manager - ${params.purpose}`,
            reference_id: orderId,
            notes: {
              karvion_order_id: orderId,
              customer_id: params.customerId || '',
              customer_username: params.customerUsername || '',
              purpose: params.purpose,
            },
          }),
        });
        const data = (await resp.body.json()) as any;
        if (resp.statusCode >= 200 && resp.statusCode < 300 && data?.short_url) {
          paymentLinkUrl = data.short_url;
          razorpayPaymentLinkId = data.id;
          provider = 'razorpay';
        }
      } catch (err: any) {
        console.warn('[BillingService] Razorpay link generation failed, falling back to razorpay.me link:', err.message);
      }
    }

    if (!paymentLinkUrl && rzpCfg.razorpayMeUrl) {
      const base = rzpCfg.razorpayMeUrl.trim().replace(/\/+$/, '');
      const normalized = base.startsWith('http://') || base.startsWith('https://') ? base : `https://${base}`;
      paymentLinkUrl = normalized;
      provider = 'razorpay_me';
    }

    const order = await PaymentOrder.create({
      orderId,
      provider,
      customerId: params.customerId,
      customerUsername: params.customerUsername,
      planId: params.planId,
      amount: params.amount,
      currency,
      purpose: params.purpose,
      extendDays: params.extendDays || 30,
      paymentLinkUrl: paymentLinkUrl || undefined,
      upiUri,
      razorpayPaymentLinkId,
      metadata: params.metadata,
      status: 'created',
      createdBy,
    });

    return order;
  }

  private static async fulfillPaidOrder(
    order: any,
    sourceLabel: string,
    providerPaymentId?: string,
    calcOpts?: { apiId?: string; costPerHit?: number }
  ) {
    let provisionedKey: string | undefined;
    let creditsGranted: number | undefined;
    let walletBalance: number | undefined;
    const targetCustomerId = order.customerId;

    if (order.purpose === 'new_key_provision' && !targetCustomerId) {
      const uname = (order.customerUsername || `client_${crypto.randomBytes(3).toString('hex')}`).toLowerCase();
      const { rawKey, keyPrefix, keyHash } = generateApiKey();
      const created = await Customer.create({
        username: uname,
        fullName: uname,
        email: `${uname}@karviontechnologies.in`,
        status: 'active',
        dailyRequestLimit: 5000,
        monthlyRequestLimit: 150000,
        lifetimeRequestLimit: 1000000,
        expiresAt: new Date(Date.now() + (order.extendDays || 30) * 86400000),
        walletBalance: order.amount,
        billingMode: 'hybrid',
        currency: order.currency,
        telegramChatId: order.metadata?.telegramChatId ? String(order.metadata.telegramChatId) : undefined,
        createdBy: sourceLabel,
      });
      await ApiKey.create({
        customerId: created._id.toString(),
        keyHash,
        keyPrefix,
        name: 'Auto-Provisioned Key',
        status: 'active',
      });
      order.customerId = created._id.toString();
      await order.save();
      provisionedKey = rawKey;
      walletBalance = created.walletBalance;
      const effectiveCost = calcOpts?.costPerHit || order.metadata?.costPerHit;
      if (effectiveCost && effectiveCost > 0) {
        creditsGranted = Math.floor(order.amount / effectiveCost);
      }
      await WalletTransaction.create({
        customerId: created._id.toString(),
        type: 'razorpay_topup',
        amount: order.amount,
        balanceAfter: order.amount,
        currency: order.currency,
        description: `Initial balance from ${order.orderId}${creditsGranted ? ` (${creditsGranted} credits)` : ''}`,
        referenceId: providerPaymentId || order.orderId,
        apiId: calcOpts?.apiId || order.metadata?.apiId,
        costPerHit: effectiveCost,
        creditsGranted,
        createdBy: sourceLabel,
      });
    } else if (targetCustomerId) {
      if (order.purpose === 'plan_renewal') {
        const cust = await Customer.findById(targetCustomerId);
        if (cust) {
          const baseTime = Math.max(Date.now(), cust.expiresAt.getTime());
          cust.expiresAt = new Date(baseTime + (order.extendDays || 30) * 86400000);
          if (cust.status === 'expired') cust.status = 'active';
          await cust.save();
          walletBalance = cust.walletBalance;
          await this.invalidateCustomerKeyCache(cust._id.toString());
        }
      } else {
        const adj = await this.adjustWallet({
          customerId: targetCustomerId,
          amount: order.amount,
          type: sourceLabel.includes('razorpay') ? 'razorpay_topup' : 'webhook_topup',
          description: `Payment (${order.orderId}) via ${sourceLabel}`,
          createdBy: sourceLabel,
          referenceId: providerPaymentId || order.orderId,
          apiId: calcOpts?.apiId || order.metadata?.apiId,
          costPerHit: calcOpts?.costPerHit || order.metadata?.costPerHit,
        });
        creditsGranted = adj.creditsGranted;
        walletBalance = adj.customer.walletBalance;
      }
    }

    SocketService.emitOrderUpdate(order.orderId, 'payment:confirmed', {
      orderId: order.orderId,
      status: 'paid',
      amount: order.amount,
      currency: order.currency,
      utr: order.utr,
      providerPaymentId: order.providerPaymentId,
      verificationSource: order.verificationSource || sourceLabel,
      creditsGranted,
      walletBalance,
      provisionedKey,
      paidAt: order.paidAt || new Date(),
    });

    NotificationService.notify({
      type: 'PAYMENT_RECEIVED',
      title: `Payment Captured (${order.currency} ${order.amount})`,
      message: `Order ${order.orderId} via ${sourceLabel} completed (${order.purpose}).`,
      severity: 'LOW',
      metadata: { orderId: order.orderId, customerId: order.customerId },
    }).catch(() => {});

    return { order, provisionedKey, creditsGranted, walletBalance };
  }

  static async markOrderPaid(
    orderId: string,
    approvedBy: string,
    referenceId?: string,
    overrideAmount?: number,
    calcOpts?: { apiId?: string; costPerHit?: number; utr?: string; verificationSource?: string }
  ) {
    const order = await PaymentOrder.findOne({ orderId });
    if (!order) throw new NotFoundError(`Payment order ${orderId} not found`);
    if (order.status === 'paid') return { alreadyProcessed: true, order };

    if (calcOpts?.utr) {
      const conflict = await PaymentOrder.findOne({
        utr: calcOpts.utr,
        status: 'paid',
        orderId: { $ne: orderId },
      }).lean();
      if (conflict) {
        throw new ValidationError(`UTR ${calcOpts.utr} has already been used for order ${conflict.orderId}`);
      }
      order.utr = calcOpts.utr;
    }

    if (overrideAmount !== undefined && overrideAmount > 0) {
      order.amount = overrideAmount;
    }
    order.status = 'paid';
    order.paidAt = new Date();
    order.verificationSource = calcOpts?.verificationSource || `admin:${approvedBy}`;
    if (referenceId) order.providerPaymentId = referenceId;
    if (calcOpts?.apiId || calcOpts?.costPerHit) {
      order.metadata = { ...(order.metadata || {}), ...(calcOpts.apiId ? { apiId: calcOpts.apiId } : {}), ...(calcOpts.costPerHit ? { costPerHit: calcOpts.costPerHit } : {}) };
    }
    await order.save();

    const fulfilled = await this.fulfillPaidOrder(order, `admin:${approvedBy}`, referenceId, calcOpts);
    return { alreadyProcessed: false, ...fulfilled };
  }

  static async rejectOrder(orderId: string, rejectedBy: string, reason = 'Payment not verified') {
    const order = await PaymentOrder.findOne({ orderId });
    if (!order) throw new NotFoundError(`Payment order ${orderId} not found`);
    if (order.status === 'paid') {
      throw new ValidationError('Order is already paid and fulfilled');
    }
    order.status = 'failed';
    order.metadata = { ...(order.metadata || {}), rejectedBy, rejectedReason: reason };
    await order.save();
    return order;
  }

  static async processPaymentWebhook(
    provider: 'razorpay' | 'generic',
    rawBody: string,
    payload: any,
    signatureHeader?: string
  ) {
    const cfg = await SettingsService.getRazorpayConfig();

    if (provider === 'razorpay') {
      if (cfg.webhookSecret) {
        const expected = crypto
          .createHmac('sha256', cfg.webhookSecret)
          .update(rawBody)
          .digest('hex');
        if (!signatureHeader || !timingSafeCompare(expected, signatureHeader)) {
          throw new UnauthorizedError('Invalid Razorpay webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
        }
      }
    } else {
      if (cfg.genericWebhookSecret) {
        const expected = crypto
          .createHmac('sha256', cfg.genericWebhookSecret)
          .update(rawBody)
          .digest('hex');
        if (!signatureHeader || !timingSafeCompare(expected, signatureHeader)) {
          throw new UnauthorizedError('Invalid payment webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
        }
      }
    }

    // Extract normalized order/payment info from Razorpay or Generic payload
    let orderId = payload?.orderId || payload?.reference_id;
    let providerPaymentId = payload?.paymentId || payload?.transactionId;
    let utr = payload?.utr ? String(payload.utr).trim() : undefined;
    let amount = Number(payload?.amount || 0);
    let customerId = payload?.customerId;
    let customerUsername = payload?.customerUsername;
    let purpose: 'wallet_topup' | 'plan_renewal' | 'new_key_provision' = payload?.purpose || 'wallet_topup';
    let extendDays = Number(payload?.extendDays || 30);

    if (provider === 'razorpay') {
      const entity = payload?.payload?.payment?.entity || payload?.payload?.payment_link?.entity;
      const notes = entity?.notes || {};
      orderId = notes.karvion_order_id || entity?.reference_id || orderId;
      providerPaymentId = entity?.id || providerPaymentId;
      utr = entity?.acquirer_data?.rrn || entity?.acquirer_data?.upi_transaction_id || utr;
      if (entity?.amount) amount = Number(entity.amount) / 100;
      customerId = notes.customer_id || customerId;
      customerUsername = notes.customer_username || customerUsername;
      purpose = notes.purpose || purpose;
    }

    let order = orderId ? await PaymentOrder.findOne({ orderId }) : null;
    if (!order && providerPaymentId) {
      order = await PaymentOrder.findOne({ providerPaymentId, status: 'paid' });
    }
    if (order && order.status === 'paid') {
      return { alreadyProcessed: true, order };
    }

    if (!order) {
      order = await PaymentOrder.create({
        orderId: orderId || `wh_${crypto.randomBytes(6).toString('hex')}`,
        provider: provider === 'razorpay' ? 'razorpay' : 'generic_webhook',
        customerId,
        customerUsername,
        amount: amount || 0,
        currency: (payload?.currency || 'INR').toUpperCase(),
        purpose,
        extendDays,
        providerPaymentId,
        utr,
        verificationSource: `webhook:${provider}`,
        status: 'paid',
        paidAt: new Date(),
        createdBy: `webhook:${provider}`,
      });
    } else {
      order.status = 'paid';
      order.paidAt = new Date();
      order.providerPaymentId = providerPaymentId;
      if (utr) order.utr = utr;
      order.verificationSource = `webhook:${provider}`;
      if (customerId && !order.customerId) order.customerId = customerId;
      await order.save();
    }

    const fulfilled = await this.fulfillPaidOrder(order, `webhook:${provider}`, providerPaymentId);
    return { alreadyProcessed: false, ...fulfilled };
  }
}
