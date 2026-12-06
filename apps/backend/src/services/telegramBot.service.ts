import { request } from 'undici';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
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
  WalletTransaction,
} from '../database/models/index.js';
import { SettingsService } from './settings.service.js';
import { SecurityService } from './security.service.js';
import { CustomerService } from './customer.service.js';
import { BillingService } from './billing.service.js';
import { getRedisClient } from './redis.service.js';

interface PendingCheckoutContext {
  awaitingAmount?: boolean;
  customerId?: string;
  apiId?: string;
  apiSlug?: string;
  separateKey?: boolean;
}

export class TelegramBotService {
  private static pollingActive = false;
  private static pollOffset = 0;
  private static pollTimer: NodeJS.Timeout | null = null;
  private static pollAbort: AbortController | null = null;
  private static pendingContextByChat = new Map<string, PendingCheckoutContext>();
  private static processedUpdateKeys = new Set<string>();

  private static async getCheckoutContext(chatId: string): Promise<PendingCheckoutContext> {
    const local = this.pendingContextByChat.get(chatId);
    try {
      const raw = await getRedisClient().get(`tg:checkout_ctx:${chatId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as PendingCheckoutContext;
        return { ...(local || {}), ...parsed };
      }
    } catch {}
    return local || {};
  }

  private static async setCheckoutContext(chatId: string, ctx: PendingCheckoutContext): Promise<void> {
    this.pendingContextByChat.set(chatId, ctx);
    try {
      await getRedisClient().set(`tg:checkout_ctx:${chatId}`, JSON.stringify(ctx), 'EX', 600);
    } catch {}
  }

  private static async clearCheckoutContext(chatId: string): Promise<void> {
    this.pendingContextByChat.delete(chatId);
    try {
      await getRedisClient().del(`tg:checkout_ctx:${chatId}`);
    } catch {}
  }

  private static async claimUpdateOnce(key: string): Promise<boolean> {
    if (!key) return true;
    if (this.processedUpdateKeys.has(key)) return false;
    this.processedUpdateKeys.add(key);
    if (this.processedUpdateKeys.size > 2000) {
      const first = this.processedUpdateKeys.values().next().value;
      if (first) this.processedUpdateKeys.delete(first);
    }
    try {
      const redis = getRedisClient();
      const ok = await redis.set(`tg:dedup:${key}`, '1', 'EX', 300, 'NX');
      return ok === 'OK';
    } catch {
      return true;
    }
  }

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

  static async sendQrPhoto(
    chatId: string | number,
    qrPayload: string,
    caption: string,
    replyMarkup?: Record<string, any>
  ): Promise<boolean> {
    const cfg = await SettingsService.getTelegramConfig();
    if (!cfg.botToken || !chatId || process.env.NODE_ENV === 'test') return false;

    try {
      const pngBuf = await QRCode.toBuffer(qrPayload, {
        type: 'png',
        width: 360,
        margin: 2,
        color: { dark: '#050508', light: '#FFFFFF' },
      });
      const safeCaption = caption.length > 980 ? `${caption.slice(0, 975)}...` : caption;
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', safeCaption);
      form.append('parse_mode', 'HTML');
      if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
      form.append('photo', new Blob([new Uint8Array(pngBuf)], { type: 'image/png' }), 'payment-qr.png');

      const resp = await request(`https://api.telegram.org/bot${cfg.botToken}/sendPhoto`, {
        method: 'POST',
        body: form as any,
      });
      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        const errBody = await resp.body.text().catch(() => '');
        console.warn(`[TelegramBot] sendPhoto failed (${resp.statusCode}):`, errBody);
        return false;
      }
      return true;
    } catch (err: any) {
      console.warn('[TelegramBot] sendQrPhoto error:', err?.message || err);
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
            { command: 'start', description: '🚀 Open automated self-service menu' },
            { command: 'link', description: '🔑 Link your arjun_live_... API key' },
            { command: 'status', description: '📊 View my APIs, tokens & payments' },
            { command: 'myapis', description: '🔌 List my purchased / unlocked APIs' },
            { command: 'mypayments', description: '🧾 View my automated payment history' },
            { command: 'topup', description: '💳 Generate instant QR & buy API tokens' },
            { command: 'apis', description: '⚡ View live API catalog & token rates' },
            { command: 'announcements', description: '📢 View platform notices' },
          ],
        }),
      });
    } catch {}
  }

  private static buildHomeMenu(isAdmin: boolean): { text: string; markup: Record<string, any> } {
    const text = isAdmin
      ? [
          '🛡️ <b>KARVION API MANAGER — AUTOMATED CONTROL BOT</b> ⚡',
          '━━━━━━━━━━━━━━━━━━━━━━',
          '👋 Welcome back, <b>Admin</b>! Payments &amp; token delivery run <b>100% automatically</b>.',
          '',
          '👮 <b>System Ops:</b> <code>/health</code> • <code>/stats</code>',
          '👤 <b>Clients:</b> <code>/client user</code> • <code>/wallet user 100</code>',
          '🔒 <b>Security:</b> <code>/ban ip</code> • <code>/unban ip</code> • <code>/suspend user</code>',
        ].join('\n')
      : [
          '⚡ <b>KARVION API MANAGER — AUTOMATED CLIENT BOT</b> 🚀',
          '━━━━━━━━━━━━━━━━━━━━━━',
          '💎 Link your API key to view your purchased APIs, payment history, and live API token balance.',
          '🤖 Instant QR payments auto-verify and deliver tokens automatically — zero manual approval.',
          '',
          '👇 Tap any button below to get started:',
        ].join('\n');

    const keyboard: any[][] = [
      [
        { text: '💳 Buy Tokens (QR / ₹1+)', callback_data: 'menu:buy' },
        { text: '🆕 Buy New API & Key', callback_data: 'menu:buy_api' },
      ],
      [
        { text: '📊 My APIs, Keys & Tokens', callback_data: 'menu:status' },
        { text: '🔌 My Purchased APIs', callback_data: 'menu:myapis' },
      ],
      [
        { text: '🧾 My Payment History', callback_data: 'menu:payments' },
        { text: '⚡ All API Rates', callback_data: 'menu:apis' },
      ],
      [
        { text: '🔑 Link API Key', callback_data: 'menu:link' },
        { text: '📢 Announcements', callback_data: 'menu:announcements' },
      ],
    ];

    if (isAdmin) {
      keyboard.push([
        { text: '🩺 System Health', callback_data: 'admin:health' },
        { text: '📈 24h Traffic & Revenue', callback_data: 'admin:stats' },
      ]);
      keyboard.push([{ text: '🌐 Live Status Page', url: 'https://api.karviontechnologies.in/status' }]);
    }

    return { text, markup: { inline_keyboard: keyboard } };
  }

  private static async buildApisRateCard(): Promise<{ text: string; markup: Record<string, any> }> {
    const [apis, formula] = await Promise.all([
      ApiCatalog.find({ status: 'active' }).sort({ pricePerCall: -1, name: 1 }).limit(12).lean(),
      SettingsService.getTokenFormula(),
    ]);
    const lines = [
      '⚡ <b>LIVE API CATALOG &amp; TOKEN CONVERSION</b>',
      '━━━━━━━━━━━━━━━━━━━━━━',
      `🧮 <b>Token Formula:</b> ₹${formula.inrPerToken} = 1 Token${formula.bonusPercent > 0 ? ` (+${formula.bonusPercent}% bonus)` : ''}`,
      '',
    ];

    if (apis.length === 0) {
      lines.push('No active APIs published yet.');
    } else {
      for (const a of apis) {
        const price = Number(a.pricePerCall || 0);
        if (price > 0) {
          const hitsPer100 = Math.floor(100 / price);
          lines.push(`💎 <b>${a.name}</b> (<code>/v1${a.gatewayPath}</code>)\n   └ Rate: <b>₹${price}/token</b> • ₹100 = <b>${hitsPer100} tokens</b>`);
        } else {
          const tokensPer100 = Math.floor((100 * (1 + formula.bonusPercent / 100)) / formula.inrPerToken);
          lines.push(`⚡ <b>${a.name}</b> (<code>/v1${a.gatewayPath}</code>)\n   └ Rate: <b>1 Token/call</b> • ₹100 = <b>${tokensPer100} tokens</b>`);
        }
      }
    }

    return {
      text: lines.join('\n'),
      markup: {
        inline_keyboard: [
          [
            { text: '💳 Buy Tokens Now', callback_data: 'menu:buy' },
            { text: '🏠 Main Menu', callback_data: 'menu:home' },
          ],
        ],
      },
    };
  }

  private static async getLinkedCustomers(chatId: string): Promise<any[]> {
    const direct = await Customer.find({ telegramChatId: chatId, status: { $ne: 'deleted' } })
      .sort({ createdAt: 1 })
      .lean();
    if (direct.length === 0) return [];

    // Also include sibling keys sharing the same non-placeholder email so all APIs of this user stay unified
    const realEmails = Array.from(
      new Set(
        direct
          .map((c) => String(c.email || '').trim().toLowerCase())
          .filter((e) => e && !e.endsWith('@client.internal') && !e.endsWith('@karviontechnologies.in'))
      )
    );
    const allCustomers =
      realEmails.length > 0
        ? await Customer.find({
            status: { $ne: 'deleted' },
            $or: [{ telegramChatId: chatId }, { email: { $in: realEmails } }],
          })
            .sort({ createdAt: 1 })
            .lean()
        : direct;

    const ids = allCustomers.map((c) => c._id);
    const activeKeys = await ApiKey.find({ customerId: { $in: ids }, status: 'active' }).lean();
    const keyMap = new Map(activeKeys.map((k) => [k.customerId.toString(), k.keyPrefix]));
    return allCustomers.map((c) => ({
      ...c,
      keyPrefix: keyMap.get(c._id.toString()) || null,
    }));
  }

  private static async getLinkedCustomer(chatId: string) {
    const list = await this.getLinkedCustomers(chatId);
    return list[0] || null;
  }

  private static async getCustomerAccessibleApis(cust: any) {
    const allowed = Array.isArray(cust.allowedApis) ? cust.allowedApis : ['*'];
    if (allowed.includes('*')) {
      return ApiCatalog.find({ status: 'active' }).sort({ name: 1 }).lean();
    }
    return ApiCatalog.find({
      status: 'active',
      $or: [
        { slug: { $in: allowed } },
        { gatewayPath: { $in: allowed } },
        ...(allowed.filter((x: string) => mongoose.Types.ObjectId.isValid(x)).length > 0
          ? [{ _id: { $in: allowed.filter((x: string) => mongoose.Types.ObjectId.isValid(x)) } }]
          : []),
      ],
    })
      .sort({ name: 1 })
      .lean();
  }

  private static async buildClientStatusText(chatId: string): Promise<{ text: string; markup: Record<string, any> }> {
    const linkedList = await this.getLinkedCustomers(chatId);
    if (linkedList.length === 0) {
      return {
        text: '🔗 <b>No API Key Linked Yet</b>\n\nLink your key(s) permanently with:\n<code>/link arjun_live_YOUR_KEY</code>\n\nOr buy an API &amp; tokens automatically right now (from ₹1) 👇',
        markup: {
          inline_keyboard: [
            [
              { text: '🆕 Buy New API & Key', callback_data: 'menu:buy_api' },
              { text: '💳 Buy Tokens (₹1+)', callback_data: 'menu:buy' },
            ],
            [{ text: '🏠 Main Menu', callback_data: 'menu:home' }],
          ],
        },
      };
    }

    const today = new Date().toISOString().slice(0, 10);
    const customerIds = linkedList.map((c) => c._id.toString());
    const [dailyAgg, paidOrders, formula, perCustomerApis] = await Promise.all([
      UsageDaily.aggregate([
        { $match: { customerId: { $in: customerIds }, date: today } },
        { $group: { _id: null, count: { $sum: '$requestCount' } } },
      ]),
      PaymentOrder.find({ customerId: { $in: customerIds }, status: 'paid' }).sort({ paidAt: -1 }).lean(),
      SettingsService.getTokenFormula(),
      Promise.all(linkedList.map((c) => this.getCustomerAccessibleApis(c))),
    ]);

    const usedToday = dailyAgg[0]?.count || 0;
    const totalTokens = linkedList.reduce(
      (sum, c) => sum + Number((c as any).credits ?? Math.floor(c.walletBalance ?? 0)),
      0
    );
    const totalPaidInr = paidOrders.reduce((sum, o) => sum + Number(o.amount || 0), 0);

    // Deduplicate API list across all linked keys while preserving which key accesses each API
    const apiEntries: { api: any; cust: any }[] = [];
    const seenApiIds = new Set<string>();
    perCustomerApis.forEach((apis, idx) => {
      const c = linkedList[idx];
      for (const api of apis) {
        const key = `${api._id.toString()}:${c._id.toString()}`;
        if (!seenApiIds.has(key)) {
          seenApiIds.add(key);
          apiEntries.push({ api, cust: c });
        }
      }
    });

    const lines = [
      `📊 <b>YOUR PERMANENT API ACCOUNT (${linkedList.length} Key${linkedList.length > 1 ? 's' : ''})</b>`,
      '━━━━━━━━━━━━━━━━━━━━━━',
      `🪙 <b>Total API Tokens Left:</b> <b>${totalTokens} Tokens</b>`,
      `💳 <b>Total Payments Made:</b> <b>INR ${totalPaidInr}</b> (${paidOrders.length} orders)`,
      `🧮 <b>Conversion Rate:</b> ₹${formula.inrPerToken} = 1 Token (Min ₹${formula.minPaymentInr})`,
      `📈 Requests Used Today: <b>${usedToday}</b>`,
      '',
      '🔑 <b>Linked Keys:</b>',
    ];

    for (const c of linkedList.slice(0, 6)) {
      const statusIcon = c.status === 'active' ? '🟢' : c.status === 'suspended' ? '⛔' : '⏰';
      const tok = Number((c as any).credits ?? Math.floor(c.walletBalance ?? 0));
      lines.push(
        `${statusIcon} <b>${c.username}</b> (<code>${c.keyPrefix || 'key'}...</code>) — <b>${tok} tokens</b> • Exp: ${formatExpiryDate(c.expiresAt)}`
      );
    }

    lines.push('', `🔌 <b>All Purchased / Unlocked APIs (${apiEntries.length}):</b>`);
    if (apiEntries.length === 0) {
      lines.push('• No active APIs assigned yet.');
    } else {
      for (const { api, cust } of apiEntries.slice(0, 8)) {
        const rate = Number(api.pricePerCall || 0);
        const custBal = Number(cust.walletBalance ?? 0);
        const custTok = Number((cust as any).credits ?? Math.floor(custBal));
        const estTokens = rate > 0 ? Math.floor(custBal / rate) : custTok;
        lines.push(
          `• <b>${api.name}</b> (<code>/v1${api.gatewayPath}</code>) [${cust.username}] — <b>${estTokens}</b> calls`
        );
      }
      if (apiEntries.length > 8) {
        lines.push(`  …and ${apiEntries.length - 8} more (tap My Purchased APIs)`);
      }
    }

    return {
      text: lines.join('\n'),
      markup: {
        inline_keyboard: [
          [
            { text: '💳 Buy Tokens (₹1+ QR)', callback_data: 'menu:buy' },
            { text: '🆕 Buy New API & Key', callback_data: 'menu:buy_api' },
          ],
          [
            { text: '🔌 My Purchased APIs', callback_data: 'menu:myapis' },
            { text: '🧾 Payment History', callback_data: 'menu:payments' },
          ],
          [{ text: '🏠 Main Menu', callback_data: 'menu:home' }],
        ],
      },
    };
  }

  private static async buildMyApisText(chatId: string): Promise<{ text: string; markup: Record<string, any> }> {
    const linkedList = await this.getLinkedCustomers(chatId);
    if (linkedList.length === 0) {
      return this.buildClientStatusText(chatId);
    }
    const perCustomerApis = await Promise.all(linkedList.map((c) => this.getCustomerAccessibleApis(c)));
    const allItems: { api: any; cust: any }[] = [];
    perCustomerApis.forEach((apis, idx) => {
      for (const api of apis) {
        allItems.push({ api, cust: linkedList[idx] });
      }
    });

    const totalTokens = linkedList.reduce(
      (sum, c) => sum + Number((c as any).credits ?? Math.floor(c.walletBalance ?? 0)),
      0
    );
    const lines = [
      `🔌 <b>ALL YOUR PURCHASED &amp; UNLOCKED APIS (${allItems.length})</b>`,
      '━━━━━━━━━━━━━━━━━━━━━━',
      `🔑 Linked Keys: <b>${linkedList.length}</b> | 🪙 Total Tokens: <b>${totalTokens}</b>`,
      '',
    ];
    if (allItems.length === 0) {
      lines.push('No APIs assigned yet.');
    } else {
      for (const { api, cust } of allItems.slice(0, 15)) {
        const rate = Number(api.pricePerCall || 0);
        const tok = Number((cust as any).credits ?? Math.floor(cust.walletBalance ?? 0));
        lines.push(
          `• <b>${api.name}</b>\n  Key: <code>${cust.keyPrefix || cust.username}...</code> (${tok} tokens)\n  URL: <code>https://api.karviontechnologies.in/v1${api.gatewayPath}</code>\n  Cost: <b>${rate > 0 ? `₹${rate}/hit` : '1 Token/call'}</b>`
        );
      }
    }
    return {
      text: lines.join('\n'),
      markup: {
        inline_keyboard: [
          [
            { text: '💳 Buy Tokens', callback_data: 'menu:buy' },
            { text: '🆕 Buy Another API', callback_data: 'menu:buy_api' },
          ],
          [{ text: '📊 Full Overview', callback_data: 'menu:status' }],
        ],
      },
    };
  }

  private static async buildMyPaymentsText(chatId: string): Promise<{ text: string; markup: Record<string, any> }> {
    const linkedList = await this.getLinkedCustomers(chatId);
    if (linkedList.length === 0) {
      return this.buildClientStatusText(chatId);
    }
    const customerIds = linkedList.map((c) => c._id.toString());
    const [orders, txs] = await Promise.all([
      PaymentOrder.find({ customerId: { $in: customerIds } }).sort({ createdAt: -1 }).limit(12).lean(),
      WalletTransaction.find({ customerId: { $in: customerIds }, type: { $ne: 'debit' } }).sort({ createdAt: -1 }).limit(8).lean(),
    ]);
    const paidOrders = orders.filter((o) => o.status === 'paid');
    const totalPaid = paidOrders.reduce((s, o) => s + Number(o.amount || 0), 0);
    const totalTokens = linkedList.reduce(
      (sum, c) => sum + Number((c as any).credits ?? Math.floor(c.walletBalance ?? 0)),
      0
    );
    const lines = [
      `🧾 <b>PAYMENT &amp; TOKEN HISTORY (${linkedList.length} Key${linkedList.length > 1 ? 's' : ''})</b>`,
      '━━━━━━━━━━━━━━━━━━━━━━',
      `💰 Total Paid: <b>INR ${totalPaid}</b> | 🪙 Current Tokens: <b>${totalTokens}</b>`,
      '',
    ];
    if (orders.length === 0 && txs.length === 0) {
      lines.push('No payments recorded yet.');
    } else {
      for (const o of orders.slice(0, 8)) {
        const icon = o.status === 'paid' ? '✅' : o.status === 'failed' ? '❌' : '⏳';
        lines.push(`${icon} <code>${o.orderId}</code> — <b>${o.currency} ${o.amount}</b> (${o.status.toUpperCase()})`);
      }
      if (txs.length > 0) {
        lines.push('', '🪙 <b>Recent Token Credits:</b>');
        for (const t of txs.slice(0, 5)) {
          lines.push(`• +${t.creditsGranted ?? Math.floor(t.amount)} tokens (${t.currency} ${t.amount})`);
        }
      }
    }
    return {
      text: lines.join('\n'),
      markup: {
        inline_keyboard: [
          [
            { text: '💳 Add Tokens (₹1+ QR)', callback_data: 'menu:buy' },
            { text: '📊 Full Overview', callback_data: 'menu:status' },
          ],
        ],
      },
    };
  }

  private static async buildBuyPresetsMenu(
    chatId?: string,
    opts?: { apiName?: string; apiId?: string; separateKey?: boolean }
  ): Promise<{ text: string; markup: Record<string, any> }> {
    const [formula, linkedList] = await Promise.all([
      SettingsService.getTokenFormula(),
      chatId ? this.getLinkedCustomers(chatId) : Promise.resolve([]),
    ]);
    const previewAmts = [1, 10, 50, 100, 500];
    const calcLines = await Promise.all(
      previewAmts.map(async (amt) => {
        const c = await SettingsService.calculateTokensForAmount(amt);
        return `• ₹${amt} → <b>${c.tokens} Token${c.tokens === 1 ? '' : 's'}</b>`;
      })
    );

    const inlineKeyboard: any[][] = [
      [
        { text: '₹1', callback_data: 'buy:1' },
        { text: '₹10', callback_data: 'buy:10' },
        { text: '₹50', callback_data: 'buy:50' },
      ],
      [
        { text: '₹100 ⭐', callback_data: 'buy:100' },
        { text: '₹500 🔥', callback_data: 'buy:500' },
        { text: '✏️ Custom ₹ Amount', callback_data: 'buy:custom' },
      ],
    ];

    if (linkedList.length > 1 && !opts?.separateKey) {
      inlineKeyboard.push(
        linkedList.slice(0, 4).map((c) => ({
          text: `🔑 Topup: ${c.username}`,
          callback_data: `select_key:${c._id.toString()}`,
        }))
      );
    }

    inlineKeyboard.push([
      { text: '🆕 Buy Another API (New Key)', callback_data: 'menu:buy_api' },
      { text: '🏠 Main Menu', callback_data: 'menu:home' },
    ]);

    const headerTitle = opts?.apiName
      ? `🆕 <b>BUY API ACCESS: ${opts.apiName}</b>`
      : '💳 <b>AUTOMATED TOKEN CHECKOUT (QR + INSTANT VERIFY)</b>';

    return {
      text: [
        headerTitle,
        '━━━━━━━━━━━━━━━━━━━━━━',
        opts?.separateKey
          ? '🔑 A <b>brand-new API Key</b> will be provisioned for this API &amp; permanently added to your Telegram list.'
          : linkedList.length > 0
            ? `👤 Linked Account: <b>${linkedList[0].username}</b> (${linkedList.length} key${linkedList.length > 1 ? 's' : ''})`
            : '🔑 Auto-provisions a permanent API Key upon payment.',
        `🧮 <b>Formula:</b> ₹${formula.inrPerToken} = 1 API Token${formula.bonusPercent > 0 ? ` (+${formula.bonusPercent}% bonus)` : ''}`,
        `💵 Minimum Payment: <b>₹${formula.minPaymentInr}</b> (Type any amount directly in chat!)`,
        '',
        ...calcLines,
        '',
        '👇 Tap an amount or just type any ₹ amount (e.g. <code>1</code>, <code>10</code>, <code>250</code>):',
      ].join('\n'),
      markup: { inline_keyboard: inlineKeyboard },
    };
  }

  private static async buildBuyApiSelectorMenu(): Promise<{ text: string; markup: Record<string, any> }> {
    const apis = await ApiCatalog.find({ status: 'active' }).sort({ name: 1 }).limit(12).lean();
    const rows: any[][] = [];
    for (let i = 0; i < apis.length; i += 2) {
      const row = [
        {
          text: `🔌 ${apis[i].name.slice(0, 20)}`,
          callback_data: `pick_new_api:${apis[i]._id.toString()}`,
        },
      ];
      if (apis[i + 1]) {
        row.push({
          text: `🔌 ${apis[i + 1].name.slice(0, 20)}`,
          callback_data: `pick_new_api:${apis[i + 1]._id.toString()}`,
        });
      }
      rows.push(row);
    }
    rows.push([{ text: '⭐ All Active APIs (Separate Key)', callback_data: 'pick_new_api:all' }]);
    rows.push([{ text: '🏠 Main Menu', callback_data: 'menu:home' }]);

    return {
      text: [
        '🆕 <b>BUY ANOTHER API WITH SEPARATE KEY</b>',
        '━━━━━━━━━━━━━━━━━━━━━━',
        'Select any API below to unlock it with a dedicated API key and permanently add it to your Telegram API list:',
      ].join('\n'),
      markup: { inline_keyboard: rows },
    };
  }

  private static async createTopupOrderForChat(
    chatId: string,
    tgUsernameRaw: string | undefined,
    amt: number,
    overrideCtx?: PendingCheckoutContext
  ): Promise<{ text: string; markup?: Record<string, any> }> {
    const ctx = overrideCtx || (await this.getCheckoutContext(chatId));
    const linkedList = await this.getLinkedCustomers(chatId);
    const selectedCust = ctx.customerId
      ? linkedList.find((c) => c._id.toString() === ctx.customerId) || linkedList[0]
      : linkedList[0];
    const tgUsername = (tgUsernameRaw || `tg_${chatId}`).replace(/[^a-zA-Z0-9_-]/g, '');

    let apiDoc: any = null;
    if (ctx.apiId && mongoose.Types.ObjectId.isValid(ctx.apiId)) {
      apiDoc = await ApiCatalog.findById(ctx.apiId).lean();
    }

    const useSeparateKey = Boolean(ctx.separateKey) || !selectedCust;
    const purpose: 'wallet_topup' | 'new_key_provision' = useSeparateKey ? 'new_key_provision' : 'wallet_topup';
    const costPerHit = apiDoc && Number(apiDoc.pricePerCall) > 0 ? Number(apiDoc.pricePerCall) : undefined;

    const order = await BillingService.createPaymentOrder(
      {
        customerId: selectedCust?._id?.toString(),
        customerUsername: selectedCust?.username || tgUsername,
        amount: amt,
        currency: selectedCust?.currency || 'INR',
        purpose,
        metadata: {
          telegramChatId: chatId,
          telegramUser: tgUsername,
          ...(ctx.separateKey ? { separateKey: true } : {}),
          ...(apiDoc ? { apiId: apiDoc._id.toString(), apiSlug: apiDoc.slug } : {}),
          ...(costPerHit ? { costPerHit } : {}),
        },
      },
      `telegram:${selectedCust?.username || tgUsername}`
    );

    const tokenCalc = await SettingsService.calculateTokensForAmount(amt, costPerHit);
    const checkoutUrl = `https://api.karviontechnologies.in/pay/${order.orderId}`;
    const hasDirectQr = Boolean(order.upiUri || order.razorpayQrId || order.razorpayQrImageUrl);
    const singlePaymentLink = order.paymentLinkUrl || checkoutUrl;
    const qrPayload = order.upiUri || order.qrCodeData || singlePaymentLink;

    const lines = [
      hasDirectQr ? '💳 <b>SCAN QR TO PAY (AUTO-CONFIRM)</b> ⚡' : '💳 <b>ONE-LINK AUTOMATED CHECKOUT</b> ⚡',
      '━━━━━━━━━━━━━━━━━━━━━━',
      `🧾 Order ID: <code>${order.orderId}</code>`,
      apiDoc ? `🔌 API: <b>${apiDoc.name}</b>` : '',
      useSeparateKey ? '🔑 Mode: <b>Separate New API Key</b>' : `👤 Account: <b>${selectedCust?.username}</b>`,
      `💰 Amount: <b>${order.currency} ${order.amount}</b>`,
      `🪙 Tokens You Receive: <b>+${tokenCalc.tokens} API Tokens</b> (₹${tokenCalc.effectiveRateInr}/token)`,
      !hasDirectQr ? `🔗 Pay Here: ${singlePaymentLink}` : '',
      '',
      '🤖 <b>Instant Auto-Verify:</b> Complete payment — tokens &amp; key unlock automatically within seconds (zero admin approval).',
    ].filter(Boolean);

    const text = lines.join('\n');
    const inlineRows: any[][] = [];
    if (!hasDirectQr) {
      inlineRows.push([{ text: `💸 Pay ${order.currency} ${order.amount} Now`, url: singlePaymentLink }]);
    }
    inlineRows.push([
      { text: '🔄 Check Settlement', callback_data: `verify_order:${order.orderId}` },
      { text: '📊 My APIs & Keys', callback_data: 'menu:status' },
    ]);
    const markup = { inline_keyboard: inlineRows };

    // Clear one-shot checkout selection after creating order cleanly
    await this.clearCheckoutContext(chatId);

    // Send ONLY 1 QR photo (when QR is active) OR ONLY 1 link message (when link-only fallback is active)
    if (hasDirectQr) {
      const photoSent = await this.sendQrPhoto(chatId, qrPayload, text, markup);
      if (!photoSent) {
        const fallbackText = [
          ...lines,
          `🔗 Pay Here: ${singlePaymentLink}`,
        ].join('\n');
        await this.sendMessage(chatId, fallbackText, {
          inline_keyboard: [
            [{ text: `💸 Pay ${order.currency} ${order.amount} Now`, url: singlePaymentLink }],
            ...inlineRows,
          ],
        });
      }
    } else {
      await this.sendMessage(chatId, text, markup);
    }

    return { text, markup };
  }

  static async notifyOrderFulfilled(res: { order: any; provisionedKey?: string; creditsGranted?: number }) {
    const order = res.order;
    const targetChatId =
      order.metadata?.telegramChatId ||
      (order.customerId ? (await Customer.findById(order.customerId).lean())?.telegramChatId : undefined);
    if (!targetChatId) return;

    const cust = order.customerId ? await Customer.findById(order.customerId).lean() : null;
    const totalTokens = Number((cust as any)?.credits ?? res.creditsGranted ?? Math.floor(order.amount));
    const creditLine = res.creditsGranted ? `\n🪙 Tokens Credited: <b>+${res.creditsGranted} API Tokens</b>` : '';

    if (res.provisionedKey) {
      await this.sendMessage(
        targetChatId,
        [
          `🎉 <b>PAYMENT AUTO-CONFIRMED (${order.currency} ${order.amount})!</b>`,
          '━━━━━━━━━━━━━━━━━━━━━━',
          'Your API account is now <b>ACTIVE</b>! 🚀',
          `🔑 API Key: <code>${res.provisionedKey}</code>`,
          `🪙 Token Balance: <b>${totalTokens} Tokens</b>${creditLine}`,
          '',
          'Tap below to view your APIs &amp; payment history 👇',
        ].join('\n'),
        {
          inline_keyboard: [
            [
              { text: '📊 My APIs & Tokens', callback_data: 'menu:status' },
              { text: '🔌 Purchased APIs', callback_data: 'menu:myapis' },
            ],
          ],
        }
      );
    } else if (order.customerId) {
      await this.sendMessage(
        targetChatId,
        [
          '✅ <b>PAYMENT AUTO-CONFIRMED!</b> 🎉',
          '━━━━━━━━━━━━━━━━━━━━━━',
          `💰 Paid: <b>${order.currency} ${order.amount}</b>${creditLine}`,
          `👤 Account: <b>${cust?.username || 'client'}</b>`,
          `🪙 New Token Balance: <b>${totalTokens} API Tokens</b>`,
        ].join('\n'),
        {
          inline_keyboard: [
            [
              { text: '📊 View Full Account', callback_data: 'menu:status' },
              { text: '🧾 Payment History', callback_data: 'menu:payments' },
            ],
          ],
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
      `⏳ Awaiting Settlement: <b>${pendingOrders}</b>`,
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
      `💰 Auto-Captured Revenue: <b>INR ${rev}</b> (${ordCount} orders)`,
    ].join('\n');
  }

  static async processUpdate(update: any): Promise<{ handled: boolean; reply?: string }> {
    const dedupKey = update?.update_id
      ? `upd:${update.update_id}`
      : update?.callback_query?.id
        ? `cb:${update.callback_query.id}`
        : update?.message?.message_id && update?.message?.chat?.id
          ? `msg:${update.message.chat.id}:${update.message.message_id}`
          : '';
    if (dedupKey && !(await this.claimUpdateOnce(dedupKey))) {
      return { handled: false };
    }

    const cfg = await SettingsService.getTelegramConfig();

    if (update?.callback_query) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id || cb.from?.id || '');
      const isAdmin = Boolean(cfg.adminChatId && chatId === String(cfg.adminChatId));
      const data = String(cb.data || '');

      if (data === 'menu:home') {
        const home = this.buildHomeMenu(isAdmin);
        await this.answerCallback(cb.id, 'Main Menu');
        await this.sendMessage(chatId, home.text, home.markup);
        return { handled: true, reply: home.text };
      }
      if (data === 'menu:buy') {
        await this.answerCallback(cb.id, 'Select payment amount');
        const buy = await this.buildBuyPresetsMenu(chatId);
        await this.sendMessage(chatId, buy.text, buy.markup);
        return { handled: true, reply: buy.text };
      }
      if (data === 'menu:buy_api') {
        await this.answerCallback(cb.id, 'Choose an API');
        const menu = await this.buildBuyApiSelectorMenu();
        await this.sendMessage(chatId, menu.text, menu.markup);
        return { handled: true, reply: menu.text };
      }
      if (data.startsWith('pick_new_api:')) {
        const picked = data.slice(13);
        const apiDoc =
          picked !== 'all' && mongoose.Types.ObjectId.isValid(picked)
            ? await ApiCatalog.findById(picked).lean()
            : null;
        await this.setCheckoutContext(chatId, {
          awaitingAmount: true,
          separateKey: true,
          apiId: apiDoc?._id?.toString(),
          apiSlug: apiDoc?.slug,
        });
        await this.answerCallback(cb.id, apiDoc ? `Selected ${apiDoc.name}` : 'Selected All APIs');
        const buy = await this.buildBuyPresetsMenu(chatId, {
          apiName: apiDoc?.name || 'All Active APIs (New Key)',
          apiId: apiDoc?._id?.toString(),
          separateKey: true,
        });
        await this.sendMessage(chatId, buy.text, buy.markup);
        return { handled: true, reply: buy.text };
      }
      if (data.startsWith('select_key:')) {
        const cid = data.slice(11);
        const existingCtx = await this.getCheckoutContext(chatId);
        await this.setCheckoutContext(chatId, {
          ...existingCtx,
          customerId: cid,
          separateKey: false,
          awaitingAmount: true,
        });
        await this.answerCallback(cb.id, 'Selected key for topup');
        const buy = await this.buildBuyPresetsMenu(chatId);
        await this.sendMessage(chatId, buy.text, buy.markup);
        return { handled: true, reply: buy.text };
      }
      if (data === 'buy:custom') {
        const formula = await SettingsService.getTokenFormula();
        const existingCtx = await this.getCheckoutContext(chatId);
        await this.setCheckoutContext(chatId, { ...existingCtx, awaitingAmount: true });
        const promptText = `✏️ <b>ENTER CUSTOM AMOUNT (INR ₹)</b>\n\nReply with any number (minimum ₹${formula.minPaymentInr}), e.g. <code>1</code>, <code>10</code>, or <code>250</code>.\nRate: ₹${formula.inrPerToken} = 1 Token.`;
        await this.answerCallback(cb.id, 'Type your INR amount in chat');
        await this.sendMessage(chatId, promptText);
        return { handled: true, reply: promptText };
      }
      if (data.startsWith('buy:')) {
        const amt = Number(data.slice(4));
        const formula = await SettingsService.getTokenFormula();
        if (!isNaN(amt) && amt >= formula.minPaymentInr) {
          await this.answerCallback(cb.id, `Creating ₹${amt} QR & order...`);
          const orderView = await this.createTopupOrderForChat(chatId, cb.from?.username, amt);
          return { handled: true, reply: orderView.text };
        }
        await this.answerCallback(cb.id, `Minimum amount is ₹${formula.minPaymentInr}`);
        return { handled: false };
      }
      if (data === 'menu:status') {
        const st = await this.buildClientStatusText(chatId);
        await this.answerCallback(cb.id, 'Account overview');
        await this.sendMessage(chatId, st.text, st.markup);
        return { handled: true, reply: st.text };
      }
      if (data === 'menu:myapis') {
        const ma = await this.buildMyApisText(chatId);
        await this.answerCallback(cb.id, 'Your purchased APIs');
        await this.sendMessage(chatId, ma.text, ma.markup);
        return { handled: true, reply: ma.text };
      }
      if (data === 'menu:payments') {
        const mp = await this.buildMyPaymentsText(chatId);
        await this.answerCallback(cb.id, 'Your payment history');
        await this.sendMessage(chatId, mp.text, mp.markup);
        return { handled: true, reply: mp.text };
      }
      if (data === 'menu:apis') {
        const card = await this.buildApisRateCard();
        await this.answerCallback(cb.id, 'Live API rates');
        await this.sendMessage(chatId, card.text, card.markup);
        return { handled: true, reply: card.text };
      }
      if (data === 'menu:link') {
        const linkHelp =
          '🔑 <b>LINK YOUR API KEY</b>\n\nSend this command in chat:\n<code>/link arjun_live_YOUR_API_KEY</code>\n\nOnce linked, you can view all your purchased APIs, payments made, live token balance, and buy tokens via automated QR!';
        await this.answerCallback(cb.id, 'Send /link <apiKey>');
        await this.sendMessage(chatId, linkHelp);
        return { handled: true, reply: linkHelp };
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
        await this.answerCallback(cb.id, v.verified ? 'Auto-confirmed!' : 'Checking settlement...');
        const msgText = v.verified
          ? `✅ <b>PAYMENT AUTO-CONFIRMED!</b>\n🧾 Order: <code>${orderId}</code>\n💰 Paid: <b>${v.order.currency} ${v.order.amount}</b>\n🪙 Tokens Credited: <b>+${v.creditsGranted ?? Math.floor(v.order.amount)}</b>`
          : `⏳ <b>Order <code>${orderId}</code></b>: ${v.message}`;
        await this.sendMessage(chatId, msgText, {
          inline_keyboard: [
            [{ text: '🌐 Open Web QR & Status', url: `https://api.karviontechnologies.in/pay/${orderId}` }],
            [{ text: '📊 My APIs & Tokens', callback_data: 'menu:status' }],
          ],
        });
        return { handled: true, reply: msgText };
      }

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
      // Accept numeric INR amounts (e.g. "1", "10", "₹50") when awaiting custom input OR typed directly as a standalone number
      const currentCtx = await this.getCheckoutContext(chatId);
      const numericMatch = !text.startsWith('/') ? text.match(/^(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)$/i) : null;
      if (!text.startsWith('/') && (currentCtx.awaitingAmount || numericMatch)) {
        const amt = Number(numericMatch ? numericMatch[1] : text.replace(/[^0-9.]/g, ''));
        const formula = await SettingsService.getTokenFormula();
        if (!isNaN(amt) && amt >= formula.minPaymentInr && amt <= 500000) {
          const orderView = await this.createTopupOrderForChat(chatId, msg.from?.username, amt, currentCtx);
          return { handled: true, reply: orderView.text };
        }
        reply = `Enter a valid amount between ₹${formula.minPaymentInr} and ₹500000, e.g. <code>10</code>.`;
      } else if (cmd === '/start' || cmd === '/help' || cmd === '/menu') {
        const payloadArg = (parts[1] || '').toLowerCase();
        if (payloadArg === 'topup') {
          const buy = await this.buildBuyPresetsMenu(chatId);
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
            // Also permanently sync any sibling keys sharing the same non-placeholder email
            const emailStr = String(cust.email || '').trim().toLowerCase();
            if (emailStr && !emailStr.endsWith('@client.internal') && !emailStr.endsWith('@karviontechnologies.in')) {
              await Customer.updateMany(
                { email: emailStr, status: { $ne: 'deleted' } },
                { $set: { telegramChatId: chatId } }
              );
            }
            const statusView = await this.buildClientStatusText(chatId);
            reply = `✅ <b>Permanently Linked <code>${cust.username}</code>!</b>\nAll your linked APIs &amp; keys stay synced in your Telegram bot.\n\n${statusView.text}`;
            replyMarkup = statusView.markup;
          }
        }
      } else if (cmd === '/unlink') {
        const target = parts[1]?.toLowerCase();
        if (!target) {
          reply = 'Usage: <code>/unlink username</code>';
        } else {
          const cust = await Customer.findOne({ username: target, telegramChatId: chatId, status: { $ne: 'deleted' } });
          if (!cust) {
            reply = `❌ Linked account <code>${target}</code> not found on this chat.`;
          } else {
            cust.telegramChatId = undefined;
            await cust.save();
            reply = `🔓 Unlinked <b>${cust.username}</b> from this Telegram chat.`;
          }
        }
      } else if (cmd === '/status' || cmd === '/usage') {
        const st = await this.buildClientStatusText(chatId);
        reply = st.text;
        replyMarkup = st.markup;
      } else if (cmd === '/myapis') {
        const ma = await this.buildMyApisText(chatId);
        reply = ma.text;
        replyMarkup = ma.markup;
      } else if (cmd === '/mypayments') {
        const mp = await this.buildMyPaymentsText(chatId);
        reply = mp.text;
        replyMarkup = mp.markup;
      } else if (cmd === '/topup' || cmd === '/buy') {
        const amt = Number(parts[1]);
        const formula = await SettingsService.getTokenFormula();
        if (!parts[1]) {
          const buy = await this.buildBuyPresetsMenu(chatId);
          reply = buy.text;
          replyMarkup = buy.markup;
        } else if (isNaN(amt) || amt < formula.minPaymentInr) {
          reply = `💳 Usage: <code>/topup 10</code> (minimum ₹${formula.minPaymentInr})`;
        } else {
          const orderView = await this.createTopupOrderForChat(chatId, msg.from?.username, amt);
          return { handled: true, reply: orderView.text };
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
              `Tokens: <b>${(cust as any).credits ?? Math.floor(cust.walletBalance ?? 0)}</b> | Wallet: <b>${cust.currency || 'INR'} ${cust.walletBalance ?? 0}</b>`,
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
          const hitsNote = res.creditsGranted ? `\n🪙 Tokens Added: <b>+${res.creditsGranted} tokens</b>` : '';
          reply = `💰 Credited <b>${cust.currency || 'INR'} ${amount}</b> to <b>${cust.username}</b>.${hitsNote}\nNew balance: <b>${res.credits ?? res.customer.walletBalance} tokens</b>`;
        }
      } else if (cmd === '/deduct' || cmd === '/deletecredits') {
        const uname = parts[1]?.toLowerCase();
        const amount = Number(parts[2] ?? 0);
        const cust = uname ? await Customer.findOne({ username: uname, status: { $ne: 'deleted' } }) : null;
        if (!cust) {
          reply = 'Usage: <code>/deduct username 50</code> or <code>/deletecredits username</code>';
        } else if (cmd === '/deletecredits' && !parts[2]) {
          await BillingService.adjustWallet({
            customerId: cust._id.toString(),
            amount: 0,
            type: 'debit',
            clearAllCredits: true,
            description: 'All credits deleted via Telegram Admin Bot',
            createdBy: 'telegram_admin',
          });
          reply = `🗑️ Deleted all credits for <b>${cust.username}</b> (New balance: <b>0 tokens</b>).`;
        } else if (isNaN(amount) || amount <= 0) {
          reply = 'Usage: <code>/deduct username 50</code>';
        } else {
          const res = await BillingService.adjustWallet({
            customerId: cust._id.toString(),
            amount,
            type: 'debit',
            description: 'Deducted via Telegram Admin Bot',
            createdBy: 'telegram_admin',
          });
          reply = `➖ Deducted <b>${cust.currency || 'INR'} ${amount}</b> from <b>${cust.username}</b>.\nNew balance: <b>${res.credits ?? 0} tokens</b>`;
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
    // Clear any stale webhook so webhook + getUpdates never conflict/duplicate
    request(`https://api.telegram.org/bot${cfg.botToken}/deleteWebhook?drop_pending_updates=false`, { method: 'POST' }).catch(() => {});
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
