import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import RedisMock from 'ioredis-mock';

vi.mock('../../apps/gateway/src/security/ssrfGuard.js', () => ({
  validateUpstreamUrl: vi.fn().mockResolvedValue(undefined),
}));

import { evaluateBillingEligibility, ResponseCacheManager } from '@arjun/shared';
import { QuotaEngine } from '../../apps/gateway/src/quota/quotaEngine.js';
import { ProxyEngine } from '../../apps/gateway/src/proxy/proxyEngine.js';

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: any = undefined;
  const res: any = {
    setHeader(k: string, v: any) {
      headers[k.toLowerCase()] = String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: any) {
      body = payload;
      return res;
    },
    send(payload: any) {
      if (typeof payload === 'string' && (payload.trim().startsWith('{') || payload.trim().startsWith('['))) {
        try {
          body = JSON.parse(payload);
        } catch {
          body = payload;
        }
      } else {
        body = payload;
      }
      return res;
    },
  };
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
    getHeaders: () => headers,
  };
}

describe('Outcome-Based Credit Protection & Refresh Shield Suite', () => {
  let upstreamServer: http.Server;
  let upstreamBaseUrl = '';
  let upstreamHits = 0;
  let nextUpstreamHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  };

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
      upstreamHits += 1;
      nextUpstreamHandler(req, res);
    });
    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, '127.0.0.1', () => {
        const addr = upstreamServer.address() as any;
        upstreamBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  beforeEach(() => {
    upstreamHits = 0;
  });

  describe('1. evaluateBillingEligibility — Only charge on genuine desired output', () => {
    it('allows billing for real domain JSON output', () => {
      const res = evaluateBillingEligibility(200, {
        status: true,
        rc_number: 'DL01AB1234',
        owner_name: 'RAHUL SHARMA',
      });
      expect(res.billable).toBe(true);
    });

    it('allows billing even if a nested sub-field says "No challan found" while primary data is valid', () => {
      const res = evaluateBillingEligibility(200, {
        status: true,
        data: {
          reg_no: 'MH12DE1433',
          owner: 'ANITA VERMA',
          challan_info: 'No challan found',
        },
      });
      expect(res.billable).toBe(true);
    });

    it('allows billing for non-empty binary payloads (images/PDF)', () => {
      const res = evaluateBillingEligibility(200, Buffer.from([0x25, 0x50, 0x44, 0x46]), 'application/pdf');
      expect(res.billable).toBe(true);
    });

    it('blocks billing on HTTP errors and 204 No Content', () => {
      expect(evaluateBillingEligibility(204, '').billable).toBe(false);
      expect(evaluateBillingEligibility(400, { error: 'Bad request' }).billable).toBe(false);
      expect(evaluateBillingEligibility(404, { message: 'Not found' }).billable).toBe(false);
      expect(evaluateBillingEligibility(500, 'Internal Server Error').billable).toBe(false);
      expect(evaluateBillingEligibility(502, 'Bad Gateway').billable).toBe(false);
      expect(evaluateBillingEligibility(504, 'Gateway Timeout').billable).toBe(false);
    });

    it('blocks billing on empty payloads wrapped in HTTP 200', () => {
      expect(evaluateBillingEligibility(200, '').billable).toBe(false);
      expect(evaluateBillingEligibility(200, '{}').billable).toBe(false);
      expect(evaluateBillingEligibility(200, '[]').billable).toBe(false);
      expect(evaluateBillingEligibility(200, { status: true, data: null }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { success: true, results: [] }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { data: { owner: '', rc: null } }).billable).toBe(false);
    });

    it('blocks billing on soft upstream errors wrapped inside HTTP 200', () => {
      expect(evaluateBillingEligibility(200, { status: false, message: 'No record found' }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { success: false, msg: 'Server busy' }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { found: false }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { error: 'Invalid RC number' }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { code: 404, message: 'Data not available' }).billable).toBe(false);
      expect(evaluateBillingEligibility(200, { message: 'No record found for this input' }).billable).toBe(false);
    });

    it('blocks billing on HTML Cloudflare / 502 error pages returned with HTTP 200', () => {
      const html = '<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><h1>Cloudflare Error 1020</h1></body></html>';
      const res = evaluateBillingEligibility(200, html, 'text/html');
      expect(res.billable).toBe(false);
      expect(res.reason).toBe('UPSTREAM_HTML_ERROR_PAGE');
    });
  });

  describe('2. QuotaEngine reservation rollback on failed/protected calls', () => {
    it('refunds reserved daily/monthly/lifetime counters cleanly without dropping below 0', async () => {
      const redis = new (RedisMock as any)();
      const engine = new QuotaEngine(redis);

      const first = await engine.checkAndReserve({
        customerId: 'cust_rollback_1',
        apiId: 'api_1',
        dailyLimit: 10,
        monthlyLimit: 100,
        lifetimeLimit: 1000,
        concurrencyLimit: 5,
      });
      expect(first.allowed).toBe(true);
      expect(first.dailyUsed).toBe(1);
      expect(await engine.getRemainingDaily('cust_rollback_1', 10)).toBe(9);

      await engine.refundReservation({ customerId: 'cust_rollback_1', apiId: 'api_1' });
      expect(await engine.getRemainingDaily('cust_rollback_1', 10)).toBe(10);

      // Extra refund stays floored at 0 usage (10 remaining)
      await engine.refundReservation({ customerId: 'cust_rollback_1', apiId: 'api_1' });
      expect(await engine.getRemainingDaily('cust_rollback_1', 10)).toBe(10);
    });
  });

  describe('3. ProxyEngine Refresh Shield & Outcome-Based Settlement', () => {
    const getRoute = (): any => ({
      id: 'route_v2n',
      name: 'Vehicle Lookup',
      slug: 'vehicle-lookup',
      gatewayPath: '/vehicle-lookup',
      upstreamBaseUrl,
      upstreamPath: '/lookup',
      upstreamMethod: 'GET',
      allowedMethods: ['GET', 'POST'],
      timeoutMs: 5000,
      maxRequestBytes: 1048576,
      maxResponseBytes: 1048576,
      status: 'active',
    });

    it('charges once on valid output, protects page refresh/duplicate search, and charges again on different query', async () => {
      const redis = new (RedisMock as any)();
      const route = getRoute();
      let credits = 5;

      const makeClientMeta = () => ({
        customerId: 'cust_refresh_test',
        developerTag: 'arjunkahar',
        reqLeft: credits,
        reqTotal: 5,
        onSettleBilling: async (eligibility: { billable: boolean; reason: string }, isRefreshProtected: boolean) => {
          if (!eligibility.billable || isRefreshProtected) {
            return { charged: false, reason: eligibility.reason, reqLeft: credits, reqTotal: 5, walletBalance: credits };
          }
          credits -= 1;
          return { charged: true, reason: eligibility.reason, reqLeft: credits, reqTotal: 5, walletBalance: credits, costPerHit: 1 };
        },
      });

      // 1st call: DL01AB1234 -> upstream returns real desired output
      nextUpstreamHandler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ rc_number: 'DL01AB1234', owner_name: 'RAHUL' }));
      };

      const req1: any = {
        method: 'GET',
        path: '/v1/vehicle-lookup',
        originalUrl: '/v1/vehicle-lookup?term=DL01AB1234&api_key=arjun_live_abc',
        query: { term: 'DL01AB1234', api_key: 'arjun_live_abc' },
        headers: {},
        socket: { remoteAddress: '1.2.3.4' },
        protocol: 'https',
      };
      const mockRes1 = createMockRes();
      const out1 = await ProxyEngine.forwardRequest(req1, mockRes1.res, route, makeClientMeta(), '', redis);

      expect(out1.creditCharged).toBe(true);
      expect(credits).toBe(4);
      expect(mockRes1.getHeaders()['x-credit-charged']).toBe('true');
      expect(mockRes1.getBody().req_left).toBe(4);
      expect(upstreamHits).toBe(1);

      // 2nd call: Browser Refresh (F5 sends cache-control: no-cache) or accidental repeat search
      const req2: any = {
        method: 'GET',
        path: '/v1/vehicle-lookup',
        originalUrl: '/v1/vehicle-lookup?term=DL01AB1234&api_key=arjun_live_abc',
        query: { term: 'DL01AB1234', api_key: 'arjun_live_abc' },
        headers: { 'cache-control': 'no-cache' },
        socket: { remoteAddress: '1.2.3.4' },
        protocol: 'https',
      };
      const mockRes2 = createMockRes();
      const out2 = await ProxyEngine.tryServeRefreshShield(req2, mockRes2.res, route, makeClientMeta(), redis);

      expect(out2).not.toBeNull();
      expect(out2?.creditCharged).toBe(false);
      expect(out2?.creditSkipReason).toBe('REFRESH_OR_DUPLICATE_PROTECTION');
      expect(credits).toBe(4); // Still 4!
      expect(mockRes2.getHeaders()['x-credit-charged']).toBe('false');
      expect(mockRes2.getHeaders()['x-refresh-protected']).toBe('true');
      expect(mockRes2.getBody().req_left).toBe(4);
      expect(mockRes2.getBody().rc_number).toBe('DL01AB1234');
      expect(upstreamHits).toBe(1); // Upstream NOT hit again!

      // 3rd call: Different query MH12DE1433 -> charges 1 credit cleanly
      nextUpstreamHandler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ rc_number: 'MH12DE1433', owner_name: 'PRIYA' }));
      };
      const req3: any = {
        method: 'GET',
        path: '/v1/vehicle-lookup',
        originalUrl: '/v1/vehicle-lookup?term=MH12DE1433',
        query: { term: 'MH12DE1433' },
        headers: {},
        socket: { remoteAddress: '1.2.3.4' },
        protocol: 'https',
      };
      const mockRes3 = createMockRes();
      const out3 = await ProxyEngine.forwardRequest(req3, mockRes3.res, route, makeClientMeta(), '', redis);
      expect(out3.creditCharged).toBe(true);
      expect(credits).toBe(3);
      expect(upstreamHits).toBe(2);
    });

    it('never cuts credits on upstream failure, soft no-data response, or blank search input', async () => {
      const redis = new (RedisMock as any)();
      const route = getRoute();
      let credits = 5;

      const makeClientMeta = () => ({
        customerId: 'cust_fail_test',
        developerTag: 'arjunkahar',
        reqLeft: credits,
        reqTotal: 5,
        onSettleBilling: async (eligibility: { billable: boolean; reason: string }, isRefreshProtected: boolean) => {
          if (!eligibility.billable || isRefreshProtected) {
            return { charged: false, reason: eligibility.reason, reqLeft: credits, reqTotal: 5, walletBalance: credits };
          }
          credits -= 1;
          return { charged: true, reason: eligibility.reason, reqLeft: credits, reqTotal: 5, walletBalance: credits };
        },
      });

      // A) Empty search param (?term=)
      const blankReq: any = {
        method: 'GET',
        path: '/v1/vehicle-lookup',
        originalUrl: '/v1/vehicle-lookup?term=',
        query: { term: '' },
        headers: {},
        socket: { remoteAddress: '1.2.3.4' },
        protocol: 'https',
      };
      const mockBlank = createMockRes();
      const blankOut = await ProxyEngine.forwardRequest(blankReq, mockBlank.res, route, makeClientMeta(), '', redis);
      expect(blankOut.statusCode).toBe(400);
      expect(blankOut.creditCharged).toBe(false);
      expect(credits).toBe(5);
      expect(upstreamHits).toBe(0);

      // B) Upstream HTTP 200 with { status: false, message: "No record found" }
      nextUpstreamHandler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: false, message: 'No record found' }));
      };
      const noDataReq: any = {
        method: 'GET',
        path: '/v1/vehicle-lookup',
        originalUrl: '/v1/vehicle-lookup?term=INVALID999',
        query: { term: 'INVALID999' },
        headers: {},
        socket: { remoteAddress: '1.2.3.4' },
        protocol: 'https',
      };
      const mockNoData = createMockRes();
      const noDataOut = await ProxyEngine.forwardRequest(noDataReq, mockNoData.res, route, makeClientMeta(), '', redis);
      expect(noDataOut.statusCode).toBe(200);
      expect(noDataOut.creditCharged).toBe(false);
      expect(noDataOut.creditSkipReason).toBe('UPSTREAM_FAILURE_FLAG');
      expect(mockNoData.getHeaders()['x-credit-charged']).toBe('false');
      expect(mockNoData.getBody().req_left).toBe(5);
      expect(credits).toBe(5);

      // Ensure failed response was NOT cached in RefreshShield
      const shieldAfterFail = await ResponseCacheManager.getRefreshShield(
        redis,
        'cust_fail_test',
        route.slug,
        'GET',
        '/v1/vehicle-lookup',
        { term: 'INVALID999' },
        undefined
      );
      expect(shieldAfterFail).toBeNull();

      // C) Upstream HTTP 500 server failure -> credits untouched
      nextUpstreamHandler = (_req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Upstream database crashed' }));
      };
      const errReq: any = {
        method: 'GET',
        path: '/v1/vehicle-lookup',
        originalUrl: '/v1/vehicle-lookup?term=KA01MJ2022',
        query: { term: 'KA01MJ2022' },
        headers: {},
        socket: { remoteAddress: '1.2.3.4' },
        protocol: 'https',
      };
      const mockErr = createMockRes();
      const errOut = await ProxyEngine.forwardRequest(errReq, mockErr.res, route, makeClientMeta(), '', redis);
      expect(errOut.statusCode).toBe(500);
      expect(errOut.creditCharged).toBe(false);
      expect(credits).toBe(5);
    });
  });
});
