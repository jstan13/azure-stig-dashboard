/**
 * STIG Management API Routes
 *
 * GET  /api/stigs                            — list all benchmarks (with update-available flag)
 * GET  /api/stigs/:benchmarkId               — benchmark detail + version history
 * GET  /api/stigs/:benchmarkId/controls      — paginated controls for latest active version
 * POST /api/stigs/import                     — trigger STIG import (admin/operator)
 * POST /api/stigs/update-check               — run catalog update check (admin/operator)
 * GET  /api/stigs/update-check/status        — status of last update check
 * POST /api/stigs/:benchmarkId/scan          — trigger PowerSTIG scan of all machines for this STIG
 */

import { Router } from 'express';
import { createHash } from 'crypto';
import { In } from 'typeorm';
import { z } from 'zod';
import { AppDataSource } from '../database/dataSource';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { MachineEntity } from '../models/Machine';
import { AuditLogEntity } from '../models/AuditLog';
import { StigAssessmentJobEntity } from '../models/StigAssessmentJob';
import { StigReleaseCandidateEntity } from '../models/StigReleaseCandidate';
import { requirePermission } from '../middleware/authz';
import { recordAudit } from '../auth';
import { createError } from '../middleware/errorHandler';
import { parsePage, parsePageSize } from '../utils/paging';
import { logger } from '../utils/logger';
import {
  importPowerStigServer2022MemberServer,
  importStigs,
  ImportResult,
} from '../stigs/stigImporter';
import { fetchStigCatalog } from '../stigs/stigCatalog';
import { checkForUpdates, getStigUpdateConfiguration } from '../stigs/stigUpdateScheduler';
import {
  assessApplicableStigs,
  getBenchmarkAssessmentSupport,
  getReleaseAssessmentSupport,
  resolveApplicableStigs,
} from '../services/stigAssessmentService';
import {
  applyReleaseCandidate,
  listReleaseCandidates,
} from '../stigs/stigReleaseService';
import scapContentRouter from './scapContent';
import { publisherTrustStatus } from '../stigs/publisherProvenance';
import { PublisherManifestEntity } from '../models/PublisherManifest';

const router = Router();
router.use('/:benchmarkId/scap-content', scapContentRouter);
router.get('/publisher-trust', requirePermission('dashboard:read'), (_req, res, next) => {
  try { res.json(publisherTrustStatus()); }
  catch (error) { next(error); }
});
router.get('/publisher-manifests/:hash', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{64}$/.test(req.params.hash)) throw createError('Invalid publisher manifest digest', 400, 'VALIDATION_ERROR');
    if (process.env.MOCK_MODE === 'true') throw createError('Publisher proofs require persistent storage', 409, 'PUBLISHER_PROOF_UNAVAILABLE');
    const proof = await AppDataSource.getRepository(PublisherManifestEntity).findOne({
      where: { id: req.params.hash }, select: { id: true, envelope: true },
    });
    if (!proof) throw createError('Publisher manifest proof not found', 404, 'NOT_FOUND');
    if (createHash('sha256').update(proof.envelope).digest('hex') !== proof.id) {
      throw createError('Stored publisher manifest digest mismatch', 500, 'PUBLISHER_PROOF_CORRUPTED');
    }
    return res.type('application/jose').attachment(`${proof.id}.jws`).send(proof.envelope);
  } catch (error) { return next(error); }
});

// ── Manual update request state; scheduled health is recorded in audit_logs ──
export interface UpdateCheckStatus {
  running: boolean;
  lastRun?: Date;
  results?: Array<{
    benchmarkId: string;
    title: string;
    installedVersion: string | null;
    availableVersion: string | null;
    updateAvailable: boolean;
  }>;
  error?: string;
}
export const updateCheckStatus: UpdateCheckStatus = { running: false };

export interface ImportStatus {
  running: boolean;
  jobId?: string;
  startedAt?: Date;
  completedAt?: Date;
  results?: ImportResult[];
  error?: string;
}
export const importStatus: ImportStatus = { running: false };

