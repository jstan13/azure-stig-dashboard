import { DataSource, ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { z } from 'zod';
import { permittedGlobally } from '../auth/can';
import { ImportedChecklistEntity } from '../models/ImportedChecklist';
import { MachineEntity } from '../models/Machine';
import { AssetPoolEntity } from '../models/AssetPool';
import { AssetPoolMemberEntity } from '../models/AssetPoolMember';
import { effectivePools } from '../services/assessmentHierarchy';
import { createError } from '../middleware/errorHandler';
import { ChecklistActor, assertScope, checklistScopeAllowed, checklistTransaction, auditChecklist } from './workspace';

type Database = Pick<DataSource, 'getRepository'>;
export const checklistFilters = z.object({
  machineId: z.string().uuid().optional(),
  poolId: z.string().uuid().optional(),
  os: z.enum(['windows', 'linux']).optional(),
  application: z.string().trim().max(200).default(''),
  linkState: z.enum(['all', 'linked', 'unlinked']).default('all'),
  lifecycle: z.enum(['active', 'archived', 'all']).default('active'),
});

function readableMachines(db: Database, actor: ChecklistActor) {
  const query = db.getRepository(MachineEntity).createQueryBuilder('machine')
    .where('machine.isActive = true')
    .andWhere("machine.resourceId ~* '/providers/(Microsoft[.]Compute/virtualMachines|Microsoft[.]HybridCompute/machines)/[^/]+$'");
  if (!permittedGlobally(actor.roles, 'dashboard:read')) {
    const ids = [...actor.roles.byCollection.keys()].filter((id) => checklistScopeAllowed(actor, id, 'dashboard:read'));
    if (!ids.length) query.andWhere('1=0');
    else query.andWhere(`(
      EXISTS (SELECT 1 FROM collection_assets membership
        WHERE membership."machineId"::text = machine.id::text AND membership."collectionId"::text IN (:...inventoryCollections))
      OR EXISTS (SELECT 1 FROM collections boundary
        WHERE boundary.id::text IN (:...inventoryCollections) AND boundary.status = 'active'
          AND boundary."selectionMode" = 'tag' AND boundary."tagRule" <> '{}'::jsonb
          AND machine.tags @> boundary."tagRule")
    )`, { inventoryCollections: ids });
  }
  return query;
}

export async function listChecklistInventory(
  db: Database, actor: ChecklistActor, search: string, checklistId?: string,
) {
  const query = readableMachines(db, actor);
  if (checklistId) {
    const doc = await db.getRepository(ImportedChecklistEntity).findOneBy({ id: checklistId });
    if (!doc) throw createError('Checklist not found', 404, 'NOT_FOUND');
    assertScope(actor, doc.collectionId, 'dashboard:read');
    if (!search) {
      const names = [...new Set([doc.hostName, doc.fqdn].filter(Boolean).flatMap((name) =>
        [name.toLowerCase(), name.split('.')[0].toLowerCase()]))];
      if (names.length) query.andWhere("(LOWER(machine.name) IN (:...names) OR split_part(LOWER(machine.name), '.', 1) IN (:...names))", { names });
      else query.andWhere('1=0');
    }
  }
  if (search) query.andWhere('(machine.name ILIKE :search OR machine.resourceId ILIKE :search)', { search: `%${search}%` });
  const machines = await query.orderBy('machine.name', 'ASC').addOrderBy('machine.id', 'ASC').take(101).getMany();
  return {
    data: machines.slice(0, 100).map(({ id, name, resourceId, osType, osVersion }) => ({ id, name, resourceId, osType, osVersion })),
    hasMore: machines.length > 100,
  };
}

export async function filterChecklists<T extends ObjectLiteral>(
  db: Database, actor: ChecklistActor, query: SelectQueryBuilder<T>, filters: z.infer<typeof checklistFilters>,
) {
  if (filters.lifecycle !== 'all') {
    query.andWhere(`checklist."archivedAt" IS ${filters.lifecycle === 'active' ? '' : 'NOT '}NULL`);
  }
  if (filters.linkState !== 'all') {
    query.andWhere(`checklist."machineId" IS ${filters.linkState === 'unlinked' ? '' : 'NOT '}NULL`);
  }
  if (filters.application) {
    query.andWhere('(checklist."technologyArea" ILIKE :application OR checklist.title ILIKE :application)',
      { application: `%${filters.application}%` });
  }
  if (filters.machineId || filters.poolId || filters.os) {
    const machines = readableMachines(db, actor);
    if (filters.machineId) machines.andWhere('machine.id = :machineId', { machineId: filters.machineId });
    if (filters.os) machines.andWhere('LOWER(machine.osType) = :os', { os: filters.os });
    let matching = await machines.getMany();
    if (filters.poolId) {
      const [pools, memberships] = await Promise.all([
        db.getRepository(AssetPoolEntity).find(), db.getRepository(AssetPoolMemberEntity).find(),
      ]);
      if (!pools.some((pool) => pool.id === filters.poolId && pool.status === 'active')) {
        throw createError('Choose an active inventory pool', 400, 'VALIDATION_ERROR');
      }
      matching = matching.filter((machine) => effectivePools(pools, memberships, machine).some((pool) => pool.id === filters.poolId));
    }
    if (matching.length) query.andWhere('checklist."machineId" IN (:...inventoryIds)', { inventoryIds: matching.map((machine) => machine.id) });
    else query.andWhere('1=0');
  }
  return query;
}

export const inventoryLinkSchema = z.object({
  machineId: z.string().uuid().nullable(),
  revision: z.number().int().min(0),
  confirmed: z.literal(true),
}).strict();

export async function linkChecklistInventory(
  ds: DataSource, actor: ChecklistActor, checklistId: string, input: z.infer<typeof inventoryLinkSchema>,
) {
  return checklistTransaction(ds, async (db) => {
    const repo = db.getRepository(ImportedChecklistEntity);
    const doc = await repo.findOneBy({ id: checklistId });
    if (!doc) throw createError('Checklist not found', 404, 'NOT_FOUND');
    assertScope(actor, doc.collectionId, 'findings:write');
    if (doc.archivedAt) throw createError('Restore the checklist before changing its inventory link', 409, 'CHECKLIST_ARCHIVED');
    if (doc.revision !== input.revision) throw createError('Checklist changed; reload before confirming its inventory link', 409, 'STALE_PREVIEW');
    if (input.machineId && !await readableMachines(db, actor).andWhere('machine.id = :id', { id: input.machineId }).getOne()) {
      throw createError('Choose an active Azure/Arc inventory machine you are authorized to read', 403, 'FORBIDDEN');
    }
    if (doc.machineId === input.machineId) return doc;
    const before = { machineId: doc.machineId, revision: doc.revision };
    doc.machineId = input.machineId;
    doc.linkedBy = input.machineId ? actor.id : null;
    doc.linkedAt = input.machineId ? new Date() : null;
    doc.revision++;
    await repo.save(doc);
    await auditChecklist(db, actor, 'checklist.inventory.linked', doc.id, before, {
      machineId: doc.machineId, revision: doc.revision, linkedBy: doc.linkedBy, linkedAt: doc.linkedAt,
    });
    return doc;
  });
}
