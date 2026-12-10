import { randomUUID } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { StigVersionEntity } from '../models/StigVersion';
import { ExternalAssessmentImportEntity } from '../models/ExternalAssessmentImport';
import { TypeOrmAuditWriter } from '../auth/writers';
import { createError } from '../middleware/errorHandler';
import { recomputeMachineCompliance } from '../services/machineCompliance';
import { loadAnswerContext, resolveSharedAnswer } from '../services/assessmentHierarchy';
import { checklistHash } from './cklb';
import { ccisToNistControls } from '../data/cciNistMapping';
import { evidenceFreshnessOf } from '../services/evidenceFreshness';
import { ChecklistActor, checklistTransaction } from './workspace';
import { ExternalAssessmentInput, parseExternalAssessment, planExternalAssessment } from './assessmentInterchange';

export function assertLinkedMachine(machine: Pick<MachineEntity, 'resourceId'>): void {
  if (!/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/(?:Microsoft\.Compute\/virtualMachines|Microsoft\.HybridCompute\/machines)\/[^/]+$/i.test(machine.resourceId ?? '')) {
    throw createError('An existing Azure VM or Azure Arc-linked machine is required; external files never create or auto-link assets', 400, 'AZURE_LINK_REQUIRED');
  }
}

/** Uses the same scanner/hierarchy/workspace advisory lock domains as native ingestion. */
export function externalAssessmentTransaction<T>(ds: DataSource, work: (db: EntityManager) => Promise<T>): Promise<T> {
  return checklistTransaction(ds, async (db) => {
    const [{ acquired }] = await db.query('SELECT pg_try_advisory_xact_lock($1) AS acquired', [739_842_333]);
    if (!acquired) throw createError('A remote assessment is running; retry after it completes', 409, 'ASSESSMENT_BUSY');
    await db.query('SELECT pg_advisory_xact_lock($1)', [739_842_335]);
    return work(db);
  });
}

export async function previewExternalAssessment(
  db: EntityManager, actor: ChecklistActor, input: ExternalAssessmentInput, now = new Date(),
) {
  const machine = await db.getRepository(MachineEntity).findOne({
    where: { id: input.machineId }, lock: { mode: 'pessimistic_write' },
  });
  if (!machine) throw createError('Machine not found', 404, 'NOT_FOUND');
  assertLinkedMachine(machine);
  let version = await db.getRepository(StigVersionEntity).findOne({
    where: { id: input.stigVersionId }, relations: ['benchmark'],
  });
  if (!version) throw createError('Exact installed STIG release not found', 404, 'NOT_FOUND');
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`stig:${version.benchmark.benchmarkId}`]);
  version = await db.getRepository(StigVersionEntity).findOne({
    where: { id: input.stigVersionId }, relations: ['benchmark'],
  });
  if (!version) throw createError('Exact installed STIG release changed; preview again', 409, 'STALE_PREVIEW');
  const controls = await db.getRepository(ControlEntity).find({ where: { stigVersionId: version.id }, order: { id: 'ASC' } });
  const parsed = parseExternalAssessment(input.format, input.content, version, controls, now, input.observedAt);
  const answers = await loadAnswerContext(db);
  const findings = await db.getRepository(FindingEntity).find({
    where: { machineId: machine.id }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' },
  });
  const plan = planExternalAssessment(parsed.rows, controls, findings, parsed.sourceType, now);
  for (const target of plan) {
    if (resolveSharedAnswer(answers, machine, target.controlId)) target.outcome = 'preserved_human';
  }
  const omittedRules = controls.filter((c) => !parsed.rows.some((r) => r.ruleId === c.ruleId)).map((c) => c.ruleId);
  const previewHash = checklistHash(JSON.stringify({
    actor: actor.id, input, machine,
    version: { id: version.id, sourceHash: version.sourceHash, version: version.version,
      benchmarkId: version.benchmark.benchmarkId, publisherProvenance: version.publisherProvenance ?? null },
    controls, plan, answers,
  }));
  return {
    previewHash, machine: { id: machine.id, name: machine.name, resourceId: machine.resourceId },
    stigVersionId: version.id, benchmarkId: version.benchmark.benchmarkId, version: version.version,
    sourceHash: parsed.sourceHash, reportedTarget: parsed.target,
    sourceType: parsed.sourceType, publisherVerified: false,
    releasePublisherProvenance: version.publisherProvenance ?? null,
    precedence: 'Human and inherited decisions always win. Otherwise preserve newer/equal observations and higher-fidelity sources. Undated rows are not applied. Omitted rules are unchanged.',
    outcomes: plan.map(({ before, row, ...result }) => ({
      ...result, incomingStatus: row.status, observedAt: row.observedAt,
      existing: before.map((f) => ({ id: f.id, status: f.status, sourceType: f.sourceType,
        reviewedAt: f.reviewedAt, observedAt: evidenceFreshnessOf(f, now).observedAt })),
    })),
    omittedRules, changes: plan.filter((p) => p.outcome === 'apply').length,
    _internal: { machine, version, controls, parsed, plan },
  };
}