// ── Mock data ─────────────────────────────────────────────────────────────────
const MOCK_BENCHMARKS = [
  {
    benchmarkId:           'Windows_10_STIG',
    title:                 'Microsoft Windows 10 Security Technical Implementation Guide',
    category:              'Operating System',
    platform:              'Windows',
    latestInstalledVersion:'V2R8',
    latestAvailableVersion:'V2R9',
    sourceUrl:             'https://public.cyber.mil/stigs/downloads/',
    lastContentUpdate:     new Date('2024-01-15'),
    active:                true,
    versions: [
      { version: 'V2R9', benchmarkDate: '2024-01-15', ruleCount: 276, catICount: 5, catIICount: 248, catIIICount: 23, status: 'active' },
      { version: 'V2R8', benchmarkDate: '2023-10-25', ruleCount: 275, catICount: 5, catIICount: 247, catIIICount: 23, status: 'superseded' },
    ],
  },
  {
    benchmarkId:           'Windows_Server_2022_STIG',
    title:                 'Microsoft Windows Server 2022 Security Technical Implementation Guide',
    category:              'Operating System',
    platform:              'Windows',
    latestInstalledVersion:'V2R2',
    latestAvailableVersion:'V2R2',
    sourceUrl:             'https://public.cyber.mil/stigs/downloads/',
    lastContentUpdate:     new Date('2023-10-25'),
    active:                true,
    versions: [
      { version: 'V2R2', benchmarkDate: '2023-10-25', ruleCount: 291, catICount: 6, catIICount: 254, catIIICount: 31, status: 'active' },
    ],
  },
  {
    benchmarkId:           'MS_Edge_STIG',
    title:                 'Microsoft Edge Security Technical Implementation Guide',
    category:              'Browser',
    platform:              'Windows',
    latestInstalledVersion:'V2R1',
    latestAvailableVersion:'V2R1',
    sourceUrl:             'https://public.cyber.mil/stigs/downloads/',
    lastContentUpdate:     new Date('2023-07-24'),
    active:                true,
    versions: [
      { version: 'V2R1', benchmarkDate: '2023-07-24', ruleCount: 96, catICount: 2, catIICount: 88, catIIICount: 6, status: 'active' },
    ],
  },
];

