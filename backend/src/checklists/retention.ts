import { randomUUID } from 'crypto';
import cron from 'node-cron';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { permittedGlobally } from '../auth/can';
import { ImportedChecklistEntity } from '../models/ImportedChecklist';
import { ChecklistRuleEntity } from '../models/ChecklistRule';
import { createError } from '../middleware/errorHandler';
import { logger } from '../utils/logger';
import { isLosslessChecklistText } from './cklb';
import { ChecklistActor, checklistTransaction, auditChecklist } from './workspace';

const DAY = 86400000;
export function checklistRetentionPolicy(env: NodeJS.ProcessEnv = process.env) {
  const enabled = env.CHECKLIST_RETENTION_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('CHECKLIST_RETENTION_ENABLED must be true or false');
  return { enabled: enabled === 'true', inactiveDays: 365, graceDays: 30, batchSize: 100 };
}
type Policy = ReturnType<typeof checklistRetentionPolicy>;
const reason = z.string().trim().min(1).max(2000).refine(isLosslessChecklistText, 'Use valid text without NUL characters');
export const lifecycleSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('archive'), reason, revision: z.number().int().min(0), confirmed: z.literal(true) }).strict(),
  z.object({ action: z.literal('restore'), reason, revision: z.number().int().min(0), confirmed: z.literal(true) }).strict(),
  z.object({ action: z.literal('hold'), enabled: z.boolean(), reason, revision: z.number().int().min(0), confirmed: z.literal(true) }).strict(),
]);

export async function changeChecklistLifecycle(
  ds: DataSource, actor: ChecklistActor, id: string, input: z.infer<typeof lifecycleSchema>, now = new Date(),
) {
  if (!permittedGlobally(actor.roles, 'collection:manage')) throw createError('Global administration is required', 403, 'FORBIDDEN');
  return checklistTransaction(ds, async (db) => {
    const repo = db.getRepository(ImportedChecklistEntity);
    const doc = await repo.findOneBy({ id });
    if (!doc) throw createError('Checklist not found; purged sources cannot be restored', 404, 'NOT_FOUND');
    if (doc.revision !== input.revision) throw createError('Checklist changed; reload before confirming lifecycle changes', 409, 'STALE_PREVIEW');
    const before = { archivedAt: doc.archivedAt, legalHold: doc.legalHold, holdReason: doc.holdReason, lastActivityAt: doc.lastActivityAt };
    if (input.action === 'hold') {
      doc.legalHold = input.enabled;
      doc.holdReason = input.enabled ? input.reason : null;
    } else if (input.action === 'archive') {
      if (doc.legalHold) throw createError('A legal hold prevents archiving this checklist', 409, 'LEGAL_HOLD');
      if (doc.archivedAt) throw createError('Checklist is already archived', 409, 'CHECKLIST_ARCHIVED');
      doc.archivedAt = now;
    } else {
      if (!doc.archivedAt) throw createError('Checklist is not archived', 409, 'VALIDATION_ERROR');
      doc.archivedAt = null;
      // An explicit restoration grants a fresh inactivity window.
      doc.lastActivityAt = now;
    }
    doc.revision++;
    await repo.save(doc);
    await auditChecklist(db, actor, `checklist.lifecycle.${input.action}`, id, before, {
      archivedAt: doc.archivedAt, legalHold: doc.legalHold, holdReason: doc.holdReason,
      lastActivityAt: doc.lastActivityAt, reason: input.reason, revision: doc.revision,
    });
    return doc;
  });
}

function candidates(ds: Pick<DataSource, 'getRepository'>, now: Date, policy: Policy) {
  return ds.getRepository(ImportedChecklistEntity).createQueryBuilder('checklist')
    .where('checklist."legalHold" = false')
    .andWhere(`((checklist."archivedAt" IS NULL AND checklist."lastActivityAt" <= :inactiveBefore)
      OR (checklist."archivedAt" IS NOT NULL AND checklist."archivedAt" <= :purgeBefore))`, {
      inactiveBefore: new Date(now.getTime() - policy.inactiveDays * DAY),
      purgeBefore: new Date(now.getTime() - policy.graceDays * DAY),
    });
}

export async function previewChecklistRetention(ds: DataSource, now = new Date(), policy = checklistRetentionPolicy()) {
  const rows = await candidates(ds, now, policy).select('checklist."archivedAt" IS NOT NULL', 'purge')
    .addSelect('COUNT(*)', 'count').groupBy('checklist."archivedAt" IS NOT NULL')
    .getRawMany<{ purge: boolean; count: string }>();
  return {
    ...policy, checkedAt: now.toISOString(),
    archiveCandidates: Number(rows.find((row) => !row.purge)?.count ?? 0),
    purgeCandidates: Number(rows.find((row) => row.purge)?.count ?? 0),
    held: await ds.getRepository(ImportedChecklistEntity).countBy({ legalHold: true }),
  };
}

export async function runChecklistRetention(ds: DataSource, now = new Date(), policy = checklistRetentionPolicy()) {
  if (!policy.enabled) return { archived: 0, purged: 0 };
  return checklistTransaction(ds, async (db) => {
    const docs = await candidates(db, now, policy).orderBy('checklist.lastActivityAt', 'ASC')
      .addOrderBy('checklist.id', 'ASC').take(policy.batchSize).getMany();
    const actor: ChecklistActor = {
      id: 'system:checklist-retention', role: 'system', correlationId: randomUUID(), ip: 'scheduler',
      roles: { global: new Set(['admin']), byCollection: new Map() },
    };
    let archived = 0;
    let purged = 0;
    for (const doc of docs) {
      if (doc.archivedAt) {
        await auditChecklist(db, actor, 'checklist.retention.purged', doc.id, doc, { purgedAt: now, policy });
        await db.getRepository(ChecklistRuleEntity).delete({ checklistId: doc.id });
        await db.getRepository(ImportedChecklistEntity).delete(doc.id);
        purged++;
      } else {
        await auditChecklist(db, actor, 'checklist.retention.archived', doc.id, {
          archivedAt: null, revision: doc.revision, lastActivityAt: doc.lastActivityAt,
        }, { archivedAt: now, revision: doc.revision + 1, policy });
        await db.getRepository(ImportedChecklistEntity).update(doc.id, { archivedAt: now, revision: doc.revision + 1 });
        archived++;
      }
    }
    return { archived, purged };
  });
}

export function startChecklistRetentionScheduler(ds: DataSource): void {
  const policy = checklistRetentionPolicy();
  if (!policy.enabled) { logger.info('[ChecklistRetention] Disabled; no sources will be automatically deleted'); return; }
  if (process.env.CKLB_WORKSPACE_ENABLED !== 'true') throw new Error('Checklist retention requires CKLB_WORKSPACE_ENABLED=true');
  let running = false;
  cron.schedule('17 * * * *', async () => {
    if (running) { logger.warn('[ChecklistRetention] Previous pass is still running; skipping this tick'); return; }
    running = true;
    try { logger.info('[ChecklistRetention] Pass completed', await runChecklistRetention(ds, new Date(), policy)); }
    catch (error) { logger.error('[ChecklistRetention] Pass failed; transaction rolled back', { error }); }
    finally { running = false; }
  });
  logger.info('[ChecklistRetention] Enabled: hourly, 365-day inactivity, 30-day restore window; legal holds excluded');
}