export async function applyExternalAssessment(
  ds: DataSource, actor: ChecklistActor, input: ExternalAssessmentInput, previewHash: string,
) {
  return externalAssessmentTransaction(ds, async (db) => {
    const preview = await previewExternalAssessment(db, actor, input);
    if (preview.previewHash !== previewHash) throw createError('Assessment, machine, release, or evidence changed. Preview again before confirming.', 409, 'STALE_PREVIEW');
    if (!preview.changes) throw createError('No dated observations can replace current evidence under source precedence', 400, 'NO_CHANGES');
    const { parsed, version, controls, plan, machine } = preview._internal;
    const receiptId = randomUUID();
    const provenance = {
      format: input.format, sourceHash: parsed.sourceHash, releaseSourceHash: version.sourceHash,
      releasePublisherProvenance: version.publisherProvenance ?? null,
      approvedBy: actor.id, rationale: input.rationale, reportedTarget: parsed.target,
      timestampAuthority: input.format === 'xccdf' ? 'external-report' : 'uploader-asserted',
      assertedObservedAt: input.observedAt ?? null, publisherVerified: false,
    };
    const repo = db.getRepository(FindingEntity);
    const writer = new TypeOrmAuditWriter(db);
    const audit = async (action: string, entityType: string, entityId: string, before: unknown, after: unknown) =>
      writer.write({
        action, entityType, entityId, actorUserId: actor.id, actorRole: actor.role,
        before, after, sourceIp: actor.ip, correlationId: actor.correlationId,
        occurredAt: new Date(), result: 'Success',
      });
    await db.getRepository(ExternalAssessmentImportEntity).save({
      id: receiptId, machineId: machine.id, stigVersionId: version.id,
      format: input.format, sourceHash: parsed.sourceHash, sourceText: input.content,
      importedBy: actor.id, rationale: input.rationale, previewHash,
      outcomes: preview.outcomes, provenance,
    });
    for (const target of plan.filter((p) => p.outcome === 'apply')) {
      const control = controls.find((c) => c.id === target.controlId)!;
      const row = target.row;
      const old = target.before[0];
      // Only a unique persisted finding may be changed; duplicate historical rows remain untouched.
      if (target.before.length > 1) throw createError('Duplicate finding identities require reconciliation before import', 409, 'AMBIGUOUS_FINDING');
      const finding = repo.create({
        ...(old ?? {}), machineId: machine.id, controlId: control.id, severity: control.severity,
        sourceType: parsed.sourceType, status: row.status, comments: row.comments, findingDetails: row.findingDetails,
        reviewedAt: new Date(row.observedAt!),
        evidence: { ...provenance, externalAssessmentImportId: receiptId, observedAt: row.observedAt },
        mappingChain: {
          source: parsed.sourceType, sourceRef: `external-assessment:${receiptId}`,
          vulnNum: control.vulnId, ruleId: control.ruleId, cciRefs: control.ccis ?? [],
          nistControls: ccisToNistControls(control.ccis ?? []), stigBenchmarkId: version.benchmark.benchmarkId,
          stigBenchmarkVersion: version.version, benchmarkSha256: version.sourceHash,
          mappedAt: new Date().toISOString(), mappedBy: 'external-exact-release@1',
        },
      });
      await repo.save(finding);
      await audit('finding.external_assessment_imported', 'finding', finding.id, old ?? null, finding);
    }
    await recomputeMachineCompliance(db, machine);
    await audit('assessment.external_imported', 'machine', machine.id, null, {
      receiptId, ...provenance, stigVersionId: version.id, outcomes: preview.outcomes, omittedRules: preview.omittedRules,
    });
    const { _internal: _ignored, ...publicPreview } = preview;
    return { ...publicPreview, receiptId, applied: preview.changes };
  });
}