const MOCK_CONTROLS = Array.from({ length: 20 }, (_, i) => ({
  id:             `Windows_10_STIG|V-22070${i}`,
  vulnId:         `V-22070${i}`,
  ruleId:         `SV-22070${i}r123456_rule`,
  title:          `Sample Control ${i + 1}`,
  severity:       ['high', 'medium', 'low'][i % 3],
  checkType:      ['Registry', 'AuditPolicy', 'UserRightsAssignment', 'Service', 'Manual'][i % 5],
  checkContent:   'Navigate to the following registry key and verify the value...',
  fixText:        'Configure the policy value to...',
  benchmarkId:    'Windows_10_STIG',
  stigVersionId:  'Windows_10_STIG-V2R8',
}));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/stigs
// ─────────────────────────────────────────────────────────────────────────────
router.get('/', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const MOCK = process.env.MOCK_MODE === 'true';
    if (MOCK) {
      return res.json({
        data: MOCK_BENCHMARKS.map((benchmark) => ({
          ...benchmark,
          automaticAssessmentSupported: getBenchmarkAssessmentSupport(benchmark, benchmark.latestInstalledVersion).supported,
          assessmentUnsupportedReason: getBenchmarkAssessmentSupport(benchmark, benchmark.latestInstalledVersion).reason,
        })),
        total: MOCK_BENCHMARKS.length,
      });
    }

    const repo = AppDataSource.getRepository(StigBenchmarkEntity);
    const benchmarks = await repo.find({
      where: { active: true },
      order: { title: 'ASC' },
    });

    const data = await Promise.all(benchmarks.map(async (b) => {
      const version = await AppDataSource.getRepository(StigVersionEntity).findOne({
        where: { benchmarkId: b.id, version: b.latestInstalledVersion ?? '' },
      });
      const support = version ? await getReleaseAssessmentSupport(AppDataSource, b, version)
        : getBenchmarkAssessmentSupport(b, null);
      return ({
      ...b,
      automaticAssessmentSupported: support.supported,
      assessmentUnsupportedReason: support.reason,
      updateAvailable:
        b.latestAvailableVersion !== null &&
        b.latestAvailableVersion !== b.latestInstalledVersion,
    }); }));

    return res.json({ data, total: data.length });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/stigs/update-check/status
// ─────────────────────────────────────────────────────────────────────────────
router.get('/update-check/status', requirePermission('dashboard:read'), (_req, res) => {
  res.json(updateCheckStatus);
});

router.get('/import/status', requirePermission('dashboard:read'), (_req, res) => {
  res.json(importStatus);
});

router.get('/release-candidates', requirePermission('dashboard:read'), async (_req, res, next) => {
  try {
    if (process.env.MOCK_MODE === 'true') return res.json({ data: [], total: 0 });
    const candidates = await listReleaseCandidates(AppDataSource);
    return res.json({ data: candidates, total: candidates.length });
  } catch (err) {
    return next(err);
  }
});

router.get('/update-health', requirePermission('dashboard:read'), async (_req, res, next) => {
  try {
    const configuration = getStigUpdateConfiguration();
    if (process.env.MOCK_MODE === 'true') {
      return res.json({ ...configuration, lastCheck: null, releases: {}, assessments: {}, mock: true });
    }
    const counts = async (entity: typeof StigAssessmentJobEntity | typeof StigReleaseCandidateEntity) => {
      const rows = await AppDataSource.getRepository(entity).createQueryBuilder('item')
        .select('item.status', 'status').addSelect('COUNT(*)', 'count')
        .groupBy('item.status').getRawMany<{ status: string; count: string }>();
      return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
    };
    const [lastCheck, releases, assessments] = await Promise.all([
      AppDataSource.getRepository(AuditLogEntity).findOne({
        where: { action: 'stig.update.checked' }, order: { timestamp: 'DESC' },
      }),
      counts(StigReleaseCandidateEntity),
      counts(StigAssessmentJobEntity),
    ]);
    return res.json({
      ...configuration,
      lastCheck: lastCheck ? { timestamp: lastCheck.timestamp, result: lastCheck.result, details: lastCheck.details } : null,
      releases,
      assessments,
      mock: false,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/assessment-jobs', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const status = z.enum(['pending', 'running', 'blocked', 'failed']).optional().safeParse(req.query.status);
    if (!status.success) return res.status(400).json({ error: 'Invalid reassessment status filter' });
    const page = parsePage(req.query.page);
    const pageSize = parsePageSize(req.query.pageSize, 25);
    if (process.env.MOCK_MODE === 'true') return res.json({ data: [], total: 0, page, pageSize });
    const [jobs, total] = await AppDataSource.getRepository(StigAssessmentJobEntity).findAndCount({
      where: { status: status.data || In(['pending', 'running', 'blocked', 'failed']) },
      relations: ['machine', 'version', 'version.benchmark'],
      order: { nextAttemptAt: 'ASC', createdAt: 'ASC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return res.json({
      data: jobs.map((job) => ({
        id: job.id,
        machineId: job.machineId,
        machineName: job.machine.name,
        benchmarkId: job.version.benchmark.benchmarkId,
        title: job.version.benchmark.title,
        version: job.version.version,
        status: job.status,
        attempts: job.attempts,
        nextAttemptAt: job.nextAttemptAt,
        startedAt: job.startedAt,
        errorMessage: job.errorMessage,
      })),
      total,
      page,
      pageSize,
    });
  } catch (err) {
    return next(err);
  }
});

router.post(
  '/release-candidates/:candidateId/apply',
  requirePermission('stig:import'),
  async (req, res, next) => {
    try {
      const parsedId = z.string().uuid().safeParse(req.params.candidateId);
      if (!parsedId.success) {
        return res.status(400).json({ error: 'Invalid staged release ID' });
      }
      if (process.env.MOCK_MODE === 'true') {
        return res.status(202).json({ message: 'Release applied (mock mode)' });
      }
      const actor = req.principal?.upn || req.principal?.objectId || 'unknown';
      const result = await applyReleaseCandidate(AppDataSource, parsedId.data, actor);
      await recordAudit(req, {
        action: 'stig.release_approved',
        entityType: 'stig_release_candidate',
        entityId: parsedId.data,
        after: result,
        result: 'Success',
      });
      return res.status(201).json(result);
    } catch (err) {
      return next(err);
    }
  },
);

router.get('/catalog', requirePermission('stig:import'), async (_req, res, next) => {
  try {
    const catalog = await fetchStigCatalog();
    return res.json({
      data: catalog.entries.map(({ title, version, releaseDate }) => ({ title, version, releaseDate })),
      total: catalog.entries.length,
      fetchedAt: catalog.fetchedAt,
    });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/stigs/:benchmarkId
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:benchmarkId', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const { benchmarkId } = req.params;
    const MOCK = process.env.MOCK_MODE === 'true';

    if (MOCK) {
      const bm = MOCK_BENCHMARKS.find((b) => b.benchmarkId === benchmarkId);
      if (!bm) return next(createError('Benchmark not found', 404, 'NOT_FOUND'));
      return res.json({
        ...bm,
        automaticAssessmentSupported: getBenchmarkAssessmentSupport(bm, bm.latestInstalledVersion).supported,
        assessmentUnsupportedReason: getBenchmarkAssessmentSupport(bm, bm.latestInstalledVersion).reason,
      });
    }

    const bmRepo = AppDataSource.getRepository(StigBenchmarkEntity);
    const svRepo = AppDataSource.getRepository(StigVersionEntity);

    const benchmark = await bmRepo.findOne({ where: { benchmarkId } });
    if (!benchmark) return next(createError('Benchmark not found', 404, 'NOT_FOUND'));

    const versions = await svRepo.find({
      where: { benchmarkId: benchmark.id },
      order: { benchmarkDate: 'DESC' },
    });

    const currentVersion = versions.find((v) => v.version === benchmark.latestInstalledVersion);
    const support = currentVersion ? await getReleaseAssessmentSupport(AppDataSource, benchmark, currentVersion)
      : getBenchmarkAssessmentSupport(benchmark, null);
    return res.json({
      ...benchmark,
      versions,
      automaticAssessmentSupported: support.supported,
      assessmentUnsupportedReason: support.reason,
    });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/stigs/:benchmarkId/controls
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:benchmarkId/controls', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const { benchmarkId } = req.params;
    const {
      page = '1',
      pageSize = '100',
      severity,
      checkType,
      q,
      version,
    } = req.query as Record<string, string>;

    const p  = parsePage(page);
    const ps = parsePageSize(pageSize, 50, 200);

    const MOCK = process.env.MOCK_MODE === 'true';
    if (MOCK) {
      let controls = MOCK_CONTROLS.filter((c) => c.benchmarkId === benchmarkId);
      if (severity)  controls = controls.filter((c) => c.severity === severity);
      if (checkType) controls = controls.filter((c) => c.checkType === checkType);
      if (q) {
        const lower = q.toLowerCase();
        controls = controls.filter(
          (c) => c.title.toLowerCase().includes(lower) || c.vulnId.toLowerCase().includes(lower),
        );
      }
      const total = controls.length;
      return res.json({ data: controls.slice((p - 1) * ps, p * ps), total, page: p, pageSize: ps });
    }

    const benchmark = await AppDataSource.getRepository(StigBenchmarkEntity).findOne({
      where: { benchmarkId },
    });
    if (!benchmark) return next(createError('Benchmark not found', 404, 'NOT_FOUND'));

    // Resolve stigVersionId
    let stigVersionId: string;
    if (version) {
      const sv = await AppDataSource.getRepository(StigVersionEntity).findOne({
        where: { benchmarkId: benchmark.id, version },
      });
      if (!sv) return next(createError('Version not found', 404, 'NOT_FOUND'));
      stigVersionId = sv.id;
    } else {
      // Find active version
      const sv = await AppDataSource.getRepository(StigVersionEntity).findOne({
        where: { benchmarkId: benchmark.id, status: 'active' },
        order: { benchmarkDate: 'DESC' },
      });
      if (!sv) return next(createError('No active version found for this benchmark', 404, 'NOT_FOUND'));
      stigVersionId = sv.id;
    }

    const controlRepo = AppDataSource.getRepository(ControlEntity);
    const qb = controlRepo
      .createQueryBuilder('c')
      .where('c.stigVersionId = :stigVersionId', { stigVersionId });

    if (severity)  qb.andWhere('c.severity = :severity', { severity });
    if (checkType) qb.andWhere('c.checkType = :checkType', { checkType });
    if (q) {
      qb.andWhere(
        '(c.title ILIKE :q OR c.vulnId ILIKE :q OR c.ruleId ILIKE :q)',
        { q: `%${q}%` },
      );
    }

    const [controls, total] = await qb
      .orderBy('c.vulnId', 'ASC')
      .skip((p - 1) * ps)
      .take(ps)
      .getManyAndCount();

    return res.json({ data: controls, total, page: p, pageSize: ps });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/stigs/import
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/import',
  requirePermission('stig:import'),
  async (req, res, next) => {
    try {
      const { benchmarkTitles, force = false, dryRun = false } = req.body as {
        benchmarkTitles?: string[];
        force?: boolean;
        dryRun?: boolean;
      };

      const MOCK = process.env.MOCK_MODE === 'true';
      if (MOCK) {
        const jobId = `import-${Date.now()}`;
        importStatus.running = false;
        importStatus.jobId = jobId;
        importStatus.startedAt = new Date();
        importStatus.completedAt = new Date();
        importStatus.results = [];
        importStatus.error = undefined;
        await recordAudit(req, {
          action: 'stig.imported',
          entityType: 'stig_benchmark',
          entityId: jobId,
          after: { benchmarks: benchmarkTitles ?? 'all', force, dryRun, mock: true, jobId },
          result: 'Success',
        });
        return res.status(202).json({
          message: 'Import triggered (mock mode — no actual download)',
          jobId,
        });
      }

      if (importStatus.running) {
        return res.status(409).json({
          message: 'A STIG import is already in progress',
          jobId: importStatus.jobId,
        });
      }

      // Run import async — respond immediately with 202
      const jobId = `import-${Date.now()}`;
      importStatus.running = true;
      importStatus.jobId = jobId;
      importStatus.startedAt = new Date();
      importStatus.completedAt = undefined;
      importStatus.results = undefined;
      importStatus.error = undefined;
      await recordAudit(req, {
        action: 'stig.imported',
        entityType: 'stig_benchmark',
        entityId: jobId,
        after: { benchmarks: benchmarkTitles ?? 'all', force, dryRun, jobId },
        result: 'Success',
      });
      res.status(202).json({ message: 'Import started', jobId });

      importStigs({
        benchmarkTitles,
        force,
        dryRun,
        dataSource: AppDataSource,
      })
        .then((results) => {
          importStatus.running = false;
          importStatus.completedAt = new Date();
          importStatus.results = results;
          const failed = results.filter((result) => result.error);
          if (failed.length > 0) {
            importStatus.error = `${failed.length} of ${results.length} STIG imports failed. First error: ${failed[0].title}: ${failed[0].error}`;
          }
        })
        .catch((err: Error) => {
          importStatus.running = false;
          importStatus.completedAt = new Date();
          importStatus.error = err.message;
          logger.error(`[StigsRoute] Import job ${jobId} failed: ${err.message}`);
        });
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/import/powerstig-server-2022-ms',
  requirePermission('stig:import'),
  async (req, res, next) => {
    try {
      const result = await importPowerStigServer2022MemberServer(AppDataSource);
      await recordAudit(req, {
        action: 'stig.imported',
        entityType: 'stig_benchmark',
        entityId: result.benchmarkId,
        after: result,
        result: 'Success',
      });
      return res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/stigs/update-check
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/update-check',
  requirePermission('stig:import'),
  async (req, res, next) => {
    try {
      if (updateCheckStatus.running) {
        return res.status(409).json({ message: 'Update check already in progress' });
      }

      const MOCK = process.env.MOCK_MODE === 'true';
      if (MOCK) {
        return res.json({
          message: 'Update check triggered (mock mode)',
          results: MOCK_BENCHMARKS.map((b) => ({
            benchmarkId:      b.benchmarkId,
            title:            b.title,
            installedVersion: b.latestInstalledVersion,
            availableVersion: b.latestAvailableVersion,
            updateAvailable:  b.latestAvailableVersion !== b.latestInstalledVersion,
          })),
        });
      }

      // Run async
      res.status(202).json({ message: 'Update check started' });

      updateCheckStatus.running = true;
      checkForUpdates(AppDataSource)
        .then((results) => {
          updateCheckStatus.running = false;
          updateCheckStatus.lastRun = new Date();
          updateCheckStatus.results = results.map((r) => ({
            benchmarkId:      r.benchmarkId,
            title:            r.title,
            installedVersion: r.installedVersion,
            availableVersion: r.availableVersion,
            updateAvailable:  r.updateAvailable,
          }));
        })
        .catch((err: Error) => {
          updateCheckStatus.running = false;
          updateCheckStatus.error = err.message;
          logger.error(`[StigsRoute] Update check failed: ${err.message}`);
        });
    } catch (err) {
      next(err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/stigs/:benchmarkId/scan
// Triggers PowerSTIG audit on all machines that have this benchmark assigned
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/:benchmarkId/scan',
  requirePermission('scan:trigger'),
  async (req, res, next) => {
    try {
      const { benchmarkId } = req.params;
      const { machineIds, version } = req.body as {
        machineIds?: string[];
        version?: string;
      };

      const MOCK = process.env.MOCK_MODE === 'true';
      if (MOCK) {
        await recordAudit(req, {
          action: 'stig.scan_triggered',
          entityType: 'stig_benchmark',
          entityId: benchmarkId,
          after: { machineIds: machineIds ?? null, version: version ?? null, mock: true },
          result: 'Success',
        });
        return res.json({
          message: `Scan triggered for ${benchmarkId} (mock mode)`,
          machinesQueued: machineIds?.length ?? 3,
        });
      }

      // Resolve active STIG version
      const benchmark = await AppDataSource.getRepository(StigBenchmarkEntity).findOne({
        where: { benchmarkId },
      });
      if (!benchmark) {
        return next(createError(`Benchmark ${benchmarkId} not found`, 404, 'NOT_FOUND'));
      }

      const svRepo = AppDataSource.getRepository(StigVersionEntity);
      const stigVersion = version
        ? await svRepo.findOne({ where: { benchmarkId: benchmark.id, version } })
        : await svRepo.findOne({
          where: { benchmarkId: benchmark.id, status: 'active' },
          order: { benchmarkDate: 'DESC' },
        });

      if (!stigVersion) {
        return next(createError(`No active version found for benchmark ${benchmarkId}`, 404, 'NOT_FOUND'));
      }

      // Get machines to scan (no OS filter — we dispatch per-OS below)
      const machineRepo = AppDataSource.getRepository(MachineEntity);
      const machines = machineIds
        ? await machineRepo.findBy({ id: In(machineIds), isActive: true })
        : await machineRepo.findBy({ isActive: true });

      if (machines.length === 0) {
        return res.json({ message: 'No machines found to scan', machinesQueued: 0 });
      }

      const applicableMachines: MachineEntity[] = [];
      for (const machine of machines) {
        if ((await resolveApplicableStigs(AppDataSource, machine, benchmarkId, stigVersion.version)).length) {
          const support = await getReleaseAssessmentSupport(AppDataSource, benchmark, stigVersion, machine);
          if (!support.supported) return next(createError(support.reason, 409, 'SCANNER_UNSUPPORTED'));
          applicableMachines.push(machine);
        }
      }
      if (applicableMachines.length === 0) {
        return res.status(422).json({
          message: `No active machines are applicable to ${benchmarkId}`,
          machinesQueued: 0,
        });
      }

      // Queue scans — respond immediately
      res.status(202).json({
        message: `STIG assessment triggered for ${applicableMachines.length} applicable machine(s)`,
        machinesQueued: applicableMachines.length,
        benchmarkId,
        version: stigVersion.version,
      });

      void assessApplicableStigs(
        AppDataSource,
        applicableMachines,
        benchmarkId,
        stigVersion.version,
      ).then((summary) => {
        logger.info(
          `[StigsRoute] Assessment ${benchmarkId} complete: completed=${summary.completed}, failed=${summary.failed}, skipped=${summary.skipped}`,
        );
      }).catch((error: any) => {
        logger.error(`[StigsRoute] Assessment ${benchmarkId} failed: ${error?.message ?? error}`);
      });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
