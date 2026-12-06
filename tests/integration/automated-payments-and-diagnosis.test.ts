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
import { SettingsService } from '../../apps/backend/src/services/settings.service.js';
import { PaymentVerificationService } from '../../apps/backend/src/services/paymentVerification.service.js';
import { extractEmailReadableText } from '../../apps/backend/src/services/imapAlertReader.service.js';
import { PaymentOrder, Customer } from '../../apps/backend/src/database/models/index.js';
import { UniversalRequestAnalyzer } from '@arjun/shared';
import { ValidateApiInputSchema, PublishImportedApiSchema } from '@arjun/schemas';

let mongoServer: MongoMemoryServer;
let adminToken: string;

describe('Automated Payment Confirmation, Unified Credits & API Diagnosis Suite', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await AuthService.seedSuperAdmin();

    const loginRes = await request(app)
      .post('/api/v1/admin/auth/login')
      .send({ username: 'admin', password: 'AdminStrongSecurePassword2026!' });
    adminToken = loginRes.body.data.accessToken;
  }, 240000);

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('1. should parse OpenAPI integer/cookie, Postman body/headers/auth, and cURL -G/-F/{id} without enum errors', () => {
    // OpenAPI with integer + cookie + formData
    const openApi = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Enum Test API', version: '1.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/items/{id}': {
          get: {
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
              { name: 'session', in: 'cookie', required: false, schema: { type: 'string' } },
            ],
          },
        },
      },
    });
    const oaAnalyzed = UniversalRequestAnalyzer.analyze(openApi, 'openapi');
    expect(oaAnalyzed.parameterDefinitions.find((p) => p.name === 'id')?.type).toBe('number');
    expect(oaAnalyzed.parameterDefinitions.find((p) => p.name === 'session')?.in).toBe('header');

    // Validate against Zod schemas (must NOT throw enum errors even with raw OpenAPI types)
    expect(() =>
      ValidateApiInputSchema.parse({
        name: oaAnalyzed.name,
        upstreamBaseUrl: oaAnalyzed.upstreamBaseUrl,
        upstreamPath: oaAnalyzed.upstreamPath,
        method: 'get',
        requestBodyType: 'raw',
        parameterMappings: [
          { clientName: 'id', clientIn: 'path', providerName: 'id', providerIn: 'path' },
        ],
      })
    ).not.toThrow();

    expect(() =>
      PublishImportedApiSchema.parse({
        name: oaAnalyzed.name,
        slug: oaAnalyzed.slug,
        gatewayPath: oaAnalyzed.gatewayPath,
        upstreamBaseUrl: oaAnalyzed.upstreamBaseUrl,
        upstreamPath: oaAnalyzed.upstreamPath,
        allowedMethods: ['get'],
        requestBodyType: 'raw',
        parameterDefinitions: [
          { name: 'count', in: 'query', type: 'integer', required: false },
          { name: 'avatar', in: 'formData', type: 'file', required: false },
        ],
        parameterMappings: oaAnalyzed.parameterMappings,
      })
    ).not.toThrow();

    // Postman with headers + bearer auth + JSON body
    const postman = JSON.stringify({
      info: { name: 'Postman Full', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [
        {
          name: 'Create Order',
          request: {
            method: 'POST',
            url: 'https://api.shop.example.com/v1/orders?env=prod',
            header: [{ key: 'X-Tenant', value: 'acme' }],
            auth: { type: 'bearer', bearer: [{ key: 'token', value: 'pm_secret_tok' }] },
            body: { mode: 'raw', raw: '{"sku":"A1","qty":3}' },
          },
        },
      ],
    });
    const pmAnalyzed = UniversalRequestAnalyzer.analyze(postman, 'postman');
    expect(pmAnalyzed.method).toBe('POST');
    expect(pmAnalyzed.requestBodyType).toBe('json');
    expect(pmAnalyzed.authConfig.type).toBe('bearer_token');
    expect(pmAnalyzed.sampleHeaders?.['x-tenant']).toBe('acme');
    expect(pmAnalyzed.parameterDefinitions.some((p) => p.name === 'sku')).toBe(true);

    // cURL with -G, --max-time, and {id}
    const curl = 'curl -G --max-time 10 "https://api.example.com/users/{userId}" -d "active=true"';
    const curlAnalyzed = UniversalRequestAnalyzer.analyze(curl, 'curl');
    expect(curlAnalyzed.method).toBe('GET');
    expect(curlAnalyzed.upstreamBaseUrl).toBe('https://api.example.com');
    expect(curlAnalyzed.parameterDefinitions.some((p) => p.name === 'userId' && p.in === 'path')).toBe(true);
    expect(curlAnalyzed.parameterDefinitions.some((p) => p.name === 'active' && p.in === 'query')).toBe(true);
  });

  it('2. should block API publishing when requireLiveTest=true and live test did not PASS', async () => {
    const res = await request(app)
      .post('/api/v1/admin/apis/import/publish')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Unverified API',
        slug: 'unverified-api',
        gatewayPath: '/unverified-api',
        upstreamBaseUrl: 'https://api.example.com',
        upstreamPath: '/test',
        allowedMethods: ['GET'],
        requireLiveTest: true,
        validationReport: { status: 'FAIL' },
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('3. should block SSRF private/loopback APIs in POST /admin/apis/diagnose', async () => {
    const res = await request(app)
      .post('/api/v1/admin/apis/diagnose')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ rawInput: 'http://127.0.0.1:8080/internal-admin' });

    expect(res.status).toBe(200);
    expect(res.body.data.report.status).toBe('BLOCKED');
  });

  it('4. should automatically confirm Razorpay checkout signature and Cashfree webhook and credit unified tokens', async () => {
    await SettingsService.setSecret('razorpay_key_id', 'rzp_test_123456', 'Test Key ID', 'test');
    await SettingsService.setSecret('razorpay_key_secret', 'rzp_secret_test_abc', 'Test Secret', 'test');
    await SettingsService.setSecret('cashfree_app_id', 'cf_app_test', 'Cashfree App', 'test');
    await SettingsService.setSecret('cashfree_secret_key', 'cf_secret_test_xyz', 'Cashfree Secret', 'test');

    // 4a. Razorpay Checkout HMAC signature auto-confirmation (no manual admin approval)
    const ord1 = await PaymentOrder.create({
      orderId: 'ord_auto_rzp_01',
      provider: 'razorpay',
      customerUsername: 'auto_buyer_1',
      amount: 250,
      currency: 'INR',
      purpose: 'new_key_provision',
      extendDays: 30,
      razorpayOrderId: 'order_RzpTest999',
      status: 'created',
      createdBy: 'public_checkout',
    });

    const sig1 = crypto
      .createHmac('sha256', 'rzp_secret_test_abc')
      .update(`${ord1.razorpayOrderId}|pay_RzpAuto123`)
      .digest('hex');

    const verifyRes = await request(app)
      .post(`/api/v1/pay/orders/${ord1.orderId}/verify`)
      .send({
        razorpay_order_id: ord1.razorpayOrderId,
        razorpay_payment_id: 'pay_RzpAuto123',
        razorpay_signature: sig1,
      });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.verified).toBe(true);
    expect(verifyRes.body.data.status).toBe('paid');
    expect(verifyRes.body.data.creditsGranted).toBe(250);
    expect(verifyRes.body.data.provisionedKey).toMatch(/^arjun_live_/);

    const cust1 = await Customer.findOne({ username: 'auto_buyer_1' }).lean();
    expect(cust1?.walletBalance).toBe(250);
    expect((cust1 as any)?.credits).toBe(250);
    expect(cust1?.billingMode).toBe('wallet');

    // 4b. Cashfree signed webhook auto-confirmation
    await PaymentOrder.create({
      orderId: 'ord_auto_cf_02',
      provider: 'cashfree',
      customerId: cust1!._id.toString(),
      customerUsername: 'auto_buyer_1',
      amount: 150,
      currency: 'INR',
      purpose: 'wallet_topup',
      extendDays: 30,
      cashfreeOrderId: 'ord_auto_cf_02',
      status: 'created',
      createdBy: 'public_checkout',
    });

    const cfPayload = {
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: {
        order: { order_id: 'ord_auto_cf_02', order_amount: 150 },
        payment: { cf_payment_id: '99887766', payment_status: 'SUCCESS', bank_reference: '434011223344' },
      },
    };
    const cfRaw = JSON.stringify(cfPayload);
    const cfTs = '1733480000';
    const cfSig = crypto
      .createHmac('sha256', 'cf_secret_test_xyz')
      .update(`${cfTs}${cfRaw}`)
      .digest('base64');

    const cfRes = await request(app)
      .post('/api/v1/webhooks/payments/cashfree')
      .set('x-webhook-signature', cfSig)
      .set('x-webhook-timestamp', cfTs)
      .send(cfPayload);

    expect(cfRes.status).toBe(200);
    expect(cfRes.body.data.order.status).toBe('paid');

    const custAfter = await Customer.findById(cust1!._id).lean();
    expect(custAfter?.walletBalance).toBe(400);
    expect((custAfter as any)?.credits).toBe(400);
  });

  it('5. should apply Admin customized Token Conversion Formula (₹2 = 1 Token) automatically on orders & webhooks', async () => {
    const setFormulaRes = await request(app)
      .put('/api/v1/admin/system/token-formula')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ inrPerToken: 2, minPaymentInr: 20, bonusPercent: 0 });
    expect(setFormulaRes.status).toBe(200);
    expect(setFormulaRes.body.data.inrPerToken).toBe(2);

    const cfgRes = await request(app).get('/api/v1/pay/config');
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.data.tokenFormula.inrPerToken).toBe(2);

    // ₹100 order with ₹2/token formula -> 50 Tokens estimated & delivered automatically
    const ordRes = await request(app)
      .post('/api/v1/pay/orders')
      .send({ username: 'formula_user', amount: 100 });
    expect(ordRes.status).toBe(201);
    expect(ordRes.body.data.estimatedCredits).toBe(50);

    const whPayload = {
      orderId: ordRes.body.data.orderId,
      amount: 100,
      paymentId: 'pay_formula_50',
      utr: '434055667788',
    };
    const whSig = crypto
      .createHmac('sha256', 'karvion_payment_webhook_secret')
      .update(JSON.stringify(whPayload))
      .digest('hex');

    const whRes = await request(app)
      .post('/api/v1/webhooks/payments/generic')
      .set('x-karvion-signature', whSig)
      .send(whPayload);
    expect(whRes.status).toBe(200);
    expect(whRes.body.data.creditsGranted).toBe(50);

    const cust = await Customer.findOne({ username: 'formula_user' }).lean();
    expect((cust as any)?.credits).toBe(50);

    // 6. Reset minimum topup to ₹1, verify ₹1 checkout + Admin Add & Delete All Credits
    const minOneRes = await request(app)
      .put('/api/v1/admin/system/token-formula')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ inrPerToken: 1, minPaymentInr: 1, bonusPercent: 0 });
    expect(minOneRes.status).toBe(200);

    const oneRsOrd = await request(app)
      .post('/api/v1/pay/orders')
      .send({ username: 'one_rupee_user', amount: 1 });
    expect(oneRsOrd.status).toBe(201);
    expect(oneRsOrd.body.data.estimatedCredits).toBe(1);

    const delCredRes = await request(app)
      .post(`/api/v1/admin/billing/customers/${cust!._id}/wallet`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 0, type: 'debit', clearAllCredits: true, description: 'Clear all credits' });
    expect(delCredRes.status).toBe(200);
    expect(delCredRes.body.data.credits).toBe(0);
    expect(delCredRes.body.data.customer.walletBalance).toBe(0);
  });

  it('7. No-KYC UPI Alert parser, webhook secret generator, and IMAP settings should work without Razorpay API keys', async () => {
    // 7a. Parser handles bank credit SMS, Razorpay.me email receipt, and rejects outgoing debits
    const creditSms = PaymentVerificationService.parseBankSms(
      'Rs. 50.00 credited to A/c XX9876 on 06-12-26 via UPI Ref No 634011223344.'
    );
    expect(creditSms.amount).toBe(50);
    expect(creditSms.utr).toBe('634011223344');

    const rzpEmail = PaymentVerificationService.parseBankSms(
      'Payment received for ₹100.00 via razorpay.me/@arjunkahar Payment ID: pay_NoKycEmail9988'
    );
    expect(rzpEmail.amount).toBe(100);
    expect(rzpEmail.utr).toBe('pay_NoKycEmail9988');

    const debitSms = PaymentVerificationService.parseBankSms(
      'INR 200.00 debited from your A/c XXXX1234 via UPI Ref No 634099887766 to Zomato'
    );
    expect(debitSms.amount).toBeUndefined();
    expect(debitSms.utr).toBeUndefined();

    // 7b. Admin generate-secret & simulator endpoints + IMAP alert persistence
    const genRes = await request(app)
      .post('/api/v1/admin/system/integrations/upi-alert/generate-secret')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(genRes.status).toBe(200);
    expect(genRes.body.data.secret).toMatch(/^kv_upi_/);

    const simRes = await request(app)
      .post('/api/v1/admin/system/integrations/upi-alert/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ rawText: 'INR 10.00 credited via UPI Ref No 712345678901', record: true });
    expect(simRes.status).toBe(200);
    expect(simRes.body.data.parsed.amount).toBe(10);
    expect(simRes.body.data.parsed.utr).toBe('712345678901');

    const eventsRes = await request(app)
      .get('/api/v1/admin/billing/bank-events')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.body.data.some((e: any) => e.utr === '712345678901')).toBe(true);

    const saveImapRes = await request(app)
      .put('/api/v1/admin/system/integrations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        razorpay: { upiVpa: 'arjun@okaxis', upiPayeeName: 'Karvion Tech' },
        imapAlert: { enabled: true, host: 'imap.gmail.com', port: 993, user: 'alerts@karviontechnologies.in', password: 'app_password_123' },
      });
    expect(saveImapRes.status).toBe(200);

    const intCheck = await request(app)
      .get('/api/v1/admin/system/integrations')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(intCheck.status).toBe(200);
    expect(intCheck.body.data.imapAlert.configured).toBe(true);
    expect(intCheck.body.data.razorpay.upiVpa).toBe('arjun@okaxis');
  });

  it('8. Real Razorpay.me Quoted-Printable UTF-8 email (=E2=82=B9 1<span>.00</span> + customer +91 phone) should decode pay_ ID cleanly and auto-credit multiple sequential orders', async () => {
    const rawRzpMime = [
      '<div><span>=E2=82=B9 1</span><span>.00</span> Payment Successful</div>',
      '<div>Payment Id pay_RealTestRzp111 Amount =E2=82=B9 1<span>.00</span></div>',
      '<div>Customer Details void@razorpay.com &nbsp; +917872804557</div>',
    ].join('\n');
    const cleanEmailText = extractEmailReadableText(rawRzpMime);
    expect(cleanEmailText).toContain('₹ 1 .00');

    const parsed = PaymentVerificationService.parseBankSms(cleanEmailText);
    expect(parsed.amount).toBe(1);
    expect(parsed.utr).toBe('pay_RealTestRzp111');
    expect(parsed.utr).not.toBe('917872804557');

    // Create 2 sequential ₹1 pending orders (reproducing user paying twice without clearing earlier pending order)
    const ordA = await request(app).post('/api/v1/pay/orders').send({ username: 'double_pay_user', amount: 1 });
    const ordB = await request(app).post('/api/v1/pay/orders').send({ username: 'double_pay_user', amount: 1 });
    expect(ordA.status).toBe(201);
    expect(ordB.status).toBe(201);

    const ev1 = await PaymentVerificationService.ingestBankCreditEvent({
      utr: 'pay_RealTestRzp111',
      amount: 1,
      source: 'email_imap_auto',
      rawText: cleanEmailText,
    });
    expect(ev1.matched).toBe(true);

    const ev2 = await PaymentVerificationService.ingestBankCreditEvent({
      utr: 'pay_RealTestRzp222',
      amount: 1,
      source: 'email_imap_auto',
      rawText: '₹ 1.00 Payment Successful Payment Id pay_RealTestRzp222',
    });
    expect(ev2.matched).toBe(true);

    const [stA, stB] = await Promise.all([
      request(app).get(`/api/v1/pay/orders/${ordA.body.data.orderId}`),
      request(app).get(`/api/v1/pay/orders/${ordB.body.data.orderId}`),
    ]);
    expect(stA.body.data.status).toBe('paid');
    expect(stB.body.data.status).toBe('paid');
  });
});
