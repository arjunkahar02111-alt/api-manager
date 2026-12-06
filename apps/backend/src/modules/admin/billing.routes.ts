import { Router } from 'express';
import { requireAdminAuth, requireSuperAdmin, AuthenticatedAdminRequest } from '../../middleware/adminAuth.js';
import { BillingService } from '../../services/billing.service.js';
import { TelegramBotService } from '../../services/telegramBot.service.js';
import { WalletAdjustmentSchema, CreatePaymentOrderSchema } from '@arjun/schemas';
import { sendSuccess, ForbiddenError } from '@arjun/shared';
import { Customer, BankCreditEvent } from '../../database/models/index.js';

const router = Router();

router.use(requireAdminAuth);

router.get('/transactions', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const customerId = req.query.customerId as string | undefined;
    if (req.admin!.role === 'reseller') {
      if (!customerId) {
        return sendSuccess(res, []);
      }
      const c = await Customer.findOne({ _id: customerId, resellerId: req.admin!.id }).lean();
      if (!c) throw new ForbiddenError('Access denied for this customer');
    }
    const list = await BillingService.listTransactions(customerId);
    return sendSuccess(res, list);
  } catch (err) {
    next(err);
  }
});

router.post('/customers/:id/wallet', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const customerId = req.params.id as string;
    if (req.admin!.role === 'reseller') {
      const c = await Customer.findOne({ _id: customerId, resellerId: req.admin!.id }).lean();
      if (!c) throw new ForbiddenError('Access denied for this customer');
    }
    const validated = WalletAdjustmentSchema.parse(req.body);
    const result = await BillingService.adjustWallet({
      customerId,
      amount: validated.amount,
      type: validated.type,
      description: validated.description,
      referenceId: validated.referenceId,
      clearAllCredits: validated.clearAllCredits,
      creditUnits: validated.creditUnits,
      apiId: req.body?.apiId,
      costPerHit: req.body?.costPerHit ? Number(req.body.costPerHit) : undefined,
      enablePaidMode: req.body?.enablePaidMode,
      createdBy: req.admin!.username,
    });
    return sendSuccess(res, result, 'Wallet balance updated successfully');
  } catch (err) {
    next(err);
  }
});

router.get('/orders', requireSuperAdmin, async (_req, res, next) => {
  try {
    const orders = await BillingService.listOrders();
    return sendSuccess(res, orders);
  } catch (err) {
    next(err);
  }
});

router.get('/bank-events', requireSuperAdmin, async (_req, res, next) => {
  try {
    const events = await BankCreditEvent.find().sort({ createdAt: -1 }).limit(30).lean();
    return sendSuccess(res, events);
  } catch (err) {
    next(err);
  }
});

router.post('/orders', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const validated = CreatePaymentOrderSchema.parse(req.body);
    const order = await BillingService.createPaymentOrder(validated, req.admin!.username);
    return sendSuccess(res, order, 'Payment order created', 201);
  } catch (err) {
    next(err);
  }
});

router.post('/orders/:orderId/mark-paid', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const overrideAmt = req.body?.amount !== undefined ? Number(req.body.amount) : undefined;
    const result = await BillingService.markOrderPaid(
      req.params.orderId as string,
      req.admin!.username,
      req.body?.referenceId,
      overrideAmt && !isNaN(overrideAmt) && overrideAmt > 0 ? overrideAmt : undefined,
      {
        apiId: req.body?.apiId,
        costPerHit: req.body?.costPerHit ? Number(req.body.costPerHit) : undefined,
      }
    );
    if (!result.alreadyProcessed && result.order?.metadata?.telegramChatId) {
      TelegramBotService.sendMessage(
        result.order.metadata.telegramChatId,
        (result as any).provisionedKey
          ? `✅ <b>Payment Approved (${result.order.currency} ${result.order.amount})!</b>\nAPI Key: <code>${(result as any).provisionedKey}</code>`
          : `✅ <b>Payment Approved!</b>\nCredited <b>${result.order.currency} ${result.order.amount}</b> to your wallet.`
      ).catch(() => {});
    }
    return sendSuccess(res, result, 'Order marked paid and fulfilled');
  } catch (err) {
    next(err);
  }
});

router.post('/orders/:orderId/reject', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const order = await BillingService.rejectOrder(
      req.params.orderId as string,
      req.admin!.username,
      req.body?.reason
    );
    return sendSuccess(res, order, 'Order rejected');
  } catch (err) {
    next(err);
  }
});

export default router;
