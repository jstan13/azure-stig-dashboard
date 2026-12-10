/**
 * Scan Orchestrator
 *
 * Coordinates all Azure connectors to perform a full or incremental scan.
 * Normalises raw Azure data into the internal data model and persists results.
 *
 * Flow:
 *   1. Discover VMs via ResourceGraph
 *   2. Enrich metadata via ARM
 *   3. Pull policy compliance states via Policy connector
 *   4. Pull Defender assessments via Defender connector
 *   5. Map findings to STIG controls via control mapping table
 *   6. Compute per-machine compliance scores
 *   7. Persist findings + scan record
 */

import { ResourceGraphConnector } from './resourceGraphConnector';
import { PolicyConnector, PolicyComplianceResult } from './policyConnector';
import { DefenderConnector, DefenderFinding } from './defenderConnector';
import { ARMConnector, VMMetadata } from './armConnector';
import { ScanOptions } from './baseConnector';
import { ResourceGraphEntry } from './resourceGraphConnector';
import { AppDataSource, mockStore } from '../database/dataSource';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { FindingEntity } from '../models/Finding';
import { ControlMappingEntity } from '../models/ControlMapping';
import { SubscriptionEntity } from '../models/Subscription';
import { ResourceGroupEntity } from '../models/ResourceGroup';
import { AuditLogEntity } from '../models/AuditLog';
import { StigVersionEntity } from '../models/StigVersion';
import { shouldReplaceFinding } from '../scanning/sourceFidelity';
import {
  buildAssignmentName,
  getMachineGcComplianceReport,
  syncGcReportToDb,
} from '../scanning/guestConfigDeployer';
import { reapplyAllForMachine } from '../services/manualAnswers';
import { assessApplicableStigs, AssessmentSummary } from '../services/stigAssessmentService';
import { loadMachineCompliance } from '../services/machineCompliance';
import { logger } from '../utils/logger';
import { randomUUID as uuidv4 } from 'crypto';
import { refreshProductInventory } from '../services/productInventory';

const MOCK_MODE = process.env.MOCK_MODE === 'true';

export interface OrchestrationResult {
  scanId: string;
  machineCount: number;
  findingCount: number;
  openCount: number;
  durationMs: number;
  assessments: AssessmentSummary;
}

export function shouldReconcileInventory(options: ScanOptions): boolean {
  return !options.since && !options.resourceIds?.length && !options.resourceGroupNames?.length;
}

export class ScanOrchestrator {
  private resourceGraph = new ResourceGraphConnector();
  private policy = new PolicyConnector();
  private defender = new DefenderConnector();
  private arm = new ARMConnector();

