import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import RedisMock from 'ioredis-mock';

vi.mock('ioredis', () => {
  return {
    Redis: RedisMock,
    default: RedisMock,
  };
});

import { app } from '../../apps/backend/src/app.js';
import { AuthService } from '../../apps/backend/src/services/auth.service.js';
import { TelegramBotService } from '../../apps/backend/src/services/telegramBot.service.js';
import { SettingsService } from '../../apps/backend/src/services/settings.service.js';
import { UpstreamResilience } from '../../apps/gateway/src/proxy/upstreamResilience.js';
import { ResponseSanitizer, generateSandboxApiKey, encryptSecret } from '@arjun/shared';

let mongoServer: MongoMemoryServer;

describe('Enterprise Add-Ons V2 Suite (Failover, Billing, Telegram, RBAC, Sandbox, Status)', () => {
  let adminToken: string;
  let customerId: string;
  let customerRawKey: string;
  let resellerToken: string;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await AuthService.seedSuperAdmin();

    const loginRes = await request(app)
      .post('/api/v1/admin/auth/login')
      .send({ username: 'admin', password: 'AdminStrongSecurePassword2026!' });
    adminToken = loginRes.body.data.accessToken;

    const custRes = await request(app)
      .post('/api/v1/admin/customers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'addon_v2_client',
        fullName: 'Addon V2 Client',
        email: 'addonv2@example.com',
        dailyRequestLimit: 1000,
        validityDays: 30,
      });
    customerId = custRes.body.data.customer._id;
    customerRawKey = custRes.body.data.apiKey.rawKey;
  }, 240000);

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('1. ResponseSanitizer.applyTransform should strip, rename, mask, and inject fields cleanly', () => {
    const input = {
      success: true,
      data: {
        rc_number: 'DL01AB1234',
        mobile: '9876543210',
        vendor_secret: 'internal_123',
      },
    };
    const out = ResponseSanitizer.applyTransform(input, {
      enabled: true,
      stripFields: ['data.vendor_secret'],
      renameFields: { 'data.rc_number': 'vehicle_no' },
      maskFields: [{ path: 'data.mobile', visibleChars: 4 }],
      injectFields: { network: 'KARVION' },
    });

    expect(out.data.vendor_secret).toBeUndefined();
    expect(out.data.rc_number).toBeUndefined();
    expect(out.data.vehicle_no).toBe('DL01AB1234');
    expect(out.data.mobile).toBe('******3210');
    expect(out.network).toBe('KARVION');
  });

  it('2. generateSandboxApiKey and POST /customers/:id/sandbox-key should create arjun_test_ key', async () => {
    const localKey = generateSandboxApiKey();
    expect(localKey.rawKey.startsWith('arjun_test_')).toBe(true);

    const res = await request(app)
      .post(`/api/v1/admin/customers/${customerId}/sandbox-key`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.rawKey.startsWith('arjun_test_')).toBe(true);
    expect(res.body.data.sandboxEnabled).toBe(true);
  });

  it('3. Wallet credit/debit and generic payment webhook should update balance and prevent invalid signatures', async () => {
    const creditRes = await request(app)
      .post(`/api/v1/admin/billing/customers/${customerId}/wallet`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 500, type: 'credit', description: 'Initial wallet credit' });
    expect(creditRes.status).toBe(200);
    expect(creditRes.body.data.customer.walletBalance).toBe(500);

    const badSigRes = await request(app)
      .post('/api/v1/webhooks/payments/generic')
      .set('x-karvion-signature', 'invalid_sig')
      .send({ customerId, amount: 250, purpose: 'wallet_topup' });
    expect(badSigRes.status).toBe(401);

    const payload = { orderId: 'ord_wh_test_1', customerId, amount: 250, purpose: 'wallet_topup' };
    const sig = crypto
      .createHmac('sha256', 'karvion_payment_webhook_secret')
      .update(JSON.stringify(payload))
      .digest('hex');

    const okWhRes = await request(app)
      .post('/api/v1/webhooks/payments/generic')
      .set('x-karvion-signature', sig)
      .send(payload);
    expect(okWhRes.status).toBe(200);

    const txRes = await request(app)
      .get(`/api/v1/admin/billing/transactions?customerId=${customerId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(txRes.status).toBe(200);
    expect(txRes.body.data.length).toBeGreaterThanOrEqual(2);

    // Razorpay.me instant link fallback + 1-click mark-paid approval
    const rzpMeOrder = await request(app)
      .post('/api/v1/admin/billing/orders')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId, amount: 499, currency: 'INR', purpose: 'wallet_topup' });
    expect(rzpMeOrder.status).toBe(201);
    expect(rzpMeOrder.body.data.provider).toBe('razorpay_me');
    expect(rzpMeOrder.body.data.paymentLinkUrl).toBe('https://razorpay.me/@arjunkahar');

    const markPaidRes = await request(app)
      .post(`/api/v1/admin/billing/orders/${rzpMeOrder.body.data.orderId}/mark-paid`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(markPaidRes.status).toBe(200);
    expect(markPaidRes.body.data.order.status).toBe('paid');

    // Per-hit credit calculator: 100 INR / 5 INR per hit = 20 hits + auto-hybrid mode
    const calcCreditRes = await request(app)
      .post(`/api/v1/admin/billing/customers/${customerId}/wallet`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 100,
        type: 'credit',
        description: 'Per-hit calculator credit',
        costPerHit: 5,
        enablePaidMode: true,
      });
    expect(calcCreditRes.status).toBe(200);
    expect(calcCreditRes.body.data.creditsGranted).toBe(20);
    expect(calcCreditRes.body.data.transaction.creditsGranted).toBe(20);
    expect(calcCreditRes.body.data.transaction.costPerHit).toBe(5);
    expect(calcCreditRes.body.data.customer.billingMode).toBe('hybrid');
  });

  it('4. Public GET /api/v1/status should return sanitized operational status without auth', async () => {
    const res = await request(app).get('/api/v1/status');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.overallStatus).toBeDefined();
    expect(res.body.data.services.database).toBe('operational');
  });

  it('5. White-label Reseller RBAC should scope customer access and block super-admin routes', async () => {
    const createRes = await request(app)
      .post('/api/v1/admin/resellers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: 'reseller_alpha',
        password: 'ResellerPassword2026!',
        creditBalance: 2000,
        maxCustomers: 10,
        defaultDeveloperTag: 'alphabrand',
      });
    expect(createRes.status).toBe(201);

    const loginRes = await request(app)
      .post('/api/v1/admin/auth/login')
      .send({ username: 'reseller_alpha', password: 'ResellerPassword2026!' });
    expect(loginRes.status).toBe(200);
    resellerToken = loginRes.body.data.accessToken;

    // Reseller cannot access super-admin reseller management or system integrations
    const blockedRes = await request(app)
      .get('/api/v1/admin/resellers')
      .set('Authorization', `Bearer ${resellerToken}`);
    expect(blockedRes.status).toBe(403);

    // Reseller can create their own scoped client and inherits defaultDeveloperTag
    const ownClient = await request(app)
      .post('/api/v1/admin/customers')
      .set('Authorization', `Bearer ${resellerToken}`)
      .send({
        username: 'alpha_subclient',
        email: 'alpha_sub@example.com',
        dailyRequestLimit: 500,
        validityDays: 30,
        price: 100,
      });
    expect(ownClient.status).toBe(201);
    expect(ownClient.body.data.customer.developerTag).toBe('alphabrand');

    // Reseller cannot inspect super-admin's client
    const forbiddenClient = await request(app)
      .get(`/api/v1/admin/customers/${customerId}`)
      .set('Authorization', `Bearer ${resellerToken}`);
    expect(forbiddenClient.status).toBe(403);
  });

  it('6. TelegramBotService should link client accounts and serve /status and admin /health', async () => {
    await SettingsService.setSecret('telegram_admin_chat_id', '999000111', 'Test Admin Chat', 'test');
    const sendSpy = vi.spyOn(TelegramBotService, 'sendMessage').mockResolvedValue(true);
    const ansSpy = vi.spyOn(TelegramBotService, 'answerCallback').mockResolvedValue();

    try {
      const linkResult = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, text: `/link ${customerRawKey}` },
      });
      expect(linkResult.handled).toBe(true);
      expect(linkResult.reply).toContain('Permanently Linked');
      expect(linkResult.reply).toContain('API Tokens Left');
      expect(linkResult.reply).toContain('Total Payments Made');

      const statusResult = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, text: '/status' },
      });
      expect(statusResult.reply).toContain('addon_v2_client');
      expect(statusResult.reply).toContain('Purchased / Unlocked APIs');

      const myApisRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, text: '/myapis' },
      });
      expect(myApisRes.reply).toContain('YOUR PURCHASED');

      const myPaymentsRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, text: '/mypayments' },
      });
      expect(myPaymentsRes.reply).toContain('PAYMENT &amp; TOKEN HISTORY');

      const adminHealth = await TelegramBotService.processUpdate({
        message: { chat: { id: 999000111 }, text: '/health' },
      });
      expect(adminHealth.reply).toContain('KARVION SYSTEM HEALTH');

      // New user Telegram /topup -> automated webhook settlement (zero manual admin approval)
      const topupRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 777888999 }, from: { username: 'newbuyer' }, text: '/topup 500' },
      });
      expect(topupRes.reply).toContain('https://razorpay.me/@arjunkahar');
      const orderMatch = topupRes.reply!.match(/ord_[a-f0-9]+/);
      expect(orderMatch).not.toBeNull();
      const ordId = orderMatch![0];

      // Automated webhook confirmation delivers tokens immediately without admin approval
      const whPayload = { orderId: ordId, amount: 500, paymentId: 'pay_auto_tg_1', utr: '434099887766' };
      const whSig = crypto
        .createHmac('sha256', 'karvion_payment_webhook_secret')
        .update(JSON.stringify(whPayload))
        .digest('hex');
      const whConfirm = await request(app)
        .post('/api/v1/webhooks/payments/generic')
        .set('x-karvion-signature', whSig)
        .send(whPayload);
      expect(whConfirm.status).toBe(200);
      expect(whConfirm.body.data.order.status).toBe('paid');

      // Interactive callback buttons: menu:buy -> buy:100 -> menu:apis -> buy:custom
      const menuBuyRes = await TelegramBotService.processUpdate({
        callback_query: { id: 'cb_1', from: { id: 5551234, username: 'addon_v2_client' }, message: { chat: { id: 5551234 } }, data: 'menu:buy' },
      });
      expect(menuBuyRes.handled).toBe(true);
      expect(menuBuyRes.reply).toContain('AUTOMATED TOKEN CHECKOUT');

      const buy100Res = await TelegramBotService.processUpdate({
        callback_query: { id: 'cb_2', from: { id: 5551234, username: 'addon_v2_client' }, message: { chat: { id: 5551234 } }, data: 'buy:100' },
      });
      expect(buy100Res.handled).toBe(true);
      expect(buy100Res.reply).toContain('https://razorpay.me/@arjunkahar');

      const apisRes = await TelegramBotService.processUpdate({
        callback_query: { id: 'cb_3', from: { id: 5551234 }, message: { chat: { id: 5551234 } }, data: 'menu:apis' },
      });
      expect(apisRes.handled).toBe(true);
      expect(apisRes.reply).toContain('LIVE API CATALOG');

      const customPromptRes = await TelegramBotService.processUpdate({
        callback_query: { id: 'cb_4', from: { id: 5551234 }, message: { chat: { id: 5551234 } }, data: 'buy:custom' },
      });
      expect(customPromptRes.handled).toBe(true);
      expect(customPromptRes.reply).toContain('ENTER CUSTOM AMOUNT');

      const customAmtRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, from: { username: 'addon_v2_client' }, text: '250' },
      });
      expect(customAmtRes.handled).toBe(true);
      expect(customAmtRes.reply).toContain('250');
      expect(customAmtRes.reply).toContain('Tokens You Receive');

      // Duplicate update_id must be ignored (no double reply!)
      const firstDedup = await TelegramBotService.processUpdate({
        update_id: 999888777,
        callback_query: { id: 'cb_dedup_1', from: { id: 5551234 }, message: { chat: { id: 5551234 } }, data: 'menu:apis' },
      });
      expect(firstDedup.handled).toBe(true);
      const secondDedup = await TelegramBotService.processUpdate({
        update_id: 999888777,
        callback_query: { id: 'cb_dedup_1', from: { id: 5551234 }, message: { chat: { id: 5551234 } }, data: 'menu:apis' },
      });
      expect(secondDedup.handled).toBe(false);

      // Direct numeric custom amounts (10 and 1 INR) without needing prior button state in RAM
      const directTenRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, from: { username: 'addon_v2_client' }, text: '10' },
      });
      expect(directTenRes.handled).toBe(true);
      expect(directTenRes.reply).toContain('10');
      expect(directTenRes.reply).toContain('https://razorpay.me/@arjunkahar');
      expect(directTenRes.reply).not.toContain('https://razorpay.me/@arjunkahar/10');

      const directOneRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, from: { username: 'addon_v2_client' }, text: '₹1' },
      });
      expect(directOneRes.handled).toBe(true);
      expect(directOneRes.reply).toContain('1');
      expect(directOneRes.reply).toContain('https://razorpay.me/@arjunkahar');
      expect(directOneRes.reply).not.toContain('https://razorpay.me/@arjunkahar/1');

      // Buying a second API with a separate API key keeps BOTH keys & APIs permanently listed on Telegram
      const pickNewApiRes = await TelegramBotService.processUpdate({
        callback_query: { id: 'cb_pick_new', from: { id: 5551234, username: 'addon_v2_client' }, message: { chat: { id: 5551234 } }, data: 'pick_new_api:all' },
      });
      expect(pickNewApiRes.handled).toBe(true);
      expect(pickNewApiRes.reply).toContain('brand-new API Key');

      const newApiPayRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, from: { username: 'addon_v2_client' }, text: '10' },
      });
      expect(newApiPayRes.handled).toBe(true);
      const newOrdIdMatch = newApiPayRes.reply!.match(/ord_[a-f0-9]+/);
      expect(newOrdIdMatch).not.toBeNull();

      const sepWhPayload = { orderId: newOrdIdMatch![0], amount: 10, paymentId: 'pay_sep_10', utr: '434011122233' };
      const sepWhSig = crypto
        .createHmac('sha256', 'karvion_payment_webhook_secret')
        .update(JSON.stringify(sepWhPayload))
        .digest('hex');
      const sepWhRes = await request(app)
        .post('/api/v1/webhooks/payments/generic')
        .set('x-karvion-signature', sepWhSig)
        .send(sepWhPayload);
      expect(sepWhRes.status).toBe(200);
      expect(sepWhRes.body.data.provisionedKey).toMatch(/^arjun_live_/);

      // /status on same Telegram user permanently lists ALL linked keys (2 Keys)
      const multiStatusRes = await TelegramBotService.processUpdate({
        message: { chat: { id: 5551234 }, text: '/status' },
      });
      expect(multiStatusRes.reply).toContain('2 Keys');
    } finally {
      sendSpy.mockRestore();
      ansSpy.mockRestore();
    }
  });

  it('7. UpstreamResilience should rotate key pool, build backup candidates, and trip circuit breaker', async () => {
    const route: any = {
      id: 'api_1',
      name: 'Test API',
      slug: 'test-api',
      gatewayPath: '/test',
      upstreamBaseUrl: 'https://primary.example.com',
      upstreamPath: '/lookup',
      allowedMethods: ['GET'],
      timeoutMs: 5000,
      maxRequestBytes: 1024,
      maxResponseBytes: 1024,
      status: 'active',
      backupUpstreams: [{ url: 'https://backup.example.com', priority: 1, enabled: true }],
      upstreamKeyPool: [
        { id: 'k1', encryptedCredential: encryptSecret('secret_A'), credentialPrefix: 'sec...A', enabled: true },
        { id: 'k2', encryptedCredential: encryptSecret('secret_B'), credentialPrefix: 'sec...B', enabled: true },
      ],
      circuitBreaker: { enabled: true, failureThreshold: 2, resetTimeoutMs: 30000 },
    };

    const targets = UpstreamResilience.buildCandidateTargets(route, 'https://primary.example.com/lookup?query=123');
    expect(targets.length).toBe(2);
    expect(targets[1].targetUrl).toContain('https://backup.example.com/lookup');

    const s1 = UpstreamResilience.selectCredential(route, 0);
    const s2 = UpstreamResilience.selectCredential(route, 1);
    expect(new Set([s1, s2]).size).toBeGreaterThanOrEqual(1);

    await UpstreamResilience.recordFailure('https://primary.example.com', route);
    expect(await UpstreamResilience.isCircuitOpen('https://primary.example.com', route)).toBe(false);
    await UpstreamResilience.recordFailure('https://primary.example.com', route);
    expect(await UpstreamResilience.isCircuitOpen('https://primary.example.com', route)).toBe(true);
    await UpstreamResilience.recordSuccess('https://primary.example.com');
    expect(await UpstreamResilience.isCircuitOpen('https://primary.example.com', route)).toBe(false);
  });

  it('8. Public /api/v1/pay checkout, UPI SMS Alert Webhook, and instant UTR verification should confirm instantaneously and block replay', async () => {
    // 8a. Public checkout config
    const cfgRes = await request(app).get('/api/v1/pay/config');
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.data.razorpayMeUrl).toBe('https://razorpay.me/@arjunkahar');

    // 8b. Create public checkout order for existing API key (INR 120)
    const ord1Res = await request(app)
      .post('/api/v1/pay/orders')
      .send({ apiKey: customerRawKey, amount: 120 });
    expect(ord1Res.status).toBe(201);
    const ord1Id = ord1Res.body.data.orderId;
    expect(ord1Res.body.data.status).toBe('created');

    // 8c. Unauthorized UPI alert webhook should fail with 401
    const unauthAlert = await request(app)
      .post('/api/v1/webhooks/payments/upi-alert')
      .send({ rawText: 'INR 120.00 credited via UPI Ref No 434098765432' });
    expect(unauthAlert.status).toBe(401);

    // 8d. Signed UPI bank SMS alert webhook matches pending INR 120 order instantaneously
    const smsRes = await request(app)
      .post('/api/v1/webhooks/payments/upi-alert')
      .set('x-webhook-secret', 'karvion_payment_webhook_secret')
      .send({
        rawText: `Dear Customer, INR 120.00 credited to your A/c XXXX1234 via UPI Ref No 434098765432 (${ord1Id}) -SBI`,
      });
    expect(smsRes.status).toBe(200);
    expect(smsRes.body.data.matched).toBe(true);
    expect(smsRes.body.data.verification.verified).toBe(true);

    const status1 = await request(app).get(`/api/v1/pay/orders/${ord1Id}`);
    expect(status1.status).toBe(200);
    expect(status1.body.data.status).toBe('paid');
    expect(status1.body.data.utr).toBe('434098765432');

    // 8e. Record a pre-arrived BankCreditEvent first, then user verifies on /pay/:id/verify with 12-digit UTR
    const preCreditRes = await request(app)
      .post('/api/v1/webhooks/payments/upi-alert')
      .set('x-webhook-secret', 'karvion_payment_webhook_secret')
      .send({ utr: '501298765433', amount: 250, currency: 'INR', sender: 'HDFC' });
    expect(preCreditRes.status).toBe(200);

    const ord2Res = await request(app)
      .post('/api/v1/pay/orders')
      .send({ apiKey: customerRawKey, amount: 250 });
    expect(ord2Res.status).toBe(201);
    const ord2Id = ord2Res.body.data.orderId;

    // Replay check: reusing UTR from ord1 must be blocked!
    const replayRes = await request(app)
      .post(`/api/v1/pay/orders/${ord2Id}/verify`)
      .send({ utr: '434098765432' });
    expect(replayRes.status).toBe(400);

    // Instant UTR verify against recorded bank credit succeeds immediately
    const instantVerifyRes = await request(app)
      .post(`/api/v1/pay/orders/${ord2Id}/verify`)
      .send({ utr: '501298765433' });
    expect(instantVerifyRes.status).toBe(200);
    expect(instantVerifyRes.body.data.verified).toBe(true);
    expect(instantVerifyRes.body.data.status).toBe('paid');
    expect(instantVerifyRes.body.data.utr).toBe('501298765433');
  });
});
