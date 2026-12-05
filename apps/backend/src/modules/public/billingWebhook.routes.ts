import { Router } from 'express';
import { BillingService } from '../../services/billing.service.js';
import { sendSuccess } from '@arjun/shared';

const router = Router();

router.post('/razorpay', async (req, res, next) => {
  try {
    const signature = req.headers['x-razorpay-signature'] as string | undefined;
    const rawBody = JSON.stringify(req.body || {});
    const result = await BillingService.processPaymentWebhook('razorpay', rawBody, req.body, signature);
    return sendSuccess(res, result, 'Razorpay webhook processed');
  } catch (err) {
    next(err);
  }
});

router.post('/generic', async (req, res, next) => {
  try {
    const signature = req.headers['x-karvion-signature'] as string | undefined;
    const rawBody = JSON.stringify(req.body || {});
    const result = await BillingService.processPaymentWebhook('generic', rawBody, req.body, signature);
    return sendSuccess(res, result, 'Payment webhook processed');
  } catch (err) {
    next(err);
  }
});

export default router;
