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

  private static async registerCommands(botToken: string): Promise<void> {
    try {
      await request(`https://api.telegram.org/bot${botToken}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commands: [
            { command: 'start', description: '🚀 Open interactive main menu' },
            { command: 'topup', description: '💳 Buy INR credits via Razorpay.me' },
            { command: 'status', description: '📊 Check wallet balance, hits & expiry' },
            { command: 'apis', description: '⚡ View live Paid APIs & ₹/hit rates' },
            { command: 'link', description: '🔑 Link your arjun_live_... API key' },
            { command: 'paid', description: '🧾 Submit UTR/reference after payment' },
            { command: 'announcements', description: '📢 View platform notices' },
          ],
        }),
      });
    } catch {}
  }

  private static buildHomeMenu(isAdmin: boolean): { text: string; markup: Record<string, any> } {
    const text = isAdmin
      ? [
          '🛡️ <b>KARVION API MANAGER — CONTROL BOT</b> ⚡',
          '━━━━━━━━━━━━━━━━━━━━━━',
          '👋 Welcome back, <b>Admin</b>! Choose an action below or use quick commands:',
          '',
          '👮 <b>Admin Ops:</b> <code>/health</code> • <code>/stats</code> • <code>/pending</code>',
          '👤 <b>Clients:</b> <code>/client user</code> • <code>/wallet user 100</code>',
          '💳 <b>Orders:</b> <code>/approve ord_id [₹] [slug]</code> • <code>/reject ord_id</code>',
          '🔒 <b>Security:</b> <code>/ban ip</code> • <code>/unban ip</code> • <code>/suspend user</code>',
        ].join('\n')
      : [
          '⚡ <b>KARVION API MANAGER — CLIENT BOT</b> 🚀',
          '━━━━━━━━━━━━━━━━━━━━━━',
          '💎 Instant API Credits, Live Per-Hit Rates &amp; Real-Time Account Control.',
          '',
          '👇 Tap any button below to get started:',
        ].join('\n');

    const keyboard: any[][] = [
      [
        { text: '💳 Buy Credits (₹)', callback_data: 'menu:buy' },
        { text: '📊 My Credits & Balance', callback_data: 'menu:status' },
      ],
      [
        { text: '⚡ Paid APIs & Rates', callback_data: 'menu:apis' },
        { text: '📢 Announcements', callback_data: 'menu:announcements' },
      ],
      [{ text: '🔑 How to Link API Key', callback_data: 'menu:link' }],
    ];

    if (isAdmin) {
      keyboard.push([
        { text: '⏳ Pending Payments', callback_data: 'admin:pending' },
        { text: '🩺 System Health', callback_data: 'admin:health' },
      ]);
      keyboard.push([
        { text: '📈 24h Traffic Stats', callback_data: 'admin:stats' },
        { text: '🌐 Live Status Page', url: 'https://api.karviontechnologies.in/status' },
      ]);
    }

    return { text, markup: { inline_keyboard: keyboard } };
  }

  private static async buildApisRateCard(): Promise<{ text: string; markup: Record<string, any> }> {
    const apis = await ApiCatalog.find({ status: 'active' }).sort({ pricePerCall: -1, name: 1 }).limit(12).lean();
    const lines = ['⚡ <b>LIVE API CATALOG &amp; PER-HIT PRICING</b>', '━━━━━━━━━━━━━━━━━━━━━━'];

    if (apis.length === 0) {
      lines.push('No active APIs published yet.');
    } else {
      for (const a of apis) {
        const price = Number(a.pricePerCall || 0);
        if (price > 0) {
          const hitsPer100 = Math.floor(100 / price);
          lines.push(`💎 <b>${a.name}</b> (<code>/v1${a.gatewayPath}</code>)\n   └ Rate: <b>₹${price}/hit</b> • ₹100 = <b>${hitsPer100} hits</b>`);
        } else {
          lines.push(`🆓 <b>${a.name}</b> (<code>/v1${a.gatewayPath}</code>) — Quota Included`);
        }
      }
    }

    return {
      text: lines.join('\n'),
      markup: {
        inline_keyboard: [
          [
            { text: '💳 Buy Credits Now', callback_data: 'menu:buy' },
            { text: '🏠 Main Menu', callback_data: 'menu:home' },
          ],
        ],
      },
    };
  }

  private static async buildClientStatusText(chatId: string): Promise<{ text: string; markup: Record<string, any> }> {
    const cust = await Customer.findOne({ telegramChatId: chatId, status: { $ne: 'deleted' } }).lean();
    if (!cust) {
      return {
        text: '🔗 <b>No API Key Linked Yet</b>\n\nLink your key with:\n<code>/link arjun_live_YOUR_KEY</code>\n\nOr buy a new key with credits right now 👇',
        markup: {
          inline_keyboard: [
            [
              { text: '💳 Buy New Key + Credits', callback_data: 'menu:buy' },
              { text: '🏠 Main Menu', callback_data: 'menu:home' },
            ],
          ],
        },
      };
    }

    const today = new Date().toISOString().slice(0, 10);
    const [dailyAgg, paidApis] = await Promise.all([
      UsageDaily.aggregate([
        { $match: { customerId: cust._id.toString(), date: today } },
        { $group: { _id: null, count: { $sum: '$requestCount' } } },
      ]),
      ApiCatalog.find({ status: 'active', pricePerCall: { $gt: 0 } }).sort({ pricePerCall: 1 }).limit(6).lean(),
    ]);

    const usedToday = dailyAgg[0]?.count || 0;
    const left = Math.max(0, (cust.dailyRequestLimit || 0) - usedToday);
    const walletBal = Number(cust.walletBalance ?? 0);
    const statusIcon = cust.status === 'active' ? '🟢' : cust.status === 'suspended' ? '⛔' : '⏰';

    const lines = [
      `📊 <b>ACCOUNT STATUS — ${cust.username}</b>`,
      '━━━━━━━━━━━━━━━━━━━━━━',
      `${statusIcon} Status: <b>${cust.status.toUpperCase()}</b>`,
      `💰 Wallet Balance: <b>${cust.currency || 'INR'} ${walletBal}</b>`,
      `⚙️ Billing Mode: <b>${(cust.billingMode || 'quota').toUpperCase()}</b>`,
      `📈 Daily Quota: <b>${left}</b> / ${cust.dailyRequestLimit} left`,
      `📅 Expiry: <b>${formatExpiryDate(cust.expiresAt)}</b>`,
    ];

    if (paidApis.length > 0) {
      lines.push('', '🎯 <b>Estimated Paid Hits Remaining:</b>');
      for (const api of paidApis) {
        const rate = Number(api.pricePerCall || 0);
        const estHits = rate > 0 ? Math.floor(walletBal / rate) : 0;
        lines.push(`• ${api.name}: <b>${estHits} hits</b> (@ ₹${rate}/hit)`);
      }
    }

    return {
      text: lines.join('\n'),
      markup: {
        inline_keyboard: [
          [
            { text: '💳 Add Credits (₹)', callback_data: 'menu:buy' },
            { text: '⚡ API Rates', callback_data: 'menu:apis' },
          ],
          [{ text: '🏠 Main Menu', callback_data: 'menu:home' }],
        ],
      },
    };
  }

  private static async buildBuyPresetsMenu(): Promise<{ text: string; markup: Record<string, any> }> {
    const paidApis = await ApiCatalog.find({ status: 'active', pricePerCall: { $gt: 0 } }).limit(4).lean();
    const rateHint =
      paidApis.length > 0
        ? `\n\n💡 <b>Example (₹100):</b>\n${paidApis
            .map((a) => `• ${a.name}: <b>${Math.floor(100 / Number(a.pricePerCall || 1))} hits</b> @ ₹${a.pricePerCall}/hit`)
            .join('\n')}`
        : '';

    return {
      text: `💳 <b>PURCHASE REAL API CREDITS (INR)</b>\n━━━━━━━━━━━━━━━━━━━━━━\nSelect an amount below or type <code>/topup 100</code> (any custom ₹ amount):${rateHint}`,
      markup: {
        inline_keyboard: [
          [
            { text: '₹50', callback_data: 'buy:50' },
            { text: '₹100 ⭐', callback_data: 'buy:100' },
            { text: '₹250', callback_data: 'buy:250' },
          ],
          [
            { text: '₹500 🔥', callback_data: 'buy:500' },
            { text: '₹1000 💎', callback_data: 'buy:1000' },
          ],
          [{ text: '🏠 Main Menu', callback_data: 'menu:home' }],
        ],
      },
    };
  }

  private static async createTopupOrderForChat(
    chatId: string,
    tgUsernameRaw: string | undefined,
    amt: number,
    adminChatId?: string
  ): Promise<{ text: string; markup?: Record<string, any> }> {
    const cust = await Customer.findOne({ telegramChatId: chatId, status: { $ne: 'deleted' } }).lean();
    const tgUsername = (tgUsernameRaw || `tg_${chatId}`).replace(/[^a-zA-Z0-9_-]/g, '');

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

    const paidApis = await ApiCatalog.find({ status: 'active', pricePerCall: { $gt: 0 } }).limit(4).lean();
    const calcPreview =
      paidApis.length > 0
        ? '\n\n🎯 <b>What ₹' +
          amt +
          ' Gets You:</b>\n' +
          paidApis.map((a) => `• ${a.name}: <b>${Math.floor(amt / Number(a.pricePerCall || 1))} hits</b> (₹${a.pricePerCall}/hit)`).join('\n')
        : '';

    const checkoutUrl = `https://api.karviontechnologies.in/pay/${order.orderId}`;
    const text = order.paymentLinkUrl
      ? [
          `💳 <b>PAYMENT ORDER READY</b> ✨`,
          '━━━━━━━━━━━━━━━━━━━━━━',
          `🧾 Order ID: <code>${order.orderId}</code>`,
          `💰 Amount to Pay: <b>${order.currency} ${order.amount}</b>`,
          `🔗 Razorpay Link: ${order.paymentLinkUrl}`,
          `⚡ Live Checkout &amp; UPI QR: ${checkoutUrl}`,
          calcPreview,
          '',
          `✅ <b>After paying, verify instantaneously:</b>`,
          `<code>/paid ${order.orderId} YOUR_12_DIGIT_UTR</code>`,
        ]
          .filter(Boolean)
          .join('\n')
      : `📝 Order <code>${order.orderId}</code> created for ${order.currency} ${order.amount}.\n⚡ Checkout: ${checkoutUrl}`;

    const markup = order.paymentLinkUrl
      ? {
          inline_keyboard: [
            [{ text: `💸 Pay ${order.currency} ${order.amount} via Razorpay`, url: order.paymentLinkUrl }],
            [{ text: '🌐 Open UPI QR & Instant Verify', url: checkoutUrl }],
            [
              { text: '⚡ Verify Payment Now', callback_data: `verify_order:${order.orderId}` },
              { text: '📊 My Balance', callback_data: 'menu:status' },
            ],
          ],
        }
      : {
          inline_keyboard: [
            [{ text: '🌐 Open UPI QR & Instant Verify', url: checkoutUrl }],
            [{ text: '⚡ Verify Payment Now', callback_data: `verify_order:${order.orderId}` }],
          ],
        };

    if (adminChatId) {
      await this.sendMessage(
        adminChatId,
        [
          `💳 <b>NEW ${order.purpose === 'new_key_provision' ? 'KEY PURCHASE' : 'TOP-UP'} ORDER</b>`,
          `👤 User: <b>${cust?.username || tgUsername}</b>`,
          `💰 Amount: <b>${order.currency} ${order.amount}</b>`,
          `🧾 Order: <code>${order.orderId}</code>`,
          `🔗 Link: ${order.paymentLinkUrl || 'N/A'}`,
        ].join('\n'),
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

    return { text, markup };
  }

  static async notifyOrderFulfilled(res: { order: any; provisionedKey?: string; creditsGranted?: number }) {
    const order = res.order;
    const targetChatId =
      order.metadata?.telegramChatId ||
      (order.customerId ? (await Customer.findById(order.customerId).lean())?.telegramChatId : undefined);
    if (!targetChatId) return;

    const creditLine = res.creditsGranted ? `\n🎯 Calculated Hits: <b>${res.creditsGranted} credits</b>` : '';

    if (res.provisionedKey) {
      await this.sendMessage(
        targetChatId,
        [
          `🎉 <b>PAYMENT APPROVED (${order.currency} ${order.amount})!</b>`,
          '━━━━━━━━━━━━━━━━━━━━━━',
          `Your API account is now <b>ACTIVE</b>! 🚀`,
          `🔑 API Key: <code>${res.provisionedKey}</code>`,
          `💰 Wallet Balance: <b>${order.currency} ${order.amount}</b>${creditLine}`,
          '',
          `Tap below to view API rates &amp; live balance 👇`,
        ].join('\n'),
        {
          inline_keyboard: [
            [
              { text: '📊 My Credits', callback_data: 'menu:status' },
              { text: '⚡ Paid APIs', callback_data: 'menu:apis' },
            ],
          ],
        }
      );
    } else if (order.customerId) {
      const cust = await Customer.findById(order.customerId).lean();
      await this.sendMessage(
        targetChatId,
        [
          `✅ <b>PAYMENT APPROVED!</b> 🎉`,
          '━━━━━━━━━━━━━━━━━━━━━━',
          `💰 Credited: <b>${order.currency} ${order.amount}</b>${creditLine}`,
          `👤 Account: <b>${cust?.username || 'client'}</b>`,
          `🏦 New Wallet Balance: <b>${order.currency} ${cust?.walletBalance ?? order.amount}</b>`,
        ].join('\n'),
        {
          inline_keyboard: [[{ text: '📊 View Full Credit Breakdown', callback_data: 'menu:status' }]],
        }
      );
    }
  }

  private static async buildHealthSummary(): Promise<string> {
    const mongoOk = mongoose.connection.readyState === 1;
    let redisOk = false;
    try {
      redisOk = (await getRedisClient().ping()) === 'PONG';
    } catch {}
    const [activeClients, activeApis, openIncidents, pendingOrders] = await Promise.all([
      Customer.countDocuments({ status: 'active' }),
      ApiCatalog.countDocuments({ status: 'active' }),
      Incident.countDocuments({ status: { $ne: 'resolved' } }),
      PaymentOrder.countDocuments({ status: 'created' }),
    ]);
    return [
      '🩺 <b>KARVION SYSTEM HEALTH</b>',
      '━━━━━━━━━━━━━━━━━━━━━━',
      `🗄️ MongoDB: ${mongoOk ? '🟢 UP' : '🔴 DOWN'}`,
      `⚡ Redis: ${redisOk ? '🟢 UP' : '🟡 FALLBACK/DOWN'}`,
      `👥 Active Clients: <b>${activeClients}</b>`,
      `🔌 Active APIs: <b>${activeApis}</b>`,
      `🚨 Open Incidents: <b>${openIncidents}</b>`,
      `⏳ Pending Orders: <b>${pendingOrders}</b>`,
    ].join('\n');
  }

  private static async buildStatsSummary(): Promise<string> {
    const since = new Date(Date.now() - 86400000);
    const [total24h, errors24h, totalClients, paidOrders] = await Promise.all([
      RequestLog.countDocuments({ timestamp: { $gte: since } }),
      RequestLog.countDocuments({ timestamp: { $gte: since }, statusCode: { $gte: 400 } }),
      Customer.countDocuments({ status: { $ne: 'deleted' } }),
      PaymentOrder.aggregate([
        { $match: { status: 'paid' } },
        { $group: { _id: null, count: { $sum: 1 }, revenue: { $sum: '$amount' } } },
      ]),
    ]);
    const rev = paidOrders[0]?.revenue || 0;
    const ordCount = paidOrders[0]?.count || 0;
    return [
      '📈 <b>24H GATEWAY &amp; REVENUE STATS</b>',
      '━━━━━━━━━━━━━━━━━━━━━━',
      `🚀 Total Requests (24h): <b>${total24h}</b>`,
      `⚠️ 4xx/5xx Errors (24h): <b>${errors24h}</b>`,
      `👥 Registered Clients: <b>${totalClients}</b>`,
      `💰 Captured Revenue: <b>INR ${rev}</b> (${ordCount} orders)`,
    ].join('\n');
  }

  static async processUpdate(update: any): Promise<{ handled: boolean; reply?: string }> {
    const cfg = await SettingsService.getTelegramConfig();

    if (update?.callback_query) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || '');
      const isAdmin = Boolean(cfg.adminChatId && chatId === String(cfg.adminChatId));
      const data = String(cb.data || '');

      // Public interactive menus
      if (data === 'menu:home') {
        const home = this.buildHomeMenu(isAdmin);
        await this.answerCallback(cb.id, 'Main Menu');
        await this.sendMessage(chatId, home.text, home.markup);
        return { handled: true, reply: home.text };
      }
      if (data === 'menu:buy') {
        const buy = await this.buildBuyPresetsMenu();
        await this.answerCallback(cb.id, 'Select credit amount');
        await this.sendMessage(chatId, buy.text, buy.markup);
        return { handled: true, reply: buy.text };
      }
      if (data.startsWith('buy:')) {
        const amt = Number(data.slice(4));
        if (!isNaN(amt) && amt >= 10) {
          const orderView = await this.createTopupOrderForChat(chatId, cb.from?.username, amt, cfg.adminChatId);
          await this.answerCallback(cb.id, `Order ₹${amt} created!`);
          await this.sendMessage(chatId, orderView.text, orderView.markup);
          return { handled: true, reply: orderView.text };
        }
      }
      if (data === 'menu:status') {
        const st = await this.buildClientStatusText(chatId);
        await this.answerCallback(cb.id, 'Account status');
        await this.sendMessage(chatId, st.text, st.markup);
        return { handled: true, reply: st.text };
      }
      if (data === 'menu:apis') {
        const card = await this.buildApisRateCard();
        await this.answerCallback(cb.id, 'Live API rates');
        await this.sendMessage(chatId, card.text, card.markup);
        return { handled: true, reply: card.text };
      }
      if (data === 'menu:link') {
        await this.answerCallback(cb.id, 'Send /link <apiKey>');
        await this.sendMessage(
          chatId,
          '🔑 <b>LINK YOUR EXISTING API KEY</b>\n\nSend this command in chat:\n<code>/link arjun_live_YOUR_API_KEY</code>\n\nOnce linked, you can view live credits, remaining hits &amp; top up anytime!'
        );
        return { handled: true };
      }
      if (data === 'menu:announcements') {
        const list = await Announcement.find({ status: 'active', targetScope: 'global' }).sort({ priority: -1 }).limit(5).lean();
        const msgText =
          list.length === 0
            ? '✅ No active platform announcements right now.'
            : list.map((a) => `📢 <b>${a.title}</b> (${a.severity})\n${a.message}`).join('\n\n');
        await this.answerCallback(cb.id, 'Announcements');
        await this.sendMessage(chatId, msgText);
        return { handled: true, reply: msgText };
      }
      if (data.startsWith('verify_order:')) {
        const orderId = data.slice(13);
        const { PaymentVerificationService } = await import('./paymentVerification.service.js');
        const v = await PaymentVerificationService.verifyOrderInstant(orderId);
        await this.answerCallback(cb.id, v.verified ? 'Payment confirmed!' : 'Pending verification');
        const msgText = v.verified
          ? `✅ <b>INSTANT PAYMENT CONFIRMED!</b>\n🧾 Order: <code>${orderId}</code>\n💰 Amount: <b>${v.order.currency} ${v.order.amount}</b>\n🏦 New Balance: <b>${v.walletBalance ?? v.order.amount}</b>`
          : `⏳ <b>Order <code>${orderId}</code></b>: ${v.message}\n\nSend <code>/paid ${orderId} YOUR_12_DIGIT_UTR</code> after paying via UPI.`;
        await this.sendMessage(chatId, msgText, {
          inline_keyboard: [
            [{ text: '🌐 Open Checkout & QR', url: `https://api.karviontechnologies.in/pay/${orderId}` }],
            [{ text: '📊 My Balance', callback_data: 'menu:status' }],
          ],
        });
        return { handled: true, reply: msgText };
      }

      // Admin-only callbacks
      if (!isAdmin) {
        await this.answerCallback(cb.id, '⛔ Unauthorized: Admin only');
        return { handled: false };
      }

      if (data === 'admin:health') {
        const text = await this.buildHealthSummary();
        await this.answerCallback(cb.id, 'System health');
        await this.sendMessage(chatId, text);
        return { handled: true, reply: text };
      }
      if (data === 'admin:stats') {
        const text = await this.buildStatsSummary();
        await this.answerCallback(cb.id, '24h stats');
        await this.sendMessage(chatId, text);
        return { handled: true, reply: text };
      }
      if (data === 'admin:pending') {
        const pending = await PaymentOrder.find({ status: 'created' }).sort({ createdAt: -1 }).limit(5).lean();
        await this.answerCallback(cb.id, `${pending.length} pending`);
        const summaries: string[] = [];
        if (pending.length === 0) {
          const emptyMsg = '✅ No pending payment orders right now.';
          await this.sendMessage(chatId, emptyMsg);
          summaries.push(emptyMsg);
        } else {
          for (const ord of pending) {
            const msg = `⏳ <b>${ord.orderId}</b>\n👤 User: <b>${ord.customerUsername || ord.customerId || 'New'}</b>\n💰 Amount: <b>${ord.currency} ${ord.amount}</b>\n🧾 Ref/UTR: <code>${ord.providerPaymentId || 'awaiting'}</code>`;
            summaries.push(msg);
            await this.sendMessage(
              chatId,
              msg,
              {
                inline_keyboard: [
                  [
                    { text: `✅ Approve ${ord.currency} ${ord.amount}`, callback_data: `approve_order:${ord.orderId}` },
                    { text: '❌ Reject', callback_data: `reject_order:${ord.orderId}` },
                  ],
                ],
              }
            );
          }
        }
        return { handled: true, reply: summaries.join('\n') };
      }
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
        const msg = `✅ Order <code>${orderId}</code> marked PAID (${res.order.currency} ${res.order.amount}).`;
        await this.sendMessage(chatId, msg);
        if (!res.alreadyProcessed) await this.notifyOrderFulfilled(res);
        return { handled: true, reply: msg };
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
    let replyMarkup: Record<string, any> | undefined;

    try {
      if (cmd === '/start' || cmd === '/help' || cmd === '/menu') {
        const payloadArg = (parts[1] || '').toLowerCase();
        if (payloadArg === 'topup') {
          const buy = await this.buildBuyPresetsMenu();
          reply = buy.text;
          replyMarkup = buy.markup;
        } else {
          const home = this.buildHomeMenu(isAdmin);
          reply = home.text;
          replyMarkup = home.markup;
        }
      } else if (cmd === '/apis' || cmd === '/rates') {
        const card = await this.buildApisRateCard();
        reply = card.text;
        replyMarkup = card.markup;
      } else if (cmd === '/link') {
        const rawKey = parts[1];
        if (!rawKey) {
          reply = '🔑 Usage: <code>/link arjun_live_YOUR_KEY</code>';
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
            reply = `✅ Linked to account <b>${cust.username}</b>! 🚀\nTap below to check live balance &amp; remaining hits.`;
            replyMarkup = {
              inline_keyboard: [[{ text: '📊 My Credits & Balance', callback_data: 'menu:status' }]],
            };
          }
        }
      } else if (cmd === '/status' || cmd === '/usage') {
        const st = await this.buildClientStatusText(chatId);
        reply = st.text;
        replyMarkup = st.markup;
      } else if (cmd === '/topup' || cmd === '/buy') {
        const amt = Number(parts[1]);
        if (!parts[1]) {
          const buy = await this.buildBuyPresetsMenu();
          reply = buy.text;
          replyMarkup = buy.markup;
        } else if (isNaN(amt) || amt < 10) {
          reply = '💳 Usage: <code>/topup 100</code> (minimum ₹10)';
        } else {
          const orderView = await this.createTopupOrderForChat(chatId, msg.from?.username, amt, cfg.adminChatId);
          reply = orderView.text;
          replyMarkup = orderView.markup;
        }
      } else if (cmd === '/paid') {
        const orderId = parts[1];
        const ref = parts.slice(2).join(' ').trim();
        if (!orderId) {
          reply = '🧾 Usage: <code>/paid ord_xxxx YOUR_12_DIGIT_UTR</code>';
        } else {
          const { PaymentVerificationService } = await import('./paymentVerification.service.js');
          const verification = await PaymentVerificationService.verifyOrderInstant(orderId, ref || undefined);
          if (verification.verified) {
            const keyInfo = verification.provisionedKey ? `\n🔑 API Key: <code>${verification.provisionedKey}</code>` : '';
            const creditNote = verification.creditsGranted ? ` (${verification.creditsGranted} credits)` : '';
            reply = `✅ <b>PAYMENT CONFIRMED INSTANTANEOUSLY!</b> 🎉\n🧾 Order: <code>${orderId}</code>\n💰 Credited: <b>${verification.order.currency} ${verification.order.amount}</b>${creditNote}\n🏦 Balance: <b>${verification.walletBalance ?? verification.order.amount}</b>${keyInfo}`;
          } else {
            reply = `⏳ Reference <code>${ref || 'submitted'}</code> recorded for <code>${orderId}</code>!\n${verification.message}`;
          }
          replyMarkup = {
            inline_keyboard: [
              [{ text: '📊 My Balance', callback_data: 'menu:status' }, { text: '🌐 Checkout Receipt', url: `https://api.karviontechnologies.in/pay/${orderId}` }],
            ],
          };
        }
      } else if (cmd === '/announcements') {
        const list = await Announcement.find({ status: 'active', targetScope: 'global' })
          .sort({ priority: -1, createdAt: -1 })
          .limit(5)
          .lean();
        reply =
          list.length === 0
            ? '✅ No active platform announcements.'
            : list.map((a) => `📢 <b>${a.title}</b> (${a.severity})\n${a.message}`).join('\n\n');
      } else if (!isAdmin) {
        reply = '⛔ Unauthorized command. Tap /menu to see available options.';
      } else if (cmd === '/health') {
        reply = await this.buildHealthSummary();
      } else if (cmd === '/stats') {
        reply = await this.buildStatsSummary();
      } else if (cmd === '/pending') {
        const pending = await PaymentOrder.find({ status: 'created' }).sort({ createdAt: -1 }).limit(5).lean();
        if (pending.length === 0) {
          reply = '✅ No pending payment orders.';
        } else {
          for (const ord of pending) {
            await this.sendMessage(
              chatId,
              `⏳ <b>${ord.orderId}</b> | ${ord.customerUsername || 'New'} | <b>${ord.currency} ${ord.amount}</b> | Ref: <code>${ord.providerPaymentId || 'none'}</code>`,
              {
                inline_keyboard: [
                  [
                    { text: `✅ Approve ${ord.currency} ${ord.amount}`, callback_data: `approve_order:${ord.orderId}` },
                    { text: '❌ Reject', callback_data: `reject_order:${ord.orderId}` },
                  ],
                ],
              }
            );
          }
          return { handled: true, reply: `Listed ${pending.length} pending orders` };
        }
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
              `Daily Limit: ${cust.dailyRequestLimit} | Wallet: <b>${cust.currency || 'INR'} ${cust.walletBalance ?? 0}</b>`,
              `Billing Mode: <b>${(cust.billingMode || 'quota').toUpperCase()}</b>`,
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
        const apiSlug = parts[3];
        const cust = uname ? await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }) : null;
        if (!cust || isNaN(amount) || amount <= 0) {
          reply = 'Usage: <code>/wallet username 100 [api_slug]</code>';
        } else {
          const apiDoc = apiSlug ? await ApiCatalog.findOne({ slug: apiSlug.toLowerCase() }).lean() : null;
          const res = await BillingService.adjustWallet({
            customerId: cust._id.toString(),
            amount,
            type: 'credit',
            description: 'Credited via Telegram Admin Bot',
            createdBy: 'telegram_admin',
            apiId: apiDoc?._id?.toString(),
            costPerHit: apiDoc?.pricePerCall,
          });
          const hitsNote = res.creditsGranted ? `\n🎯 Calculated Hits: <b>${res.creditsGranted} credits</b>` : '';
          reply = `💰 Credited <b>${cust.currency || 'INR'} ${amount}</b> to <b>${cust.username}</b>.${hitsNote}\nNew balance: <b>${res.customer.walletBalance}</b>`;
        }
      } else if (cmd === '/approve') {
        const orderId = parts[1];
        const overrideAmt = parts[2] ? Number(parts[2]) : undefined;
        const apiSlug = parts[3];
        if (!orderId) {
          reply = 'Usage: <code>/approve ord_... [actual_amount] [api_slug]</code>';
        } else {
          const apiDoc = apiSlug ? await ApiCatalog.findOne({ slug: apiSlug.toLowerCase() }).lean() : null;
          const res = await BillingService.markOrderPaid(
            orderId,
            'telegram_admin',
            undefined,
            overrideAmt && !isNaN(overrideAmt) && overrideAmt > 0 ? overrideAmt : undefined,
            apiDoc ? { apiId: apiDoc._id.toString(), costPerHit: apiDoc.pricePerCall } : undefined
          );
          const credits = 'creditsGranted' in res ? res.creditsGranted : undefined;
          const hitsNote = credits ? ` (${credits} credits)` : '';
          reply = res.alreadyProcessed
            ? `ℹ️ Order <code>${orderId}</code> was already marked paid.`
            : `✅ Order <code>${orderId}</code> approved &amp; credited (${res.order.currency} ${res.order.amount})${hitsNote}.`;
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
        reply = 'Unknown command. Tap /menu for interactive buttons.';
      }
    } catch (err: any) {
      reply = `❌ Error: ${err?.message || 'Command failed'}`;
    }

    if (reply) {
      await this.sendMessage(chatId, reply, replyMarkup);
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
    this.registerCommands(cfg.botToken).catch(() => {});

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
      } catch {}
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
