import { Router, json, Request } from 'express';
import { z } from 'zod';
import { In } from 'typeorm';
import { randomUUID } from 'crypto';
import { AppDataSource } from '../database/dataSource';
import { requirePermission, resolveRoles } from '../middleware/authz';
import { primaryGlobalRole, permittedAnyScope, permittedGlobally } from '../auth/can';
import { createError } from '../middleware/errorHandler';
import { ImportedChecklistEntity } from '../models/ImportedChecklist';
import { ChecklistRuleEntity } from '../models/ChecklistRule';
import { ChecklistBatchEntity } from '../models/ChecklistBatch';
import { CollectionEntity } from '../models/Collection';
import { AssetPoolEntity } from '../models/AssetPool';
import { poolPath } from '../services/assessmentHierarchy';
import { checklistFilters, filterChecklists, listChecklistInventory, inventoryLinkSchema, linkChecklistInventory } from '../checklists/inventory';
import { checklistRetentionPolicy, previewChecklistRetention, lifecycleSchema, changeChecklistLifecycle } from '../checklists/retention';
import { CHECKLIST_LIMITS } from '../checklists/cklb';
import {
  ChecklistActor, importSchema, assessmentSchema, commitSchema, checklistTransaction,
  checklistScopeAllowed, visibleChecklistScope, previewChecklistImport, importChecklists,
  previewChecklistAssessment, applyChecklistAssessment, undoChecklistAssessment, exportChecklists,
} from '../checklists/workspace';

const router = Router();
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
const enabled = () => process.env.CKLB_WORKSPACE_ENABLED === 'true';
const available = () => process.env.MOCK_MODE !== 'true' && AppDataSource.isInitialized;
const pagination = z.object({
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  search: z.string().trim().max(200).default(''),
});
const filteredPagination = pagination.extend(checklistFilters.shape);
const key = z.string().regex(/^[a-f0-9]{64}$/);
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw createError(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '), 400, 'VALIDATION_ERROR');
  return result.data;
}
async function actorOf(req: Request): Promise<ChecklistActor> {
  if (!req.principal) throw createError('Authentication is required', 401, 'UNAUTHORIZED');
  const roles = await resolveRoles(req.principal);
  return {
    id: req.principal.objectId, roles, role: primaryGlobalRole(roles),
    correlationId: req.correlationId ?? randomUUID(), ip: req.ip ?? 'unknown',
  };
}

router.get('/config', async (req, res, next) => {
  try {
    const actor = await actorOf(req);
    const ready = enabled() && available();
    const collections = ready
      ? (await AppDataSource.getRepository(CollectionEntity).find({ where: { status: 'active' }, order: { name: 'ASC' } }))
        .filter((collection) => checklistScopeAllowed(actor, collection.id, 'findings:write'))
        .map(({ id, name }) => ({ id, name }))
      : [];
    const pools = ready && permittedAnyScope(actor.roles, 'dashboard:read')
      ? await AppDataSource.getRepository(AssetPoolEntity).find({ order: { name: 'ASC' } }) : [];
    res.json({
      enabled: enabled(), available: ready, limits: CHECKLIST_LIMITS, collections,
      canImport: permittedAnyScope(actor.roles, 'findings:write'),
      canImportGlobally: checklistScopeAllowed(actor, null, 'findings:write'),
      canManageLifecycle: permittedGlobally(actor.roles, 'collection:manage'),
      retention: checklistRetentionPolicy(),
      pools: pools.filter((pool) => poolPath(pools, pool.id).every((ancestor) => ancestor.status === 'active'))
        .map((pool) => ({ id: pool.id, name: poolPath(pools, pool.id).map((ancestor) => ancestor.name).join(' / ') })),
    });
  } catch (error) { next(error); }
});

router.use((_req, _res, next) => {
  if (!enabled()) return next(createError('The experimental CKLB workspace is disabled', 404, 'FEATURE_DISABLED'));
  if (!available()) return next(createError('CKLB authoring requires a real PostgreSQL database; demo mode cannot retain assessment files', 503, 'DATABASE_REQUIRED'));
  next();
});
const uploadParser = json({ limit: '210mb' });
const smallParser = json({ limit: '2mb' });
router.use((req, res, next) => {
  if (req.path === '/import-preview' || req.path === '/imports') return next();
  smallParser(req, res, next);
});

router.post('/import-preview', requirePermission('findings:write'), uploadParser, async (req, res, next) => {
  try {
    const input = parse(importSchema, req.body);
    const actor = await actorOf(req);
    res.json(await checklistTransaction(AppDataSource, (db) => previewChecklistImport(db, actor, input)));
  } catch (error) { next(error); }
});

router.post('/imports', requirePermission('findings:write'), uploadParser, async (req, res, next) => {
  try {
    const { previewHash, confirmed: _confirmed, ...input } = parse(importSchema.extend({
      previewHash: key, confirmed: z.literal(true),
    }), req.body);
    res.json(await importChecklists(AppDataSource, await actorOf(req), input, previewHash));
  } catch (error) { next(error); }
});

