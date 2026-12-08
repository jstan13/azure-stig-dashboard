import { DataSource } from 'typeorm';
import { FindingEntity } from '../models/Finding';
import { MachineEntity } from '../models/Machine';
import { ControlEntity } from '../models/Control';
import { AssetPoolEntity } from '../models/AssetPool';
import { AssetPoolMemberEntity } from '../models/AssetPoolMember';
import { ManualAnswerEntity } from '../models/ManualAnswer';
import { platformOf } from '../utils/platform';
import { recomputeMachineCompliance } from './machineCompliance';
import {
  AnswerContext, AnswerDatabase, answerTransaction, effectivePools, loadAnswerContext, resolveSharedAnswer,
} from './assessmentHierarchy';
import { createError } from '../middleware/errorHandler';

export type ManualScope = 'machine' | 'pool' | 'platform';
const SCOPE_RANK: Record<ManualScope, number> = { machine: 3, pool: 2, platform: 1 };
const MANUAL_STATUSES = new Set(['open', 'not_a_finding', 'not_applicable', 'not_reviewed']);

export function isManualStatus(value: unknown): value is string {
  return typeof value === 'string' && MANUAL_STATUSES.has(value);
}

export function scopeCanOverwrite(incoming: ManualScope, current: ManualScope | null): boolean {
  return !current || SCOPE_RANK[incoming] >= SCOPE_RANK[current];
}

export async function machineIdsForScope(
  db: AnswerDatabase, scopeType: 'pool' | 'platform', scopeId: string,
): Promise<string[]> {
  const machines = await db.getRepository(MachineEntity).find({ where: { isActive: true } });
  if (scopeType === 'platform') return machines.filter((m) => platformOf(m) === scopeId).map((m) => m.id);
  const [pools, memberships] = await Promise.all([
    db.getRepository(AssetPoolEntity).find(), db.getRepository(AssetPoolMemberEntity).find(),
  ]);
  return machines.filter((m) => effectivePools(pools, memberships, m).some((p) => p.id === scopeId)).map((m) => m.id);
}

export async function poolsForMachine(db: AnswerDatabase, machine: MachineEntity): Promise<AssetPoolEntity[]> {
  const [pools, memberships] = await Promise.all([
    db.getRepository(AssetPoolEntity).find(), db.getRepository(AssetPoolMemberEntity).find(),
  ]);
  return effectivePools(pools, memberships, machine);
}

export async function recomputeCompliance(db: AnswerDatabase, machineIds: string[]): Promise<void> {
  for (const id of new Set(machineIds)) {
    const machine = await db.getRepository(MachineEntity).findOne({ where: { id } });
    if (machine) await recomputeMachineCompliance(db, machine);
  }
}

export function isMachineAnswer(finding: FindingEntity): boolean {
  return finding.manualAnswerScope === 'machine'
    || (!finding.manualAnswerScope && finding.sourceType === 'manual' && !finding.inheritedAnswerBaseline);
}

export function materializeSharedAnswer(finding: FindingEntity, answer?: ManualAnswerEntity): boolean {
  if (isMachineAnswer(finding)) return false;
  const before = JSON.stringify(finding);
  const inherited = finding.manualAnswerScope === 'pool' || finding.manualAnswerScope === 'platform';
  if (answer) {
    if (!finding.inheritedAnswerBaseline && !inherited) {
      finding.inheritedAnswerBaseline = {
        status: finding.status, comments: finding.comments, findingDetails: finding.findingDetails,
        sourceType: finding.sourceType, reviewedAt: finding.reviewedAt?.toISOString() ?? null,
      };
    }
    finding.status = answer.status;
    finding.comments = answer.comments ?? finding.inheritedAnswerBaseline?.comments ?? '';
    finding.findingDetails = answer.findingDetails ?? finding.inheritedAnswerBaseline?.findingDetails ?? '';
    finding.sourceType = 'manual';
    finding.manualAnswerScope = answer.scopeType;
    finding.manualAnswerScopeId = answer.scopeId;
    finding.reviewedAt = answer.updatedAt;
  } else if (inherited) {
    const baseline = finding.inheritedAnswerBaseline;
    finding.status = baseline?.status ?? 'not_reviewed';
    finding.comments = baseline?.comments ?? '';
    finding.findingDetails = baseline?.findingDetails ?? '';
    finding.sourceType = baseline?.sourceType ?? 'resource-graph';
    finding.reviewedAt = baseline?.reviewedAt ? new Date(baseline.reviewedAt) : null;
    finding.manualAnswerScope = null;
    finding.manualAnswerScopeId = null;
    finding.inheritedAnswerBaseline = null;
  }
  return before !== JSON.stringify(finding);
}

