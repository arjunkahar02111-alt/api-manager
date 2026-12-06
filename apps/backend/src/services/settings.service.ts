import { encryptSecret, decryptSecret } from '@arjun/shared';
import { SystemSettings } from '../database/models/index.js';
import { config } from '../config/index.js';

export class SettingsService {
  static async getSecret(key: string): Promise<string | null> {
    try {
      const doc = await SystemSettings.findOne({ key }).lean();
      if (!doc?.valueEncrypted) return null;
      return decryptSecret(doc.valueEncrypted);
    } catch {
      return null;
    }
  }

  static async setSecret(key: string, value: string, description: string, updatedBy: string): Promise<void> {
    const encrypted = encryptSecret(value);
    await SystemSettings.findOneAndUpdate(
      { key },
      { valueEncrypted: encrypted, description, updatedBy },
      { upsert: true, new: true }
    );
  }

  static async getTelegramConfig(): Promise<{
    botToken: string;
    adminChatId: string;
    pollingEnabled: boolean;
  }> {
    const [dbToken, dbChatId, dbPolling] = await Promise.all([
      this.getSecret('telegram_bot_token'),
      this.getSecret('telegram_admin_chat_id'),
      this.getSecret('telegram_polling_enabled'),
    ]);

    return {
      botToken: dbToken || config.telegram.botToken || '',
      adminChatId: dbChatId || config.telegram.chatId || '',
      pollingEnabled: dbPolling !== null ? dbPolling === 'true' : process.env.TELEGRAM_POLLING !== 'false',
    };
  }

  static async getRazorpayConfig(): Promise<{
    keyId: string;
    keySecret: string;
    webhookSecret: string;
    genericWebhookSecret: string;
    razorpayMeUrl: string;
    upiVpa: string;
    upiPayeeName: string;
    cashfreeAppId: string;
    cashfreeSecretKey: string;
    cashfreeEnv: 'production' | 'sandbox';
  }> {
    const [
      keyId,
      keySecret,
      webhookSecret,
      genericWebhookSecret,
      razorpayMeUrl,
      upiVpa,
      upiPayeeName,
      cashfreeAppId,
      cashfreeSecretKey,
      cashfreeEnv,
    ] = await Promise.all([
      this.getSecret('razorpay_key_id'),
      this.getSecret('razorpay_key_secret'),
      this.getSecret('razorpay_webhook_secret'),
      this.getSecret('generic_payment_webhook_secret'),
      this.getSecret('razorpay_me_url'),
      this.getSecret('upi_vpa'),
      this.getSecret('upi_payee_name'),
      this.getSecret('cashfree_app_id'),
      this.getSecret('cashfree_secret_key'),
      this.getSecret('cashfree_env'),
    ]);

    const resolvedCfEnv = (cashfreeEnv || process.env.CASHFREE_ENV || 'production').toLowerCase() === 'sandbox'
      ? 'sandbox'
      : 'production';

    return {
      keyId: keyId || process.env.RAZORPAY_KEY_ID || '',
      keySecret: keySecret || process.env.RAZORPAY_KEY_SECRET || '',
      webhookSecret: webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET || '',
      genericWebhookSecret: genericWebhookSecret || process.env.PAYMENT_WEBHOOK_SECRET || 'karvion_payment_webhook_secret',
      razorpayMeUrl: razorpayMeUrl || process.env.RAZORPAY_ME_URL || 'https://razorpay.me/@arjunkahar',
      upiVpa: upiVpa || process.env.UPI_VPA || '',
      upiPayeeName: upiPayeeName || process.env.UPI_PAYEE_NAME || 'Karvion Technologies',
      cashfreeAppId: cashfreeAppId || process.env.CASHFREE_APP_ID || '',
      cashfreeSecretKey: cashfreeSecretKey || process.env.CASHFREE_SECRET_KEY || '',
      cashfreeEnv: resolvedCfEnv,
    };
  }

