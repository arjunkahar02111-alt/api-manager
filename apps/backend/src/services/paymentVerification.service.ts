import crypto from 'node:crypto';
import { request } from 'undici';
import { timingSafeCompare, ValidationError, NotFoundError, UnauthorizedError } from '@arjun/shared';
import { PaymentOrder, BankCreditEvent, Customer } from '../database/models/index.js';
import { BillingService } from './billing.service.js';
import { SettingsService } from './settings.service.js';
import { SocketService } from './socket.service.js';
import { TelegramBotService } from './telegramBot.service.js';
import { ImapAlertReaderService } from './imapAlertReader.service.js';
import { getRedisClient } from './redis.service.js';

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
  private static seenImapUids = new Set<string>();
  private static lastImapSyncAt: string | null = null;
  private static lastImapSyncStatus = 'Not synced yet';
  private static imapSyncInFlight: Promise<{ scanned: number; credited: number; matched: number }> | null = null;

  static getImapStatus() {
    return {
      lastSyncAt: this.lastImapSyncAt,
      lastStatus: this.lastImapSyncStatus,
    };
  }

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
    const normalizedText = (rawText || '')
      .replace(/â‚¹/g, '₹')
      .replace(/([0-9])\s*\.\s*([0-9]{1,2})\b/g, '$1.$2')
      .replace(/\s+/g, ' ')
      .trim();
    const text = normalizedText;
    if (!text) return {};

    // Reject debit / outgoing payment alerts unless text explicitly states incoming credit/receipt
    const hasDebitKeyword = /\b(debited|spent|withdrawn|paid\s+to|sent\s+(?:rs|inr|₹)|transferred\s+from)\b/i.test(text);
    const hasCreditKeyword = /\b(credited|received|payment\s+received|deposited|has\s+paid|paid\s+you)\b/i.test(text);
    if (hasDebitKeyword && !hasCreditKeyword) {
      return {};
    }

    const amtMatch = text.match(/(?:INR|Rs\.?|₹)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const amount = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : undefined;

    // Strip mobile numbers (+91xxxxxxxxxx / 0091xxxxxxxxxx) before scanning for unlabeled 12-digit UTRs
    const textWithoutPhones = text.replace(/(?:\+91|0091)[\s-]*[6-9]\d{9}\b/g, ' ');

    const labeledUtrMatch = text.match(
      /(?:UTR|RRN|UPI\s*Ref(?:\s*No)?|Ref(?:\s*No)?|IMPS|UPI)\s*[:\/#-]*\s*([0-9]{12})\b/i
    );
    const rzpPayIdMatch = text.match(/\b(pay_[A-Za-z0-9]{10,24})\b/);
    const alphaRefMatch = text.match(/(?:Ref(?:\s*No)?|Txn\s*Id|Transaction\s*Id)\s*[:\/#-]*\s*([A-Za-z0-9_-]{10,24})\b/i);
    const rawAny12Match = textWithoutPhones.match(/\b([0-9]{12})\b/);
    // Guard against bare 91 + 10-digit Indian mobile numbers masquerading as 12-digit UTRs
    const safeAny12 =
      rawAny12Match?.[1] && !/^91[6-9]\d{9}$/.test(rawAny12Match[1]) ? rawAny12Match[1] : undefined;

    const utr = labeledUtrMatch?.[1] || rzpPayIdMatch?.[1] || alphaRefMatch?.[1] || safeAny12;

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

  static async verifyRazorpayCheckoutSignature(params: {
    orderId: string;
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }): Promise<InstantVerifyResult> {
    const order = await PaymentOrder.findOne({ orderId: params.orderId });
    if (!order) throw new NotFoundError(`Payment order ${params.orderId} not found`);
    if (order.status === 'paid') {
      return this.verifyOrderInstant(params.orderId);
    }

    const rzpCfg = await SettingsService.getRazorpayConfig();
    if (!rzpCfg.keyId || !rzpCfg.keySecret) {
      throw new ValidationError('Razorpay API credentials are not configured on server.');
    }

    if (order.razorpayOrderId && order.razorpayOrderId !== params.razorpayOrderId) {
      throw new UnauthorizedError('Razorpay order ID mismatch', 'INVALID_PAYMENT_SIGNATURE');
    }

    const expectedSig = crypto
      .createHmac('sha256', rzpCfg.keySecret)
      .update(`${params.razorpayOrderId}|${params.razorpayPaymentId}`)
      .digest('hex');

    if (!timingSafeCompare(expectedSig, params.razorpaySignature)) {
      throw new UnauthorizedError('Invalid Razorpay checkout signature', 'INVALID_PAYMENT_SIGNATURE');
    }

    await this.assertReferenceNotConsumed(params.razorpayPaymentId, params.orderId);

    // Double-check capture/amount directly against Razorpay REST API
    let utr: string | undefined;
    let overrideAmount: number | undefined;
    try {
      const auth = Buffer.from(`${rzpCfg.keyId}:${rzpCfg.keySecret}`).toString('base64');
      const resp = await request(`https://api.razorpay.com/v1/payments/${params.razorpayPaymentId}`, {
        method: 'GET',
        headers: { Authorization: `Basic ${auth}` },
      });
      if (resp.statusCode === 200) {
        const payment = (await resp.body.json()) as any;
        const paidInr = Number(payment.amount || 0) / 100;
        if (paidInr + 0.01 < order.amount) {
          throw new ValidationError(`Paid amount (${paidInr}) is less than order amount (${order.amount}).`);
        }
        utr = payment?.acquirer_data?.rrn || payment?.acquirer_data?.upi_transaction_id;
        if (utr) await this.assertReferenceNotConsumed(utr, params.orderId);
        if (paidInr > order.amount) overrideAmount = paidInr;
      }
    } catch (err: any) {
      if (err instanceof ValidationError) throw err;
    }

    return this.confirmVerifiedOrder({
      orderId: params.orderId,
      source: 'razorpay_checkout',
      providerPaymentId: params.razorpayPaymentId,
      utr,
      overrideAmount,
    });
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
      const recentWindow = new Date(Date.now() - 60 * 60 * 1000);
      const candidates = await PaymentOrder.find({
        status: 'created',
        currency,
        createdAt: { $gte: recentWindow },
        amount: { $lte: amount + 0.01, $gte: Math.max(1, amount - 0.01) },
      })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean();
      if (candidates.length >= 1) {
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

    // 1. Trigger live IMAP credit email sync immediately (throttled to 1.5s) if IMAP auto-reader is enabled
    const imapCfgEarly = await SettingsService.getImapAlertConfig();
    if (imapCfgEarly.enabled && imapCfgEarly.user && imapCfgEarly.password) {
      const lastSyncMs = this.lastImapSyncAt ? new Date(this.lastImapSyncAt).getTime() : 0;
      if (Date.now() - lastSyncMs > 1500) {
        await this.syncImapCreditEmails().catch(() => {});
        const refreshed = await PaymentOrder.findOne({ orderId });
        if (refreshed && refreshed.status === 'paid') {
          const cust = refreshed.customerId ? await Customer.findById(refreshed.customerId).lean() : null;
          return {
            verified: true,
            alreadyPaid: false,
            status: 'paid',
            source: refreshed.verificationSource || 'email_imap_auto',
            order: refreshed,
            walletBalance: cust?.walletBalance,
            message: `Payment verified automatically (${refreshed.currency} ${refreshed.amount}) via email receipt!`,
          };
        }
      }
    }

    // 2. Instant match against verified BankCreditEvent (UPI SMS / Alert Webhook / Email Reader)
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

      // 2a-orders. Check Razorpay Order payments directly if razorpayOrderId is present
      if (order.razorpayOrderId) {
        try {
          const resp = await request(`https://api.razorpay.com/v1/orders/${order.razorpayOrderId}/payments`, {
            method: 'GET',
            headers,
          });
          if (resp.statusCode === 200) {
            const list = (await resp.body.json()) as any;
            const items: any[] = Array.isArray(list?.items) ? list.items : [];
            const captured = items.find((p) => p.status === 'captured' || p.status === 'authorized');
            if (captured) {
              const paidInr = Number(captured.amount || 0) / 100;
              const rrn = captured?.acquirer_data?.rrn || captured?.acquirer_data?.upi_transaction_id;
              if (paidInr + 0.01 >= order.amount) {
                await this.assertReferenceNotConsumed(captured.id, orderId);
                if (rrn) await this.assertReferenceNotConsumed(rrn, orderId);
                return this.confirmVerifiedOrder({
                  orderId,
                  source: 'razorpay_api_order',
                  providerPaymentId: captured.id,
                  utr: rrn,
                  overrideAmount: paidInr > order.amount ? paidInr : undefined,
                });
              }
            }
          }
        } catch (err: any) {
          console.warn(`[Verify] Razorpay order check skipped for ${orderId}:`, err.message);
        }
      }

      // 2a-qr. Check Razorpay Dynamic UPI QR payments if razorpayQrId is present
      if (order.razorpayQrId) {
        try {
          const resp = await request(`https://api.razorpay.com/v1/payments/qr_codes/${order.razorpayQrId}/payments`, {
            method: 'GET',
            headers,
          });
          if (resp.statusCode === 200) {
            const list = (await resp.body.json()) as any;
            const items: any[] = Array.isArray(list?.items) ? list.items : [];
            const captured = items.find((p) => p.status === 'captured' || p.status === 'authorized');
            if (captured) {
              const paidInr = Number(captured.amount || 0) / 100;
              const rrn = captured?.acquirer_data?.rrn || captured?.acquirer_data?.upi_transaction_id;
              if (paidInr + 0.01 >= order.amount) {
                await this.assertReferenceNotConsumed(captured.id, orderId);
                if (rrn) await this.assertReferenceNotConsumed(rrn, orderId);
                return this.confirmVerifiedOrder({
                  orderId,
                  source: 'razorpay_qr',
                  providerPaymentId: captured.id,
                  utr: rrn,
                  overrideAmount: paidInr > order.amount ? paidInr : undefined,
                });
              }
            }
          }
        } catch (err: any) {
          console.warn(`[Verify] Razorpay QR check skipped for ${orderId}:`, err.message);
        }
      }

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

    // 2d. Live Cashfree PG Order Verification
    const hasCashfreeApi = Boolean(rzpCfg.cashfreeAppId && rzpCfg.cashfreeSecretKey);
    if (hasCashfreeApi && (order.cashfreeOrderId || order.provider === 'cashfree')) {
      const cfOrderId = order.cashfreeOrderId || order.orderId;
      const cfBase =
        rzpCfg.cashfreeEnv === 'sandbox'
          ? `https://sandbox.cashfree.com/pg/orders/${cfOrderId}`
          : `https://api.cashfree.com/pg/orders/${cfOrderId}`;
      try {
        const cfResp = await request(cfBase, {
          method: 'GET',
          headers: {
            'x-api-version': '2023-08-01',
            'x-client-id': rzpCfg.cashfreeAppId,
            'x-client-secret': rzpCfg.cashfreeSecretKey,
          },
        });
        if (cfResp.statusCode === 200) {
          const cfOrder = (await cfResp.body.json()) as any;
          if (String(cfOrder?.order_status || '').toUpperCase() === 'PAID') {
            let cfPayId = cfOrderId;
            let cfUtr: string | undefined;
            try {
              const payResp = await request(`${cfBase}/payments`, {
                method: 'GET',
                headers: {
                  'x-api-version': '2023-08-01',
                  'x-client-id': rzpCfg.cashfreeAppId,
                  'x-client-secret': rzpCfg.cashfreeSecretKey,
                },
              });
              if (payResp.statusCode === 200) {
                const pays = (await payResp.body.json()) as any[];
                const paidTx = Array.isArray(pays)
                  ? pays.find((p) => String(p?.payment_status || '').toUpperCase() === 'SUCCESS')
                  : null;
                if (paidTx) {
                  cfPayId = String(paidTx.cf_payment_id || cfPayId);
                  cfUtr = paidTx.bank_reference ? String(paidTx.bank_reference) : undefined;
                }
              }
            } catch {}
            await this.assertReferenceNotConsumed(cfPayId, orderId);
            if (cfUtr) await this.assertReferenceNotConsumed(cfUtr, orderId);
            return this.confirmVerifiedOrder({
              orderId,
              source: 'cashfree_api',
              providerPaymentId: cfPayId,
              utr: cfUtr,
            });
          }
        }
      } catch (err: any) {
        console.warn(`[Verify] Cashfree order lookup skipped for ${orderId}:`, err.message);
      }
    }

    // 3. Not settled automatically yet -> record reference for continuous automated polling (no manual approval)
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
    }

    const [hasBankBridge, imapCfg] = await Promise.all([
      BankCreditEvent.exists({}),
      SettingsService.getImapAlertConfig(),
    ]);
    const hasImap = imapCfg.enabled && Boolean(imapCfg.user && imapCfg.password);
    const hasAutoProvider = hasRazorpayApi || hasCashfreeApi || hasImap || Boolean(hasBankBridge);
    return {
      verified: false,
      status: 'pending_verification',
      order,
      hasAutoProvider,
      message: hasAutoProvider
        ? 'Waiting for automated gateway settlement — credits will activate automatically the moment payment completes.'
        : 'Automated verification ready for setup. Connect Merchant UPI ID + Bank Alert Webhook / Email Auto-Reader (or Razorpay / Cashfree keys) in Admin → System → Integrations.',
    };
  }

  static async syncImapCreditEmails(): Promise<{ scanned: number; credited: number; matched: number }> {
    if (this.imapSyncInFlight) {
      return this.imapSyncInFlight;
    }

    const runSync = async () => {
      const imapCfg = await SettingsService.getImapAlertConfig();
      if (!imapCfg.enabled || !imapCfg.user || !imapCfg.password) {
        return { scanned: 0, credited: 0, matched: 0 };
      }

      let credited = 0;
      let matched = 0;
      try {
        const emails = await ImapAlertReaderService.fetchRecentUnreadCreditEmails(imapCfg, 25);
        const redis = getRedisClient();
        for (const email of emails) {
          const cacheKey = `${imapCfg.user}:${email.uid}`;
          if (this.seenImapUids.has(cacheKey)) continue;
          try {
            const alreadySeen = await redis.get(`imap:v2:uid:${cacheKey}`);
            if (alreadySeen) {
              this.seenImapUids.add(cacheKey);
              continue;
            }
          } catch {}

          const looksLikePaymentEmail =
            /\b(razorpay|cashfree|credited|payment\s+successful|payment\s+received|upi\s*ref|utr|rrn|deposited|imps|neft|rtgs)\b/i.test(
              `${email.from} ${email.subject} ${email.bodyText}`
            );
          const parsed = looksLikePaymentEmail ? this.parseBankSms(email.bodyText) : {};
          if (parsed.amount && parsed.utr) {
            const res = await this.ingestBankCreditEvent({
              utr: parsed.utr,
              amount: parsed.amount,
              sender: email.from,
              source: 'email_imap_auto',
              rawText: email.bodyText,
              orderIdHint: parsed.orderId,
            }).catch(() => null);
            if (res) {
              credited += 1;
              if (res.matched) matched += 1;
            }
          }

          this.seenImapUids.add(cacheKey);
          if (this.seenImapUids.size > 1000) {
            const first = this.seenImapUids.values().next().value;
            if (first) this.seenImapUids.delete(first);
          }
          try {
            await redis.set(`imap:v2:uid:${cacheKey}`, '1', 'EX', 86400 * 7);
          } catch {}
        }

        this.lastImapSyncAt = new Date().toISOString();
        this.lastImapSyncStatus = `Synced (${emails.length} recent checked, ${matched} order(s) auto-confirmed)`;
        return { scanned: emails.length, credited, matched };
      } catch (err: any) {
        this.lastImapSyncAt = new Date().toISOString();
        this.lastImapSyncStatus = `Error: ${err?.message || 'IMAP sync failed'}`;
        return { scanned: 0, credited: 0, matched: 0 };
      } finally {
        this.imapSyncInFlight = null;
      }
    };

    this.imapSyncInFlight = runSync();
    return this.imapSyncInFlight;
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
        const [rzpCfg, imapCfg] = await Promise.all([
          SettingsService.getRazorpayConfig(),
          SettingsService.getImapAlertConfig(),
        ]);
        const hasRzp = Boolean(rzpCfg.keyId && rzpCfg.keySecret);
        const hasCf = Boolean(rzpCfg.cashfreeAppId && rzpCfg.cashfreeSecretKey);
        const hasImap = imapCfg.enabled && Boolean(imapCfg.user && imapCfg.password);

        if (hasImap) {
          await this.syncImapCreditEmails().catch(() => {});
        }

        if (!hasRzp && !hasCf) return;

        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const pendingOrders = await PaymentOrder.find({
          status: 'created',
          createdAt: { $gte: twoHoursAgo },
          $or: [
            { razorpayOrderId: { $exists: true, $ne: null } },
            { razorpayQrId: { $exists: true, $ne: null } },
            { razorpayPaymentLinkId: { $exists: true, $ne: null } },
            { cashfreeOrderId: { $exists: true, $ne: null } },
            { 'metadata.utr': { $exists: true, $ne: null } },
          ],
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
    }, 2500);
  }

  static stopBackgroundPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
