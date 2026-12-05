import { Router } from 'express';
import { requireAdminAuth, requireSuperAdmin, AuthenticatedAdminRequest } from '../../middleware/adminAuth.js';
import { Administrator, Customer } from '../../database/models/index.js';
import { CreateResellerSchema, UpdateResellerSchema } from '@arjun/schemas';
import { hashPassword, sendSuccess, ConflictError, NotFoundError } from '@arjun/shared';
import { logAdminAction } from '../../services/audit.service.js';

const router = Router();

router.use(requireAdminAuth);
router.use(requireSuperAdmin);

router.get('/', async (_req, res, next) => {
  try {
    const resellers = await Administrator.find({ role: 'reseller' })
      .select('-passwordHash -totpSecretEncrypted -backupCodesHashed')
      .sort({ createdAt: -1 })
      .lean();

    const counts = await Customer.aggregate([
      { $match: { resellerId: { $exists: true, $ne: null }, status: { $ne: 'deleted' } } },
      { $group: { _id: '$resellerId', count: { $sum: 1 } } },
    ]);
    const countMap = new Map(counts.map((c) => [c._id, c.count]));

    const enriched = resellers.map((r) => ({
      ...r,
      customerCount: countMap.get(r._id.toString()) || 0,
    }));

    return sendSuccess(res, enriched);
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const validated = CreateResellerSchema.parse(req.body);
    const uname = validated.username.toLowerCase().trim();
    const existing = await Administrator.findOne({ username: uname });
    if (existing) {
      throw new ConflictError(`Administrator or reseller '${uname}' already exists.`);
    }

    const passwordHash = await hashPassword(validated.password);
    const reseller = await Administrator.create({
      username: uname,
      passwordHash,
      role: 'reseller',
      isActive: true,
      failedLoginAttempts: 0,
      resellerConfig: {
        creditBalance: validated.creditBalance,
        maxCustomers: validated.maxCustomers,
        defaultDeveloperTag: validated.defaultDeveloperTag,
        allowedApiIds: validated.allowedApiIds,
        commissionPercent: validated.commissionPercent,
      },
    });

    await logAdminAction({
      administratorId: req.admin!.id,
      administratorUsername: req.admin!.username,
      action: 'RESELLER_CREATED',
      resourceType: 'administrator',
      resourceId: reseller._id.toString(),
      sourceIp: req.ip || '127.0.0.1',
      afterState: { username: uname, resellerConfig: reseller.resellerConfig },
    });

    const sanitized = reseller.toObject();
    delete (sanitized as any).passwordHash;
    return sendSuccess(res, sanitized, 'Reseller account created successfully', 201);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const validated = UpdateResellerSchema.parse(req.body);
    const reseller = await Administrator.findOne({ _id: req.params.id, role: 'reseller' });
    if (!reseller) throw new NotFoundError('Reseller not found');

    if (validated.isActive !== undefined) reseller.isActive = validated.isActive;
    const cfg = reseller.resellerConfig || {
      creditBalance: 0,
      maxCustomers: 50,
      defaultDeveloperTag: 'arjunkahar',
      allowedApiIds: ['*'],
      commissionPercent: 0,
    };

    if (validated.creditBalance !== undefined) cfg.creditBalance = validated.creditBalance;
    if (validated.addCredits !== undefined) cfg.creditBalance = Math.max(0, (cfg.creditBalance || 0) + validated.addCredits);
    if (validated.maxCustomers !== undefined) cfg.maxCustomers = validated.maxCustomers;
    if (validated.defaultDeveloperTag !== undefined) cfg.defaultDeveloperTag = validated.defaultDeveloperTag;
    if (validated.allowedApiIds !== undefined) cfg.allowedApiIds = validated.allowedApiIds;
    if (validated.commissionPercent !== undefined) cfg.commissionPercent = validated.commissionPercent;

    reseller.resellerConfig = cfg;
    reseller.markModified('resellerConfig');
    await reseller.save();

    const sanitized = reseller.toObject();
    delete (sanitized as any).passwordHash;
    return sendSuccess(res, sanitized, 'Reseller configuration updated');
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req: AuthenticatedAdminRequest, res, next) => {
  try {
    const deleted = await Administrator.findOneAndDelete({ _id: req.params.id, role: 'reseller' });
    if (!deleted) throw new NotFoundError('Reseller not found');
    return sendSuccess(res, null, 'Reseller deleted');
  } catch (err) {
    next(err);
  }
});

export default router;