  async runScan(options: ScanOptions = {}): Promise<OrchestrationResult> {
    const start = Date.now();
    const scanId = uuidv4();
    logger.info(`[Orchestrator] Scan ${scanId} started`);

    if (MOCK_MODE) {
      // In mock mode the data is already seeded — just create a fresh scan record
      const openCount = mockStore.findings.filter((f: any) => f.status === 'open').length;
      const scanRecord = {
        id: scanId,
        machineId: options.resourceIds?.[0] || mockStore.machines[0]?.id,
        machineName: 'all-machines',
        subscriptionId: options.subscriptionIds?.[0] || 'mock-sub-001',
        triggeredBy: options.resourceIds ? 'on-demand' : 'full-scan',
        scanType: options.resourceIds ? 'on-demand' : options.since ? 'incremental' : 'full',
        status: 'completed',
        startedAt: new Date(start).toISOString(),
        completedAt: new Date().toISOString(),
        totalControls: mockStore.controls.length,
        openFindings: openCount,
        compliantControls: mockStore.findings.filter((f: any) => f.status === 'not_a_finding').length,
      };
      mockStore.scans.unshift(scanRecord);
      mockStore.auditLogs.unshift({
        id: uuidv4(),
        action: 'scan.completed',
        actor: 'system',
        targetId: scanId,
        targetType: 'scan',
        timestamp: new Date().toISOString(),
        details: { scanType: scanRecord.scanType, openFindings: openCount },
      });

      return {
        scanId,
        machineCount: mockStore.machines.length,
        findingCount: mockStore.findings.length,
        openCount,
        durationMs: Date.now() - start,
        assessments: { attempted: 0, completed: 0, failed: 0, skipped: 0 },
      };
    }

    // ── Real Azure scan ────────────────────────────────────────────────────
    try {
      // Step 1: Discover VMs
      const rgResult = await this.resourceGraph.scan(options);
      logger.info(`[Orchestrator] Discovered ${rgResult.data.length} VMs`);

      // Step 2: Enrich with ARM metadata
      const armResult = await this.arm.scan(options);

      // Step 3: Policy compliance
      const policyResult = await this.policy.scan(options);

      // Step 4: Defender assessments
      const defenderResult = await this.defender.scan(options);

      // ── Step 5: Persist Subscriptions / ResourceGroups / Machines ──────
      const armByResourceId = new Map<string, VMMetadata>();
      for (const m of armResult.data) armByResourceId.set(m.resourceId.toLowerCase(), m);

      const reconcileInventory = shouldReconcileInventory(options);
      const machines = await persistMachines(rgResult.data, armByResourceId, reconcileInventory);
      logger.info(`[Orchestrator] Upserted ${machines.length} machine(s)`);
      // Resource discovery is read-only and never creates software-install or compliance claims.
      await refreshProductInventory(AppDataSource, machines, options);

      // ── Step 6: Normalize Policy + Defender results into Findings ──────
      const findingResults = await persistFindings(
        machines,
        policyResult.data,
        defenderResult.data,
      );
      logger.info(
        `[Orchestrator] Wrote ${findingResults.total} finding(s) (${findingResults.open} open)`,
      );

      // ── Step 6b: Guest Configuration (in-guest) ingestion ──────────────
      // Azure Policy + Defender only see cloud-plane posture (~5-15% of a STIG).
      // The bulk of a STIG is in-guest OS state, surfaced here via Azure Guest
      // Configuration. Results flow through the same best-source precedence, so
      // they upgrade the matching control-plane findings without downgrading any
      // higher-fidelity PowerSTIG/SCAP result already on record.
      // Set GUEST_CONFIG_INGEST=off to skip (e.g. when GC is not deployed).
      if (process.env.GUEST_CONFIG_INGEST !== 'off') {
        try {
          const gcSynced = await ingestGuestConfiguration(machines);
          if (gcSynced > 0) {
            logger.info(
              `[Orchestrator] Guest Configuration synced ${gcSynced} in-guest finding(s)`,
            );
          }
        } catch (gcErr: any) {
          logger.warn(
            `[Orchestrator] Guest Configuration ingestion skipped: ${gcErr?.message}`,
          );
        }
      }

      // ── Step 6c: Run applicable in-guest STIG assessments ──────────────
      // Applicability is derived conservatively from the discovered OS and
      // active imported benchmark metadata. Failures are isolated per
      // machine/benchmark so one offline or misconfigured host does not stop
      // the rest of the fleet assessment.
      const assessments = await assessApplicableStigs(AppDataSource, machines);
      logger.info(
        `[Orchestrator] STIG assessments: attempted=${assessments.attempted}, completed=${assessments.completed}, failed=${assessments.failed}, skipped=${assessments.skipped}`,
      );

      // ── Step 6d: Inherit shared manual answers (pool / platform) ───────
      // Manual STIG answers authored once at a pool or platform scope are
      // re-applied here so newly-discovered machines inherit them and edits
      // re-propagate. Machine-specific answers always take precedence.
      for (const machine of machines) {
        await reapplyAllForMachine(AppDataSource, machine);
      }

      // Recompute authoritative totals from the DB: the GC step may have changed
      // statuses via best-source precedence after the policy/defender counts.
      const totals = await summariseMachineFindings(machines);

      // ── Step 7: Update machine compliance scores and lastScanDate ──────
      const completedAt = new Date();
      await updateMachineRollups(machines, completedAt);

      // ── Step 8: Persist a single Scan row per machine + a summary row ──
      const summaryScanId = await persistScans({
        scanId,
        machines,
        startedAt: new Date(start),
        completedAt,
        triggeredBy: options.resourceIds ? 'on-demand' : 'full-scan',
        scanType: options.resourceIds
          ? 'on-demand'
          : options.since
            ? 'incremental'
            : 'full',
        openCount: totals.open,
        totalControls: totals.total,
        compliantControls: totals.compliant,
      });

      // ── Step 9: Audit ──────────────────────────────────────────────────
      try {
        const auditRepo = AppDataSource.getRepository(AuditLogEntity);
        await auditRepo.save(
          auditRepo.create({
            action: 'scan.completed',
            actor: 'system',
            targetId: summaryScanId,
            targetType: 'scan',
            result: 'Success',
            details: {
              machineCount: machines.length,
              findingCount: totals.total,
              openCount: totals.open,
              durationMs: Date.now() - start,
            },
          }),
        );
      } catch (auditErr: any) {
        logger.warn('[Orchestrator] audit write failed:', auditErr?.message);
      }

      return {
        scanId: summaryScanId,
        machineCount: machines.length,
        findingCount: totals.total,
        openCount: totals.open,
        durationMs: Date.now() - start,
        assessments,
      };
    } catch (err: any) {
      logger.error('[Orchestrator] Scan failed:', err.message);
      throw err;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers (real-mode persistence)
// ─────────────────────────────────────────────────────────────────────────────

interface FindingTotals {
  total: number;
  open: number;
  compliant: number;
  notApplicable: number;
}

async function persistMachines(
  rgEntries: ResourceGraphEntry[],
  armByResourceId: Map<string, VMMetadata>,
  reconcileInventory: boolean,
): Promise<MachineEntity[]> {
  const subRepo = AppDataSource.getRepository(SubscriptionEntity);
  const rgRepo = AppDataSource.getRepository(ResourceGroupEntity);
  const machineRepo = AppDataSource.getRepository(MachineEntity);

  // Pre-collect distinct subscription IDs / resource-group IDs to upsert
  const subIds = new Set<string>();
  const rgKeys = new Map<string, { id: string; name: string; subscriptionId: string; location?: string }>();
  for (const e of rgEntries) {
    subIds.add(e.subscriptionId);
    const rgId = `/subscriptions/${e.subscriptionId}/resourceGroups/${e.resourceGroupName}`;
    if (!rgKeys.has(rgId)) {
      rgKeys.set(rgId, {
        id: rgId,
        name: e.resourceGroupName,
        subscriptionId: e.subscriptionId,
        location: e.location,
      });
    }
  }

  // Upsert subscriptions
  for (const id of subIds) {
    const existing = await subRepo.findOne({ where: { id } });
    if (!existing) {
      await subRepo.save(
        subRepo.create({ id, displayName: id, isActive: true }),
      );
    }
  }

  // Upsert resource groups
  for (const rg of rgKeys.values()) {
    const existing = await rgRepo.findOne({ where: { id: rg.id } });
    if (existing) {
      if (rg.location && existing.location !== rg.location) {
        existing.location = rg.location;
        await rgRepo.save(existing);
      }
    } else {
      await rgRepo.save(rgRepo.create(rg));
    }
  }

  // Upsert machines (Azure resource IDs are case-insensitive).
  const machines: MachineEntity[] = [];
  const existingMachines = await machineRepo.find();
  const existingByResourceId = new Map(
    existingMachines.map((machine) => [machine.resourceId.toLowerCase(), machine]),
  );
  for (const e of rgEntries) {
    const resourceId = e.id.toLowerCase();
    const arm = armByResourceId.get(resourceId);
    const osType =
      arm?.osType ||
      e.properties?.storageProfile?.osDisk?.osType ||
      e.properties?.osName ||
      'Unknown';
    const osVersion =
      arm?.osVersion || e.properties?.osSku || undefined;

    const existing = existingByResourceId.get(resourceId);
    const row =
      existing ??
      machineRepo.create({
        resourceId,
        name: e.name,
        subscriptionId: e.subscriptionId,
        resourceGroupName: e.resourceGroupName,
        location: e.location,
        osType,
        osVersion,
        tags: e.tags,
        status: arm?.powerState || arm?.arcStatus || 'unknown',
        isActive: true,
      });

    // Always refresh mutable fields
    row.name = e.name;
    row.subscriptionId = e.subscriptionId;
    row.resourceGroupName = e.resourceGroupName;
    row.location = e.location ?? row.location;
    row.osType = osType;
    if (osVersion) row.osVersion = osVersion;
    row.tags = e.tags ?? row.tags;
    row.isActive = true;
    row.isArcConnected = /\/providers\/Microsoft\.HybridCompute\/machines\//i.test(resourceId);
    if (arm?.powerState || arm?.arcStatus) {
      row.status = (arm.powerState || arm.arcStatus) as string;
    }

    machines.push(await machineRepo.save(row));
  }

  if (reconcileInventory) {
    const discoveredIds = machines.map((machine) => machine.id);
    const staleQuery = machineRepo
      .createQueryBuilder()
      .update(MachineEntity)
      .set({ isActive: false });
    if (discoveredIds.length) {
      staleQuery.where('id NOT IN (:...discoveredIds)', { discoveredIds });
    }
    await staleQuery.execute();
  }

  return machines;
}

async function persistFindings(
  machines: MachineEntity[],
  policyResults: PolicyComplianceResult[],
  defenderResults: DefenderFinding[],
): Promise<FindingTotals> {
  const findingRepo = AppDataSource.getRepository(FindingEntity);
  const mappingRepo = AppDataSource.getRepository(ControlMappingEntity);

  const machineByResourceId = new Map(
    machines.map((m) => [normalizeAzureId(m.resourceId), m]),
  );
  const mappings = await mappingRepo.find();
  const mappingsBySource = new Map<string, ControlMappingEntity[]>();
  for (const mapping of mappings) {
    const key = `${mapping.sourceType.toLowerCase()}|${normalizeAzureId(mapping.sourceId)}`;
    const sourceMappings = mappingsBySource.get(key) ?? [];
    sourceMappings.push(mapping);
    mappingsBySource.set(key, sourceMappings);
  }

  let total = 0;
  let open = 0;
  let compliant = 0;
  let notApplicable = 0;

  // ── Policy → Finding ─────────────────────────────────────────────────────
  for (const p of policyResults) {
    const machine = machineByResourceId.get(normalizeAzureId(p.resourceId));
    if (!machine) continue;

    // Look up STIG control(s) mapped to this policy definition.
    const policyMappings = mappingsBySource.get(
      `azure-policy|${normalizeAzureId(p.policyDefinitionId)}`,
    ) ?? [];
    if (!policyMappings.length) continue;

    for (const mapping of policyMappings) {
      const status = mapPolicyState(p.complianceState);
      const result = await upsertFinding(findingRepo, {
        machineId: machine.id,
        controlId: mapping.controlId,
        status,
        sourceType: 'azure-policy',
        reviewedAt: p.evaluatedAt ?? null,
        evidence: {
          policyDefinitionId: p.policyDefinitionId,
          policyDefinitionName: p.policyDefinitionName,
          complianceState: p.complianceState,
          evaluatedAt: p.evaluatedAt,
          reason: p.reason,
        },
      });
      total++;
      if (result.status === 'open') open++;
      else if (result.status === 'not_a_finding') compliant++;
      else if (result.status === 'not_applicable') notApplicable++;
    }
  }

  // ── Defender → Finding ───────────────────────────────────────────────────
  for (const d of defenderResults) {
    const machine = machineByResourceId.get(normalizeAzureId(d.resourceId));
    if (!machine) continue;

    // Mappings keyed by defender assessment ID OR assessment name
    const sourceCandidates = [d.id, d.assessmentName, d.defenderRuleId].filter(
      (x): x is string => !!x,
    );
    const defenderMappings = sourceCandidates.flatMap(
      (sourceId) => mappingsBySource.get(`defender|${normalizeAzureId(sourceId)}`) ?? [],
    );
    if (!defenderMappings.length) continue;

    for (const mapping of defenderMappings) {
      const status = mapDefenderState(d.status);
      const result = await upsertFinding(findingRepo, {
        machineId: machine.id,
        controlId: mapping.controlId,
        status,
        severity: (d.severity || 'medium').toLowerCase(),
        sourceType: 'defender',
        reviewedAt: d.observedAt ?? null,
        evidence: {
          assessmentId: d.id,
          assessmentName: d.assessmentName,
          displayName: d.displayName,
          status: d.status,
          severity: d.severity,
          remediation: d.remediationDescription,
          observedAt: d.observedAt,
        },
      });
      total++;
      if (result.status === 'open') open++;
      else if (result.status === 'not_a_finding') compliant++;
      else if (result.status === 'not_applicable') notApplicable++;
    }
  }

  return { total, open, compliant, notApplicable };
}

async function upsertFinding(
  repo: import('typeorm').Repository<FindingEntity>,
  data: {
    machineId: string;
    controlId: string;
    status: string;
    severity?: string;
    sourceType: string;
    reviewedAt: Date | null;
    evidence: Record<string, any>;
  },
): Promise<FindingEntity> {
  const existing = await repo.findOne({
    where: { machineId: data.machineId, controlId: data.controlId },
  });
  if (existing) {
    // Best-source selection: only let this result overwrite the one already on
    // record if it comes from an equal-or-higher-fidelity source. A control-plane
    // signal (Policy/Defender) must never downgrade a high-fidelity in-guest
    // result, and no automated scan may overwrite a human reviewer's decision.
    if (!shouldReplaceFinding(existing.sourceType, data.sourceType)) {
      return existing;
    }
    if (existing.sourceType === data.sourceType && existing.reviewedAt && data.reviewedAt
      && existing.reviewedAt > data.reviewedAt) return existing;
    existing.status = data.status;
    if (data.severity) existing.severity = data.severity;
    existing.sourceType = data.sourceType;
    existing.evidence = data.evidence;
    existing.reviewedAt = data.reviewedAt;
    return repo.save(existing);
  }
  const row = repo.create({
    machineId: data.machineId,
    controlId: data.controlId,
    status: data.status,
    severity: data.severity ?? 'medium',
    sourceType: data.sourceType,
    reviewedAt: data.reviewedAt,
    evidence: data.evidence,
  });
  return repo.save(row);
}

async function updateMachineRollups(
  machines: MachineEntity[],
  completedAt: Date,
): Promise<void> {
  const machineRepo = AppDataSource.getRepository(MachineEntity);
  const compliance = await loadMachineCompliance(AppDataSource, machines);
  for (const m of machines) {
    m.complianceScore = compliance.get(m.id)!.breakdown.score;
    m.lastScanDate = completedAt;
    await machineRepo.save(m);
  }
}

export function normalizeAzureId(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

interface PersistScansArgs {
  scanId: string;
  machines: MachineEntity[];
  startedAt: Date;
  completedAt: Date;
  triggeredBy: string;
  scanType: string;
  openCount: number;
  totalControls: number;
  compliantControls: number;
}

async function persistScans(args: PersistScansArgs): Promise<string> {
  const scanRepo = AppDataSource.getRepository(ScanEntity);
  const compliance = await loadMachineCompliance(AppDataSource, args.machines);

  // Write a Scan row per machine so the per-machine "last scan" UI works.
  for (const m of args.machines) {
    const detail = compliance.get(m.id)!;
    const open = detail.breakdown.open;
    const compliant = detail.breakdown.notAFinding;

    const row = scanRepo.create({
      machineId: m.id,
      machineName: m.name,
      subscriptionId: m.subscriptionId,
      resourceGroupName: m.resourceGroupName,
      triggeredBy: args.triggeredBy,
      scanType: args.scanType,
      status: 'completed',
      startedAt: args.startedAt,
      completedAt: args.completedAt,
      totalControls: detail.breakdown.expectedRules ?? detail.findings.length,
      openFindings: open,
      compliantControls: compliant,
    });
    await scanRepo.save(row);
  }

  // Summary row with the synthetic orchestrator-level scanId so the API caller
  // gets a single ID to reference (matches the pre-existing mock behaviour).
  const summary = scanRepo.create({
    id: args.scanId,
    machineId: args.machines[0]?.id ?? args.scanId,
    machineName: 'all-machines',
    subscriptionId: args.machines[0]?.subscriptionId,
    triggeredBy: args.triggeredBy,
    scanType: args.scanType,
    status: 'completed',
    startedAt: args.startedAt,
    completedAt: args.completedAt,
    totalControls: args.totalControls,
    openFindings: args.openCount,
    compliantControls: args.compliantControls,
  });
  await scanRepo.save(summary);
  return summary.id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Guest Configuration (in-guest) ingestion
// ─────────────────────────────────────────────────────────────────────────────

interface ResolvedStigVersion {
  stigVersionId: string;
  benchmarkId: string;
  version: string;
}

/**
 * Resolve the active STIG version that applies to a machine's OS so we can build
 * the Guest Configuration assignment name and map GC resources back to controls.
 * Best-effort keyword match against the benchmark platform/title; returns null
 * when no active benchmark matches (the GC step is then skipped for that host).
 */
async function resolveActiveStigVersion(
  osType?: string,
  osVersion?: string,
): Promise<ResolvedStigVersion | null> {
  const versionRepo = AppDataSource.getRepository(StigVersionEntity);
  const versions = await versionRepo.find({
    where: { status: 'active' },
    relations: ['benchmark'],
  });
  if (!versions.length) return null;

  const tokens = `${osType ?? ''} ${osVersion ?? ''}`
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (!tokens.length) return null;

  let best: { v: StigVersionEntity; score: number } | null = null;
  for (const v of versions) {
    const haystack =
      `${v.benchmark?.platform ?? ''} ${v.benchmark?.title ?? ''} ${v.benchmark?.benchmarkId ?? ''}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) score += token.length;
    }
    if (score > 0 && (!best || score > best.score)) best = { v, score };
  }
  if (!best || !best.v.benchmark) return null;

  return {
    stigVersionId: best.v.id,
    benchmarkId: best.v.benchmark.benchmarkId,
    version: best.v.version,
  };
}

/**
 * Pull the latest Azure Guest Configuration compliance report for each Azure VM
 * and sync it into Findings. Per-machine failures (e.g. GC not assigned) are
 * swallowed so a missing in-guest source degrades gracefully to control-plane
 * data. Both Azure VM and Arc report APIs are supported.
 */
async function ingestGuestConfiguration(
  machines: MachineEntity[],
): Promise<number> {
  const versionCache = new Map<string, ResolvedStigVersion | null>();
  let synced = 0;

  for (const m of machines) {
    const target = /\/providers\/Microsoft\.HybridCompute\/machines\//i.test(m.resourceId) ? 'arc'
      : /\/providers\/Microsoft\.Compute\/virtualMachines\//i.test(m.resourceId) ? 'vm' : null;
    if (!target) continue;

    const osKey = `${m.osType}|${m.osVersion ?? ''}`;
    let resolved = versionCache.get(osKey);
    if (resolved === undefined) {
      resolved = await resolveActiveStigVersion(m.osType, m.osVersion);
      versionCache.set(osKey, resolved);
    }
    if (!resolved) continue;

    try {
      const assignmentName = buildAssignmentName(
        resolved.benchmarkId,
        resolved.version,
      );
      const report = await getMachineGcComplianceReport(
        m.subscriptionId,
        m.resourceGroupName,
        m.name,
        assignmentName,
        target,
      );
      if (!report) continue;

      const result = await syncGcReportToDb(
        report,
        m.id,
        resolved.stigVersionId,
        AppDataSource,
      );
      synced += result.updated;
    } catch (err: any) {
      logger.warn(
        `[Orchestrator] GC sync failed for ${m.name}: ${err?.message}`,
      );
    }
  }

  return synced;
}

/**
 * Recompute finding totals for a set of machines straight from the DB so the
 * scan summary reflects the final, best-source-resolved statuses.
 */
async function summariseMachineFindings(
  machines: MachineEntity[],
): Promise<{ total: number; open: number; compliant: number }> {
  const compliance = await loadMachineCompliance(AppDataSource, machines);
  let total = 0;
  let open = 0;
  let compliant = 0;

  for (const m of machines) {
    const detail = compliance.get(m.id)!;
    total += detail.breakdown.expectedRules ?? detail.findings.length;
    open += detail.breakdown.open;
    compliant += detail.breakdown.notAFinding;
  }

  return { total, open, compliant };
}

function mapPolicyState(state: string): string {
  switch (state) {
    case 'Compliant':
      return 'not_a_finding';
    case 'Exempt':
      return 'not_applicable';
    case 'NonCompliant':
      return 'open';
    default:
      return 'not_reviewed';
  }
}

function mapDefenderState(state: string): string {
  switch (state) {
    case 'Healthy':
      return 'not_a_finding';
    case 'NotApplicable':
      return 'not_applicable';
    case 'Unhealthy':
      return 'open';
    default:
      return 'not_reviewed';
  }
}
