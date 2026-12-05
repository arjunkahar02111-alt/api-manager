import { request } from 'undici';
import mongoose from 'mongoose';
import { hashApiKey, formatExpiryDate } from '@arjun/shared';
import {
  Customer,
  ApiKey,
  ApiCatalog,
  RequestLog,
  Incident,
  Announcement,
  UsageDaily,
  PaymentOrder,
} from '../database/models/index.js';
import { SettingsService } from './settings.service.js';
import { SecurityService } from './security.service.js';
import { CustomerService } from './customer.service.js';
import { BillingService } from './billing.service.js';
import { getRedisClient } from './redis.service.js';

export class TelegramBotService {
  private static pollingActive = false;
  private static pollOffset = 0;
  private static pollTimer: NodeJS.Timeout | null = null;
  private static pollAbort: AbortController | null = null;

  static async sendMessage(
    chatId: string | number,
    text: string,
    replyMarkup?: Record<string, any>,
    tokenOverride?: string
  ): Promise<boolean> {
    const cfg = await SettingsService.getTelegramConfig();
    const token = tokenOverride || cfg.botToken;
    if (!token || !chatId) return false;

    try {
      const body: Record<string, any> = {
        chat_id: String(chatId),
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      };
      if (replyMarkup) body.reply_markup = replyMarkup;

      const resp = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return resp.statusCode >= 200 && resp.statusCode < 300;
    } catch (err: any) {
      console.warn('[TelegramBot] sendMessage failed:', err?.message || err);
      return false;
    }
  }

