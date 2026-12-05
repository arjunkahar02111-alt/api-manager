import { Router } from 'express';
import mongoose from 'mongoose';
import { ApiCatalog, Incident, Announcement } from '../../database/models/index.js';
import { MaintenanceService } from '../../services/maintenance.service.js';
import { getRedisClient } from '../../services/redis.service.js';
import { sendSuccess } from '@arjun/shared';

const router = Router();

router.get('/', async (_req, res, next) => {
  try {
    const mongoOk = mongoose.connection.readyState === 1;
    let redisOk = false;
    try {
      redisOk = (await getRedisClient().ping()) === 'PONG';
    } catch {
      redisOk = false;
    }

    const maintenance = await MaintenanceService.getStatus();
    const apis = await ApiCatalog.find({ status: { $ne: 'disabled' } })
      .select('name slug gatewayPath category version status healthCheck')
      .sort({ category: 1, name: 1 })
      .lean();

    const incidents = await Incident.find()
      .select('incidentId title severity status affectedApis startedAt resolvedAt summary')
      .sort({ startedAt: -1 })
      .limit(10)
      .lean();

    const announcements = await Announcement.find({
      status: 'active',
      targetScope: 'global',
    })
      .select('announcementId title message severity type publishedAt')
      .sort({ priority: -1, createdAt: -1 })
      .limit(5)
      .lean();

    const hasOpenIncident = incidents.some((i: any) => i.status !== 'resolved');
    const overallStatus = maintenance.global || maintenance.gateway
      ? 'maintenance'
      : !mongoOk || hasOpenIncident
        ? 'degraded'
        : 'operational';

    return sendSuccess(res, {
      overallStatus,
      services: {
        gateway: maintenance.gateway ? 'maintenance' : 'operational',
        database: mongoOk ? 'operational' : 'degraded',
        cache: redisOk ? 'operational' : 'degraded',
      },
      maintenance,
      apis: apis.map((a: any) => ({
        id: a._id.toString(),
        name: a.name,
        slug: a.slug,
        gatewayPath: `/v1${a.gatewayPath}`,
        category: a.category,
        version: a.version,
        status: a.status,
        healthStatus: a.healthCheck?.lastStatus || 'unknown',
        lastLatencyMs: a.healthCheck?.lastLatencyMs,
        uptimePercentage: a.healthCheck?.uptimePercentage ?? 100,
        lastCheckedAt: a.healthCheck?.lastCheckedAt,
      })),
      incidents,
      announcements,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