  static async getImapAlertConfig(): Promise<{
    enabled: boolean;
    host: string;
    port: number;
    user: string;
    password: string;
  }> {
    const [enabledRaw, host, portRaw, user, password] = await Promise.all([
      this.getSecret('imap_alert_enabled'),
      this.getSecret('imap_alert_host'),
      this.getSecret('imap_alert_port'),
      this.getSecret('imap_alert_user'),
      this.getSecret('imap_alert_password'),
    ]);

    const port = Number(portRaw || process.env.IMAP_ALERT_PORT || 993);
    return {
      enabled: enabledRaw !== null ? enabledRaw === 'true' : process.env.IMAP_ALERT_ENABLED === 'true',
      host: host || process.env.IMAP_ALERT_HOST || 'imap.gmail.com',
      port: Number.isFinite(port) && port > 0 ? port : 993,
      user: user || process.env.IMAP_ALERT_USER || '',
      password: password || process.env.IMAP_ALERT_PASSWORD || '',
    };
  }

  static async getTokenFormula(): Promise<{
    inrPerToken: number;
    minPaymentInr: number;
    bonusPercent: number;
  }> {
    const [inrPerTokenRaw, minPaymentRaw, bonusRaw] = await Promise.all([
      this.getSecret('token_formula_inr_per_token'),
      this.getSecret('token_formula_min_inr'),
      this.getSecret('token_formula_bonus_percent'),
    ]);

    const parsedRate = Number(inrPerTokenRaw || process.env.INR_PER_TOKEN || 1);
    const parsedMin = Number(minPaymentRaw || process.env.MIN_PAYMENT_INR || 1);
    const parsedBonus = Number(bonusRaw || process.env.TOKEN_BONUS_PERCENT || 0);

    return {
      inrPerToken: Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 1,
      minPaymentInr: Number.isFinite(parsedMin) && parsedMin >= 1 ? parsedMin : 1,
      bonusPercent: Number.isFinite(parsedBonus) && parsedBonus >= 0 ? parsedBonus : 0,
    };
  }

  static async setTokenFormula(
    input: { inrPerToken: number; minPaymentInr?: number; bonusPercent?: number },
    updatedBy: string
  ) {
    const inrPerToken = Number(input.inrPerToken);
    if (!Number.isFinite(inrPerToken) || inrPerToken <= 0) {
      throw new Error('inrPerToken must be greater than 0');
    }
    const minPaymentInr =
      input.minPaymentInr !== undefined && Number.isFinite(Number(input.minPaymentInr)) && Number(input.minPaymentInr) >= 1
        ? Number(input.minPaymentInr)
        : 1;
    const bonusPercent =
      input.bonusPercent !== undefined && Number.isFinite(Number(input.bonusPercent)) && Number(input.bonusPercent) >= 0
        ? Number(input.bonusPercent)
        : 0;

    await Promise.all([
      this.setSecret('token_formula_inr_per_token', String(inrPerToken), 'INR cost per 1 API Token', updatedBy),
      this.setSecret('token_formula_min_inr', String(minPaymentInr), 'Minimum payment INR', updatedBy),
      this.setSecret('token_formula_bonus_percent', String(bonusPercent), 'Bonus token percentage', updatedBy),
    ]);

    return { inrPerToken, minPaymentInr, bonusPercent };
  }

  static async calculateTokensForAmount(amountInr: number, apiCostPerHit?: number): Promise<{
    tokens: number;
    effectiveRateInr: number;
    formula: { inrPerToken: number; minPaymentInr: number; bonusPercent: number };
  }> {
    const formula = await this.getTokenFormula();
    const absAmt = Math.max(0, Number(amountInr) || 0);
    if (apiCostPerHit && apiCostPerHit > 0) {
      return {
        tokens: Math.floor(absAmt / apiCostPerHit),
        effectiveRateInr: apiCostPerHit,
        formula,
      };
    }
    const effectiveAmt = absAmt * (1 + formula.bonusPercent / 100);
    return {
      tokens: Math.floor(effectiveAmt / formula.inrPerToken),
      effectiveRateInr: formula.inrPerToken,
      formula,
    };
  }
}
