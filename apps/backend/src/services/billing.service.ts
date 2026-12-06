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
    clearAllCredits?: boolean;
    creditUnits?: number;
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

    const currentBal = Number(customer.walletBalance || 0);
    const currentCredits = Number((customer as any).credits ?? Math.floor(currentBal));
    const absAmount = Math.abs(Number(params.amount) || 0);

    if (params.clearAllCredits) {
      customer.walletBalance = 0;
      (customer as any).credits = 0;
      await customer.save();
      await this.invalidateCustomerKeyCache(customer._id.toString());

      const tx = await WalletTransaction.create({
        customerId: customer._id.toString(),
        type: 'debit',
        amount: currentBal,
        balanceAfter: 0,
        currency: customer.currency || 'INR',
        description: params.description || 'All credits cleared by administrator',
        referenceId: params.referenceId,
        apiId: params.apiId,
        apiSlug,
        creditsGranted: -currentCredits,
        createdBy: params.createdBy,
      });

      SocketService.broadcastToAdmin('client:updated', {
        customerId: customer._id.toString(),
        action: 'wallet_updated',
        walletBalance: 0,
        credits: 0,
      });

      return { customer, transaction: tx, creditsGranted: -currentCredits, credits: 0, costPerHit: resolvedCost, apiSlug };
    }

    const tokenCalc = await SettingsService.calculateTokensForAmount(absAmount, resolvedCost);
    const delta = params.type === 'debit' ? -absAmount : absAmount;
    const rawNextBal = Number((currentBal + delta).toFixed(2));

    if (params.type === 'debit' && currentBal <= 0 && currentCredits <= 0) {
      throw new ValidationError('Insufficient wallet balance or credits for debit');
    }

    const nextBal = Math.max(0, rawNextBal);
    const effectiveRate = tokenCalc.effectiveRateInr > 0 ? tokenCalc.effectiveRateInr : 1;
    const cumulativeBonusTokens =
      params.type !== 'debit' && tokenCalc.tokens === 0 && absAmount > 0
        ? Math.max(0, Math.floor(nextBal / effectiveRate) - Math.floor(currentBal / effectiveRate))
        : tokenCalc.tokens;
    const creditsGranted = params.type !== 'debit' ? cumulativeBonusTokens : undefined;

    const debitTokens =
      params.creditUnits !== undefined && params.creditUnits > 0
        ? Math.round(params.creditUnits)
        : Math.max(1, tokenCalc.tokens || Math.round(absAmount));
    const creditsDelta = params.type === 'debit' ? -debitTokens : (creditsGranted ?? 0);
    const nextCredits = Math.max(0, currentCredits + creditsDelta);

    customer.walletBalance = nextBal;
    (customer as any).credits = nextCredits;
    if (params.type !== 'debit' && params.enablePaidMode !== false) {
      if (!customer.billingMode || customer.billingMode === 'quota') {
        customer.billingMode = 'hybrid';
      }
      // Keep API token quotas aligned with unified paid credits so limits never block paid hits
      if (nextCredits > (customer.dailyRequestLimit || 0)) customer.dailyRequestLimit = nextCredits;
      if (nextCredits > (customer.monthlyRequestLimit || 0)) customer.monthlyRequestLimit = nextCredits;
      if (nextCredits > (customer.lifetimeRequestLimit || 0)) customer.lifetimeRequestLimit = nextCredits;
    }
    await customer.save();
    await this.invalidateCustomerKeyCache(customer._id.toString());

    const enrichedDesc =
      creditsGranted !== undefined && resolvedCost
        ? `${params.description} (${creditsGranted} credits @ ${customer.currency || 'INR'} ${resolvedCost}/hit${apiSlug ? ` for ${apiSlug}` : ''})`
        : creditsGranted !== undefined
          ? `${params.description} (+${creditsGranted} API credits)`
          : `${params.description} (-${debitTokens} API credits)`;

    const tx = await WalletTransaction.create({
      customerId: customer._id.toString(),
      type: params.type,
      amount: absAmount,
      balanceAfter: nextBal,
      currency: customer.currency || 'INR',
      description: enrichedDesc,
      referenceId: params.referenceId,
      apiId: params.apiId,
      apiSlug,
      costPerHit: resolvedCost,
      creditsGranted: params.type === 'debit' ? -debitTokens : creditsGranted,
      createdBy: params.createdBy,
    });

    SocketService.broadcastToAdmin('client:updated', {
      customerId: customer._id.toString(),
      action: 'wallet_updated',
      walletBalance: nextBal,
      credits: nextCredits,
    });

    return { customer, transaction: tx, creditsGranted, credits: nextCredits, costPerHit: resolvedCost, apiSlug };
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
    let razorpayOrderId: string | undefined;
    let razorpayPaymentLinkId: string | undefined;
    let razorpayQrId: string | undefined;
    let razorpayQrImageUrl: string | undefined;
    let qrCodeData: string | undefined;
    let cashfreeOrderId: string | undefined;
    let cashfreePaymentSessionId: string | undefined;
    let upiUri: string | undefined;
    let provider: 'razorpay' | 'razorpay_me' | 'cashfree' | 'generic_webhook' = 'generic_webhook';

    if (rzpCfg.upiVpa && currency === 'INR') {
      upiUri = this.buildUpiUri(rzpCfg.upiVpa, rzpCfg.upiPayeeName, params.amount, orderId);
      qrCodeData = upiUri;
    }

    if (rzpCfg.keyId && rzpCfg.keySecret) {
      const auth = Buffer.from(`${rzpCfg.keyId}:${rzpCfg.keySecret}`).toString('base64');
      try {
        // 1a. Create Razorpay Order for native in-page Checkout + instant HMAC auto-verification
        const ordResp = await request('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
          body: JSON.stringify({
            amount: Math.round(params.amount * 100),
            currency,
            receipt: orderId,
            notes: {
              karvion_order_id: orderId,
              customer_id: params.customerId || '',
              customer_username: params.customerUsername || '',
              purpose: params.purpose,
            },
          }),
        });
        const ordData = (await ordResp.body.json()) as any;
        if (ordResp.statusCode >= 200 && ordResp.statusCode < 300 && ordData?.id) {
          razorpayOrderId = ordData.id;
          provider = 'razorpay';
        }
      } catch (err: any) {
        console.warn('[BillingService] Razorpay order creation failed:', err.message);
      }

      try {
        // 1b. Create Razorpay Dynamic Single-Use UPI QR (auto-confirms on any UPI scan!)
        if (currency === 'INR') {
          const qrResp = await request('https://api.razorpay.com/v1/payments/qr_codes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
            body: JSON.stringify({
              type: 'upi_qr',
              name: `Karvion ${orderId}`,
              usage: 'single_use',
              fixed_amount: true,
              payment_amount: Math.round(params.amount * 100),
              description: `Karvion API Tokens (${orderId})`,
              notes: {
                karvion_order_id: orderId,
                customer_id: params.customerId || '',
                customer_username: params.customerUsername || '',
                purpose: params.purpose,
              },
            }),
          });
          const qrData = (await qrResp.body.json()) as any;
          if (qrResp.statusCode >= 200 && qrResp.statusCode < 300 && qrData?.id) {
            razorpayQrId = qrData.id;
            razorpayQrImageUrl = qrData.image_url;
            if (qrData.qr_string) qrCodeData = qrData.qr_string;
            provider = 'razorpay';
          }
        }
      } catch (err: any) {
        console.warn('[BillingService] Razorpay QR creation skipped:', err.message);
      }

      try {
        // 1c. Also generate Razorpay Payment Link as secondary shareable checkout URL
        const resp = await request('https://api.razorpay.com/v1/payment_links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
          body: JSON.stringify({
            amount: Math.round(params.amount * 100),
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
        console.warn('[BillingService] Razorpay link generation failed:', err.message);
      }
    } else if (rzpCfg.cashfreeAppId && rzpCfg.cashfreeSecretKey) {
      // 2. Cashfree PG Orders API v2023-08-01 (instant automated UPI/Checkout)
      const cfBase =
        rzpCfg.cashfreeEnv === 'sandbox' ? 'https://sandbox.cashfree.com/pg/orders' : 'https://api.cashfree.com/pg/orders';
      try {
        const cfResp = await request(cfBase, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-version': '2023-08-01',
            'x-client-id': rzpCfg.cashfreeAppId,
            'x-client-secret': rzpCfg.cashfreeSecretKey,
          },
          body: JSON.stringify({
            order_id: orderId,
            order_amount: Number(params.amount),
            order_currency: currency,
            customer_details: {
              customer_id: params.customerId || orderId,
              customer_name: params.customerUsername || 'Karvion Developer',
              customer_email: `${params.customerUsername || 'client'}@karviontechnologies.in`,
              customer_phone: '9999999999',
            },
            order_meta: {
              return_url: `https://api.karviontechnologies.in/pay/${orderId}?check=1`,
            },
            order_note: `Karvion API Credits (${params.purpose})`,
          }),
        });
        const cfData = (await cfResp.body.json()) as any;
        if (cfResp.statusCode >= 200 && cfResp.statusCode < 300 && cfData?.payment_session_id) {
          cashfreeOrderId = cfData.order_id || orderId;
          cashfreePaymentSessionId = cfData.payment_session_id;
          paymentLinkUrl = cfData.payments?.url || cfData.payment_link || undefined;
          provider = 'cashfree';
        }
      } catch (err: any) {
        console.warn('[BillingService] Cashfree order creation failed:', err.message);
      }
    }

    if (!paymentLinkUrl && rzpCfg.razorpayMeUrl && provider === 'generic_webhook') {
      const base = rzpCfg.razorpayMeUrl.trim().replace(/\/+$/, '');
      const normalized = base.startsWith('http://') || base.startsWith('https://') ? base : `https://${base}`;
      const amtSuffix = Number(params.amount) > 0 && !/\/\d+(\.\d+)?$/.test(normalized) ? `/${params.amount}` : '';
      paymentLinkUrl = `${normalized}${amtSuffix}`;
      provider = 'razorpay_me';
    }

    const checkoutFallbackUrl = `https://api.karviontechnologies.in/pay/${orderId}`;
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
      razorpayOrderId,
      razorpayPaymentLinkId,
      razorpayQrId,
      razorpayQrImageUrl,
      qrCodeData: qrCodeData || paymentLinkUrl || checkoutFallbackUrl,
      cashfreeOrderId,
      cashfreePaymentSessionId,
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

    const shouldProvisionSeparateKey =
      order.purpose === 'new_key_provision' && (!targetCustomerId || order.metadata?.separateKey === true);

    if (shouldProvisionSeparateKey) {
      const parentCust = targetCustomerId ? await Customer.findById(targetCustomerId).lean() : null;
      const baseName = (
        parentCust?.username ||
        order.customerUsername ||
        `client_${crypto.randomBytes(3).toString('hex')}`
      )
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '_');
      const existingWithUsername = await Customer.findOne({ username: baseName, status: { $ne: 'deleted' } }).lean();
      const uname = existingWithUsername ? `${baseName}_${crypto.randomBytes(2).toString('hex')}` : baseName;

      const { rawKey, keyPrefix, keyHash } = generateApiKey();
      const targetApiId = calcOpts?.apiId || order.metadata?.apiId;
      const effectiveCost = calcOpts?.costPerHit || order.metadata?.costPerHit;
      const tokenCalc = await SettingsService.calculateTokensForAmount(order.amount, effectiveCost);
      creditsGranted = tokenCalc.tokens;
      const initialLimit = Math.max(5000, creditsGranted);
      const allowedApis = targetApiId ? [String(targetApiId)] : ['*'];

      const created = await Customer.create({
        username: uname,
        fullName: parentCust?.fullName || uname,
        email: parentCust?.email || `${uname}@karviontechnologies.in`,
        status: 'active',
        dailyRequestLimit: initialLimit,
        monthlyRequestLimit: Math.max(150000, creditsGranted),
        lifetimeRequestLimit: Math.max(1000000, creditsGranted),
        allowedApis,
        expiresAt: new Date(Date.now() + (order.extendDays || 30) * 86400000),
        walletBalance: order.amount,
        credits: creditsGranted,
        billingMode: 'wallet',
        currency: order.currency,
        telegramChatId:
          order.metadata?.telegramChatId
            ? String(order.metadata.telegramChatId)
            : parentCust?.telegramChatId || undefined,
        createdBy: sourceLabel,
      });
      await ApiKey.create({
        customerId: created._id.toString(),
        keyHash,
        keyPrefix,
        name: targetApiId ? `API Key (${order.metadata?.apiSlug || targetApiId})` : 'Auto-Provisioned Key',
        status: 'active',
      });
      order.customerId = created._id.toString();
      await order.save();
      provisionedKey = rawKey;
      walletBalance = created.walletBalance;
      await WalletTransaction.create({
        customerId: created._id.toString(),
        type: 'razorpay_topup',
        amount: order.amount,
        balanceAfter: order.amount,
        currency: order.currency,
        description: `Initial credit balance from ${order.orderId} (+${creditsGranted} API credits)`,
        referenceId: providerPaymentId || order.orderId,
        apiId: targetApiId,
        costPerHit: effectiveCost,
        creditsGranted,
        createdBy: sourceLabel,
      });
    } else if (targetCustomerId) {
      const targetApiId = calcOpts?.apiId || order.metadata?.apiId;
      if (targetApiId) {
        const custDoc = await Customer.findById(targetCustomerId);
        if (custDoc && Array.isArray(custDoc.allowedApis) && !custDoc.allowedApis.includes('*')) {
          if (!custDoc.allowedApis.includes(String(targetApiId))) {
            custDoc.allowedApis.push(String(targetApiId));
            await custDoc.save();
            await this.invalidateCustomerKeyCache(custDoc._id.toString());
          }
        }
      }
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
    const effectiveSource = calcOpts?.verificationSource || `auto:${approvedBy}`;
    order.status = 'paid';
    order.paidAt = new Date();
    order.verificationSource = effectiveSource;
    if (referenceId) order.providerPaymentId = referenceId;
    if (calcOpts?.apiId || calcOpts?.costPerHit) {
      order.metadata = { ...(order.metadata || {}), ...(calcOpts.apiId ? { apiId: calcOpts.apiId } : {}), ...(calcOpts.costPerHit ? { costPerHit: calcOpts.costPerHit } : {}) };
    }
    await order.save();

    const fulfilled = await this.fulfillPaidOrder(order, effectiveSource, referenceId, calcOpts);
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
    provider: 'razorpay' | 'cashfree' | 'generic',
    rawBody: string,
    payload: any,
    signatureHeader?: string,
    timestampHeader?: string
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
    } else if (provider === 'cashfree') {
      if (cfg.cashfreeSecretKey) {
        const expected = crypto
          .createHmac('sha256', cfg.cashfreeSecretKey)
          .update(`${timestampHeader || ''}${rawBody}`)
          .digest('base64');
        if (!signatureHeader || !timingSafeCompare(expected, signatureHeader)) {
          throw new UnauthorizedError('Invalid Cashfree webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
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

    // Extract normalized order/payment info from Razorpay, Cashfree, or Generic payload
    let orderId = payload?.orderId || payload?.reference_id;
    let providerPaymentId = payload?.paymentId || payload?.transactionId;
    let utr = payload?.utr ? String(payload.utr).trim() : undefined;
    let amount = Number(payload?.amount || 0);
    let customerId = payload?.customerId;
    let customerUsername = payload?.customerUsername;
    let purpose: 'wallet_topup' | 'plan_renewal' | 'new_key_provision' = payload?.purpose || 'wallet_topup';
    let extendDays = Number(payload?.extendDays || 30);

    if (provider === 'razorpay') {
      const qrEntity = payload?.payload?.qr_code?.entity;
      const entity = payload?.payload?.payment?.entity || payload?.payload?.payment_link?.entity || qrEntity;
      const notes = { ...(qrEntity?.notes || {}), ...(entity?.notes || {}) };
      orderId = notes.karvion_order_id || entity?.reference_id || orderId;
      providerPaymentId = entity?.id || providerPaymentId;
      utr = entity?.acquirer_data?.rrn || entity?.acquirer_data?.upi_transaction_id || utr;
      if (entity?.amount) amount = Number(entity.amount) / 100;
      else if (entity?.payment_amount) amount = Number(entity.payment_amount) / 100;
      customerId = notes.customer_id || customerId;
      customerUsername = notes.customer_username || customerUsername;
      purpose = notes.purpose || purpose;
    } else if (provider === 'cashfree') {
      const cfOrder = payload?.data?.order || {};
      const cfPayment = payload?.data?.payment || {};
      const paymentStatus = String(cfPayment?.payment_status || '').toUpperCase();
      if (paymentStatus && paymentStatus !== 'SUCCESS') {
        return { alreadyProcessed: true, ignored: true, status: paymentStatus };
      }
      orderId = cfOrder.order_id || orderId;
      providerPaymentId = cfPayment.cf_payment_id ? String(cfPayment.cf_payment_id) : providerPaymentId;
      utr = cfPayment.bank_reference ? String(cfPayment.bank_reference).trim() : utr;
      if (cfOrder.order_amount) amount = Number(cfOrder.order_amount);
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
        provider: provider === 'razorpay' ? 'razorpay' : provider === 'cashfree' ? 'cashfree' : 'generic_webhook',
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
