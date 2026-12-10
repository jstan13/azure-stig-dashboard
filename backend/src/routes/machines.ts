/**
 * GET  /api/machines          — list machines (paginated, filterable)
 * GET  /api/machines/:id      — machine details + control findings
 */

import { Router } from 'express';
import { AppDataSource, mockStore } from '../database/dataSource';
import { MachineEntity } from '../models/Machine';
import { FindingEntity } from '../models/Finding';
import { ControlEntity } from '../models/Control';
import { createError } from '../middleware/errorHandler';
import { recordAudit } from '../auth';
import { requirePermission, scopeByMachineParam, resolveRoles } from '../middleware/authz';
import { permittedGlobally } from '../auth/can';
import { parsePage, parsePageSize } from '../utils/paging';
import { platformInfoOf } from '../utils/platform';
import { poolsForMachine, upsertAndApplyManualAnswer, isManualStatus, reconcileMachineAnswers, isMachineAnswer } from '../services/manualAnswers';
import { answerTransaction, loadAnswerContext } from '../services/assessmentHierarchy';
import { loadMachineCompliance, recomputeMachineCompliance } from '../services/machineCompliance';
import { ComplianceBreakdown, summariseCompliance } from '../services/complianceScore';
import { matchesMachineFilters } from '../services/machineFilters';
import { withEvidenceFreshness } from '../services/evidenceFreshness';
import { loadFindingHistory } from '../services/findingHistory';
import { z } from 'zod';

const router = Router();
const MOCK_MODE = () => process.env.MOCK_MODE === 'true';
const historyParamsSchema = z.object({
  machineId: z.string().uuid(), findingId: z.string().uuid(),
});
const filtersSchema = z.object({
  belowScore: z.coerce.number().min(0).max(100).optional(),
  findingStatus: z.enum(['open', 'not_evaluated', 'stale']).optional(),
  severity: z.enum(['high', 'medium', 'low']).optional(),
  attention: z.enum(['unknown', 'offline']).optional(),
});

/**
 * Per-machine summary. `total` is the number of stored findings; the status
 * counts are the de-duplicated, in-scope results the score is computed from,
 * with rules that have no result reported separately as `notEvaluated`.
 */
function summaryOf(storedFindings: number, b: ComplianceBreakdown) {
  return {
    total: storedFindings,
    open: b.open,
    notAFinding: b.notAFinding,
    notApplicable: b.notApplicable,
    notReviewed: b.notReviewed,
    notEvaluated: b.notEvaluated,
    staleEvidence: b.staleEvidence,
    undatedEvidence: b.undatedEvidence,
    evidenceMaxAgeDays: b.evidenceMaxAgeDays,
    asOf: b.asOf,
    outOfScope: b.outOfScope,
    expectedRules: b.expectedRules,
    scoredRules: b.scoredRules,
    scoreBasis: b.basis,
    evidence: b.evidence,
    bySource: b.bySource,
    complianceScore: b.score,
  };
}

