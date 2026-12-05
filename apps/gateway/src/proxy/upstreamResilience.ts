import type { Redis } from 'ioredis';
import { decryptSecret } from '@arjun/shared';
import type { RouteConfig } from '../routing/routeResolver.js';

interface CircuitState {
  failures: number;
  openedAt: number;
}

const localCircuits = new Map<string, CircuitState>();
let poolRoundRobinCounter = 0;

export class UpstreamResilience {
  /**
   * Checks whether the circuit breaker for a given upstream base URL is currently OPEN.
   * Transitions automatically to HALF-OPEN after resetTimeoutMs.
   */
  static async isCircuitOpen(
    upstreamBaseUrl: string,
    route: RouteConfig,
    redis?: Redis
  ): Promise<boolean> {
    const cfg = route.circuitBreaker;
    if (!cfg?.enabled) return false;

    const resetMs = cfg.resetTimeoutMs || 30000;
    const key = `gateway:cb:${upstreamBaseUrl}`;

    try {
      if (redis) {
        const raw = await redis.get(key);
        if (raw) {
          const parsed: CircuitState = JSON.parse(raw);
          if (parsed.openedAt > 0) {
            if (Date.now() - parsed.openedAt < resetMs) {
              return true;
            }
            // Half-open window reached
            return false;
          }
        }
      }
    } catch {}

    const local = localCircuits.get(upstreamBaseUrl);
    if (local && local.openedAt > 0) {
      if (Date.now() - local.openedAt < resetMs) {
        return true;
      }
    }
    return false;
  }

  static async recordSuccess(upstreamBaseUrl: string, redis?: Redis): Promise<void> {
    localCircuits.delete(upstreamBaseUrl);
    if (redis) {
      await redis.del(`gateway:cb:${upstreamBaseUrl}`).catch(() => {});
    }
  }

  static async recordFailure(
    upstreamBaseUrl: string,
    route: RouteConfig,
    redis?: Redis
  ): Promise<void> {
    const cfg = route.circuitBreaker;
    if (!cfg?.enabled) return;

    const threshold = cfg.failureThreshold || 5;
    const resetMs = cfg.resetTimeoutMs || 30000;
    const current = localCircuits.get(upstreamBaseUrl) || { failures: 0, openedAt: 0 };
    current.failures += 1;
    if (current.failures >= threshold) {
      current.openedAt = Date.now();
    }
    localCircuits.set(upstreamBaseUrl, current);

    if (redis) {
      const ttlSec = Math.max(10, Math.ceil((resetMs * 2) / 1000));
      await redis
        .set(`gateway:cb:${upstreamBaseUrl}`, JSON.stringify(current), 'EX', ttlSec)
        .catch(() => {});
    }
  }

  /**
   * Builds an ordered list of candidate target URLs (primary + enabled backup upstreams).
   */
  static buildCandidateTargets(
    route: RouteConfig,
    primaryUrl: string,
    subPath?: string
  ): { baseUrl: string; targetUrl: string; isBackup: boolean }[] {
    const candidates: { baseUrl: string; targetUrl: string; isBackup: boolean }[] = [
      {
        baseUrl: route.upstreamBaseUrl.replace(/\/$/, ''),
        targetUrl: primaryUrl,
        isBackup: false,
      },
    ];

    const backups = (route.backupUpstreams || [])
      .filter((b) => b && b.enabled && b.url)
      .sort((a, b) => (a.priority || 1) - (b.priority || 1));

    const primaryParsed = new URL(primaryUrl);

    for (const backup of backups) {
      try {
        const cleanBase = backup.url.replace(/\/$/, '');
        let pathPart = backup.path !== undefined ? backup.path : primaryParsed.pathname;
        if (subPath && backup.path !== undefined) {
          const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
          pathPart = pathPart ? `${pathPart.replace(/\/$/, '')}${cleanSub}` : cleanSub;
        }
        if (!pathPart.startsWith('/')) pathPart = `/${pathPart}`;

        const backupUrl = new URL(`${cleanBase}${pathPart}`);
        for (const [k, v] of primaryParsed.searchParams.entries()) {
          if (!backupUrl.searchParams.has(k)) {
            backupUrl.searchParams.set(k, v);
          }
        }
        candidates.push({
          baseUrl: cleanBase,
          targetUrl: backupUrl.toString(),
          isBackup: true,
        });
      } catch {}
    }

    return candidates;
  }

  /**
   * Selects a provider credential from the upstream key pool (round-robin rotation)
   * or falls back to the route's primary authConfig credential.
   */
  static selectCredential(
    route: RouteConfig,
    attemptOffset = 0,
    fallbackSecret?: string
  ): string | undefined {
    const pool = (route.upstreamKeyPool || []).filter((k) => k && k.enabled && k.encryptedCredential);
    if (pool.length === 0) {
      return fallbackSecret;
    }

    const idx = (poolRoundRobinCounter++ + attemptOffset) % pool.length;
    const entry = pool[idx];
    try {
      return decryptSecret(entry.encryptedCredential);
    } catch {
      return fallbackSecret;
    }
  }
}
