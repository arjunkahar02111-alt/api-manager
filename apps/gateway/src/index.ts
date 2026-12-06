import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import RedisMock from 'ioredis-mock';
import crypto from 'node:crypto';
import promClient from 'prom-client';
import { config } from './config/index.js';
import { KeyValidator } from './authentication/keyValidator.js';
import { RouteResolver } from './routing/routeResolver.js';
import { QuotaEngine } from './quota/quotaEngine.js';
import { ProxyEngine, type BillingSettlementResult } from './proxy/proxyEngine.js';
import { isIpAllowed, AppError, buildGatewayErrorResponse, formatExpiryDate, type BillingEligibilityResult } from '@arjun/shared';
import { AntiSharingGuard, getClientIp } from './security/antiSharingGuard.js';
import { GeoFencingGuard, AbuseScorer } from './security/geoFencing.js';
import { AnnouncementManager } from './announcements/announcementManager.js';

const app = express();
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: '*' }));
// Universal raw body parser: preserves all request body types (JSON, form-data, multipart, text, binary) as raw Buffer
app.use(express.raw({ type: '*/*', limit: `${config.proxy.maxRequestBytes}b` }));

// Prometheus Metrics
promClient.collectDefaultMetrics({ prefix: 'arjun_gateway_' });

const gatewayRequestsCounter = new promClient.Counter({
  name: 'arjun_gateway_requests_total',
  help: 'Total requests processed by API Gateway',
  labelNames: ['route', 'method', 'status_code'],
});

const gatewayLatencyHistogram = new promClient.Histogram({
  name: 'arjun_gateway_request_latency_seconds',
  help: 'Gateway request latency distribution',
  labelNames: ['route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
});

let redis: Redis;
let keyValidator: KeyValidator;
let routeResolver: RouteResolver;
let quotaEngine: QuotaEngine;

app.get('/health', async (_req, res) => {
  const mongoOk = mongoose.connection.readyState === 1;
  let redisOk = false;
  try {
    const pong = await redis.ping();
    redisOk = pong === 'PONG';
  } catch {
    redisOk = false;
  }
  const isHealthy = mongoOk && redisOk;
  return res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'healthy' : 'degraded',
    service: 'gateway',
    timestamp: new Date().toISOString(),
    services: { mongodb: mongoOk ? 'up' : 'down', redis: redisOk ? 'up' : 'down' },
  });
});

app.get('/metrics', async (_req, res) => {
  res.set('Content-Type', promClient.register.contentType);
  res.end(await promClient.register.metrics());
});

