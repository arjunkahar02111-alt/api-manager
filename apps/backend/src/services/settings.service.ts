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
  }> {
    const [keyId, keySecret, webhookSecret, genericWebhookSecret, razorpayMeUrl] = await Promise.all([
      this.getSecret('razorpay_key_id'),
      this.getSecret('razorpay_key_secret'),
      this.getSecret('razorpay_webhook_secret'),
      this.getSecret('generic_payment_webhook_secret'),
      this.getSecret('razorpay_me_url'),
    ]);

    return {
      keyId: keyId || process.env.RAZORPAY_KEY_ID || '',
      keySecret: keySecret || process.env.RAZORPAY_KEY_SECRET || '',
      webhookSecret: webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET || '',
      genericWebhookSecret: genericWebhookSecret || process.env.PAYMENT_WEBHOOK_SECRET || 'karvion_payment_webhook_secret',
      razorpayMeUrl: razorpayMeUrl || process.env.RAZORPAY_ME_URL || 'https://razorpay.me/@arjunkahar',
    };
  }
}
