import { Router } from 'express';
import { requireAdminAuth, requireSuperAdmin, AuthenticatedAdminRequest } from '../../middleware/adminAuth.js';
import { SystemService } from '../../services/system.service.js';
import { SettingsService } from '../../services/settings.service.js';
import { TelegramBotService } from '../../services/telegramBot.service.js';
import { sendSuccess } from '@arjun/shared';

const router = Router();

router.use(requireAdminAuth);

router.get('/metrics', async (req, res, next) => {
  try {
    const metrics = await SystemService.getSystemMetrics();
    return sendSuccess(res, metrics);
  } catch (err) {
    next(err);
  }
});

router.get('/integrations', requireSuperAdmin, async (_req, res, next) => {
  try {
    const [tg, rzp] = await Promise.all([
      SettingsService.getTelegramConfig(),
      SettingsService.getRazorpayConfig(),
    ]);
    const mask = (v: string) => (v ? `${v.slice(0, 6)}...${v.slice(-4)}` : '');
    return sendSuccess(res, {
      telegram: {
        configured: Boolean(tg.botToken && tg.adminChatId),
        botTokenMasked: mask(tg.botToken),
        adminChatId: tg.adminChatId,
        pollingEnabled: tg.pollingEnabled,
      },
      razorpay: {
        configured: Boolean(rzp.keyId && rzp.keySecret),
        razorpayMeUrl: rzp.razorpayMeUrl,
        upiVpa: rzp.upiVpa,
        upiPayeeName: rzp.upiPayeeName,
        keyIdMasked: mask(rzp.keyId),
        hasKeySecret: Boolean(rzp.keySecret),
        hasWebhookSecret: Boolean(rzp.webhookSecret),
        hasGenericWebhookSecret: Boolean(rzp.genericWebhookSecret),
      },
      cashfree: {
        configured: Boolean(rzp.cashfreeAppId && rzp.cashfreeSecretKey),
        appIdMasked: mask(rzp.cashfreeAppId),
        hasSecretKey: Boolean(rzp.cashfreeSecretKey),
        env: rzp.cashfreeEnv,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.put('/integrations', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const { telegram, razorpay, cashfree } = req.body || {};
    const actor = req.admin!.username;

    if (telegram) {
      if (typeof telegram.botToken === 'string' && telegram.botToken.trim()) {
        await SettingsService.setSecret('telegram_bot_token', telegram.botToken.trim(), 'Telegram Bot Token', actor);
      }
      if (typeof telegram.adminChatId === 'string' && telegram.adminChatId.trim()) {
        await SettingsService.setSecret('telegram_admin_chat_id', telegram.adminChatId.trim(), 'Telegram Admin Chat ID', actor);
      }
      if (typeof telegram.pollingEnabled === 'boolean') {
        await SettingsService.setSecret('telegram_polling_enabled', String(telegram.pollingEnabled), 'Telegram Polling Toggle', actor);
        if (telegram.pollingEnabled) {
          TelegramBotService.startPolling().catch(() => {});
        } else {
          TelegramBotService.stopPolling();
        }
      }
    }

    if (razorpay) {
      if (typeof razorpay.razorpayMeUrl === 'string' && razorpay.razorpayMeUrl.trim()) {
        await SettingsService.setSecret('razorpay_me_url', razorpay.razorpayMeUrl.trim(), 'Razorpay.me Instant Payment URL', actor);
      }
      if (typeof razorpay.keyId === 'string' && razorpay.keyId.trim()) {
        await SettingsService.setSecret('razorpay_key_id', razorpay.keyId.trim(), 'Razorpay Key ID', actor);
      }
      if (typeof razorpay.keySecret === 'string' && razorpay.keySecret.trim()) {
        await SettingsService.setSecret('razorpay_key_secret', razorpay.keySecret.trim(), 'Razorpay Key Secret', actor);
      }
      if (typeof razorpay.webhookSecret === 'string' && razorpay.webhookSecret.trim()) {
        await SettingsService.setSecret('razorpay_webhook_secret', razorpay.webhookSecret.trim(), 'Razorpay Webhook Secret', actor);
      }
      if (typeof razorpay.genericWebhookSecret === 'string' && razorpay.genericWebhookSecret.trim()) {
        await SettingsService.setSecret('generic_payment_webhook_secret', razorpay.genericWebhookSecret.trim(), 'Generic Payment Webhook Secret', actor);
      }
      if (typeof razorpay.upiVpa === 'string') {
        await SettingsService.setSecret('upi_vpa', razorpay.upiVpa.trim(), 'Merchant UPI VPA for Instant QR', actor);
      }
      if (typeof razorpay.upiPayeeName === 'string' && razorpay.upiPayeeName.trim()) {
        await SettingsService.setSecret('upi_payee_name', razorpay.upiPayeeName.trim(), 'Merchant UPI Payee Name', actor);
      }
    }

    if (cashfree) {
      if (typeof cashfree.appId === 'string' && cashfree.appId.trim()) {
        await SettingsService.setSecret('cashfree_app_id', cashfree.appId.trim(), 'Cashfree PG App ID', actor);
      }
      if (typeof cashfree.secretKey === 'string' && cashfree.secretKey.trim()) {
        await SettingsService.setSecret('cashfree_secret_key', cashfree.secretKey.trim(), 'Cashfree PG Secret Key', actor);
      }
      if (typeof cashfree.env === 'string' && (cashfree.env === 'production' || cashfree.env === 'sandbox')) {
        await SettingsService.setSecret('cashfree_env', cashfree.env, 'Cashfree Environment', actor);
      }
    }

    return sendSuccess(res, null, 'Integration settings saved securely');
  } catch (err) {
    next(err);
  }
});

router.post('/integrations/telegram/test', requireSuperAdmin, async (_req, res, next) => {
  try {
    const cfg = await SettingsService.getTelegramConfig();
    if (!cfg.botToken || !cfg.adminChatId) {
      return res.status(400).json({ success: false, error: { message: 'Telegram bot token and admin chat ID must be configured first.' } });
    }
    const ok = await TelegramBotService.sendMessage(
      cfg.adminChatId,
      '✅ <b>KARVION API MANAGER</b>\nTelegram Admin &amp; Client Bot test message succeeded!'
    );
    return sendSuccess(res, { delivered: ok }, ok ? 'Test alert delivered to Telegram' : 'Telegram delivery failed');
  } catch (err) {
    next(err);
  }
});

router.get('/token-formula', requireSuperAdmin, async (_req, res, next) => {
  try {
    const formula = await SettingsService.getTokenFormula();
    return sendSuccess(res, formula);
  } catch (err) {
    next(err);
  }
});

router.put('/token-formula', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const { inrPerToken, minPaymentInr, bonusPercent } = req.body || {};
    const updated = await SettingsService.setTokenFormula(
      {
        inrPerToken: Number(inrPerToken),
        minPaymentInr: minPaymentInr !== undefined ? Number(minPaymentInr) : undefined,
        bonusPercent: bonusPercent !== undefined ? Number(bonusPercent) : undefined,
      },
      req.admin!.username
    );
    return sendSuccess(res, updated, 'Token conversion formula updated globally');
  } catch (err) {
    next(err);
  }
});

export default router;
