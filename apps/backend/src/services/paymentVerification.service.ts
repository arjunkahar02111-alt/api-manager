import crypto from 'node:crypto';
import { request } from 'undici';
import { timingSafeCompare, ValidationError, NotFoundError } from '@arjun/shared';
import { PaymentOrder, BankCreditEvent, Customer } from '../database/models/index.js';
import { BillingService } from './billing.service.js';
import { SettingsService } from './settings.service.js';
import { SocketService } from './socket.service.js';
import { TelegramBotService } from './telegramBot.service.js';

export interface InstantVerifyResult {
  verified: boolean;
  alreadyPaid?: boolean;
  status: 'paid' | 'pending_verification' | 'failed';
  source?: string;
  order: any;
  creditsGranted?: number;
  walletBalance?: number;
  provisionedKey?: string;
  hasAutoProvider?: boolean;
  message: string;
}

export class PaymentVerificationService {
  private static pollTimer: NodeJS.Timeout | null = null;
  private static pollingBusy = false;

  static normalizeReference(raw?: string): string {
    return (raw || '').trim().replace(/\s+/g, '');
  }

  static validatePaymentReference(raw: string): string {
    const ref = this.normalizeReference(raw);
    if (!/^[A-Za-z0-9_-]{6,48}$/.test(ref)) {
      throw new ValidationError(
        'Enter a valid 12-digit UPI UTR / RRN, UPI Transaction ID, or Razorpay Payment ID (pay_...).'
      );
    }
    return ref;
  }