// GET /api/machines
router.get('/', requirePermission('dashboard:read'), async (req, res, next) => {
  const { page = 1, pageSize = 20, q, status, subscriptionId, resourceGroup, tenantId } = req.query;
  const p = parsePage(page);
  const ps = parsePageSize(pageSize, 20, 100);
  const parsed = filtersSchema.safeParse(req.query);
  if (!parsed.success) return next(createError('Invalid inventory filters', 400, 'VALIDATION_ERROR'));

  if (MOCK_MODE()) {
    const now = new Date();
    let machines = [...mockStore.machines];

    // Filtering
    if (q) {
      const lower = String(q).toLowerCase();
      machines = machines.filter((m: any) =>
        m.name.toLowerCase().includes(lower) ||
        m.resourceGroupName.toLowerCase().includes(lower),
      );
    }
    if (status) machines = machines.filter((m: any) => m.status === status);
    if (subscriptionId) machines = machines.filter((m: any) => m.subscriptionId === subscriptionId);
    if (resourceGroup) machines = machines.filter((m: any) => m.resourceGroupName === resourceGroup);
    if (tenantId) machines = machines.filter((m: any) => (m.tenantId || 'unknown') === tenantId);
    machines = machines.map((machine) => {
      const findings = mockStore.findings.filter((finding) => finding.machineId === machine.id);
      const summary = summariseCompliance(findings.map((finding) => ({
        ...finding, scopeKey: finding.controlId,
      })), null, now);
      return { ...machine, complianceScore: summary.score, complianceSummary: summary };
    }).filter((machine) => matchesMachineFilters(machine, machine.complianceSummary,
      mockStore.findings.filter((finding) => finding.machineId === machine.id), parsed.data));

    const total = machines.length;
    const data = machines.slice((p - 1) * ps, p * ps);
    return res.json({ data, total, page: p, pageSize: ps });
  }

  // ── Real DB-backed path ─────────────────────────────────────────────
  try {
    const repo = AppDataSource.getRepository(MachineEntity);
    const qb = repo
      .createQueryBuilder('m')
      .where('m.isActive = :isActive', { isActive: true })
      .orderBy('m.name', 'ASC');
    if (q) {
      qb.andWhere('(m.name ILIKE :q OR m.resourceGroupName ILIKE :q)', {
        q: `%${String(q)}%`,
      });
    }
    if (status) qb.andWhere('m.status = :status', { status });
    if (subscriptionId)
      qb.andWhere('m.subscriptionId = :sub', { sub: subscriptionId });
    if (resourceGroup)
      qb.andWhere('m.resourceGroupName = :rg', { rg: resourceGroup });
    if (tenantId) qb.andWhere("COALESCE(NULLIF(m.tenantId, ''), 'unknown') = :tenant", { tenant: tenantId });
    const machines = await qb.getMany();
    const details = await loadMachineCompliance(AppDataSource, machines);
    const filtered = machines.filter((machine) => {
      const detail = details.get(machine.id)!;
      return matchesMachineFilters(machine, detail.breakdown, detail.findings, parsed.data);
    });
    const total = filtered.length;
    const data = filtered.slice((p - 1) * ps, p * ps).map((machine) => ({
      ...machine, complianceScore: details.get(machine.id)!.breakdown.score,
      complianceSummary: details.get(machine.id)!.breakdown,
    }));
    res.json({ data, total, page: p, pageSize: ps });
  } catch (err) {
    next(err);
  }
});