  static async answerCallback(callbackQueryId: string, text: string): Promise<void> {
    const cfg = await SettingsService.getTelegramConfig();
    if (!cfg.botToken || !callbackQueryId) return;
    try {
      await request(`https://api.telegram.org/bot${cfg.botToken}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
      });
    } catch {}
  }

  private static async notifyOrderFulfilled(res: { order: any; provisionedKey?: string }) {
    const order = res.order;
    const targetChatId =
      order.metadata?.telegramChatId ||
      (order.customerId ? (await Customer.findById(order.customerId).lean())?.telegramChatId : undefined);
    if (!targetChatId) return;

    if (res.provisionedKey) {
      await this.sendMessage(
        targetChatId,
        [
          `✅ <b>Payment Approved (${order.currency} ${order.amount})!</b>`,
          `Your API account is now active.`,
          `API Key: <code>${res.provisionedKey}</code>`,
          `Wallet Balance: <b>${order.currency} ${order.amount}</b>`,
          `Use /status anytime to monitor quota & balance.`,
        ].join('\n')
      );
    } else if (order.customerId) {
      const cust = await Customer.findById(order.customerId).lean();
      await this.sendMessage(
        targetChatId,
        `✅ <b>Payment Approved!</b>\nCredited <b>${order.currency} ${order.amount}</b> to <b>${cust?.username || 'your account'}</b>.\nNew Wallet Balance: <b>${order.currency} ${cust?.walletBalance ?? order.amount}</b>.`
      );
    }
  }

  static async processUpdate(update: any): Promise<{ handled: boolean; reply?: string }> {
    const cfg = await SettingsService.getTelegramConfig();

    if (update?.callback_query) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || '');
      if (!cfg.adminChatId || chatId !== String(cfg.adminChatId)) {
        await this.answerCallback(cb.id, 'Unauthorized: Admin only');
        return { handled: false };
      }

      const data = String(cb.data || '');
      if (data.startsWith('unban:')) {
        const ip = data.slice(6);
        await SecurityService.unblacklistIp(ip);
        await this.answerCallback(cb.id, `Unbanned ${ip}`);
        await this.sendMessage(chatId, `✅ IP <code>${ip}</code> removed from blacklist.`);
        return { handled: true };
      }
      if (data.startsWith('suspend:')) {
        const customerId = data.slice(8);
        await CustomerService.suspendCustomer(customerId, 'telegram', 'telegram_admin', 'telegram');
        await this.answerCallback(cb.id, 'Account suspended');
        await this.sendMessage(chatId, `⛔ Customer <code>${customerId}</code> suspended.`);
        return { handled: true };
      }
      if (data.startsWith('approve_order:')) {
        const orderId = data.slice(14);
        const res = await BillingService.markOrderPaid(orderId, 'telegram_admin');
        await this.answerCallback(cb.id, res.alreadyProcessed ? 'Already paid' : 'Approved & credited!');
        await this.sendMessage(chatId, `✅ Order <code>${orderId}</code> marked PAID (${res.order.currency} ${res.order.amount}).`);
        if (!res.alreadyProcessed) await this.notifyOrderFulfilled(res);
        return { handled: true };
      }
      if (data.startsWith('reject_order:')) {
        const orderId = data.slice(13);
        const order = await BillingService.rejectOrder(orderId, 'telegram_admin');
        await this.answerCallback(cb.id, 'Order rejected');
        await this.sendMessage(chatId, `❌ Order <code>${orderId}</code> rejected.`);
        if (order.metadata?.telegramChatId) {
          await this.sendMessage(order.metadata.telegramChatId, `❌ Payment order <code>${orderId}</code> was rejected. Contact admin if this is an error.`);
        }
        return { handled: true };
      }
      await this.answerCallback(cb.id, 'Unknown action');
      return { handled: false };
    }

    const msg = update?.message;
    if (!msg || !msg.text || !msg.chat?.id) {
      return { handled: false };
    }

    const chatId = String(msg.chat.id);
    const text = String(msg.text).trim();
    const parts = text.split(/\s+/);
    const cmd = parts[0].toLowerCase().split('@')[0];
    const isAdmin = Boolean(cfg.adminChatId && chatId === String(cfg.adminChatId));

    let reply = '';

    try {
      if (cmd === '/start' || cmd === '/help') {
        reply = isAdmin
          ? [
              '🛡️ <b>KARVION API MANAGER — ADMIN BOT</b>',
              '',
              '<b>Admin Commands:</b>',
              '/health — System & DB health',
              '/stats — 24h traffic & error telemetry',
              '/client &lt;username&gt; — Inspect client',
              '/ban &lt;ip&gt; [reason] — Blacklist IP',
              '/unban &lt;ip&gt; — Remove IP ban',
              '/suspend &lt;username&gt; — Suspend client',
              '/activate &lt;username&gt; — Activate client',
              '/renew &lt;username&gt; &lt;days&gt; — Extend expiry',
              '/resetusage &lt;username&gt; — Reset daily quota',
              '/wallet &lt;username&gt; &lt;amount&gt; — Credit wallet',
              '/approve &lt;orderId&gt; [amount] — Approve &amp; credit order',
              '/reject &lt;orderId&gt; — Reject pending order',
              '',
              '<b>Client Commands:</b>',
              '/link &lt;apiKey&gt;, /status, /topup &lt;amount&gt;, /paid &lt;orderId&gt; &lt;utr&gt;',
            ].join('\n')
          : [
              '⚡ <b>KARVION API MANAGER — CLIENT BOT</b>',
              '',
              '/link &lt;your_api_key&gt; — Link your API account',
              '/status — Check remaining quota, wallet &amp; expiry',
              '/topup &lt;amount_inr&gt; — Get Razorpay.me payment link',
              '/paid &lt;orderId&gt; &lt;utr_or_ref&gt; — Submit payment reference for approval',
              '/announcements — View active platform notices',
            ].join('\n');
      } else if (cmd === '/link') {
        const rawKey = parts[1];
        if (!rawKey) {
          reply = 'Usage: <code>/link arjun_live_...</code>';
        } else {
          const keyHash = hashApiKey(rawKey);
          const keyDoc = await ApiKey.findOne({ keyHash, status: 'active' }).lean();
          const cust = keyDoc
            ? await Customer.findById(keyDoc.customerId)
            : await Customer.findOne({ sandboxKeyHash: keyHash, sandboxEnabled: true });

          if (!cust || cust.status === 'deleted') {
            reply = '❌ Invalid or inactive API key.';
          } else {
            cust.telegramChatId = chatId;
            await cust.save();
            reply = `✅ Linked to account <b>${cust.username}</b>. Use /status anytime.`;
          }
        }
      } else if (cmd === '/status' || cmd === '/usage') {
        const cust = await Customer.findOne({ telegramChatId: chatId, status: { $ne: 'deleted' } }).lean();
        if (!cust) {
          reply = 'ℹ️ No account linked. Run <code>/link arjun_live_...</code> first.';
        } else {
          const today = new Date().toISOString().slice(0, 10);
          const dailyAgg = await UsageDaily.aggregate([
            { $match: { customerId: cust._id.toString(), date: today } },
            { $group: { _id: null, count: { $sum: '$requestCount' } } },
          ]);
          const usedToday = dailyAgg[0]?.count || 0;
          const left = Math.max(0, (cust.dailyRequestLimit || 0) - usedToday);
          reply = [
            `📊 <b>Account Status: ${cust.username}</b>`,
            `State: <b>${cust.status.toUpperCase()}</b>`,
            `Daily Left: <b>${left}</b> / ${cust.dailyRequestLimit}`,
            `Wallet: <b>${cust.currency || 'INR'} ${cust.walletBalance ?? 0}</b> (${cust.billingMode || 'quota'})`,
            `Expiry: <b>${formatExpiryDate(cust.expiresAt)}</b>`,
          ].join('\n');
        }
      } else if (cmd === '/topup' || cmd === '/buy') {
        const cust = await Customer.findOne({ telegramChatId: chatId, status: { $ne: 'deleted' } }).lean();
        const amt = Number(parts[1]);
        if (isNaN(amt) || amt < 10) {
          reply = 'Usage: <code>/topup 500</code> (minimum ₹10)';
        } else {
          const tgUsername = (msg.from?.username || `tg_${chatId}`).replace(/[^a-zA-Z0-9_-]/g, '');
          const order = await BillingService.createPaymentOrder(
            {
              customerId: cust?._id?.toString(),
              customerUsername: cust?.username || tgUsername,
              amount: amt,
              currency: cust?.currency || 'INR',
              purpose: cust ? 'wallet_topup' : 'new_key_provision',
              metadata: { telegramChatId: chatId, telegramUser: tgUsername },
            },
            `telegram:${cust?.username || tgUsername}`
          );
          reply = order.paymentLinkUrl
            ? [
                `💳 <b>Pay ${order.currency} ${order.amount} via Razorpay</b>`,
                `Link: ${order.paymentLinkUrl}`,
                `Amount to enter: <b>${order.currency} ${order.amount}</b>`,
                `Order ID: <code>${order.orderId}</code>`,
                '',
                `After paying, send:`,
                `<code>/paid ${order.orderId} YOUR_UTR_OR_REF</code>`,
              ].join('\n')
            : `📝 Order <code>${order.orderId}</code> created for ${order.currency} ${order.amount}.`;
          if (cfg.adminChatId) {
            await this.sendMessage(
              cfg.adminChatId,
              `💳 <b>New ${order.purpose === 'new_key_provision' ? 'New Key Purchase' : 'Wallet Top-up'} Request</b>\nUser: <b>${cust?.username || tgUsername}</b>\nAmount: <b>${order.currency} ${order.amount}</b>\nOrder: <code>${order.orderId}</code>\nLink: ${order.paymentLinkUrl || 'N/A'}`,
              {
                inline_keyboard: [
                  [
                    { text: `✅ Approve ${order.currency} ${order.amount}`, callback_data: `approve_order:${order.orderId}` },
                    { text: '❌ Reject', callback_data: `reject_order:${order.orderId}` },
                  ],
                ],
              }
            );
          }
        }
      } else if (cmd === '/paid') {
        const orderId = parts[1];
        const ref = parts.slice(2).join(' ') || 'PAID_BY_CLIENT';
        if (!orderId) {
          reply = 'Usage: <code>/paid ord_xxxx YOUR_UTR_NUMBER</code>';
        } else {
          const order = await PaymentOrder.findOne({ orderId });
          if (!order) {
            reply = `❌ Order <code>${orderId}</code> not found.`;
          } else if (order.status === 'paid') {
            reply = `✅ Order <code>${orderId}</code> is already approved & credited!`;
          } else {
            order.providerPaymentId = ref;
            await order.save();
            reply = `⏳ Payment reference <code>${ref}</code> submitted for <code>${orderId}</code>. Admin will approve shortly.`;
            if (cfg.adminChatId) {
              await this.sendMessage(
                cfg.adminChatId,
                `🔔 <b>Payment Claimed by Client!</b>\nClient: <b>${order.customerUsername || chatId}</b>\nAmount: <b>${order.currency} ${order.amount}</b>\nOrder: <code>${order.orderId}</code>\nUTR / Ref: <code>${ref}</code>`,
                {
                  inline_keyboard: [
                    [
                      { text: `✅ Approve ${order.currency} ${order.amount}`, callback_data: `approve_order:${order.orderId}` },
                      { text: '❌ Reject', callback_data: `reject_order:${order.orderId}` },
                    ],
                  ],
                }
              );
            }
          }
        }
      } else if (cmd === '/announcements') {
        const list = await Announcement.find({
          status: 'active',
          targetScope: 'global',
        })
          .sort({ priority: -1, createdAt: -1 })
          .limit(5)
          .lean();
        reply =
          list.length === 0
            ? '✅ No active platform announcements.'
            : list.map((a) => `📢 <b>${a.title}</b> (${a.severity})\n${a.message}`).join('\n\n');
      } else if (!isAdmin) {
        reply = '⛔ Unauthorized command. Use /help to see client commands.';
      } else if (cmd === '/health') {
        const mongoOk = mongoose.connection.readyState === 1;
        let redisOk = false;
        try {
          redisOk = (await getRedisClient().ping()) === 'PONG';
        } catch {}
        const [activeClients, activeApis, openIncidents] = await Promise.all([
          Customer.countDocuments({ status: 'active' }),
          ApiCatalog.countDocuments({ status: 'active' }),
          Incident.countDocuments({ status: { $ne: 'resolved' } }),
        ]);
        reply = [
          '🩺 <b>KARVION SYSTEM HEALTH</b>',
          `MongoDB: ${mongoOk ? '🟢 UP' : '🔴 DOWN'}`,
          `Redis: ${redisOk ? '🟢 UP' : '🟡 FALLBACK/DOWN'}`,
          `Active Clients: <b>${activeClients}</b>`,
          `Active APIs: <b>${activeApis}</b>`,
          `Open Incidents: <b>${openIncidents}</b>`,
        ].join('\n');
      } else if (cmd === '/stats') {
        const since = new Date(Date.now() - 86400000);
        const [total24h, errors24h, totalClients] = await Promise.all([
          RequestLog.countDocuments({ timestamp: { $gte: since } }),
          RequestLog.countDocuments({ timestamp: { $gte: since }, statusCode: { $gte: 400 } }),
          Customer.countDocuments({ status: { $ne: 'deleted' } }),
        ]);
        reply = [
          '📈 <b>24H GATEWAY STATS</b>',
          `Total Requests: <b>${total24h}</b>`,
          `4xx/5xx Errors: <b>${errors24h}</b>`,
          `Registered Clients: <b>${totalClients}</b>`,
        ].join('\n');
      } else if (cmd === '/client') {
        const uname = parts[1]?.toLowerCase();
        if (!uname) {
          reply = 'Usage: <code>/client username</code>';
        } else {
          const cust = await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }).lean();
          if (!cust) {
            reply = `❌ Client <code>${uname}</code> not found.`;
          } else {
            reply = [
              `👤 <b>${cust.username}</b> (${cust.status})`,
              `Daily Limit: ${cust.dailyRequestLimit} | Wallet: ${cust.currency || 'INR'} ${cust.walletBalance ?? 0}`,
              `Bound IP: <code>${cust.boundIp || 'unbound'}</code>`,
              `Expiry: ${formatExpiryDate(cust.expiresAt)}`,
            ].join('\n');
          }
        }
      } else if (cmd === '/ban') {
        const ip = parts[1];
        const reason = parts.slice(2).join(' ') || 'Banned via Telegram Admin Bot';
        if (!ip) {
          reply = 'Usage: <code>/ban 1.2.3.4 [reason]</code>';
        } else {
          await SecurityService.blacklistIp(ip, reason, 'TELEGRAM_ADMIN');
          reply = `🚫 Blacklisted IP <code>${ip}</code> (${reason}).`;
        }
      } else if (cmd === '/unban') {
        const ip = parts[1];
        if (!ip) {
          reply = 'Usage: <code>/unban 1.2.3.4</code>';
        } else {
          await SecurityService.unblacklistIp(ip);
          reply = `✅ Unbanned IP <code>${ip}</code>.`;
        }
      } else if (cmd === '/suspend' || cmd === '/activate') {
        const uname = parts[1]?.toLowerCase();
        const cust = uname ? await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }) : null;
        if (!cust) {
          reply = `❌ Client <code>${uname || ''}</code> not found.`;
        } else if (cmd === '/suspend') {
          await CustomerService.suspendCustomer(cust._id.toString(), 'telegram', 'telegram_admin', 'telegram');
          reply = `⛔ Suspended <b>${cust.username}</b>.`;
        } else {
          await CustomerService.activateCustomer(cust._id.toString(), 'telegram', 'telegram_admin', 'telegram');
          reply = `✅ Activated <b>${cust.username}</b>.`;
        }
      } else if (cmd === '/renew') {
        const uname = parts[1]?.toLowerCase();
        const days = parseInt(parts[2] || '30', 10);
        const cust = uname ? await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }) : null;
        if (!cust || isNaN(days) || days < 1) {
          reply = 'Usage: <code>/renew username 30</code>';
        } else {
          const updated = await CustomerService.renewCustomer(
            cust._id.toString(),
            days,
            'telegram',
            'telegram_admin',
            'telegram'
          );
          reply = `🔄 Renewed <b>${cust.username}</b> +${days}d (new expiry: ${formatExpiryDate(updated.expiresAt)}).`;
        }
      } else if (cmd === '/resetusage') {
        const uname = parts[1]?.toLowerCase();
        const cust = uname ? await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }) : null;
        if (!cust) {
          reply = 'Usage: <code>/resetusage username</code>';
        } else {
          await CustomerService.resetUsage(cust._id.toString(), 'daily', 'telegram', 'telegram_admin', 'telegram');
          reply = `♻️ Reset daily usage for <b>${cust.username}</b>.`;
        }
      } else if (cmd === '/wallet') {
        const uname = parts[1]?.toLowerCase();
        const amount = Number(parts[2]);
        const cust = uname ? await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }) : null;
        if (!cust || isNaN(amount) || amount <= 0) {
          reply = 'Usage: <code>/wallet username 500</code>';
        } else {
          const res = await BillingService.adjustWallet({
            customerId: cust._id.toString(),
            amount,
            type: 'credit',
            description: 'Credited via Telegram Admin Bot',
            createdBy: 'telegram_admin',
          });
          reply = `💰 Credited ${cust.currency || 'INR'} ${amount} to <b>${cust.username}</b>. New balance: <b>${res.customer.walletBalance}</b>.`;
        }
      } else if (cmd === '/approve') {
        const orderId = parts[1];
        const overrideAmt = parts[2] ? Number(parts[2]) : undefined;
        if (!orderId) {
          reply = 'Usage: <code>/approve ord_... [actual_amount]</code>';
        } else {
          const res = await BillingService.markOrderPaid(
            orderId,
            'telegram_admin',
            undefined,
            overrideAmt && !isNaN(overrideAmt) && overrideAmt > 0 ? overrideAmt : undefined
          );
          reply = res.alreadyProcessed
            ? `ℹ️ Order <code>${orderId}</code> was already marked paid.`
            : `✅ Order <code>${orderId}</code> approved & credited (${res.order.currency} ${res.order.amount}).`;
          if (!res.alreadyProcessed) await this.notifyOrderFulfilled(res);
        }
      } else if (cmd === '/reject') {
        const orderId = parts[1];
        if (!orderId) {
          reply = 'Usage: <code>/reject ord_...</code>';
        } else {
          const order = await BillingService.rejectOrder(orderId, 'telegram_admin');
          reply = `❌ Order <code>${orderId}</code> rejected.`;
          if (order.metadata?.telegramChatId) {
            await this.sendMessage(order.metadata.telegramChatId, `❌ Payment order <code>${orderId}</code> was rejected.`);
          }
        }
      } else {
        reply = 'Unknown command. Send /help for available commands.';
      }
    } catch (err: any) {
      reply = `❌ Error: ${err?.message || 'Command failed'}`;
    }

    if (reply) {
      await this.sendMessage(chatId, reply);
      return { handled: true, reply };
    }
    return { handled: false };
  }

  static async startPolling(): Promise<void> {
    if (this.pollingActive || process.env.NODE_ENV === 'test') return;
    const cfg = await SettingsService.getTelegramConfig();
    if (!cfg.botToken || !cfg.pollingEnabled) return;

    this.pollingActive = true;
    console.log('[TelegramBot] Starting long-polling command listener...');

    const pollOnce = async () => {
      if (!this.pollingActive) return;
      try {
        const latestCfg = await SettingsService.getTelegramConfig();
        if (!latestCfg.botToken || !latestCfg.pollingEnabled) {
          this.pollingActive = false;
          return;
        }
        this.pollAbort = new AbortController();
        const timer = setTimeout(() => this.pollAbort?.abort(), 30000);
        try {
          const resp = await request(
            `https://api.telegram.org/bot${latestCfg.botToken}/getUpdates?timeout=20&offset=${this.pollOffset}`,
            { method: 'GET', signal: this.pollAbort.signal }
          );
          const data = (await resp.body.json()) as any;
          if (data?.ok && Array.isArray(data.result)) {
            for (const upd of data.result) {
              this.pollOffset = Math.max(this.pollOffset, (upd.update_id || 0) + 1);
              await this.processUpdate(upd);
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Ignore transient poll errors / timeouts
      }
      if (this.pollingActive) {
        this.pollTimer = setTimeout(pollOnce, 1500);
      }
    };

    this.pollTimer = setTimeout(pollOnce, 1000);
  }

  static stopPolling(): void {
    this.pollingActive = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
  }
}
