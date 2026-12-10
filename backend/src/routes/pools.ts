/**
 * Asset pools + shared (pool / platform-scoped) manual STIG answers.
 *
 *   Pools (role groups — Domain Controllers, Web Servers, Build Servers…):
 *     GET    /api/pools                              list pools (+ member counts)
 *     POST   /api/pools                              create
 *     GET    /api/pools/:id                          detail (+ members)
 *     PATCH  /api/pools/:id                          update
 *     DELETE /api/pools/:id                          archive
 *     POST   /api/pools/:id/members                  add machines {machineIds}
 *     DELETE /api/pools/:id/members/:machineId       remove a machine
 *     GET    /api/pools/:id/answers                  list pool manual answers
 *     PUT    /api/pools/:id/answers/:controlId       upsert + apply a pool answer
 *     DELETE /api/pools/:id/answers/:controlId       remove + revert a pool answer
 *
 *   Platforms (derived: azure / arc / arc-<cloud>):
 *     GET    /api/pools/platforms                    list platforms (+ counts)
 *     GET    /api/pools/platforms/:platform/answers  list platform answers
 *     PUT    /api/pools/platforms/:platform/answers/:controlId  upsert + apply
 *     DELETE /api/pools/platforms/:platform/answers/:controlId  remove + revert
 *
 * Pool administration requires `collection:manage`; authoring answers requires
 * `findings:write`.
 */
import { Router } from 'express';
import { In } from 'typeorm';
import { z } from 'zod';
import { AppDataSource } from '../database/dataSource';
import { AssetPoolEntity } from '../models/AssetPool';
import { AssetPoolMemberEntity } from '../models/AssetPoolMember';
import { ManualAnswerEntity } from '../models/ManualAnswer';
import { MachineEntity } from '../models/Machine';
import { requirePermission } from '../middleware/authz';
import { recordAudit } from '../auth';
import { createError } from '../middleware/errorHandler';
import {
  machineIdsForScope, upsertAndApplyManualAnswer, revertManualAnswer, isManualStatus,
  reconcileAllAnswers, saveSharedAnswer,
} from '../services/manualAnswers';
import { answerTransaction, poolPath, validatePoolParent } from '../services/assessmentHierarchy';
import { previewSharedAssessment } from '../services/assessmentPreview';
import { platformOf, platformLabel } from '../utils/platform';
import { floorAverage } from '../services/complianceScore';
import { loadMachineCompliance } from '../services/machineCompliance';

const router = Router();

const MOCK = () => process.env.MOCK_MODE === 'true';
const globalScope = async () => [];
const poolSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(10000).nullable().optional(),
  role: z.string().max(200).nullable().optional(),
  parentId: z.uuid().nullable().optional(),
  selectionMode: z.enum(['explicit', 'tag']).optional(),
  tagRule: z.record(z.string().min(1), z.string().min(1)).nullable().optional(),
  machineIds: z.array(z.uuid()).max(10000).optional(),
});
const answerSchema = z.object({
  controlId: z.string().min(1).max(1000),
  status: z.enum(['open', 'not_a_finding', 'not_applicable', 'not_reviewed']),
  comments: z.string().max(100000),
  findingDetails: z.string().trim().min(1, 'Assessment evidence is required').max(100000),
});

router.param('id', (_req, _res, next, value: string) => {
  if (!z.uuid().safeParse(value).success) return next(createError('Invalid scope id', 400, 'VALIDATION_ERROR'));
  next();
});

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw createError(result.error.issues.map((i) => i.message).join('; '), 400, 'VALIDATION_ERROR');
  return result.data;
}

function ensureDb(): void {
  if (MOCK() || !AppDataSource.isInitialized) {
    throw createError('Assessment hierarchy requires database-backed mode; it is unavailable in demo mode or before database initialization', 503, 'DATABASE_REQUIRED');
  }
}

interface PoolRollup {
  total: number; open: number;
  catIOpen: number; catIIOpen: number; catIIIOpen: number;
  notAFinding: number; notApplicable: number; notReviewed: number;
  notEvaluated: number;
  staleEvidence: number;
}