router.get('/', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const filters = parse(filteredPagination, req.query);
    const { offset, limit, search } = filters;
    const actor = await actorOf(req);
    const scope = visibleChecklistScope(actor, 'dashboard:read');
    const query = AppDataSource.getRepository(ImportedChecklistEntity).createQueryBuilder('checklist')
      .where(scope.sql, scope.parameters);
    await filterChecklists(AppDataSource, actor, query, filters);
    if (search) query.andWhere('(checklist."hostName" ILIKE :search OR checklist."sourceFilename" ILIKE :search OR checklist."technologyArea" ILIKE :search)', { search: `%${search}%` });
    const [docs, total] = await query.orderBy('checklist.importedAt', 'DESC').addOrderBy('checklist.id', 'ASC').skip(offset).take(limit).getManyAndCount();
    const counts = docs.length ? await AppDataSource.getRepository(ChecklistRuleEntity).createQueryBuilder('rule')
      .select('rule.checklistId', 'checklistId').addSelect("COUNT(*) FILTER (WHERE rule.status <> 'not_reviewed')", 'reviewed')
      .where('rule.checklistId IN (:...ids)', { ids: docs.map((doc) => doc.id) }).groupBy('rule.checklistId')
      .getRawMany<{ checklistId: string; reviewed: string }>() : [];
    const reviewed = new Map(counts.map((row) => [row.checklistId, Number(row.reviewed)]));
    res.json({ data: docs.map((doc) => ({ ...doc, reviewedCount: reviewed.get(doc.id) ?? 0 })), total, offset, limit });
  } catch (error) { next(error); }
});

router.get('/groups', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const actor = await actorOf(req);
    const scope = visibleChecklistScope(actor, 'dashboard:read');
    const query = AppDataSource.getRepository(ChecklistRuleEntity).createQueryBuilder('rule')
      .innerJoin('rule.checklist', 'checklist').where(scope.sql, scope.parameters);
    await filterChecklists(AppDataSource, actor, query, parse(checklistFilters, req.query));
    const rows = await query.select('rule.benchmarkKey', 'key').addSelect('rule.benchmarkId', 'id')
      .addSelect('MIN(rule.benchmarkTitle)', 'title').addSelect('rule.version', 'version').addSelect('rule.releaseInfo', 'releaseInfo')
      .addSelect('COUNT(DISTINCT rule.checklistId)', 'checklists')
      .groupBy('rule.benchmarkKey').addGroupBy('rule.benchmarkId').addGroupBy('rule.version').addGroupBy('rule.releaseInfo')
      .orderBy('MIN(rule.benchmarkTitle)', 'ASC')
      .getRawMany<{ key: string; id: string; title: string; version: string; releaseInfo: string; checklists: string }>();
    res.json({ data: rows.map((row) => ({ ...row, checklists: Number(row.checklists) })) });
  } catch (error) { next(error); }
});

router.get('/rules', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const filters = parse(filteredPagination.extend({ benchmarkKey: key }), req.query);
    const { benchmarkKey, offset, limit, search } = filters;
    const actor = await actorOf(req);
    const scope = visibleChecklistScope(actor, 'dashboard:read');
    const query = AppDataSource.getRepository(ChecklistRuleEntity).createQueryBuilder('rule')
      .innerJoin('rule.checklist', 'checklist').where(scope.sql, scope.parameters).andWhere('rule.benchmarkKey = :benchmarkKey', { benchmarkKey });
    await filterChecklists(AppDataSource, actor, query, filters);
    if (search) query.andWhere('(rule.vulnId ILIKE :search OR rule.ruleId ILIKE :search OR rule.ruleVersion ILIKE :search OR rule.title ILIKE :search)', { search: `%${search}%` });
    const data = await query.select('rule.ruleKey', 'key').addSelect('rule.ruleId', 'ruleId')
      .addSelect('rule.vulnId', 'vulnId').addSelect('rule.ruleVersion', 'ruleVersion').addSelect('MIN(rule.title)', 'title')
      .addSelect('COUNT(*)', 'instances')
      .groupBy('rule.ruleKey').addGroupBy('rule.ruleId').addGroupBy('rule.vulnId').addGroupBy('rule.ruleVersion')
      .orderBy('rule.vulnId', 'ASC').addOrderBy('rule.ruleKey', 'ASC').offset(offset).limit(limit + 1)
      .getRawMany<{ key: string; ruleId: string; vulnId: string; ruleVersion: string; title: string; instances: string }>();
    res.json({ data: data.slice(0, limit).map((row) => ({ ...row, instances: Number(row.instances) })), hasMore: data.length > limit, offset, limit });
  } catch (error) { next(error); }
});