export async function reconcileMachineAnswers(
  db: AnswerDatabase, machine: MachineEntity, context: AnswerContext, controlId?: string,
): Promise<number> {
  const repo = db.getRepository(FindingEntity);
  const findings = await repo.find({
    where: { machineId: machine.id, ...(controlId ? { controlId } : {}) },
    lock: { mode: 'pessimistic_write' },
  });
  const machineControls = new Set(findings.filter(isMachineAnswer).map((finding) => finding.controlId));
  let updated = 0;
  for (const finding of findings) {
    if (machineControls.has(finding.controlId)) continue;
    const answer = resolveSharedAnswer(context, machine, finding.controlId);
    if (materializeSharedAnswer(finding, answer)) {
      await repo.save(finding);
      updated++;
    }
  }
  if (updated) await recomputeMachineCompliance(db, machine);
  return updated;
}

/** Re-resolve after membership, parent, or answer changes, including former members. */
export async function reconcileAllAnswers(db: AnswerDatabase, controlId?: string): Promise<number> {
  const context = await loadAnswerContext(db);
  const machines = await db.getRepository(MachineEntity).find();
  let updated = 0;
  for (const machine of machines) updated += await reconcileMachineAnswers(db, machine, context, controlId);
  return updated;
}

export interface SharedAnswerInput {
  scopeType: 'pool' | 'platform';
  scopeId: string;
  controlId: string;
  status: string;
  comments?: string | null;
  findingDetails?: string | null;
  answeredBy?: string | null;
}

export async function saveSharedAnswer(db: AnswerDatabase, input: SharedAnswerInput) {
  if (!isManualStatus(input.status)) throw createError('Invalid assessment status', 400, 'VALIDATION_ERROR');
  for (const value of [input.comments, input.findingDetails]) {
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 100000)) {
      throw createError('Assessment text must be a string of at most 100000 characters', 400, 'VALIDATION_ERROR');
    }
  }
  const control = await db.getRepository(ControlEntity).findOne({ where: { id: input.controlId } });
  if (!control) throw createError('Control not found', 404, 'NOT_FOUND');
  if (input.scopeType === 'pool') {
    const pool = await db.getRepository(AssetPoolEntity).findOne({ where: { id: input.scopeId, status: 'active' } });
    if (!pool) throw createError('Active scope not found', 404, 'NOT_FOUND');
  }
  const repo = db.getRepository(ManualAnswerEntity);
  let answer = await repo.findOne({
    where: { scopeType: input.scopeType, scopeId: input.scopeId, controlId: input.controlId },
  });
  answer ??= repo.create({
    scopeType: input.scopeType, scopeId: input.scopeId, controlId: input.controlId, vulnId: control.vulnId,
  });
  answer.status = input.status;
  if (input.comments !== undefined) answer.comments = input.comments;
  if (input.findingDetails !== undefined) answer.findingDetails = input.findingDetails;
  answer.answeredBy = input.answeredBy ?? null;
  answer = await repo.save(answer);
  const context = await loadAnswerContext(db);
  const machines = await db.getRepository(MachineEntity).find();
  const targets = new Set(await machineIdsForScope(db, input.scopeType, input.scopeId));
  const previous = await db.getRepository(FindingEntity).find({ where: {
    controlId: input.controlId, manualAnswerScope: input.scopeType, manualAnswerScopeId: input.scopeId,
  } });
  previous.forEach((f) => targets.add(f.machineId));
  let applied = 0;
  for (const machine of machines.filter((m) => targets.has(m.id))) {
    applied += await reconcileMachineAnswers(db, machine, context, input.controlId);
  }
  return { answer, applied };
}

export async function upsertAndApplyManualAnswer(ds: DataSource, input: SharedAnswerInput) {
  return answerTransaction(ds, (db) => saveSharedAnswer(db, input));
}

export async function revertManualAnswer(
  ds: DataSource, scopeType: 'pool' | 'platform', scopeId: string, controlId: string,
): Promise<number> {
  return answerTransaction(ds, async (db) => {
    const repo = db.getRepository(ManualAnswerEntity);
    const answer = await repo.findOne({ where: { scopeType, scopeId, controlId } });
    if (!answer) return 0;
    await repo.remove(answer);
    return reconcileAllAnswers(db, controlId);
  });
}

export async function reapplyAllForMachine(ds: DataSource, machine: MachineEntity): Promise<number> {
  return answerTransaction(ds, async (db) => reconcileMachineAnswers(db, machine, await loadAnswerContext(db)));
}