function emptyRollup(): PoolRollup {
  return {
    total: 0, open: 0, catIOpen: 0, catIIOpen: 0, catIIIOpen: 0,
    notAFinding: 0, notApplicable: 0, notReviewed: 0,
    notEvaluated: 0,
    staleEvidence: 0,
  };
}

/** Tally member findings into a CAT I/II/III severity rollup. */
async function poolCompliance(machines: MachineEntity[]) {
  const r = emptyRollup();
  const details = await loadMachineCompliance(AppDataSource, machines);
  for (const detail of details.values()) {
    const b = detail.breakdown;
    r.total += b.expectedRules ?? detail.findings.length;
    r.open += b.open;
    r.notAFinding += b.notAFinding;
    r.notApplicable += b.notApplicable;
    r.notReviewed += b.notReviewed;
    r.notEvaluated += b.notEvaluated;
    r.staleEvidence += b.staleEvidence;
    for (const f of detail.findings) {
      if (f.status !== 'open') continue;
      if (f.severity === 'high') r.catIOpen++;
      else if (f.severity === 'medium') r.catIIOpen++;
      else r.catIIIOpen++;
    }
  }
  return {
    rollup: r,
    avgScore: floorAverage([...details.values()].map((detail) => detail.breakdown.score)),
    details,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Platforms (literal path declared before /:id so it wins)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/platforms', requirePermission('dashboard:read', globalScope), async (_req, res, next) => {
  try {
    ensureDb();
    const machines = await AppDataSource.getRepository(MachineEntity).find({ where: { isActive: true } });
    const counts = new Map<string, number>();
    for (const m of machines) {
      const key = platformOf(m);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const answerRepo = AppDataSource.getRepository(ManualAnswerEntity);
    const data = await Promise.all(
      Array.from(counts.entries()).map(async ([key, machineCount]) => ({
        key,
        label: platformLabel(key),
        machineCount,
        answerCount: await answerRepo.count({ where: { scopeType: 'platform', scopeId: key } }),
      })),
    );
    res.json({ data: data.sort((a, b) => a.key.localeCompare(b.key)) });
  } catch (err) { next(err); }
});

router.get('/platforms/:platform/answers', requirePermission('dashboard:read', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const rows = await AppDataSource.getRepository(ManualAnswerEntity).find({
      where: { scopeType: 'platform', scopeId: req.params.platform },
    });
    res.json({ data: rows });
  } catch (err) { next(err); }
});

router.put('/platforms/:platform/answers/:controlId', requirePermission('findings:write', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const { status, comments, findingDetails } = req.body ?? {};
    if (!isManualStatus(status)) {
      return next(createError('status must be open | not_a_finding | not_applicable | not_reviewed', 400, 'VALIDATION_ERROR'));
    }
    const result = await upsertAndApplyManualAnswer(AppDataSource, {
      scopeType: 'platform',
      scopeId: req.params.platform,
      controlId: req.params.controlId,
      status,
      comments,
      findingDetails,
      answeredBy: req.principal?.objectId ?? null,
    });
    await recordAudit(req, {
      action: 'manualAnswer.platform.upserted',
      entityType: 'manual_answer',
      entityId: result.answer.id,
      after: { platform: req.params.platform, controlId: req.params.controlId, status, applied: result.applied },
      result: 'Success',
    });
    res.json({ answer: result.answer, applied: result.applied });
  } catch (err) { next(err); }
});

