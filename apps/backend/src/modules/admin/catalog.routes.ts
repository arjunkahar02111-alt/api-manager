import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAdminAuth, requireSuperAdmin, AuthenticatedAdminRequest } from '../../middleware/adminAuth.js';
import { CatalogService } from '../../services/catalog.service.js';
import { ApiValidationRunner } from '../../services/apiValidationRunner.js';
import { ApiCatalog } from '../../database/models/index.js';
import { safeRedisDel } from '../../services/redis.service.js';
import { CreateApiCatalogSchema, ValidateApiInputSchema } from '@arjun/schemas';
import { sendSuccess, encryptSecret, NotFoundError, UniversalRequestAnalyzer, ValidationError } from '@arjun/shared';
import importerRoutes from './importer.routes.js';

const router = Router();

router.use(requireAdminAuth);
router.use('/import', importerRoutes);
router.use('/', importerRoutes);

router.get('/', async (req, res, next) => {
  try {
    const apis = await CatalogService.listApis({
      category: req.query.category as string,
      status: req.query.status as string,
      search: req.query.search as string,
    });
    return sendSuccess(res, apis);
  } catch (err) {
    next(err);
  }
});

router.post('/diagnose', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const body = req.body || {};
    let analyzed: any = null;
    let validationOpts: any;

    if (typeof body.rawInput === 'string' && body.rawInput.trim()) {
      analyzed = UniversalRequestAnalyzer.analyze(
        body.rawInput.trim(),
        body.inputType || 'auto',
        body.sampleRequest
      );

      let authConfig = body.authConfig || analyzed.authConfig;
      const secretVal =
        body.credentialValue ||
        authConfig?.credentialValue ||
        analyzed.parameterMappings?.find((m: any) => m.isProviderCredential && m.staticValue)?.staticValue;

      if (authConfig && secretVal) {
        authConfig = {
          ...authConfig,
          encryptedCredential: encryptSecret(String(secretVal)),
        };
      }

      validationOpts = {
        name: body.name || analyzed.name,
        upstreamBaseUrl: body.upstreamBaseUrl || analyzed.upstreamBaseUrl,
        upstreamPath: body.upstreamPath ?? analyzed.upstreamPath,
        method: body.method || analyzed.method,
        authConfig,
        parameterMappings: body.parameterMappings || analyzed.parameterMappings,
        requestBodyType: body.requestBodyType || analyzed.requestBodyType,
        sampleBody: body.sampleBody !== undefined ? body.sampleBody : analyzed.sampleBody,
        sampleQueryParams: body.sampleQueryParams || analyzed.sampleQueryParams,
        samplePathParams: body.samplePathParams,
        sampleHeaders: body.sampleHeaders || analyzed.sampleHeaders,
        timeoutMs: body.timeoutMs || 15000,
      };
    } else {
      const validated = ValidateApiInputSchema.parse(body);
      let authConfig = validated.authConfig;
      if (authConfig?.credentialValue) {
        authConfig = {
          ...authConfig,
          encryptedCredential: encryptSecret(authConfig.credentialValue),
        };
      }
      validationOpts = {
        name: validated.name,
        upstreamBaseUrl: validated.upstreamBaseUrl,
        upstreamPath: validated.upstreamPath,
        method: validated.method,
        authConfig,
        parameterMappings: validated.parameterMappings as any,
        requestBodyType: validated.requestBodyType,
        sampleBody: validated.sampleBody,
        sampleQueryParams: validated.sampleQueryParams,
        samplePathParams: validated.samplePathParams,
        sampleHeaders: validated.sampleHeaders,
        timeoutMs: validated.timeoutMs,
      };
    }

    const report = await ApiValidationRunner.runValidation(validationOpts);
    return sendSuccess(res, { analyzed, report }, 'API diagnosis & live test completed');
  } catch (err) {
    next(err);
  }
});

router.post('/auto-connect', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const targetUrl = (req.body.targetUrl || req.body.url || '').trim();
    const name = req.body.name;
    const category = req.body.category;
    if (!targetUrl || typeof targetUrl !== 'string') {
      return res.status(400).json({ success: false, error: { message: 'Target API URL is required' } });
    }

    let validationReport = req.body.validationReport;
    if (req.body.requireLiveTest) {
      const analyzed = UniversalRequestAnalyzer.analyze(targetUrl);
      let authConfig = analyzed.authConfig;
      const secretVal = analyzed.parameterMappings?.find((m: any) => m.isProviderCredential && m.staticValue)?.staticValue;
      if (authConfig && secretVal) {
        authConfig = { ...authConfig, encryptedCredential: encryptSecret(String(secretVal)) };
      }
      validationReport = await ApiValidationRunner.runValidation({
        name: name || analyzed.name,
        upstreamBaseUrl: analyzed.upstreamBaseUrl,
        upstreamPath: analyzed.upstreamPath,
        method: req.body.method || analyzed.method,
        authConfig,
        parameterMappings: analyzed.parameterMappings,
        requestBodyType: analyzed.requestBodyType,
        sampleBody: req.body.sampleBody !== undefined ? req.body.sampleBody : analyzed.sampleBody,
        sampleQueryParams: req.body.sampleQueryParams || analyzed.sampleQueryParams,
        samplePathParams: req.body.samplePathParams,
        sampleHeaders: req.body.sampleHeaders || analyzed.sampleHeaders,
        timeoutMs: 15000,
      });
      if (validationReport.status !== 'PASS') {
        throw new ValidationError(
          validationReport.diagnosisSummary || 'Live API test failed. Only verified APIs with passing output can be deployed.',
          validationReport
        );
      }
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const api = await CatalogService.autoConnectApi(
      targetUrl,
      name,
      category,
      req.admin!.id,
      req.admin!.username,
      clientIp,
      validationReport
    );
    return sendSuccess(res, api, 'API auto-connected and deployed to gateway successfully', 201);
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const validated = CreateApiCatalogSchema.parse(req.body);
    if (validated.requireLiveTest) {
      const report = await ApiValidationRunner.runValidation({
        name: validated.name,
        upstreamBaseUrl: validated.upstreamBaseUrl,
        upstreamPath: validated.upstreamPath,
        method: validated.allowedMethods[0] || 'GET',
        authConfig: validated.authConfig as any,
        parameterMappings: (validated.parameterMappings as any) || [],
        requestBodyType: validated.requestBodyType,
        timeoutMs: validated.timeoutMs,
      });
      if (report.status !== 'PASS') {
        throw new ValidationError(
          report.diagnosisSummary || 'Live upstream connectivity test failed. Fix configuration and re-test before creating API.',
          report
        );
      }
      (validated as any).validationStatus = 'PASS';
      (validated as any).lastValidationReport = report;
      (validated as any).sampleResponse = report.sampleResponseSnippet;
    }
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const api = await CatalogService.createApi(validated, req.admin!.id, req.admin!.username, clientIp);
    return sendSuccess(res, api, 'API catalog endpoint created', 201);
  } catch (err) {
    next(err);
  }
});

