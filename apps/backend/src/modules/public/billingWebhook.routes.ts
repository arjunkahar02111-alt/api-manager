import { Router } from 'express';
import { UnauthorizedError, sendSuccess } from '@arjun/shared';
import { BillingService } from '../../services/billing.service.js';
import { PaymentVerificationService } from '../../services/paymentVerification.service.js';
import { SettingsService } from '../../services/settings.service.js';
import { TelegramBotService } from '../../services/telegramBot.service.js';

const router = Router();

router.post('/razorpay', async (req: any, res, next) => {
  try {
    const signature = req.headers['x-razorpay-signature'] as string | undefined;
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    const result = await BillingService.processPaymentWebhook('razorpay', rawBody, req.body, signature);
    if (!result.alreadyProcessed && result.order) {
      await TelegramBotService.notifyOrderFulfilled(result as any).catch(() => {});
      await PaymentVerificationService.notifyAdminInstantSuccess(
        result.order,
        'webhook:razorpay',
        (result as any).creditsGranted,
        result.order.utr || result.order.providerPaymentId
      );
    }
    return sendSuccess(res, result, 'Razorpay webhook processed');
  } catch (err) {
    next(err);
  }
});

router.post('/cashfree', async (req: any, res, next) => {
  try {
    const signature = req.headers['x-webhook-signature'] as string | undefined;
    const timestamp = req.headers['x-webhook-timestamp'] as string | undefined;
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    const result = await BillingService.processPaymentWebhook('cashfree', rawBody, req.body, signature, timestamp);
    if (!result.alreadyProcessed && result.order) {
      await TelegramBotService.notifyOrderFulfilled(result as any).catch(() => {});
      await PaymentVerificationService.notifyAdminInstantSuccess(
        result.order,
        'webhook:cashfree',
        (result as any).creditsGranted,
        result.order.utr || result.order.providerPaymentId
      );
    }
    return sendSuccess(res, result, 'Cashfree webhook processed');
  } catch (err) {
    next(err);
  }
});

router.post('/generic', async (req: any, res, next) => {
  try {
    const signature = req.headers['x-karvion-signature'] as string | undefined;
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    const result = await BillingService.processPaymentWebhook('generic', rawBody, req.body, signature);
    if (!result.alreadyProcessed && result.order) {
      await TelegramBotService.notifyOrderFulfilled(result as any).catch(() => {});
      await PaymentVerificationService.notifyAdminInstantSuccess(
        result.order,
        'webhook:generic',
        (result as any).creditsGranted,
        result.order.utr || result.order.providerPaymentId
      );
    }
    return sendSuccess(res, result, 'Payment webhook processed');
  } catch (err) {
    next(err);
  }
});

// Signed Bank / UPI SMS Notification Alert Webhook for 0-sec UPI UTR auto-verification
router.post('/upi-alert', async (req: any, res, next) => {
  try {
    const cfg = await SettingsService.getRazorpayConfig();
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    const sigHeader = req.headers['x-karvion-signature'] as string | undefined;
    const secretHeader = req.headers['x-webhook-secret'] as string | undefined;

    const ok = PaymentVerificationService.verifyGenericOrUpiSignature(
      rawBody,
      cfg.genericWebhookSecret,
      sigHeader,
      secretHeader
    );
    if (!ok) {
      throw new UnauthorizedError('Invalid UPI alert webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
    }

    const result = await PaymentVerificationService.ingestBankCreditEvent({
      utr: req.body?.utr || req.body?.rrn || req.body?.reference,
      amount: req.body?.amount ? Number(req.body.amount) : undefined,
      currency: req.body?.currency,
      sender: req.body?.sender || req.body?.from,
      source: req.body?.source || 'upi_alert_webhook',
      rawText: req.body?.rawText || req.body?.sms || req.body?.message || req.body?.text,
      orderIdHint: req.body?.orderId,
    });

    return sendSuccess(
      res,
      result,
      result.matched ? 'UPI credit verified and order fulfilled instantly' : 'Bank credit event recorded for instant UTR matching'
    );
  } catch (err) {
    next(err);
  }
});

export default router;