router.get('/targets', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const filters = parse(filteredPagination.extend({ ruleKey: key }), req.query);
    const { ruleKey, offset, limit, search } = filters;
    const actor = await actorOf(req);
    const scope = visibleChecklistScope(actor, 'dashboard:read');
    const query = AppDataSource.getRepository(ChecklistRuleEntity).createQueryBuilder('rule')
      .innerJoinAndSelect('rule.checklist', 'checklist').where(scope.sql, scope.parameters).andWhere('rule.ruleKey = :ruleKey', { ruleKey });
    await filterChecklists(AppDataSource, actor, query, filters);
    if (search) query.andWhere('(checklist."hostName" ILIKE :search OR checklist."sourceFilename" ILIKE :search)', { search: `%${search}%` });
    const [data, total] = await query.orderBy('checklist.hostName', 'ASC').addOrderBy('rule.id', 'ASC').skip(offset).take(limit).getManyAndCount();
    res.json({ data, total, offset, limit });
  } catch (error) { next(error); }
});

router.get('/inventory', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const { search, checklistId } = parse(z.object({
      search: z.string().trim().max(200).default(''), checklistId: z.string().uuid().optional(),
    }), req.query);
    res.json(await listChecklistInventory(AppDataSource, await actorOf(req), search, checklistId));
  } catch (error) { next(error); }
});

router.patch('/:id/inventory-link', requirePermission('findings:write'), async (req, res, next) => {
  try {
    res.json(await linkChecklistInventory(AppDataSource, await actorOf(req),
      parse(z.string().uuid(), req.params.id), parse(inventoryLinkSchema, req.body)));
  } catch (error) { next(error); }
});

router.get('/retention', requirePermission('collection:manage'), async (_req, res, next) => {
  try { res.json(await previewChecklistRetention(AppDataSource)); }
  catch (error) { next(error); }
});

router.post('/:id/lifecycle', requirePermission('collection:manage'), async (req, res, next) => {
  try {
    res.json(await changeChecklistLifecycle(AppDataSource, await actorOf(req),
      parse(z.string().uuid(), req.params.id), parse(lifecycleSchema, req.body)));
  } catch (error) { next(error); }
});

router.post('/assessment-preview', requirePermission('findings:write'), async (req, res, next) => {
  try {
    const actor = await actorOf(req);
    const input = parse(assessmentSchema, req.body);
    res.json(await checklistTransaction(AppDataSource, (db) => previewChecklistAssessment(db, actor, input)));
  } catch (error) { next(error); }
});

router.post('/assessments', requirePermission('findings:write'), async (req, res, next) => {
  try { res.json(await applyChecklistAssessment(AppDataSource, await actorOf(req), parse(commitSchema, req.body))); }
  catch (error) { next(error); }
});

router.get('/batches', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const { offset, limit } = parse(pagination, req.query);
    const actor = await actorOf(req);
    const batches = await AppDataSource.getRepository(ChecklistBatchEntity).find({ order: { createdAt: 'DESC', id: 'ASC' }, skip: offset, take: limit });
    const ids = [...new Set(batches.flatMap((batch) => batch.changes.map((change) => change.checklistId)))];
    const docs = ids.length ? await AppDataSource.getRepository(ImportedChecklistEntity).findBy({ id: In(ids) }) : [];
    const readable = new Set(docs.filter((doc) => checklistScopeAllowed(actor, doc.collectionId, 'dashboard:read')).map((doc) => doc.id));
    const writable = new Set(docs.filter((doc) => !doc.archivedAt && checklistScopeAllowed(actor, doc.collectionId, 'findings:write')).map((doc) => doc.id));
    const existing = new Set(docs.map((doc) => doc.id));
    res.json({
      data: batches.filter((batch) => batch.changes.every((change) => readable.has(change.checklistId)
        || (!existing.has(change.checklistId) && permittedGlobally(actor.roles, 'dashboard:read'))))
        .map((batch) => ({
          ...batch, canUndo: batch.changes.every((change) => writable.has(change.checklistId)),
          purgedChecklistIds: [...new Set(batch.changes.filter((change) => !existing.has(change.checklistId)).map((change) => change.checklistId))],
        })),
      hasMore: batches.length === limit, offset, limit,
    });
  } catch (error) { next(error); }
});

router.post('/batches/:id/undo', requirePermission('findings:write'), async (req, res, next) => {
  try {
    parse(z.object({ confirmed: z.literal(true) }).strict(), req.body);
    res.json(await undoChecklistAssessment(AppDataSource, await actorOf(req), parse(z.string().uuid(), req.params.id)));
  } catch (error) { next(error); }
});

router.post('/exports', requirePermission('export:generate'), async (req, res, next) => {
  try {
    const { checklistIds } = parse(z.object({ checklistIds: z.array(z.string().uuid()).min(1).max(CHECKLIST_LIMITS.files) }).strict(), req.body);
    const result = await exportChecklists(AppDataSource, await actorOf(req), checklistIds, true);
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.send(result.content);
  } catch (error) { next(error); }
});

router.get('/:id/download', requirePermission('export:generate'), async (req, res, next) => {
  try {
    const result = await exportChecklists(AppDataSource, await actorOf(req), [parse(z.string().uuid(), req.params.id)], false);
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    res.send(result.content);
  } catch (error) { next(error); }
});

export default router;
