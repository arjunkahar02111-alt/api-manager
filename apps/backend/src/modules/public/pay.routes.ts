import { Router } from 'express';
import { hashApiKey, sendSuccess, ValidationError, NotFoundError } from '@arjun/shared';
import { ApiCatalog, ApiKey, Customer, PaymentOrder, WalletTransaction } from '../../database/models/index.js';
import { BillingService } from '../../services/billing.service.js';
import { PaymentVerificationService } from '../../services/paymentVerification.service.js';
import { SettingsService } from '../../services/settings.service.js';

const router = Router();

router.get('/config', async (_req, res, next) => {
  try {
    const [rzpCfg, imapCfg, tokenFormula, activeApis] = await Promise.all([
      SettingsService.getRazorpayConfig(),
      SettingsService.getImapAlertConfig(),
      SettingsService.getTokenFormula(),
      ApiCatalog.find({ status: 'active' })
        .select('_id name slug gatewayPath pricePerCall category')
        .sort({ pricePerCall: -1, name: 1 })
        .lean(),
    ]);

    return sendSuccess(res, {
      razorpayMeUrl: rzpCfg.razorpayMeUrl,
      hasRazorpayApi: Boolean(rzpCfg.keyId && rzpCfg.keySecret),
      razorpayKeyId: rzpCfg.keyId && rzpCfg.keySecret ? rzpCfg.keyId : undefined,
      hasCashfreeApi: Boolean(rzpCfg.cashfreeAppId && rzpCfg.cashfreeSecretKey),
      cashfreeEnv: rzpCfg.cashfreeEnv,
      hasUpiVpa: Boolean(rzpCfg.upiVpa),
      hasImapAutoReader: Boolean(imapCfg.enabled && imapCfg.user && imapCfg.password),
      upiPayeeName: rzpCfg.upiPayeeName,
      tokenFormula,
      telegramBotUrl: 'https://t.me/Apimanagerarjunbot?start=topup',
      apis: activeApis.map((a) => ({
        id: a._id.toString(),
        name: a.name,
        slug: a.slug,
        gatewayPath: a.gatewayPath,
        pricePerCall: Number(a.pricePerCall || 0),
        category: a.category,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/orders', async (req, res, next) => {
  try {
    const { apiKey, username, amount, apiId, purpose, separateKey } = req.body || {};
    const tokenFormula = await SettingsService.getTokenFormula();
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount < tokenFormula.minPaymentInr || parsedAmount > 500000) {
      throw new ValidationError(`Amount must be between INR ${tokenFormula.minPaymentInr} and INR 500000`);
    }

    let customerId: string | undefined;
    let customerUsername: string | undefined = typeof username === 'string' && username.trim() ? username.trim().toLowerCase() : undefined;
    let resolvedPurpose: 'wallet_topup' | 'plan_renewal' | 'new_key_provision' =
      purpose === 'plan_renewal' ? 'plan_renewal' : 'new_key_provision';

    if (typeof apiKey === 'string' && apiKey.trim()) {
      const keyHash = hashApiKey(apiKey.trim());
      const keyDoc = await ApiKey.findOne({ keyHash, status: 'active' }).lean();
      const customer = keyDoc
        ? await Customer.findById(keyDoc.customerId).lean()
        : await Customer.findOne({ sandboxKeyHash: keyHash, sandboxEnabled: true }).lean();

      if (!customer || customer.status === 'deleted') {
        throw new ValidationError('Invalid or inactive API key. Leave blank to provision a new account key.');
      }
      customerId = customer._id.toString();
      customerUsername = customer.username;
      resolvedPurpose =
        purpose === 'plan_renewal'
          ? 'plan_renewal'
          : separateKey === true || purpose === 'new_key_provision'
            ? 'new_key_provision'
            : 'wallet_topup';
    }

    let selectedApi: any = null;
    if (typeof apiId === 'string' && apiId.trim()) {
      selectedApi = await ApiCatalog.findById(apiId.trim()).lean();
    }

    const costPerHit = selectedApi && Number(selectedApi.pricePerCall) > 0 ? Number(selectedApi.pricePerCall) : undefined;
    const order = await BillingService.createPaymentOrder(
      {
        customerId,
        customerUsername,
        amount: parsedAmount,
        currency: 'INR',
        purpose: resolvedPurpose,
        extendDays: 30,
        metadata: {
          source: 'public_checkout',
          ...(separateKey === true ? { separateKey: true } : {}),
          ...(selectedApi ? { apiId: selectedApi._id.toString(), apiSlug: selectedApi.slug } : {}),
          ...(costPerHit ? { costPerHit } : {}),
        },
      },
      'public_checkout'
    );

    const rzpCfg = await SettingsService.getRazorpayConfig();
    const tokenCalc = await SettingsService.calculateTokensForAmount(parsedAmount, costPerHit);
    const estimatedCredits = tokenCalc.tokens;
    return sendSuccess(
      res,
      {
        orderId: order.orderId,
        amount: order.amount,
        currency: order.currency,
        status: order.status,
        provider: order.provider,
        paymentLinkUrl: order.paymentLinkUrl,
        upiUri: order.upiUri,
        razorpayKeyId: order.razorpayOrderId ? rzpCfg.keyId : undefined,
        razorpayOrderId: order.razorpayOrderId,
        razorpayQrId: order.razorpayQrId,
        razorpayQrImageUrl: order.razorpayQrImageUrl,
        qrCodeData: order.qrCodeData,
        cashfreeOrderId: order.cashfreeOrderId,
        cashfreePaymentSessionId: order.cashfreePaymentSessionId,
        cashfreeEnv: order.cashfreePaymentSessionId ? rzpCfg.cashfreeEnv : undefined,
        customerUsername: order.customerUsername,
        purpose: order.purpose,
        costPerHit: tokenCalc.effectiveRateInr,
        estimatedCredits,
        tokenFormula: tokenCalc.formula,
        createdAt: order.createdAt,
      },
      'Payment order created',
      201
    );
  } catch (err) {
    next(err);
  }
});

router.get('/orders/:orderId', async (req, res, next) => {
  try {
    const orderId = String(req.params.orderId || '').trim();
    if (req.query.check === '1') {
      await PaymentVerificationService.verifyOrderInstant(orderId).catch(() => {});
    }

    const order = await PaymentOrder.findOne({ orderId }).lean();
    if (!order) {
      throw new NotFoundError(`Payment order ${orderId} not found`);
    }

    let walletBalance: number | undefined;
    let credits: number | undefined;
    let creditsGranted: number | undefined;
    if (order.status === 'paid') {
      const [cust, tx] = await Promise.all([
        order.customerId ? Customer.findById(order.customerId).select('walletBalance credits username').lean() : null,
        WalletTransaction.findOne({ referenceId: order.providerPaymentId || order.orderId }).sort({ createdAt: -1 }).lean(),
      ]);
      walletBalance = cust?.walletBalance;
      credits = (cust as any)?.credits ?? (walletBalance !== undefined ? Math.floor(walletBalance) : undefined);
      creditsGranted =
        tx?.creditsGranted ||
        (order.metadata?.costPerHit ? Math.floor(order.amount / Number(order.metadata.costPerHit)) : Math.floor(order.amount));
    }

    const rzpCfg = await SettingsService.getRazorpayConfig();
    return sendSuccess(res, {
      orderId: order.orderId,
      amount: order.amount,
      currency: order.currency,
      status: order.status,
      provider: order.provider,
      paymentLinkUrl: order.paymentLinkUrl,
      upiUri: order.upiUri,
      razorpayKeyId: order.razorpayOrderId ? rzpCfg.keyId : undefined,
      razorpayOrderId: order.razorpayOrderId,
      razorpayQrId: order.razorpayQrId,
      razorpayQrImageUrl: order.razorpayQrImageUrl,
      qrCodeData: order.qrCodeData,
      cashfreeOrderId: order.cashfreeOrderId,
      cashfreePaymentSessionId: order.cashfreePaymentSessionId,
      cashfreeEnv: order.cashfreePaymentSessionId ? rzpCfg.cashfreeEnv : undefined,
      utr: order.utr,
      submittedUtr: order.metadata?.utr,
      providerPaymentId: order.providerPaymentId,
      verificationSource: order.verificationSource,
      customerUsername: order.customerUsername,
      purpose: order.purpose,
      costPerHit: order.metadata?.costPerHit,
      creditsGranted,
      credits,
      walletBalance,
      createdAt: order.createdAt,
      paidAt: order.paidAt,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/orders/:orderId/verify', async (req, res, next) => {
  try {
    const orderId = String(req.params.orderId || '').trim();
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body || {};

    let result;
    if (razorpay_payment_id && razorpay_order_id && razorpay_signature) {
      result = await PaymentVerificationService.verifyRazorpayCheckoutSignature({
        orderId,
        razorpayOrderId: String(razorpay_order_id),
        razorpayPaymentId: String(razorpay_payment_id),
        razorpaySignature: String(razorpay_signature),
      });
    } else {
      const ref = typeof req.body?.utr === 'string' ? req.body.utr : typeof req.body?.reference === 'string' ? req.body.reference : '';
      result = await PaymentVerificationService.verifyOrderInstant(orderId, ref || undefined);
    }
    return sendSuccess(
      res,
      {
        verified: result.verified,
        alreadyPaid: result.alreadyPaid,
        status: result.status,
        source: result.source,
        message: result.message,
        orderId: result.order?.orderId,
        amount: result.order?.amount,
        currency: result.order?.currency,
        utr: result.order?.utr || result.order?.metadata?.utr,
        providerPaymentId: result.order?.providerPaymentId,
        creditsGranted: result.creditsGranted,
        walletBalance: result.walletBalance,
        provisionedKey: result.provisionedKey,
        hasAutoProvider: result.hasAutoProvider,
        paidAt: result.order?.paidAt,
      },
      result.message
    );
  } catch (err) {
    next(err);
  }
});

export default router;