router.post('/bulk-pricing', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const { apiIds, pricePerCall } = req.body || {};
    const price = Math.max(0, Number(pricePerCall) || 0);
    const filter = Array.isArray(apiIds) && apiIds.length > 0 ? { _id: { $in: apiIds } } : {};
    const apis = await ApiCatalog.find(filter).select('_id gatewayPath').lean();
    await ApiCatalog.updateMany(filter, { $set: { pricePerCall: price } });
    await safeRedisDel('gateway:catalog');
    for (const a of apis) {
      if (a.gatewayPath) await safeRedisDel(`gateway:api:${a.gatewayPath}`);
    }
    return sendSuccess(res, { updated: apis.length, pricePerCall: price }, `Updated ${apis.length} APIs to ${price > 0 ? `₹${price}/hit` : 'FREE'}`);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const api = await CatalogService.getApiById(req.params.id as string);
    return sendSuccess(res, api);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const updated = await CatalogService.updateApi(req.params.id as string, req.body, req.admin!.id, req.admin!.username, clientIp);
    return sendSuccess(res, updated, 'API endpoint updated');
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    await CatalogService.deleteApi(req.params.id as string, req.admin!.id, req.admin!.username, clientIp);
    return sendSuccess(res, null, 'API endpoint deleted');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/test', async (req, res, next) => {
  try {
    const testResult = await CatalogService.testConnectivity(req.params.id as string);
    return sendSuccess(res, testResult, 'Upstream connectivity tested');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/enable', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const updated = await CatalogService.toggleStatus(req.params.id as string, 'active', req.admin!.id, req.admin!.username, clientIp);
    return sendSuccess(res, updated, 'API endpoint enabled');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/disable', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const updated = await CatalogService.toggleStatus(req.params.id as string, 'disabled', req.admin!.id, req.admin!.username, clientIp);
    return sendSuccess(res, updated, 'API endpoint disabled');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/key-pool', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const { label, credential, weight } = req.body || {};
    if (!credential || typeof credential !== 'string') {
      return res.status(400).json({ success: false, error: { message: 'credential is required' } });
    }
    const api = await ApiCatalog.findById(req.params.id);
    if (!api) throw new NotFoundError('API endpoint not found');

    const entry = {
      id: `pool_${crypto.randomBytes(4).toString('hex')}`,
      label: label || 'Pool Key',
      encryptedCredential: encryptSecret(credential.trim()),
      credentialPrefix: `${credential.trim().slice(0, 4)}...${credential.trim().slice(-4)}`,
      enabled: true,
      weight: Number(weight) || 1,
    };
    api.upstreamKeyPool = [...(api.upstreamKeyPool || []), entry];
    api.markModified('upstreamKeyPool');
    await api.save();

    await safeRedisDel(`gateway:api:${api.gatewayPath}`);
    return sendSuccess(res, api, 'Upstream pool key added');
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/key-pool/:keyId', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const api = await ApiCatalog.findById(req.params.id);
    if (!api) throw new NotFoundError('API endpoint not found');

    api.upstreamKeyPool = (api.upstreamKeyPool || []).filter((k: any) => k.id !== req.params.keyId);
    api.markModified('upstreamKeyPool');
    await api.save();

    await safeRedisDel(`gateway:api:${api.gatewayPath}`);
    return sendSuccess(res, api, 'Upstream pool key removed');
  } catch (err) {
    next(err);
  }
});

router.post('/:id/reset-circuit', requireSuperAdmin, async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const api = await ApiCatalog.findById(req.params.id).lean();
    if (!api) throw new NotFoundError('API endpoint not found');

    await safeRedisDel(`gateway:cb:${api.upstreamBaseUrl.replace(/\/$/, '')}`);
    for (const b of api.backupUpstreams || []) {
      if (b?.url) await safeRedisDel(`gateway:cb:${b.url.replace(/\/$/, '')}`);
    }
    return sendSuccess(res, null, 'Circuit breakers reset for all upstreams');
  } catch (err) {
    next(err);
  }
});

export default router;
