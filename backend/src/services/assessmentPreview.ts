import { createHash } from 'crypto';
import { In } from 'typeorm';
import { AnswerDatabase, effectivePools, loadAnswerContext, resolveSharedAnswer } from './assessmentHierarchy';
import { FindingEntity } from '../models/Finding';
import { MachineEntity } from '../models/Machine';
import { ManualAnswerEntity } from '../models/ManualAnswer';
import { ControlEntity } from '../models/Control';
import { createError } from '../middleware/errorHandler';
import { isMachineAnswer, materializeSharedAnswer, SharedAnswerInput } from './manualAnswers';

export async function previewSharedAssessment(db: AnswerDatabase, input: SharedAnswerInput, lock = false) {
  const context = await loadAnswerContext(db);
  const pool = context.pools.find((p) => p.id === input.scopeId && p.status === 'active');
  if (!pool) throw createError('Active scope not found', 404, 'NOT_FOUND');
  const control = await db.getRepository(ControlEntity).findOne({ where: { id: input.controlId } });
  if (!control) throw createError('Control not found', 404, 'NOT_FOUND');
  const machines = (await db.getRepository(MachineEntity).find({
    where: { isActive: true }, ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  }))
    .filter((m) => effectivePools(context.pools, context.memberships, m).some((p) => p.id === pool.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const findings = machines.length ? await db.getRepository(FindingEntity).find({
    where: { machineId: In(machines.map((m) => m.id)), controlId: input.controlId },
    order: { id: 'ASC' },
    ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  }) : [];
  const existing = context.answers.find((a) =>
    a.scopeType === 'pool' && a.scopeId === pool.id && a.controlId === input.controlId);
  const proposed = Object.assign(new ManualAnswerEntity(), existing, {
    ...input, updatedAt: new Date(0),
  });
  const proposedContext = {
    ...context, answers: [...context.answers.filter((a) => a !== existing), proposed],
  };
  const values = (f: FindingEntity) => ({
    status: f.status, comments: f.comments ?? '', findingDetails: f.findingDetails ?? '',
    scope: f.manualAnswerScope ?? null, scopeId: f.manualAnswerScopeId ?? null,
  });
  const targets = machines.flatMap((machine) => {
    const rows = findings.filter((f) => f.machineId === machine.id);
    if (!rows.length) return [{
      machineId: machine.id, machineName: machine.name, findingId: null as string | null,
      outcome: 'missing' as string, before: null as ReturnType<typeof values> | null,
      after: null as ReturnType<typeof values> | null,
    }];
    const machineException = rows.some(isMachineAnswer);
    return rows.map((finding) => {
      const after = { ...finding };
      if (!machineException) materializeSharedAnswer(after,
        resolveSharedAnswer(proposedContext, machine, input.controlId));
      const applies = !machineException && after.manualAnswerScope === 'pool' && after.manualAnswerScopeId === pool.id;
      return {
        machineId: machine.id, machineName: machine.name, findingId: finding.id,
        outcome: applies ? 'apply' : 'preserved',
        before: values(finding), after: values(after),
      };
    });
  });
  const stable = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const previewHash = createHash('sha256').update(JSON.stringify({
    input, pools: stable(context.pools), memberships: stable(context.memberships),
    answers: stable(context.answers), machines: machines.map((m) => [m.id, m.updatedAt, m.tags]), findings,
  })).digest('hex');
  return {
    previewHash, control, targets,
    applies: targets.filter((t) => t.outcome === 'apply').length,
    preserved: targets.filter((t) => t.outcome === 'preserved').length,
    missing: targets.filter((t) => t.outcome === 'missing').length,
  };
}
