import { DataSource, EntityManager } from 'typeorm';
import { AssetPoolEntity } from '../models/AssetPool';
import { AssetPoolMemberEntity } from '../models/AssetPoolMember';
import { MachineEntity } from '../models/Machine';
import { ManualAnswerEntity } from '../models/ManualAnswer';
import { createError } from '../middleware/errorHandler';
import { platformOf } from '../utils/platform';

export type AnswerDatabase = Pick<DataSource, 'getRepository'>;

export async function answerTransaction<T>(
  ds: DataSource, action: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  return ds.transaction(async (manager) => {
    // Serialize hierarchy and shared-answer mutations, including scan inheritance.
    await manager.query('SELECT pg_advisory_xact_lock($1)', [739_842_335]);
    return action(manager);
  });
}

export function poolPath(pools: AssetPoolEntity[], id: string): AssetPoolEntity[] {
  const byId = new Map(pools.map((p) => [p.id, p]));
  const path: AssetPoolEntity[] = [];
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current) {
    if (seen.has(current.id)) throw createError('Hierarchy cannot contain a cycle', 409, 'HIERARCHY_CYCLE');
    seen.add(current.id);
    path.unshift(current);
    if (!current.parentId) break;
    const parent = byId.get(current.parentId);
    if (!parent) throw createError('Hierarchy parent not found', 409, 'HIERARCHY_PARENT');
    current = parent;
  }
  return path;
}

export function validatePoolParent(pools: AssetPoolEntity[], id: string, parentId: string | null): void {
  if (!parentId) return;
  const parent = pools.find((p) => p.id === parentId && p.status === 'active');
  if (!parent) throw createError('Select an active parent scope', 400, 'VALIDATION_ERROR');
  if (parentId === id || poolPath(pools, parentId).some((p) => p.id === id)) {
    throw createError('A scope cannot be its own descendant', 409, 'HIERARCHY_CYCLE');
  }
}

export function effectivePools(
  pools: AssetPoolEntity[], memberships: AssetPoolMemberEntity[], machine: MachineEntity,
): AssetPoolEntity[] {
  const directIds = new Set(memberships.filter((m) => m.machineId === machine.id).map((m) => m.poolId));
  const included = new Map<string, AssetPoolEntity>();
  for (const pool of pools) {
    const path = poolPath(pools, pool.id);
    if (path.some((p) => p.status !== 'active')) continue;
    const tagMatch = pool.selectionMode === 'tag' && pool.tagRule && Object.keys(pool.tagRule).length > 0
      && Object.entries(pool.tagRule).every(([key, value]) => machine.tags?.[key] === value);
    if (!directIds.has(pool.id) && !tagMatch) continue;
    for (const ancestor of path) included.set(ancestor.id, ancestor);
  }
  return [...included.values()];
}

export interface AnswerContext {
  pools: AssetPoolEntity[];
  memberships: AssetPoolMemberEntity[];
  answers: ManualAnswerEntity[];
}

export async function loadAnswerContext(db: AnswerDatabase): Promise<AnswerContext> {
  const [pools, memberships, answers] = await Promise.all([
    db.getRepository(AssetPoolEntity).find(),
    db.getRepository(AssetPoolMemberEntity).find(),
    db.getRepository(ManualAnswerEntity).find(),
  ]);
  return { pools, memberships, answers };
}

export function resolveSharedAnswer(
  context: AnswerContext, machine: MachineEntity, controlId: string,
): ManualAnswerEntity | undefined {
  const memberPools = effectivePools(context.pools, context.memberships, machine);
  const ids = new Set(memberPools.map((p) => p.id));
  const candidates = context.answers.filter((a) =>
    a.controlId === controlId && a.scopeType === 'pool' && ids.has(a.scopeId));
  // Only an actual descendant overrides an ancestor; unrelated overlapping
  // branches must never win merely because of traversal order or depth.
  const leaves = candidates.filter((a) => !candidates.some((b) =>
    a.scopeId !== b.scopeId && poolPath(context.pools, b.scopeId).some((p) => p.id === a.scopeId)));
  if (leaves.length > 1) {
    const values = new Set(leaves.map((a) => JSON.stringify([a.status, a.comments, a.findingDetails])));
    if (values.size > 1) {
      throw createError(
        `Conflicting shared answers for ${machine.name} / ${controlId}; use a machine exception or remove overlapping scope membership`,
        409, 'INHERITANCE_CONFLICT',
      );
    }
  }
  return leaves.sort((a, b) => a.scopeId.localeCompare(b.scopeId))[0]
    ?? context.answers.find((a) =>
      a.controlId === controlId && a.scopeType === 'platform' && a.scopeId === platformOf(machine));
}
