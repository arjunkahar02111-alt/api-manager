import type { Request } from 'express';
import type { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { request } from 'undici';
import { ForbiddenError } from '@arjun/shared';
import type { AuthenticatedCustomerContext } from '../authentication/keyValidator.js';

interface GeoLookupResult {
  countryCode?: string;
  isDatacenter?: boolean;
}

function isLocalOrPrivateIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  return false;
}

export class GeoFencingGuard {
  /**
   * Enforces country allow/block lists and optional VPN/Datacenter ASN blocking.
   * Uses edge headers (CF-IPCountry / X-Geo-Country) first, then Redis-cached IP lookup.
   * Fails open on external lookup timeouts so legitimate traffic is never stalled.
   */
  static async enforce(
    req: Request,
    customer: AuthenticatedCustomerContext,
    clientIp: string,
    redis: Redis
  ): Promise<void> {
    const allowed = (customer.allowedCountries || []).map((c) => c.toUpperCase());
    const blocked = (customer.blockedCountries || []).map((c) => c.toUpperCase());
    const blockDc = Boolean(customer.blockVpnDatacenter);

    if (allowed.length === 0 && blocked.length === 0 && !blockDc) {
      return;
    }

    if (isLocalOrPrivateIp(clientIp)) {
      return;
    }

    const headerCountry = (
      (req.headers['cf-ipcountry'] as string) ||
      (req.headers['x-geo-country'] as string) ||
      (req.headers['x-country-code'] as string) ||
      ''
    )
      .trim()
      .toUpperCase();

    let geo: GeoLookupResult = headerCountry && headerCountry !== 'XX' ? { countryCode: headerCountry } : {};

    if (!geo.countryCode || blockDc) {
      const cacheKey = `geo:ip:${clientIp}`;
      try {
        const cached = await redis.get(cacheKey);
        if (cached) {
          geo = { ...JSON.parse(cached), ...(geo.countryCode ? { countryCode: geo.countryCode } : {}) };
        } else {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1500);
          try {
            const resp = await request(
              `http://ip-api.com/json/${encodeURIComponent(clientIp)}?fields=status,countryCode,hosting,proxy`,
              { method: 'GET', signal: controller.signal }
            );
            const data = (await resp.body.json()) as any;
            if (data && data.status === 'success') {
              geo = {
                countryCode: (data.countryCode || geo.countryCode || '').toUpperCase() || undefined,
                isDatacenter: Boolean(data.hosting || data.proxy),
              };
              await redis.set(cacheKey, JSON.stringify(geo), 'EX', 86400).catch(() => {});
            }
          } finally {
            clearTimeout(timer);
          }
        }
      } catch {
        // Fail-open if geo service is unreachable
      }
    }

    if (blockDc && geo.isDatacenter) {
      throw new ForbiddenError(
        'Access blocked: VPN, proxy, or datacenter IP addresses are not permitted for this API key.',
        'DATACENTER_IP_BLOCKED'
      );
    }

    if (geo.countryCode) {
      if (blocked.includes(geo.countryCode)) {
        throw new ForbiddenError(
          `Access restricted from region ${geo.countryCode}.`,
          'GEO_BLOCKED'
        );
      }
      if (allowed.length > 0 && !allowed.includes(geo.countryCode)) {
        throw new ForbiddenError(
          `Access permitted only from allowed regions (${allowed.join(', ')}).`,
          'GEO_BLOCKED'
        );
      }
    }
  }
}

export class AbuseScorer {
  /**
   * Tracks anomalous error/enumeration bursts in Redis sliding windows and
   * updates customer riskScore + records SecurityIncident on sustained abuse.
   */
  static async recordOutcome(
    customer: AuthenticatedCustomerContext | null,
    statusCode: number,
    sourceIp: string,
    endpoint: string,
    redis: Redis
  ): Promise<void> {
    if (!customer) return;

    const totalKey = `abuse:total:${customer.customerId}`;
    const errKey = `abuse:err:${customer.customerId}`;
    const cooldownKey = `abuse:alerted:${customer.customerId}`;

    try {
      const total = await redis.incr(totalKey);
      if (total === 1) await redis.expire(totalKey, 300);

      if (statusCode === 404 || statusCode === 400 || statusCode === 422 || statusCode >= 500) {
        const errors = await redis.incr(errKey);
        if (errors === 1) await redis.expire(errKey, 300);

        if (total >= 30 && errors / total >= 0.8) {
          const alreadyAlerted = await redis.get(cooldownKey);
          if (!alreadyAlerted) {
            await redis.set(cooldownKey, '1', 'EX', 600);
            const db = mongoose.connection.db;
            if (db) {
              await db.collection('customers').updateOne(
                { _id: new mongoose.Types.ObjectId(customer.customerId) },
                { $inc: { riskScore: 15 } }
              );
              await db.collection('security_incidents').insertOne({
                incidentType: 'PROTOCOL_ABUSE',
                severity: 'MEDIUM',
                sourceIp,
                customerId: customer.customerId,
                customerUsername: customer.username,
                keyPrefix: customer.keyPrefix,
                endpoint,
                actionTaken: 'RISK_SCORE_INCREMENTED',
                details: { totalIn5Min: total, errorsIn5Min: errors },
                createdAt: new Date(),
              });
            }
          }
        }
      }
    } catch {}
  }
}
