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
}