// Client Announcement Acknowledgment Endpoint
app.post('/api/v1/announcements/:id/acknowledge', async (req, res) => {
  try {
    const rawKey = keyValidator.extractApiKey(req);
    if (!rawKey) {
      return res.status(401).json({
        success: false,
        error: { code: 'MISSING_API_KEY', message: 'API key required to acknowledge announcement.' },
      });
    }

    const customer = await keyValidator.authenticate(rawKey);
    const db = mongoose.connection.db;
    if (!db) {
      return res.status(500).json({ success: false, error: { message: 'Database connection offline' } });
    }

    const announcementId = req.params.id;
    const clientIp = getClientIp(req);

    const query: any = { announcementId };
    if (mongoose.Types.ObjectId.isValid(announcementId)) {
      query.$or = [{ announcementId }, { _id: new mongoose.Types.ObjectId(announcementId) }];
      delete query.announcementId;
    }

    const announcement = await db.collection('announcements').findOne(query);

    if (!announcement) {
      return res.status(404).json({
        success: false,
        error: { code: 'ANNOUNCEMENT_NOT_FOUND', message: `Announcement ${announcementId} not found.` },
      });
    }

    // Record acknowledgment if not already acknowledged
    const acks = announcement.acknowledgments || [];
    const alreadyAcked = acks.some((a: any) => a.clientId === customer.customerId);
    if (!alreadyAcked) {
      await db.collection('announcements').updateOne(
        { _id: announcement._id },
        {
          $push: {
            acknowledgments: {
              clientId: customer.customerId,
              customerUsername: customer.username,
              keyPrefix: customer.keyPrefix,
              clientIp,
              acknowledgedAt: new Date(),
            },
          } as any,
        }
      );
    }

    return res.status(200).json({
      success: true,
      status: 'acknowledged',
      message: `Announcement ${announcementId} acknowledged successfully.`,
      data: {
        announcement_id: announcementId,
        client_id: customer.customerId,
        acknowledged_at: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: { code: 'ACK_FAILED', message: err.message },
    });
  }
});

app.all('/v1*', async (req, res) => {
  const requestId = (req.headers['x-request-id'] as string) || crypto.randomUUID();
  res.setHeader('x-request-id', requestId);
  console.log(`[Gateway Proxy] ${req.method} ${req.originalUrl}`);

  const start = Date.now();
  let customerId: string | null = null;
  let customer: any = null;
  let apiId: string | null = null;
  let statusCode = 500;
  let errorCode: string | undefined = undefined;
  let requestBytes = 0;
  let responseBytes = 0;
  let upstreamStatus: number | undefined = undefined;
  let creditCharged = false;
  let creditSkipReason: string | undefined = undefined;

  try {
    const clientIp = getClientIp(req);
    await AntiSharingGuard.checkIpBlacklist(clientIp, redis);

    // Gateway WAF Fast-Path Protection
    const userAgent = (req.headers['user-agent'] as string) || '';
    if (/\b(sqlmap|nikto|acunetix|wpscan|masscan|zgrab|nmap|havij|netsparker|dirbuster)\b/i.test(userAgent)) {
      statusCode = 403;
      errorCode = 'WAF_BLOCKED';
      return res.status(403).json(buildGatewayErrorResponse({
        code: 'WAF_BLOCKED',
        message: 'Request blocked by Web Application Firewall: Malicious automated scanner probing prohibited',
        durationMs: Date.now() - start,
      }));
    }

    if (/(?:\.\.[\/\\]|\%2e\%2e[\/\\]|\%2e\%2e\%2f|\.\.%2f|\.\.%5c|etc[\/\\](?:passwd|shadow))/i.test(req.url)) {
      statusCode = 403;
      errorCode = 'WAF_BLOCKED';
      return res.status(403).json(buildGatewayErrorResponse({
        code: 'WAF_BLOCKED',
        message: 'Request blocked by Web Application Firewall: Path traversal sequence detected',
        durationMs: Date.now() - start,
      }));
    }

    // Platform-Wide Maintenance Check
    const rawMaint = await redis.get('system:maintenance').catch(() => null);
    if (rawMaint) {
      try {
        const maint = JSON.parse(rawMaint);
        if (maint.global || maint.gateway) {
          statusCode = 503;
          errorCode = 'API_MAINTENANCE';
          return res.status(503).json(buildGatewayErrorResponse({
            code: 'API_MAINTENANCE',
            message: maint.message || 'This API is temporarily unavailable due to scheduled platform maintenance.',
            durationMs: Date.now() - start,
            announcement: {
              active: true,
              type: 'maintenance',
              severity: 'warning',
              title: 'Scheduled Platform Maintenance',
              message: maint.message || 'Platform undergoing maintenance. Please retry in a few moments.',
            },
            extra: {
              status: 'maintenance',
              meta: { retry_after: 900 },
            },
          }));
        }
      } catch {}
    }

    const fullPath = req.path;
    const gatewayRoutePath = fullPath.startsWith('/v1') ? fullPath.substring(3) : fullPath;
    const resolved = await routeResolver.resolve(gatewayRoutePath || '/');

    if (!resolved) {
      statusCode = 404;
      errorCode = 'API_NOT_FOUND';
      return res.status(404).json(buildGatewayErrorResponse({
        code: 'API_NOT_FOUND',
        message: `The API endpoint '${gatewayRoutePath}' does not exist in the catalog.`,
        durationMs: Date.now() - start,
      }));
    }

    const { route, subPath } = resolved;
    apiId = route.id;

    if (route.status === 'disabled') {
      statusCode = 403;
      errorCode = 'API_DISABLED';
      return res.status(403).json(buildGatewayErrorResponse({
        code: 'API_DISABLED',
        message: 'This API endpoint is currently disabled by administrator.',
        durationMs: Date.now() - start,
      }));
    }

    if (route.status === 'maintenance') {
      statusCode = 503;
      errorCode = 'API_MAINTENANCE';
      return res.status(503).json(buildGatewayErrorResponse({
        code: 'API_MAINTENANCE',
        message: 'This API endpoint is currently undergoing maintenance.',
        durationMs: Date.now() - start,
        announcement: {
          active: true,
          type: 'maintenance',
          severity: 'warning',
          title: 'Scheduled Maintenance',
          message: 'This API is temporarily undergoing maintenance. Please try again later.',
        },
        extra: {
          status: 'maintenance',
          meta: { retry_after: 900 },
        },
      }));
    }

    if (!route.allowedMethods.includes(req.method)) {
      statusCode = 405;
      errorCode = 'METHOD_NOT_ALLOWED';
      res.setHeader('Allow', route.allowedMethods.join(', '));
      return res.status(405).json(buildGatewayErrorResponse({
        code: 'METHOD_NOT_ALLOWED',
        message: `HTTP method ${req.method} is not permitted for this endpoint. Allowed methods: ${route.allowedMethods.join(', ')}`,
        durationMs: Date.now() - start,
      }));
    }

    const rawKey = keyValidator.extractApiKey(req);
    if (!rawKey) {
      statusCode = 401;
      errorCode = 'MISSING_API_KEY';
      await AntiSharingGuard.trackFailedKeyAttempt(clientIp, redis, null);
      return res.status(401).json(buildGatewayErrorResponse({
        code: 'MISSING_API_KEY',
        message: 'API Key missing. Provide your key via header X-API-Key: arjun_live_... or Authorization: Bearer arjun_live_...',
        durationMs: Date.now() - start,
      }));
    }

    try {
      customer = await keyValidator.authenticate(rawKey);
    } catch (authErr) {
      await AntiSharingGuard.trackFailedKeyAttempt(clientIp, redis, rawKey);
      throw authErr;
    }
    customerId = customer.customerId;

    // Strict Single-IP Locking & Anti-Key Sharing Enforcement (live keys)
    if (!customer.isSandbox) {
      await AntiSharingGuard.enforce(req, customer, redis);
    }

    // Geo-IP / ASN / VPN Fencing
    await GeoFencingGuard.enforce(req, customer, clientIp, redis);

    // Match Active Announcement for Client & API Route
    const activeAnnouncements = await AnnouncementManager.getActiveAnnouncements(redis);
    const matchedAnnouncement = AnnouncementManager.matchAnnouncement(activeAnnouncements, {
      apiId: route.id,
      routeSlug: route.slug,
      gatewayPath: gatewayRoutePath,
      customerId: customer.customerId,
      customerUsername: customer.username,
      keyPrefix: customer.keyPrefix,
      apiVersion: (route as any).version || 'v1',
    });

    if (
      !customer.allowedApis.includes('*') &&
      !customer.allowedApis.includes(route.id) &&
      !customer.allowedApis.includes(route.slug) &&
      !customer.allowedApis.includes('rootx-vehicle-osint') &&
      !customer.allowedApis.includes('vehicle2-n') &&
      !customer.allowedApis.includes('vehicle2n') &&
      !customer.allowedApis.includes('v2nn') &&
      !customer.allowedApis.includes('v2n-2') &&
      !customer.allowedApis.includes('v2n')
    ) {
      statusCode = 403;
      errorCode = 'API_ACCESS_DENIED';
      return res.status(403).json(buildGatewayErrorResponse({
        code: 'API_ACCESS_DENIED',
        message: 'Your account does not have permission to access this API endpoint.',
        developerTag: customer.developerTag,
        reqLeft: customer.dailyRequestLimit,
        reqTotal: customer.dailyRequestLimit,
        expiresAt: customer.expiresAt,
        announcement: matchedAnnouncement || undefined,
        durationMs: Date.now() - start,
      }));
    }

    if (!isIpAllowed(clientIp, customer.allowedIps)) {
      statusCode = 403;
      errorCode = 'IP_NOT_ALLOWED';
      return res.status(403).json(buildGatewayErrorResponse({
        code: 'IP_NOT_ALLOWED',
        message: `Requests from IP address ${clientIp} are not permitted for this account.`,
        developerTag: customer.developerTag,
        reqLeft: customer.dailyRequestLimit,
        reqTotal: customer.dailyRequestLimit,
        expiresAt: customer.expiresAt,
        announcement: matchedAnnouncement || undefined,
        durationMs: Date.now() - start,
      }));
    }

    const callPrice = Number(route.pricePerCall || 0);
    const isWalletMode = !customer.isSandbox && customer.billingMode === 'wallet';
    const isCreditTracked =
      !customer.isSandbox &&
      (customer.billingMode === 'wallet' ||
        (customer.billingMode === 'hybrid' && (callPrice > 0 || (customer.credits ?? 0) > 0)));

    const preCheckCredits =
      callPrice > 0
        ? Math.floor((customer.walletBalance ?? 0) / callPrice)
        : Math.max(0, Number(customer.credits ?? Math.floor(customer.walletBalance ?? 0)));

    // Fast-path Refresh & Duplicate Search Shield before touching quota/credits
    if (!customer.isSandbox) {
      const shieldReqLeft = isCreditTracked
        ? preCheckCredits
        : await quotaEngine.getRemainingDaily(customer.customerId, customer.dailyRequestLimit);
      const shieldServed = await ProxyEngine.tryServeRefreshShield(
        req,
        res,
        route,
        {
          customerId: customer.customerId,
          developerTag: customer.developerTag || 'arjunkahar',
          reqLeft: shieldReqLeft,
          reqTotal: isCreditTracked ? Math.max(preCheckCredits, 1) : customer.dailyRequestLimit || 5000,
          expiresAt: customer.expiresAt,
          announcement: matchedAnnouncement || undefined,
        },
        redis,
        start
      );
      if (shieldServed) {
        statusCode = shieldServed.statusCode;
        requestBytes = shieldServed.requestBytes;
        responseBytes = shieldServed.responseBytes;
        upstreamStatus = shieldServed.upstreamStatus;
        creditCharged = false;
        creditSkipReason = shieldServed.creditSkipReason;
        return;
      }
    }

    const quotaResult = isWalletMode
      ? {
          allowed: true,
          dailyLimit: Math.max(1, customer.credits ?? Math.floor(customer.walletBalance ?? 0)),
          dailyUsed: 0,
          remainingDaily: Math.max(0, customer.credits ?? Math.floor(customer.walletBalance ?? 0)),
          code: undefined as string | undefined,
          message: undefined as string | undefined,
          usage: undefined as any,
        }
      : await quotaEngine.checkAndReserve({
          customerId: customer.customerId,
          apiId: route.id,
          dailyLimit: customer.dailyRequestLimit,
          monthlyLimit: customer.monthlyRequestLimit,
          lifetimeLimit: customer.lifetimeRequestLimit,
          concurrencyLimit: customer.maxConcurrentRequests,
          bandwidthLimitBytes: customer.maxBandwidthBytes,
        });

    let quotaReserved = !isWalletMode && !customer.isSandbox;

    if (!quotaResult.allowed) {
      statusCode = 429;
      errorCode = quotaResult.code || 'QUOTA_EXCEEDED';
      res.setHeader('X-RateLimit-Limit', customer.dailyRequestLimit.toString());
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-Credit-Charged', 'false');
      res.setHeader('X-Credit-Skip-Reason', errorCode);
      if (customer.expiresAt) {
        res.setHeader('X-Expiry-Date', formatExpiryDate(customer.expiresAt));
      }
      const duration = Date.now() - start;
      res.setHeader('X-Response-Time', `${duration}ms`);

      return res.status(429).json(buildGatewayErrorResponse({
        code: quotaResult.code || 'DAILY_QUOTA_EXCEEDED',
        message: quotaResult.message || 'Your daily API request quota has been exceeded.',
        developerTag: customer.developerTag,
        reqLeft: 0,
        reqTotal: quotaResult.dailyLimit || customer.dailyRequestLimit,
        expiresAt: customer.expiresAt,
        announcement: matchedAnnouncement || undefined,
        durationMs: duration,
        usage: quotaResult.usage,
      }));
    }

    const availableCredits =
      callPrice > 0
        ? Math.floor((customer.walletBalance ?? 0) / callPrice)
        : Math.max(0, Number(customer.credits ?? Math.floor(customer.walletBalance ?? 0)));

    if (isCreditTracked && availableCredits < 1) {
      if (quotaReserved) {
        await quotaEngine.releaseConcurrency(customer.customerId).catch(() => {});
        await quotaEngine.refundReservation({ customerId: customer.customerId, apiId: route.id }).catch(() => {});
        quotaReserved = false;
      }
      statusCode = 402;
      errorCode = 'INSUFFICIENT_WALLET_BALANCE';
      creditSkipReason = 'INSUFFICIENT_WALLET_BALANCE';
      res.setHeader('X-Credit-Charged', 'false');
      res.setHeader('X-Credit-Skip-Reason', creditSkipReason);
      const payUrl = process.env.RAZORPAY_ME_URL || 'https://razorpay.me/@arjunkahar';
      const checkoutUrl = 'https://api.karviontechnologies.in/pay';
      const botUrl = 'https://t.me/Apimanagerarjunbot?start=topup';
      return res.status(402).json(buildGatewayErrorResponse({
        code: 'INSUFFICIENT_WALLET_BALANCE',
        message: `Insufficient API credits (${availableCredits} left, balance ${customer.currency} ${customer.walletBalance}). Auto-topup at ${checkoutUrl} or Telegram ${botUrl}`,
        developerTag: customer.developerTag,
        reqLeft: 0,
        reqTotal: customer.dailyRequestLimit,
        expiresAt: customer.expiresAt,
        announcement: matchedAnnouncement || undefined,
        durationMs: Date.now() - start,
        extra: {
          credits_remaining: 0,
          wallet_balance: customer.walletBalance ?? 0,
          cost_per_hit: callPrice || 1,
          currency: customer.currency || 'INR',
          instant_checkout_url: checkoutUrl,
          payment_url: payUrl,
          telegram_bot: botUrl,
        },
      }));
    }

    const postChargeReqLeft = isCreditTracked
      ? Math.max(0, availableCredits - 1)
      : quotaResult.remainingDaily !== undefined
        ? quotaResult.remainingDaily
        : Math.max(0, customer.dailyRequestLimit - (quotaResult.dailyUsed || 0));

    const effectiveReqTotal = isCreditTracked
      ? Math.max(availableCredits, 1)
      : quotaResult.dailyLimit || customer.dailyRequestLimit || 5000;

    const unchangedReqLeft = isCreditTracked
      ? availableCredits
      : customer.dailyRequestLimit > 0
        ? Math.min(customer.dailyRequestLimit, postChargeReqLeft + 1)
        : postChargeReqLeft;

    let settled = false;
    let lastSettlement: BillingSettlementResult = {
      charged: false,
      reason: 'PENDING',
      reqLeft: unchangedReqLeft,
      reqTotal: effectiveReqTotal,
      walletBalance: customer.walletBalance ?? 0,
    };

    const onSettleBilling = async (
      eligibility: BillingEligibilityResult,
      isRefreshProtected: boolean
    ): Promise<BillingSettlementResult> => {
      if (settled) return lastSettlement;
      settled = true;

      if (customer.isSandbox) {
        creditCharged = false;
        creditSkipReason = 'SANDBOX_MODE';
        lastSettlement = {
          charged: false,
          reason: 'SANDBOX_MODE',
          reqLeft: postChargeReqLeft,
          reqTotal: effectiveReqTotal,
        };
        return lastSettlement;
      }

      // Refund / do not deduct credits if request failed, returned empty/invalid output, or hit Refresh Protection
      if (!eligibility.billable || isRefreshProtected) {
        creditCharged = false;
        creditSkipReason = eligibility.reason;
        if (quotaReserved) {
          await quotaEngine.refundReservation({ customerId: customer.customerId, apiId: route.id }).catch(() => {});
          quotaReserved = false;
        }
        lastSettlement = {
          charged: false,
          reason: eligibility.reason,
          reqLeft: unchangedReqLeft,
          reqTotal: effectiveReqTotal,
          walletBalance: customer.walletBalance ?? 0,
        };
        return lastSettlement;
      }

      // Billable desired output received: deduct credit / wallet atomically BEFORE sending headers & body
      if (isCreditTracked) {
        const db = mongoose.connection.db;
        const hitCost = callPrice > 0 ? callPrice : 1;
        if (db) {
          const filter =
            callPrice > 0
              ? { _id: new mongoose.Types.ObjectId(customer.customerId), walletBalance: { $gte: callPrice } }
              : { _id: new mongoose.Types.ObjectId(customer.customerId), credits: { $gte: 1 } };
          const updated = await db.collection('customers').findOneAndUpdate(
            filter,
            { $inc: { walletBalance: -hitCost, credits: -1 } },
            { returnDocument: 'after' }
          );
          if (updated) {
            const newBal = Math.max(0, Number(updated.walletBalance ?? 0));
            const newCredits = Math.max(0, Number(updated.credits ?? Math.floor(newBal / hitCost)));
            await db.collection('wallet_transactions').insertOne({
              customerId: customer.customerId,
              type: 'debit',
              amount: hitCost,
              balanceAfter: newBal,
              currency: customer.currency || 'INR',
              description: `API credit used: ${route.slug} (-1 credit / ${customer.currency || 'INR'} ${hitCost})`,
              apiId: route.id,
              apiSlug: route.slug,
              costPerHit: hitCost,
              creditsGranted: -1,
              createdBy: 'gateway',
              createdAt: new Date(),
              updatedAt: new Date(),
            });
            await redis.del(`auth:key:${customer.keyHash}`).catch(() => {});
            creditCharged = true;
            creditSkipReason = undefined;
            lastSettlement = {
              charged: true,
              reason: eligibility.reason,
              reqLeft: newCredits,
              reqTotal: effectiveReqTotal,
              walletBalance: newBal,
              costPerHit: hitCost,
            };
            return lastSettlement;
          }
        }
      }

      creditCharged = true;
      creditSkipReason = undefined;
      lastSettlement = {
        charged: true,
        reason: eligibility.reason,
        reqLeft: postChargeReqLeft,
        reqTotal: effectiveReqTotal,
        walletBalance: customer.walletBalance ?? 0,
      };
      return lastSettlement;
    };

    let proxyResult;
    try {
      if (customer.isSandbox) {
        proxyResult = ProxyEngine.serveSandboxResponse(res, route, {
          customerId: customer.customerId,
          developerTag: customer.developerTag || 'arjunkahar',
          reqLeft: postChargeReqLeft,
          reqTotal: effectiveReqTotal,
          expiresAt: customer.expiresAt,
          announcement: matchedAnnouncement || undefined,
        }, start);
      } else {
        proxyResult = await ProxyEngine.forwardRequest(req, res, route, {
          customerId: customer.customerId,
          developerTag: customer.developerTag || 'arjunkahar',
          reqLeft: postChargeReqLeft,
          reqTotal: effectiveReqTotal,
          expiresAt: customer.expiresAt,
          announcement: matchedAnnouncement || undefined,
          onSettleBilling,
        }, subPath, redis);
      }
      statusCode = proxyResult.statusCode;
      requestBytes = proxyResult.requestBytes;
      responseBytes = proxyResult.responseBytes;
      upstreamStatus = proxyResult.upstreamStatus;
      if (proxyResult.creditCharged !== undefined) {
        creditCharged = proxyResult.creditCharged;
      }
      if (proxyResult.creditSkipReason !== undefined) {
        creditSkipReason = proxyResult.creditSkipReason;
      }
    } finally {
      if (quotaReserved && !settled) {
        await quotaEngine.refundReservation({ customerId: customer.customerId, apiId: route.id }).catch(() => {});
        quotaReserved = false;
      }
      if (!isWalletMode) {
        await quotaEngine.releaseConcurrency(customer.customerId);
      }
      const totalBytes = requestBytes + responseBytes;
      if (totalBytes > 0) {
        await quotaEngine.recordBandwidth(customer.customerId, totalBytes);
      }
    }
  } catch (err: any) {
    const duration = Date.now() - start;
    if (err instanceof AppError) {
      statusCode = err.statusCode;
      errorCode = err.code;
      return res.status(err.statusCode).json(buildGatewayErrorResponse({
        code: err.code,
        message: err.message,
        details: err.details,
        developerTag: customer?.developerTag,
        reqLeft: customer?.dailyRequestLimit,
        reqTotal: customer?.dailyRequestLimit,
        expiresAt: customer?.expiresAt,
        durationMs: duration,
      }));
    }

    statusCode = 500;
    errorCode = 'GATEWAY_ERROR';
    console.error('[Gateway] Unexpected error:', err);
    return res.status(500).json(buildGatewayErrorResponse({
      code: 'GATEWAY_ERROR',
      message: 'Internal API Gateway error',
      developerTag: customer?.developerTag,
      reqLeft: customer?.dailyRequestLimit,
      reqTotal: customer?.dailyRequestLimit,
      expiresAt: customer?.expiresAt,
      durationMs: duration,
    }));
  } finally {
    const duration = Date.now() - start;
    const sourceIp = getClientIp(req);

    gatewayRequestsCounter.inc({ route: req.path, method: req.method, status_code: statusCode.toString() });
    gatewayLatencyHistogram.observe({ route: req.path, status_code: statusCode.toString() }, duration / 1000);
    AbuseScorer.recordOutcome(customer, statusCode, sourceIp, req.originalUrl, redis).catch(() => {});

    // Live Telemetry Event Stream Broadcast
    redis.publish(
      'pubsub:realtime',
      JSON.stringify({
        event: 'traffic',
        payload: {
          requestId,
          method: req.method,
          endpoint: req.originalUrl,
          sourceIp,
          statusCode,
          durationMs: duration,
          customerUsername: customer ? customer.username : 'Anonymous',
          keyPrefix: customer ? customer.keyPrefix : 'none',
          timestamp: new Date().toISOString(),
        },
      })
    ).catch(() => {});

    if (customerId && apiId) {
      const logEntry = JSON.stringify({
        requestId,
        customerId,
        apiId,
        method: req.method,
        endpoint: req.originalUrl,
        sourceIp,
        statusCode,
        upstreamStatus,
        durationMs: duration,
        requestBytes,
        responseBytes,
        timestamp: new Date().toISOString(),
        errorCode,
        creditCharged,
        creditSkipReason,
        userAgent: req.headers['user-agent'],
      });
      redis.lpush('queue:request_logs', logEntry).catch(() => {});
    }
  }
});

async function bootstrap() {
  console.log('==================================================');
  console.log('       ARJUN API MANAGER — API GATEWAY SERVICE    ');
  console.log(`       Listening on Port: ${config.port}           `);
  console.log('==================================================');

  try {
    await mongoose.connect(config.database.uri, {
      maxPoolSize: config.database.maxPoolSize,
    });
    console.log('[Gateway] MongoDB connected');

    const RedisConstructor: any = (RedisMock as any).default || RedisMock;
    if (process.env.REDIS_MOCK === 'true' || config.env === 'development') {
      console.log('[Gateway] Using in-memory Redis store (ioredis-mock)');
      redis = new RedisConstructor() as Redis;
    } else {
      try {
        const client = new Redis({
          host: config.redis.host,
          port: config.redis.port,
          password: config.redis.password,
          db: config.redis.db,
          keyPrefix: config.redis.keyPrefix,
          lazyConnect: true,
          retryStrategy: () => null,
          maxRetriesPerRequest: 1,
          connectTimeout: 1000,
        });
        await client.connect();
        await client.ping();
        redis = client;
        console.log('[Gateway] Redis connected');
      } catch (err: any) {
        console.warn(`[Gateway] Redis unavailable (${err.message}) — falling back to in-memory store`);
        redis = new RedisConstructor() as Redis;
      }
    }

    keyValidator = new KeyValidator(redis);
    routeResolver = new RouteResolver(redis);
    quotaEngine = new QuotaEngine(redis);

    app.listen(config.port, () => {
      console.log(`[Gateway] Arjun API Gateway is actively proxying on port ${config.port}`);
    });
  } catch (err) {
    console.error('[Gateway] Fatal startup error:', err);
    process.exit(1);
  }
}

bootstrap();