  static parseBankSms(rawText: string): { amount?: number; utr?: string; orderId?: string } {
    const text = rawText || '';
    const amtMatch = text.match(/(?:INR|Rs\.?|₹)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const amount = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : undefined;

    const labeledUtrMatch = text.match(
      /(?:UTR|RRN|UPI\s*Ref(?:\s*No)?|Ref(?:\s*No)?|IMPS|UPI)\s*[:\/#-]*\s*([0-9]{12})\b/i
    );
    const any12Match = text.match(/\b([0-9]{12})\b/);
    const utr = labeledUtrMatch?.[1] || any12Match?.[1];

    const ordMatch = text.match(/\b(ord_[a-f0-9]{16})\b/i);
    const orderId = ordMatch?.[1]?.toLowerCase();

    return {
      amount: amount && !isNaN(amount) && amount > 0 ? amount : undefined,
      utr,
      orderId,
    };
  }

  private static async assertReferenceNotConsumed(ref: string, currentOrderId: string): Promise<void> {
    if (!ref) return;
    const [existingOrder, existingCredit] = await Promise.all([
      PaymentOrder.findOne({
        status: 'paid',
        orderId: { $ne: currentOrderId },
        $or: [{ utr: ref }, { providerPaymentId: ref }],
      }).lean(),
      BankCreditEvent.findOne({
        utr: ref,
        consumedByOrderId: { $exists: true, $nin: [null, '', currentOrderId] },
      }).lean(),
    ]);

    if (existingOrder || existingCredit) {
      throw new ValidationError(
        `Reference ${ref} has already been redeemed on order ${existingOrder?.orderId || existingCredit?.consumedByOrderId}.`
      );
    }
  }

  static async notifyAdminInstantSuccess(order: any, source: string, creditsGranted?: number, ref?: string) {
    const cfg = await SettingsService.getTelegramConfig();
    if (!cfg.adminChatId) return;
    const creditNote = creditsGranted ? ` (${creditsGranted} credits)` : '';
    await TelegramBotService.sendMessage(
      cfg.adminChatId,
      [
        `⚡ <b>INSTANT PAYMENT VERIFIED!</b> ✅`,
        '━━━━━━━━━━━━━━━━━━━━━━',
        `🧾 Order: <code>${order.orderId}</code>`,
        `💰 Amount: <b>${order.currency} ${order.amount}</b>${creditNote}`,
        `👤 User: <b>${order.customerUsername || order.customerId || 'Auto-Provisioned'}</b>`,
        `🔗 Ref/UTR: <code>${ref || order.utr || order.providerPaymentId || 'verified'}</code>`,
        `🛡️ Verified By: <code>${source}</code>`,
      ].join('\n')
    ).catch(() => {});
  }

  private static async confirmVerifiedOrder(params: {
    orderId: string;
    source: string;
    providerPaymentId?: string;
    utr?: string;
    overrideAmount?: number;
  }): Promise<InstantVerifyResult> {
    const existing = await PaymentOrder.findOne({ orderId: params.orderId }).lean();
    if (!existing) throw new NotFoundError(`Payment order ${params.orderId} not found`);

    const res = await BillingService.markOrderPaid(
      params.orderId,
      params.source,
      params.providerPaymentId || params.utr,
      params.overrideAmount,
      {
        apiId: existing.metadata?.apiId,
        costPerHit: existing.metadata?.costPerHit,
        utr: params.utr,
        verificationSource: params.source,
      }
    );

    if (!res.alreadyProcessed) {
      await TelegramBotService.notifyOrderFulfilled(res).catch(() => {});
      await this.notifyAdminInstantSuccess(res.order, params.source, (res as any).creditsGranted, params.utr || params.providerPaymentId);
    }

    const cust = res.order.customerId ? await Customer.findById(res.order.customerId).lean() : null;
    return {
      verified: true,
      alreadyPaid: res.alreadyProcessed,
      status: 'paid',
      source: params.source,
      order: res.order,
      creditsGranted: (res as any).creditsGranted,
      walletBalance: (res as any).walletBalance ?? cust?.walletBalance,
      provisionedKey: (res as any).provisionedKey,
      message: `Payment verified instantaneously (${res.order.currency} ${res.order.amount}) via ${params.source}.`,
    };
  }

  static async ingestBankCreditEvent(input: {
    utr?: string;
    amount?: number;
    currency?: string;
    sender?: string;
    source?: string;
    rawText?: string;
    orderIdHint?: string;
  }) {
    const parsed = input.rawText ? this.parseBankSms(input.rawText) : {};
    const utr = this.normalizeReference(input.utr || parsed.utr);
    const amount = Number(input.amount || parsed.amount || 0);
    const currency = (input.currency || 'INR').toUpperCase();
    const orderIdHint = input.orderIdHint || parsed.orderId;
    const source = input.source || 'upi_sms_bridge';

    if (!utr || utr.length < 10) {
      throw new ValidationError('Valid 12-digit UTR/RRN is required to record bank credit event.');
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new ValidationError('Valid positive credited amount is required.');
    }

    let event = await BankCreditEvent.findOne({ utr });
    if (event?.consumedByOrderId) {
      return {
        matched: true,
        alreadyConsumed: true,
        consumedByOrderId: event.consumedByOrderId,
        event,
      };
    }

    if (!event) {
      event = await BankCreditEvent.create({
        utr,
        amount,
        currency,
        sender: input.sender,
        source,
        rawText: input.rawText,
        receivedAt: new Date(),
      });
    }

    // Try instant match with pending order
    let matchedOrder: any = null;
    if (orderIdHint) {
      matchedOrder = await PaymentOrder.findOne({ orderId: orderIdHint, status: 'created' }).lean();
    }
    if (!matchedOrder) {
      matchedOrder = await PaymentOrder.findOne({ status: 'created', 'metadata.utr': utr }).lean();
    }
    if (!matchedOrder) {
      const recentWindow = new Date(Date.now() - 30 * 60 * 1000);
      const candidates = await PaymentOrder.find({
        status: 'created',
        currency,
        createdAt: { $gte: recentWindow },
        amount: { $lte: amount + 0.01, $gte: Math.max(1, amount - 0.01) },
      })
        .sort({ createdAt: -1 })
        .limit(2)
        .lean();
      if (candidates.length === 1) {
        matchedOrder = candidates[0];
      }
    }

    if (!matchedOrder || amount + 0.01 < matchedOrder.amount) {
      return { matched: false, alreadyConsumed: false, event };
    }

    event.consumedByOrderId = matchedOrder.orderId;
    event.consumedAt = new Date();
    await event.save();

    const verification = await this.confirmVerifiedOrder({
      orderId: matchedOrder.orderId,
      source,
      providerPaymentId: utr,
      utr,
      overrideAmount: amount > matchedOrder.amount ? amount : undefined,
    });

    return { matched: true, alreadyConsumed: false, event, verification };
  }

  static async verifyOrderInstant(orderId: string, submittedRef?: string): Promise<InstantVerifyResult> {
    const order = await PaymentOrder.findOne({ orderId });
    if (!order) throw new NotFoundError(`Payment order ${orderId} not found`);

    if (order.status === 'paid') {
      const cust = order.customerId ? await Customer.findById(order.customerId).lean() : null;
      return {
        verified: true,
        alreadyPaid: true,
        status: 'paid',
        source: order.verificationSource || 'already_paid',
        order,
        walletBalance: cust?.walletBalance,
        message: `Order ${order.orderId} is confirmed & paid (${order.currency} ${order.amount}).`,
      };
    }

    if (order.status === 'failed') {
      return {
        verified: false,
        status: 'failed',
        order,
        message: 'This payment order was marked failed or rejected.',
      };
    }

    const ref = submittedRef ? this.validatePaymentReference(submittedRef) : '';
    if (ref) {
      await this.assertReferenceNotConsumed(ref, orderId);
    }

    const lookupUtr = ref || (order.metadata?.utr ? String(order.metadata.utr) : '');

    // 1. Instant match against verified BankCreditEvent (UPI SMS / Alert Webhook)
    if (lookupUtr) {
      const creditEvent = await BankCreditEvent.findOne({
        utr: lookupUtr,
        $or: [{ consumedByOrderId: { $exists: false } }, { consumedByOrderId: null }, { consumedByOrderId: orderId }],
      });
      if (creditEvent && creditEvent.amount + 0.01 >= order.amount) {
        creditEvent.consumedByOrderId = order.orderId;
        creditEvent.consumedAt = new Date();
        await creditEvent.save();
        return this.confirmVerifiedOrder({
          orderId: order.orderId,
          source: creditEvent.source || 'upi_bank_alert',
          providerPaymentId: creditEvent.utr,
          utr: creditEvent.utr,
          overrideAmount: creditEvent.amount > order.amount ? creditEvent.amount : undefined,
        });
      }
    }

    // 2. Live Razorpay REST API Verification (Payment Links, pay_... ID, or 12-digit UPI UTR/RRN)
    const rzpCfg = await SettingsService.getRazorpayConfig();
    const hasRazorpayApi = Boolean(rzpCfg.keyId && rzpCfg.keySecret);

    if (hasRazorpayApi) {
      const auth = Buffer.from(`${rzpCfg.keyId}:${rzpCfg.keySecret}`).toString('base64');
      const headers = { Authorization: `Basic ${auth}` };

      // 2a. Check linked Payment Link ID if present
      if (order.razorpayPaymentLinkId) {
        try {
          const resp = await request(`https://api.razorpay.com/v1/payment_links/${order.razorpayPaymentLinkId}`, {
            method: 'GET',
            headers,
          });
          if (resp.statusCode === 200) {
            const plink = (await resp.body.json()) as any;
            if (plink?.status === 'paid') {
              const payId = plink?.payments?.[0]?.payment_id || order.razorpayPaymentLinkId;
              await this.assertReferenceNotConsumed(payId, orderId);
              return this.confirmVerifiedOrder({
                orderId,
                source: 'razorpay_api_link',
                providerPaymentId: payId,
                utr: lookupUtr || undefined,
              });
            }
          }
        } catch (err: any) {
          console.warn(`[Verify] Razorpay payment_link check skipped for ${orderId}:`, err.message);
        }
      }

      // 2b. Direct Razorpay Payment ID check (pay_...)
      if (ref.startsWith('pay_')) {
        try {
          const resp = await request(`https://api.razorpay.com/v1/payments/${ref}`, {
            method: 'GET',
            headers,
          });
          if (resp.statusCode === 200) {
            const payment = (await resp.body.json()) as any;
            const paidInr = Number(payment.amount || 0) / 100;
            const rrn = payment?.acquirer_data?.rrn || payment?.acquirer_data?.upi_transaction_id;
            if ((payment.status === 'captured' || payment.status === 'authorized') && paidInr + 0.01 >= order.amount) {
              if (rrn) await this.assertReferenceNotConsumed(rrn, orderId);
              return this.confirmVerifiedOrder({
                orderId,
                source: 'razorpay_api_payment',
                providerPaymentId: payment.id,
                utr: rrn,
                overrideAmount: paidInr > order.amount ? paidInr : undefined,
              });
            }
          }
        } catch (err: any) {
          console.warn(`[Verify] Razorpay payment lookup failed for ${ref}:`, err.message);
        }
      }

      // 2c. Scan recent Razorpay payments for matching 12-digit UPI UTR (works for razorpay.me/@arjunkahar too!) or karvion_order_id note
      if (/^[0-9]{12}$/.test(lookupUtr) || !ref) {
        try {
          const resp = await request('https://api.razorpay.com/v1/payments?count=50', {
            method: 'GET',
            headers,
          });
          if (resp.statusCode === 200) {
            const list = (await resp.body.json()) as any;
            const items: any[] = Array.isArray(list?.items) ? list.items : [];
            const matched = items.find((p) => {
              if (p.status !== 'captured' && p.status !== 'authorized') return false;
              const paidInr = Number(p.amount || 0) / 100;
              if (paidInr + 0.01 < order.amount) return false;
              const rrn = String(p?.acquirer_data?.rrn || '');
              const upiTxn = String(p?.acquirer_data?.upi_transaction_id || '');
              if (lookupUtr && (rrn === lookupUtr || upiTxn === lookupUtr)) return true;
              if (p?.notes?.karvion_order_id === orderId) return true;
              return false;
            });

            if (matched) {
              const rrn = matched?.acquirer_data?.rrn || matched?.acquirer_data?.upi_transaction_id || lookupUtr || undefined;
              await this.assertReferenceNotConsumed(matched.id, orderId);
              if (rrn) await this.assertReferenceNotConsumed(rrn, orderId);
              const paidInr = Number(matched.amount || 0) / 100;
              return this.confirmVerifiedOrder({
                orderId,
                source: lookupUtr ? 'razorpay_api_utr' : 'razorpay_api_notes',
                providerPaymentId: matched.id,
                utr: rrn,
                overrideAmount: paidInr > order.amount ? paidInr : undefined,
              });
            }
          }
        } catch (err: any) {
          console.warn(`[Verify] Razorpay recent payments scan failed for ${orderId}:`, err.message);
        }
      }
    }

    // 3. Not matched automatically yet -> persist UTR claim & alert admin immediately for 1-tap backup
    if (ref && order.metadata?.utr !== ref) {
      order.metadata = {
        ...(order.metadata || {}),
        utr: ref,
        verificationStatus: 'pending_verification',
        submittedAt: new Date().toISOString(),
      };
      await order.save();

      SocketService.emitOrderUpdate(orderId, 'payment:utr_submitted', {
        orderId,
        utr: ref,
        status: 'pending_verification',
      });

      const tgCfg = await SettingsService.getTelegramConfig();
      if (tgCfg.adminChatId) {
        await TelegramBotService.sendMessage(
          tgCfg.adminChatId,
          [
            `⏳ <b>UPI UTR SUBMITTED (VERIFYING)</b>`,
            `🧾 Order: <code>${order.orderId}</code>`,
            `👤 Client: <b>${order.customerUsername || order.customerId || 'Web Checkout'}</b>`,
            `💰 Expected: <b>${order.currency} ${order.amount}</b>`,
            `🔗 UTR / Payment ID: <code>${ref}</code>`,
          ].join('\n'),
          {
            inline_keyboard: [
              [
                { text: `✅ Approve ${order.currency} ${order.amount}`, callback_data: `approve_order:${order.orderId}` },
                { text: '❌ Reject', callback_data: `reject_order:${order.orderId}` },
              ],
            ],
          }
        ).catch(() => {});
      }
    }

    const hasBankBridge = Boolean(await BankCreditEvent.exists({}));
    return {
      verified: false,
      status: 'pending_verification',
      order,
      hasAutoProvider: hasRazorpayApi || hasBankBridge,
      message: hasRazorpayApi
        ? 'Payment not settled on Razorpay yet — keep this page open for auto-confirmation or re-check UTR in a few seconds.'
        : 'UTR recorded & sent to Admin for confirmation (connect Razorpay API Keys or UPI Alert Webhook in System Settings for 0-sec automatic bank matching).',
    };
  }

  static verifyGenericOrUpiSignature(rawBody: string, secret: string, sigHeader?: string, directSecretHeader?: string): boolean {
    if (!secret) return true;
    if (sigHeader) {
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      return timingSafeCompare(expected, sigHeader);
    }
    if (directSecretHeader) {
      return timingSafeCompare(secret, directSecretHeader);
    }
    return false;
  }

  static startBackgroundPolling(): void {
    if (process.env.NODE_ENV === 'test' || this.pollTimer) return;
    this.pollTimer = setInterval(async () => {
      if (this.pollingBusy) return;
      this.pollingBusy = true;
      try {
        const rzpCfg = await SettingsService.getRazorpayConfig();
        if (!rzpCfg.keyId || !rzpCfg.keySecret) return;

        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const pendingOrders = await PaymentOrder.find({
          status: 'created',
          createdAt: { $gte: twoHoursAgo },
          $or: [{ razorpayPaymentLinkId: { $exists: true, $ne: null } }, { 'metadata.utr': { $exists: true, $ne: null } }],
        })
          .sort({ createdAt: -1 })
          .limit(10)
          .lean();

        for (const ord of pendingOrders) {
          await this.verifyOrderInstant(ord.orderId).catch(() => {});
        }
      } catch {
        // Silent background check
      } finally {
        this.pollingBusy = false;
      }
    }, 5000);
  }

  static stopBackgroundPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