router.delete('/platforms/:platform/answers/:controlId', requirePermission('findings:write', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const reverted = await revertManualAnswer(AppDataSource, 'platform', req.params.platform, req.params.controlId);
    await recordAudit(req, {
      action: 'manualAnswer.platform.removed',
      entityType: 'manual_answer',
      entityId: `${req.params.platform}:${req.params.controlId}`,
      after: { reverted },
      result: 'Success',
    });
    res.json({ reverted });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────────────────────
// Pools
// ─────────────────────────────────────────────────────────────────────────────
router.get('/', requirePermission('dashboard:read', globalScope), async (_req, res, next) => {
  try {
    ensureDb();
    const pools = await AppDataSource.getRepository(AssetPoolEntity).find({ where: { status: 'active' } });
    const memberRepo = AppDataSource.getRepository(AssetPoolMemberEntity);
    const answerRepo = AppDataSource.getRepository(ManualAnswerEntity);
    const machineRepo = AppDataSource.getRepository(MachineEntity);
    const data = await Promise.all(pools.map(async (p) => {
      const machineIds = await machineIdsForScope(AppDataSource, 'pool', p.id);
      const machines = machineIds.length
        ? await machineRepo.find({ where: { id: In(machineIds) } })
        : [];
      const compliance = await poolCompliance(machines);
      return {
        ...p,
        path: poolPath(pools, p.id).map((node) => node.name).join(' > '),
        memberCount: machineIds.length,
        explicitMemberCount: await memberRepo.count({ where: { poolId: p.id } }),
        answerCount: await answerRepo.count({ where: { scopeType: 'pool', scopeId: p.id } }),
        avgScore: compliance.avgScore,
        rollup: compliance.rollup,
      };
    }));
    res.json({ data });
  } catch (err) { next(err); }
});

router.post('/', requirePermission('collection:manage'), async (req, res, next) => {
  try {
    ensureDb();
    const input = parseInput(poolSchema, req.body);
    const pool = await answerTransaction(AppDataSource, async (db) => {
      const repo = db.getRepository(AssetPoolEntity);
      validatePoolParent(await repo.find(), '', input.parentId ?? null);
      if (input.selectionMode === 'tag' && !Object.keys(input.tagRule ?? {}).length) {
        throw createError('Tag membership requires a nonempty tag rule', 400, 'VALIDATION_ERROR');
      }
      const { machineIds = [], ...fields } = input;
      const pool = await repo.save(repo.create({
        ...fields, parentId: input.parentId ?? null, createdBy: req.principal?.objectId ?? null,
      }));
      const memberRepo = db.getRepository(AssetPoolMemberEntity);
      for (const machineId of new Set(machineIds)) {
        if (!await db.getRepository(MachineEntity).existsBy({ id: machineId })) {
          throw createError('Member machine not found', 404, 'NOT_FOUND');
        }
        await memberRepo.save(memberRepo.create({ poolId: pool.id, machineId, addedBy: req.principal?.objectId ?? null }));
      }
      await reconcileAllAnswers(db);
      return pool;
    });

    await recordAudit(req, {
      action: 'pool.created', entityType: 'asset_pool', entityId: pool.id,
      after: { name: pool.name, selectionMode: pool.selectionMode }, result: 'Success',
    });
    res.status(201).json(pool);
  } catch (err) { next(err); }
});

router.get('/:id', requirePermission('dashboard:read', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const pool = await AppDataSource.getRepository(AssetPoolEntity).findOne({ where: { id: req.params.id } });
    if (!pool) return next(createError('Pool not found', 404, 'NOT_FOUND'));
    const machineIds = await machineIdsForScope(AppDataSource, 'pool', pool.id);
    const machines = machineIds.length
      ? await AppDataSource.getRepository(MachineEntity).findByIds(machineIds)
      : [];
    const explicit = await AppDataSource.getRepository(AssetPoolMemberEntity).find({ where: { poolId: pool.id } });
    const explicitIds = new Set(explicit.map((e) => e.machineId));
    const compliance = await poolCompliance(machines);
    res.json({
      ...pool,
      path: poolPath(await AppDataSource.getRepository(AssetPoolEntity).find(), pool.id).map((p) => p.name).join(' > '),
      memberCount: machines.length,
      answerCount: await AppDataSource.getRepository(ManualAnswerEntity).count({ where: { scopeType: 'pool', scopeId: pool.id } }),
      avgScore: compliance.avgScore,
      rollup: compliance.rollup,
      members: machines.map((m) => ({
        id: m.id, name: m.name, osType: m.osType, osVersion: m.osVersion,
        resourceGroupName: m.resourceGroupName, isArcConnected: m.isArcConnected,
        complianceScore: compliance.details.get(m.id)!.breakdown.score,
        membership: explicitIds.has(m.id) ? 'explicit'
          : pool.selectionMode === 'tag' && Object.entries(pool.tagRule ?? {}).every(([k, v]) => m.tags?.[k] === v)
            ? 'tag' : 'descendant',
      })),
    });
  } catch (err) { next(err); }
});

router.patch('/:id', requirePermission('collection:manage'), async (req, res, next) => {
  try {
    ensureDb();
    const input = parseInput(poolSchema.omit({ machineIds: true }).partial().extend({
      status: z.enum(['active', 'archived']).optional(),
    }), req.body);
    const pool = await answerTransaction(AppDataSource, async (db) => {
      const repo = db.getRepository(AssetPoolEntity);
      const pool = await repo.findOne({ where: { id: req.params.id } });
      if (!pool) throw createError('Pool not found', 404, 'NOT_FOUND');
      const pools = await repo.find();
      if (input.parentId !== undefined) validatePoolParent(pools, pool.id, input.parentId);
      if (input.status === 'archived' && pools.some((p) => p.parentId === pool.id && p.status === 'active')) {
        throw createError('Move or archive child scopes first', 409, 'HIERARCHY_CHILDREN');
      }
      Object.assign(pool, input);
      validatePoolParent(pools, pool.id, pool.parentId);
      if (pool.selectionMode === 'tag' && !Object.keys(pool.tagRule ?? {}).length) {
        throw createError('Tag membership requires a nonempty tag rule', 400, 'VALIDATION_ERROR');
      }
      await repo.save(pool);
      await reconcileAllAnswers(db);
      return pool;
    });
    await recordAudit(req, {
      action: 'pool.updated', entityType: 'asset_pool', entityId: pool.id,
      after: { name: pool.name, status: pool.status }, result: 'Success',
    });
    res.json(pool);
  } catch (err) { next(err); }
});

router.delete('/:id', requirePermission('collection:manage'), async (req, res, next) => {
  try {
    ensureDb();
    const pool = await answerTransaction(AppDataSource, async (db) => {
      const repo = db.getRepository(AssetPoolEntity);
      const pool = await repo.findOne({ where: { id: req.params.id } });
      if (!pool) throw createError('Pool not found', 404, 'NOT_FOUND');
      if (await repo.existsBy({ parentId: pool.id, status: 'active' })) {
        throw createError('Move or archive child scopes first', 409, 'HIERARCHY_CHILDREN');
      }
      pool.status = 'archived';
      await repo.save(pool);
      await reconcileAllAnswers(db);
      return pool;
    });
    await recordAudit(req, {
      action: 'pool.archived', entityType: 'asset_pool', entityId: pool.id,
      after: { name: pool.name }, result: 'Success',
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/:id/members', requirePermission('collection:manage'), async (req, res, next) => {
  try {
    ensureDb();
    const { machineIds } = parseInput(z.object({ machineIds: z.array(z.uuid()).min(1).max(10000) }), req.body);
    const added = await answerTransaction(AppDataSource, async (db) => {
      const pool = await db.getRepository(AssetPoolEntity).findOne({ where: { id: req.params.id, status: 'active' } });
      if (!pool) throw createError('Active pool not found', 404, 'NOT_FOUND');
      const memberRepo = db.getRepository(AssetPoolMemberEntity);
      let added = 0;
      for (const machineId of new Set(machineIds)) {
        if (!await db.getRepository(MachineEntity).existsBy({ id: machineId })) {
          throw createError('Member machine not found', 404, 'NOT_FOUND');
        }
        if (await memberRepo.existsBy({ poolId: pool.id, machineId })) continue;
        await memberRepo.save(memberRepo.create({ poolId: pool.id, machineId, addedBy: req.principal?.objectId ?? null }));
        added++;
      }
      await reconcileAllAnswers(db);
      return added;
    });
    await recordAudit(req, {
      action: 'pool.members.added', entityType: 'asset_pool', entityId: req.params.id,
      after: { added, machineIds }, result: 'Success',
    });
    res.json({ added });
  } catch (err) { next(err); }
});

router.delete('/:id/members/:machineId', requirePermission('collection:manage'), async (req, res, next) => {
  try {
    ensureDb();
    await answerTransaction(AppDataSource, async (db) => {
      const memberRepo = db.getRepository(AssetPoolMemberEntity);
      const row = await memberRepo.findOne({ where: { poolId: req.params.id, machineId: req.params.machineId } });
      if (!row) throw createError('Membership not found', 404, 'NOT_FOUND');
      await memberRepo.remove(row);
      await reconcileAllAnswers(db);
    });
    await recordAudit(req, {
      action: 'pool.members.removed', entityType: 'asset_pool', entityId: req.params.id,
      after: { machineId: req.params.machineId }, result: 'Success',
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get('/:id/answers', requirePermission('dashboard:read', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const rows = await AppDataSource.getRepository(ManualAnswerEntity).find({
      where: { scopeType: 'pool', scopeId: req.params.id },
    });
    res.json({ data: rows });
  } catch (err) { next(err); }
});

router.put('/:id/answers/:controlId', requirePermission('findings:write', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const pool = await AppDataSource.getRepository(AssetPoolEntity).findOne({ where: { id: req.params.id } });
    if (!pool) return next(createError('Pool not found', 404, 'NOT_FOUND'));
    const { status, comments, findingDetails } = req.body ?? {};
    if (!isManualStatus(status)) {
      return next(createError('status must be open | not_a_finding | not_applicable | not_reviewed', 400, 'VALIDATION_ERROR'));
    }
    const result = await upsertAndApplyManualAnswer(AppDataSource, {
      scopeType: 'pool',
      scopeId: pool.id,
      controlId: req.params.controlId,
      status,
      comments,
      findingDetails,
      answeredBy: req.principal?.objectId ?? null,
    });
    await recordAudit(req, {
      action: 'manualAnswer.pool.upserted', entityType: 'manual_answer', entityId: result.answer.id,
      after: { poolId: pool.id, controlId: req.params.controlId, status, applied: result.applied }, result: 'Success',
    });
    res.json({ answer: result.answer, applied: result.applied });
  } catch (err) { next(err); }
});

router.delete('/:id/answers/:controlId', requirePermission('findings:write', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const reverted = await revertManualAnswer(AppDataSource, 'pool', req.params.id, req.params.controlId);
    await recordAudit(req, {
      action: 'manualAnswer.pool.removed', entityType: 'manual_answer',
      entityId: `${req.params.id}:${req.params.controlId}`, after: { reverted }, result: 'Success',
    });
    res.json({ reverted });
  } catch (err) { next(err); }
});

router.post('/:id/assessment-preview', requirePermission('findings:write', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const input = parseInput(answerSchema, req.body);
    const preview = await answerTransaction(AppDataSource, (db) => previewSharedAssessment(db, {
      ...input, scopeType: 'pool', scopeId: req.params.id, answeredBy: req.principal?.objectId ?? null,
    }));
    res.json(preview);
  } catch (err) { next(err); }
});

router.post('/:id/assessments', requirePermission('findings:write', globalScope), async (req, res, next) => {
  try {
    ensureDb();
    const { previewHash, confirmed, ...fields } = parseInput(answerSchema.extend({
      previewHash: z.string().regex(/^[a-f0-9]{64}$/),
      confirmed: z.literal(true),
    }), req.body);
    const input = {
      ...fields, scopeType: 'pool' as const, scopeId: req.params.id, answeredBy: req.principal?.objectId ?? null,
    };
    const result = await answerTransaction(AppDataSource, async (db) => {
      const preview = await previewSharedAssessment(db, input, true);
      if (preview.previewHash !== previewHash) {
        throw createError('Targets or answers changed. Preview the assessment again before applying.', 409, 'STALE_PREVIEW');
      }
      const result = await saveSharedAnswer(db, input);
      await recordAudit(req, {
        action: 'assessment.inherited', entityType: 'manual_answer', entityId: result.answer.id,
        before: preview.targets.map((t) => ({ findingId: t.findingId, machineId: t.machineId, ...t.before })),
        after: { ...input, confirmed, applied: result.applied, targets: preview.targets },
        result: 'Success',
      });
      return { ...result, preserved: preview.preserved, missing: preview.missing };
    });
    res.json(result);
  } catch (err) { next(err); }
});

export default router;