// GET /api/machines/:id
router.get('/:id', requirePermission('dashboard:read'), async (req, res, next) => {
  if (MOCK_MODE()) {
    const now = new Date();
    const machine = mockStore.machines.find((m: any) => m.id === req.params.id);
    if (!machine) return next(createError('Machine not found', 404, 'NOT_FOUND'));

    const findings = mockStore.findings
      .filter((f: any) => f.machineId === machine.id)
      .map((f: any) => {
        const control = mockStore.controls.find((c: any) => c.id === f.controlId);
        return { ...withEvidenceFreshness(f, now), control };
      });

    const breakdown = summariseCompliance(
      findings.map((f: any) => ({ ...f, scopeKey: f.controlId })),
      null,
      now,
    );

    return res.json({
      ...machine,
      complianceScore: breakdown.score,
      findings,
      missingControls: [],
      benchmarks: [],
      historicalFindings: [],
      summary: summaryOf(findings.length, breakdown),
    });
  }

  // ── Real DB-backed path ─────────────────────────────────────────────
  try {
    const machineRepo = AppDataSource.getRepository(MachineEntity);
    const controlRepo = AppDataSource.getRepository(ControlEntity);
    const machine = await machineRepo.findOne({ where: { id: req.params.id } });
    if (!machine) return next(createError('Machine not found', 404, 'NOT_FOUND'));
    const details = (await loadMachineCompliance(AppDataSource, [machine])).get(machine.id)!;
    const rawFindings = details.findings;
    const controlIds = Array.from(new Set(rawFindings.map((f) => f.controlId)));
    const controls = controlIds.length
      ? await controlRepo.findByIds(controlIds)
      : [];
    const controlById = new Map(controls.map((c) => [c.id, c]));
    const findings = rawFindings.map((f) => ({
      ...f,
      control: controlById.get(f.controlId) ?? null,
    }));
    const breakdown = details.breakdown;
    const platform = platformInfoOf(machine);
    const pools = await poolsForMachine(AppDataSource, machine);
    return res.json({
      ...machine,
      complianceScore: breakdown.score,
      platform,
      pools: pools.map((p) => ({ id: p.id, name: p.name, role: p.role })),
      findings,
      benchmarks: details.benchmarks,
      missingControls: details.missingControls,
      historicalFindings: details.historicalFindings,
      summary: summaryOf(details.storedFindings, breakdown),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:machineId/findings/:findingId/history',
  (req, _res, next) => {
    if (req.principal && !MOCK_MODE() && !historyParamsSchema.safeParse(req.params).success) {
      return next(createError('Invalid finding history request', 400, 'VALIDATION_ERROR'));
    }
    next();
  },
  requirePermission('dashboard:read', scopeByMachineParam('machineId')), async (req, res, next) => {
    if (MOCK_MODE()) return next(createError('Persistent finding history is unavailable in demo mode', 409, 'HISTORY_UNAVAILABLE'));
    try {
      const { machineId, findingId } = historyParamsSchema.parse(req.params);
      const query = z.object({
        pageSize: z.coerce.number().int().min(1).max(50).default(20),
        beforeId: z.string().refine((value) => /^[1-9]\d{0,18}$/.test(value)
          && BigInt(value) <= 9223372036854775807n, 'Invalid history cursor').optional(),
        asOf: z.string().datetime({ offset: true }).optional(),
      }).parse(req.query);
      const now = new Date();
      const asOf = query.asOf ? new Date(query.asOf) : now;
      if (asOf.getTime() > now.getTime()) return next(createError('History reference time cannot be in the future', 400, 'VALIDATION_ERROR'));
      const machine = await AppDataSource.getRepository(MachineEntity).findOneBy({ id: machineId });
      if (!machine) return next(createError('Machine not found', 404, 'NOT_FOUND'));
      const result = await loadFindingHistory(AppDataSource, machineId, findingId, { ...query, asOf });
      if (!result) {
        const finding = await AppDataSource.getRepository(FindingEntity).findOneBy({ id: findingId, machineId });
        if (!finding) return next(createError('Finding not found', 404, 'NOT_FOUND'));
        return next(createError('No journal exists for this finding; verify the finding history migration', 409, 'HISTORY_UNAVAILABLE'));
      }
      return res.json(result);
    } catch (error) {
      if (error instanceof z.ZodError) return next(createError('Invalid finding history request', 400, 'VALIDATION_ERROR'));
      next(error);
    }
  });

// PATCH /api/machines/:machineId/findings/:findingId
router.patch('/:machineId/findings/:findingId', requirePermission('findings:write', scopeByMachineParam('machineId')), async (req, res, next) => {
  const { status, comments, findingDetails } = req.body;
  // applyTo: 'machine' (default) | 'pool' | 'platform' — when 'pool'/'platform'
  // the answer is authored once at that scope and inherited by every member.
  const applyTo: 'machine' | 'pool' | 'platform' =
    req.body?.applyTo === 'pool' || req.body?.applyTo === 'platform' ? req.body.applyTo : 'machine';
  const poolId: string | undefined = req.body?.poolId;
  if (status !== undefined && !isManualStatus(status)) {
    return next(createError('Invalid assessment status', 400, 'VALIDATION_ERROR'));
  }

  if (MOCK_MODE()) {
    const finding = mockStore.findings.find(
      (f: any) => f.id === req.params.findingId && f.machineId === req.params.machineId,
    );
    if (!finding) return next(createError('Finding not found', 404, 'NOT_FOUND'));

    const before = {
      status: finding.status,
      comments: finding.comments,
      findingDetails: finding.findingDetails,
    };

    if (status) finding.status = status;
    if (comments !== undefined) finding.comments = comments;
    if (findingDetails !== undefined) finding.findingDetails = findingDetails;
    finding.lastUpdated = new Date().toISOString();
    finding.reviewedAt = finding.lastUpdated;
    finding.sourceType = 'manual';
    finding.manualAnswerScope = 'machine';

    // Update machine compliance score
    const machine = mockStore.machines.find((m: any) => m.id === req.params.machineId);
    if (machine) {
      const machineFindings = mockStore.findings.filter((f: any) => f.machineId === machine.id);
      machine.complianceScore = summariseCompliance(
        machineFindings.map((f: any) => ({ ...f, scopeKey: f.controlId })),
        null,
      ).score;
    }

    await recordAudit(req, {
      action: 'finding.updated',
      entityType: 'finding',
      entityId: finding.id,
      before,
      after: {
        status: finding.status,
        comments: finding.comments,
        findingDetails: finding.findingDetails,
      },
      result: 'Success',
    });

    return res.json(finding);
  }

  // ── Real DB-backed path ─────────────────────────────────────────────
  try {
    const findingRepo = AppDataSource.getRepository(FindingEntity);
    const machineRepo = AppDataSource.getRepository(MachineEntity);
    const finding = await findingRepo.findOne({
      where: { id: req.params.findingId, machineId: req.params.machineId },
    });
    if (!finding) return next(createError('Finding not found', 404, 'NOT_FOUND'));

    const before = {
      status: finding.status,
      comments: finding.comments,
      findingDetails: finding.findingDetails,
    };

    // Broader-scope authoring: write the answer once at pool/platform scope and
    // fan it out to every member (including this machine) via the service.
    if (applyTo !== 'machine') {
      if (!req.principal || !permittedGlobally(await resolveRoles(req.principal), 'findings:write')) {
        await recordAudit(req, {
          action: 'assessment.inheritance.denied', entityType: 'finding', entityId: finding.id, result: 'Denied',
        });
        return next(createError('Shared inheritance requires global findings:write permission', 403, 'FORBIDDEN'));
      }
      if (status === undefined) {
        return next(createError('status is required when applying to a pool or platform', 400, 'VALIDATION_ERROR'));
      }
      let scopeId: string;
      if (applyTo === 'pool') {
        if (!poolId) return next(createError('poolId is required when applyTo=pool', 400, 'VALIDATION_ERROR'));
        scopeId = poolId;
      } else {
        scopeId = platformInfoOf(finding.machine ?? (await machineRepo.findOne({ where: { id: req.params.machineId } }))!).key;
      }
      const result = await upsertAndApplyManualAnswer(AppDataSource, {
        scopeType: applyTo,
        scopeId,
        controlId: finding.controlId,
        status,
        comments,
        findingDetails,
        answeredBy: req.principal?.objectId ?? null,
      });
      await recordAudit(req, {
        action: `manualAnswer.${applyTo}.upserted`,
        entityType: 'manual_answer',
        entityId: result.answer.id,
        before,
        after: { scopeId, controlId: finding.controlId, status, applied: result.applied },
        result: 'Success',
      });
      const updated = await findingRepo.findOne({ where: { id: finding.id } });
      return res.json({ ...updated, appliedTo: applyTo, scopeId, applied: result.applied });
    }

    const saved = await answerTransaction(AppDataSource, async (db) => {
      const repo = db.getRepository(FindingEntity);
      const current = await repo.findOneByOrFail({ id: finding.id, machineId: req.params.machineId });
      if (status !== undefined) current.status = status;
      if (comments !== undefined) current.comments = comments;
      if (findingDetails !== undefined) current.findingDetails = findingDetails;
      current.manualAnswerScope = 'machine';
      current.manualAnswerScopeId = null;
      current.inheritedAnswerBaseline = null;
      current.sourceType = 'manual';
      current.reviewedAt = new Date();
      await repo.save(current);
      const machine = await db.getRepository(MachineEntity).findOne({ where: { id: req.params.machineId } });
      if (machine) await recomputeMachineCompliance(db, machine);
      return current;
    });

    await recordAudit(req, {
      action: 'finding.updated',
      entityType: 'finding',
      entityId: finding.id,
      before,
      after: {
        status: saved.status,
        comments: saved.comments,
        findingDetails: saved.findingDetails,
      },
      result: 'Success',
    });

    return res.json(saved);
  } catch (err) {
    next(err);
  }
});

router.delete('/:machineId/findings/:findingId/manual-answer',
  requirePermission('findings:write', scopeByMachineParam('machineId')), async (req, res, next) => {
    try {
      if (MOCK_MODE()) throw createError('Resuming inheritance requires database-backed mode', 503, 'DATABASE_REQUIRED');
      const result = await answerTransaction(AppDataSource, async (db) => {
        const repo = db.getRepository(FindingEntity);
        const finding = await repo.findOneBy({ id: req.params.findingId, machineId: req.params.machineId });
        if (!finding) throw createError('Finding not found', 404, 'NOT_FOUND');
        if (!isMachineAnswer(finding)) throw createError('This finding has no machine exception', 409, 'NO_MACHINE_EXCEPTION');
        const before = { status: finding.status, comments: finding.comments, findingDetails: finding.findingDetails };
        finding.status = 'not_reviewed';
        finding.comments = '';
        finding.findingDetails = '';
        finding.sourceType = 'resource-graph';
        finding.manualAnswerScope = null;
        finding.manualAnswerScopeId = null;
        finding.inheritedAnswerBaseline = null;
        finding.reviewedAt = null;
        await repo.save(finding);
        const machine = await db.getRepository(MachineEntity).findOneByOrFail({ id: req.params.machineId });
        await reconcileMachineAnswers(db, machine, await loadAnswerContext(db), finding.controlId);
        await recomputeMachineCompliance(db, machine);
        return { before, finding: await repo.findOneByOrFail({ id: finding.id }) };
      });
      await recordAudit(req, {
        action: 'finding.inheritance.resumed', entityType: 'finding', entityId: req.params.findingId,
        before: result.before, after: result.finding, result: 'Success',
      });
      res.json(result.finding);
    } catch (err) { next(err); }
  });

export default router;
