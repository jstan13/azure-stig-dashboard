import { randomUUID } from 'crypto';
import { DataSource, EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { Zip, ZipDeflate, strToU8 } from 'fflate';
import { can, permittedGlobally } from '../auth/can';
import type { Permission } from '../auth/permissions';
import type { ResolvedRoles } from '../auth/roleResolver';
import { TypeOrmAuditWriter } from '../auth/writers';
import { CollectionEntity } from '../models/Collection';
import { ImportedChecklistEntity } from '../models/ImportedChecklist';
import { ChecklistRuleEntity } from '../models/ChecklistRule';
import { ChecklistBatchEntity, ChecklistBatchChange } from '../models/ChecklistBatch';
import { createError } from '../middleware/errorHandler';
import { AssessmentState, CHECKLIST_LIMITS, CHECKLIST_STATUSES, checklistHash, isLosslessChecklistText, parseCklb, serializeCklb } from './cklb';

export interface ChecklistActor {
  id: string;
  role: string;
  correlationId: string;
  ip: string;
  roles: ResolvedRoles;
}

export const importSchema = z.object({
  collectionId: z.string().uuid().nullable(),
  files: z.array(z.object({ filename: z.string().min(1).max(200), content: z.string() })).min(1).max(CHECKLIST_LIMITS.files),
}).strict();
const fieldChange = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('keep') }).strict(),
  z.object({ mode: z.literal('replace'), value: z.string().max(100000).refine(isLosslessChecklistText, 'NUL characters and unpaired Unicode surrogates are unsupported') }).strict(),
]);
export const assessmentSchema = z.object({
  ruleIds: z.array(z.string().uuid()).min(1).max(CHECKLIST_LIMITS.targets),
  status: z.enum(CHECKLIST_STATUSES),
  comments: fieldChange,
  findingDetails: fieldChange,
  rationale: z.string().trim().min(1).max(10000).refine(isLosslessChecklistText, 'Rationale must be valid Unicode without NUL characters'),
}).strict();
export const commitSchema = assessmentSchema.extend({
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  requestId: z.string().uuid(),
  confirmed: z.literal(true),
  overwriteReviewed: z.boolean(),
});
export type ChecklistImport = z.infer<typeof importSchema>;
export type ChecklistAssessment = z.infer<typeof assessmentSchema>;
export type ChecklistCommit = z.infer<typeof commitSchema>;

export function checklistScopeAllowed(actor: ChecklistActor, collectionId: string | null, permission: Permission): boolean {
  return can({ resolved: actor.roles, permission, collectionIds: collectionId ? [collectionId] : [] });
}

export function visibleChecklistScope(actor: ChecklistActor, permission: Permission) {
  if (permittedGlobally(actor.roles, permission)) return { sql: '1=1', parameters: {} };
  const ids = [...actor.roles.byCollection.keys()].filter((id) => checklistScopeAllowed(actor, id, permission));
  return ids.length
    ? { sql: 'checklist."collectionId" IN (:...authorizedCollectionIds)', parameters: { authorizedCollectionIds: ids } }
    : { sql: '1=0', parameters: {} };
}

export function assertScope(actor: ChecklistActor, collectionId: string | null, permission: Permission): void {
  if (!checklistScopeAllowed(actor, collectionId, permission)) {
    throw createError(`No ${permission} access to a requested checklist boundary`, 403, 'FORBIDDEN');
  }
}

export function checklistTransaction<T>(ds: DataSource, work: (db: EntityManager) => Promise<T>): Promise<T> {
  return ds.transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [739842336]);
    return work(db);
  });
}

export async function auditChecklist(db: EntityManager, actor: ChecklistActor, action: string, entityId: string, before: unknown, after: unknown) {
  await new TypeOrmAuditWriter(db).write({
    action, actorUserId: actor.id, actorRole: actor.role, entityType: 'imported_checklist',
    entityId, before, after, result: 'Success', correlationId: actor.correlationId,
    sourceIp: actor.ip, occurredAt: new Date(),
  });
}

export async function previewChecklistImport(db: Pick<DataSource, 'getRepository'>, actor: ChecklistActor, input: ChecklistImport) {
  assertScope(actor, input.collectionId, 'findings:write');
  if (input.collectionId && !await db.getRepository(CollectionEntity).findOneBy({ id: input.collectionId, status: 'active' })) {
    throw createError('Choose an active collection boundary', 400, 'VALIDATION_ERROR');
  }
  if (input.files.reduce((sum, file) => sum + Buffer.byteLength(file.content, 'utf8'), 0) > CHECKLIST_LIMITS.totalBytes) {
    throw createError('Import exceeds the 100 MiB total limit', 413, 'IMPORT_TOO_LARGE');
  }
  const scopeKey = input.collectionId ?? 'global';
  const hashes = input.files.map((file) => checklistHash(file.content));
  const existing = await db.getRepository(ImportedChecklistEntity).findBy({ scopeKey, sourceHash: In(hashes) });
  const byHash = new Map(existing.map((doc) => [doc.sourceHash, doc]));
  const seen = new Set<string>();
  const files = input.files.map((file, index) => {
    const hash = hashes[index];
    try {
      if (!isLosslessChecklistText(file.filename) || !/\.cklb$/i.test(file.filename) || /[\\/]/.test(file.filename)
        || [...file.filename].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
        throw createError('Use a plain .cklb filename without path separators or control characters', 400, 'CKLB_INVALID');
      }
      const parsed = parseCklb(file.content);
      const duplicate = byHash.get(hash);
      const repeated = seen.has(hash);
      seen.add(hash);
      return {
        index, filename: file.filename, hash, outcome: duplicate || repeated ? 'duplicate' as const : 'valid' as const,
        existingId: duplicate?.id ?? null,
        message: duplicate ? 'Already imported into this boundary' : repeated ? 'Repeated source within this upload' : null,
        hostName: parsed.hostName, sourceId: parsed.sourceId, formatVersion: parsed.formatVersion,
        benchmarks: parsed.benchmarks, rules: parsed.rules.length,
      };
    } catch (error) {
      return {
        index, filename: file.filename, hash, outcome: 'invalid' as const, existingId: null,
        message: error instanceof Error ? error.message : String(error),
        hostName: null, sourceId: null, formatVersion: null, benchmarks: [], rules: 0,
      };
    }
  });
  const previewHash = checklistHash(JSON.stringify({
    actor: actor.id, scopeKey, files: files.map(({ filename, hash, outcome, existingId }) => ({ filename, hash, outcome, existingId })),
  }));
  return { previewHash, files, valid: files.every((file) => file.outcome !== 'invalid') };
}

export async function importChecklists(ds: DataSource, actor: ChecklistActor, input: ChecklistImport, previewHash: string) {
  return checklistTransaction(ds, async (db) => {
    const preview = await previewChecklistImport(db, actor, input);
    if (!preview.valid) throw createError('Import contains invalid files; remove or correct every rejected file', 400, 'CKLB_INVALID');
    if (preview.previewHash !== previewHash) throw createError('Import state changed. Preview these files again.', 409, 'STALE_PREVIEW');
    const repo = db.getRepository(ImportedChecklistEntity);
    const scopeKey = input.collectionId ?? 'global';
    const results: { filename: string; checklistId: string; outcome: 'imported' | 'duplicate' }[] = [];
    for (let i = 0; i < input.files.length; i++) {
      const file = input.files[i];
      const hash = preview.files[i].hash;
      const duplicate = await repo.findOneBy({ scopeKey, sourceHash: hash });
      if (duplicate) {
        results.push({ filename: file.filename, checklistId: duplicate.id, outcome: 'duplicate' });
        continue;
      }
      const parsed = parseCklb(file.content);
      const checklist = await repo.save(repo.create({
        collectionId: input.collectionId, scopeKey, sourceFilename: file.filename, sourceHash: hash,
        originalText: file.content, sourceId: parsed.sourceId, hostName: parsed.hostName, fqdn: parsed.fqdn,
        technologyArea: parsed.technologyArea, title: parsed.title, formatVersion: parsed.formatVersion,
        benchmarks: parsed.benchmarks, ruleCount: parsed.rules.length, revision: 0, importedBy: actor.id,
      }));
      const rules = parsed.rules.map((rule) => ({ ...rule, id: randomUUID(), checklistId: checklist.id }));
      for (let start = 0; start < rules.length; start += 500) {
        await db.getRepository(ChecklistRuleEntity).insert(rules.slice(start, start + 500));
      }
      await auditChecklist(db, actor, 'checklist.imported', checklist.id, null, {
        sourceFilename: file.filename, sourceHash: hash, sourceId: parsed.sourceId,
        collectionId: input.collectionId, ruleCount: rules.length,
      });
      results.push({ filename: file.filename, checklistId: checklist.id, outcome: 'imported' });
    }
    return { files: results };
  });
}

function uniqueIds(ids: string[]): string[] {
  if (!ids.length || ids.length > CHECKLIST_LIMITS.targets || new Set(ids).size !== ids.length) {
    throw createError('Select a nonempty, unique, explicit target set within the selection limit', 400, 'VALIDATION_ERROR');
  }
  return [...ids].sort();
}

async function targetRules(db: Pick<DataSource, 'getRepository'>, actor: ChecklistActor, ids: string[], permission: Permission, lock = false) {
  const selected = uniqueIds(ids);
  const rules = await db.getRepository(ChecklistRuleEntity).find({
    where: { id: In(selected) }, order: { id: 'ASC' },
    ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  });
  if (rules.length !== selected.length) {
    const found = new Set(rules.map((rule) => rule.id));
    throw createError(`Selected checklist rule(s) not found: ${selected.filter((id) => !found.has(id)).join(', ')}`, 404, 'NOT_FOUND');
  }
  const docs = await db.getRepository(ImportedChecklistEntity).find({
    where: { id: In([...new Set(rules.map((rule) => rule.checklistId))]) }, order: { id: 'ASC' },
    ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  });
  for (const doc of docs) assertScope(actor, doc.collectionId, permission);
  if (docs.some((doc) => doc.archivedAt)) {
    throw createError('Restore archived checklists before assessing or undoing assessments', 409, 'CHECKLIST_ARCHIVED');
  }
  if (docs.length !== new Set(rules.map((rule) => rule.checklistId)).size) {
    throw createError('A selected source checklist no longer exists', 404, 'NOT_FOUND');
  }
  return { rules, docs };
}

const state = (rule: AssessmentState): AssessmentState => ({
  status: rule.status, comments: rule.comments, findingDetails: rule.findingDetails,
});
const sameState = (left: AssessmentState, right: AssessmentState): boolean =>
  left.status === right.status && left.comments === right.comments && left.findingDetails === right.findingDetails;

function inputFingerprint(actor: ChecklistActor, input: ChecklistAssessment): string {
  return checklistHash(JSON.stringify({
    actor: actor.id, ruleIds: [...input.ruleIds].sort(), status: input.status,
    comments: input.comments, findingDetails: input.findingDetails, rationale: input.rationale,
  }));
}

export async function previewChecklistAssessment(db: Pick<DataSource, 'getRepository'>, actor: ChecklistActor, input: ChecklistAssessment, lock = false) {
  const { rules, docs } = await targetRules(db, actor, input.ruleIds, 'findings:write', lock);
  if (new Set(rules.map((rule) => rule.ruleKey)).size !== 1) {
    throw createError('A batch must target one exact benchmark, release and rule identity', 400, 'MIXED_RULES');
  }
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const targets = rules.map((rule) => {
    const doc = byId.get(rule.checklistId)!;
    const before = state(rule);
    const after: AssessmentState = {
      status: input.status,
      comments: input.comments.mode === 'replace' ? input.comments.value : before.comments,
      findingDetails: input.findingDetails.mode === 'replace' ? input.findingDetails.value : before.findingDetails,
    };
    return {
      ruleId: rule.id, checklistId: doc.id, hostName: doc.hostName, filename: doc.sourceFilename,
      revision: doc.revision, benchmarkId: rule.benchmarkId, version: rule.version, releaseInfo: rule.releaseInfo,
      before, after, changed: !sameState(before, after),
      lastBatchId: rule.lastBatchId, assessedBy: rule.assessedBy, assessedAt: rule.assessedAt?.toISOString() ?? null,
    };
  });
  const previewHash = checklistHash(JSON.stringify({ inputHash: inputFingerprint(actor, input), targets }));
  return {
    previewHash, targets, selected: targets.length,
    changes: targets.filter((target) => target.changed).length,
    reviewed: targets.filter((target) => target.changed && target.before.status !== 'not_reviewed').length,
  };
}

export async function applyChecklistAssessment(ds: DataSource, actor: ChecklistActor, input: ChecklistCommit) {
  return checklistTransaction(ds, async (db) => {
    const batches = db.getRepository(ChecklistBatchEntity);
    const existing = await batches.findOneBy({ requestId: input.requestId });
    if (existing) {
      if (existing.actor !== actor.id || existing.previewHash !== input.previewHash || existing.inputHash !== inputFingerprint(actor, input)) {
        throw createError('This request ID was used for a different assessment', 409, 'IDEMPOTENCY_CONFLICT');
      }
      await targetRules(db, actor, input.ruleIds, 'findings:write', true);
      return { batch: existing, applied: existing.changes.length, idempotent: true };
    }
    const preview = await previewChecklistAssessment(db, actor, input, true);
    if (preview.previewHash !== input.previewHash) throw createError('A checklist or assessment changed. Preview again before applying.', 409, 'STALE_PREVIEW');
    if (!input.confirmed || (preview.reviewed > 0 && !input.overwriteReviewed)) {
      throw createError('Confirm the exact targets and explicitly acknowledge replacing reviewed answers', 400, 'CONFIRMATION_REQUIRED');
    }
    if (!preview.changes) throw createError('The selected assessment would not change any checklist', 400, 'NO_CHANGES');
    const batchId = randomUUID();
    const assessedAt = new Date();
    const changes: ChecklistBatchChange[] = preview.targets.filter((target) => target.changed).map((target) => ({
      ruleId: target.ruleId, checklistId: target.checklistId, before: target.before, after: target.after,
      beforeProvenance: { lastBatchId: target.lastBatchId, assessedBy: target.assessedBy, assessedAt: target.assessedAt },
    }));
    for (const change of changes) {
      await db.getRepository(ChecklistRuleEntity).update(change.ruleId, {
        ...change.after, lastBatchId: batchId, assessedBy: actor.id, assessedAt,
      });
    }
    for (const id of [...new Set(changes.map((change) => change.checklistId))]) {
      await db.getRepository(ImportedChecklistEntity).increment({ id }, 'revision', 1);
      await db.getRepository(ImportedChecklistEntity).update(id, { lastActivityAt: assessedAt });
    }
    const changedIds = [...new Set(changes.map((change) => change.checklistId))];
    const exportDocs = await db.getRepository(ImportedChecklistEntity).createQueryBuilder('checklist')
      .addSelect('checklist.originalText').where('checklist.id IN (:...ids)', { ids: changedIds }).getMany();
    const exportRules = await db.getRepository(ChecklistRuleEntity).findBy({ checklistId: In(changedIds) });
    for (const doc of exportDocs) renderChecklist(doc, exportRules.filter((rule) => rule.checklistId === doc.id));
    const batch = await batches.save(batches.create({
      id: batchId, requestId: input.requestId, previewHash: input.previewHash, inputHash: inputFingerprint(actor, input),
      actor: actor.id, rationale: input.rationale, changes,
    }));
    await auditChecklist(db, actor, 'checklist.assessment.applied', batch.id, changes.map((change) => ({ ruleId: change.ruleId, ...change.before })), {
      requestedRuleIds: [...input.ruleIds].sort(), rationale: input.rationale, changes,
    });
    return { batch, applied: changes.length, idempotent: false };
  });
}

export async function undoChecklistAssessment(ds: DataSource, actor: ChecklistActor, batchId: string) {
  return checklistTransaction(ds, async (db) => {
    const repo = db.getRepository(ChecklistBatchEntity);
    const batch = await repo.findOne({ where: { id: batchId }, lock: { mode: 'pessimistic_write' } });
    if (!batch) throw createError('Assessment batch not found', 404, 'NOT_FOUND');
    const { rules } = await targetRules(db, actor, batch.changes.map((change) => change.ruleId), 'findings:write', true);
    if (batch.undoneAt) return { batch, idempotent: true };
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    const conflicts = batch.changes.filter((change) => {
      const rule = byId.get(change.ruleId)!;
      return rule.lastBatchId !== batch.id || !sameState(rule, change.after);
    });
    if (conflicts.length) throw createError(`Undo conflicts with later assessments on ${conflicts.map((change) => change.ruleId).join(', ')}`, 409, 'UNDO_CONFLICT');
    for (const change of batch.changes) {
      const provenance = change.beforeProvenance;
      await db.getRepository(ChecklistRuleEntity).update(change.ruleId, {
        ...change.before, lastBatchId: provenance.lastBatchId, assessedBy: provenance.assessedBy,
        assessedAt: provenance.assessedAt ? new Date(provenance.assessedAt) : null,
      });
    }
    const undoneAt = new Date();
    for (const id of [...new Set(batch.changes.map((change) => change.checklistId))]) {
      await db.getRepository(ImportedChecklistEntity).increment({ id }, 'revision', 1);
      await db.getRepository(ImportedChecklistEntity).update(id, { lastActivityAt: undoneAt });
    }
    batch.undoneAt = undoneAt;
    batch.undoneBy = actor.id;
    await repo.save(batch);
    await auditChecklist(db, actor, 'checklist.assessment.undone', batch.id, batch.changes.map((change) => change.after), batch.changes.map((change) => change.before));
    return { batch, idempotent: false };
  });
}

function filename(doc: ImportedChecklistEntity): string {
  const stem = doc.sourceFilename.replace(/\.cklb$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
  return `checklist-${doc.id}-${stem}.cklb`;
}

function renderChecklist(doc: ImportedChecklistEntity, rules: ChecklistRuleEntity[]): string {
  if (checklistHash(doc.originalText) !== doc.sourceHash) throw createError(`Source integrity check failed for ${doc.id}`, 500, 'CKLB_SOURCE_INVALID');
  try { return serializeCklb(doc.originalText, rules); }
  catch (error) {
    if (error instanceof Error) error.message = `${doc.sourceFilename} (${doc.id}): ${error.message}`;
    throw error;
  }
}

async function checklistZip(entries: Record<string, Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let failure: Error | null = null;
  let finished = false;
  const archive = new Zip((error, data, final) => {
    if (error) failure = error;
    else chunks.push(Buffer.from(data));
    if (final) finished = true;
  });
  // Bound compression to one document at a time rather than spawning 100 workers.
  for (const [name, content] of Object.entries(entries)) {
    const file = new ZipDeflate(name, { level: 6 });
    archive.add(file);
    file.push(content, true);
    if (failure) throw failure;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  archive.end();
  if (failure) throw failure;
  if (!finished) throw createError('Checklist ZIP did not finish; no archive was returned', 500, 'EXPORT_INCOMPLETE');
  return Buffer.concat(chunks);
}

export async function exportChecklists(ds: DataSource, actor: ChecklistActor, checklistIds: string[], archive: boolean) {
  const selected = uniqueIds(checklistIds);
  if (selected.length > CHECKLIST_LIMITS.files || (!archive && selected.length !== 1)) {
    throw createError('Export one checklist or at most 100 individual checklists in a ZIP', 400, 'VALIDATION_ERROR');
  }
  return checklistTransaction(ds, async (db) => {
    const docs = await db.getRepository(ImportedChecklistEntity).createQueryBuilder('checklist')
      .addSelect('checklist.originalText').where('checklist.id IN (:...ids)', { ids: selected })
      .orderBy('checklist.id', 'ASC').setLock('pessimistic_read').getMany();
    if (docs.length !== selected.length) {
      const found = new Set(docs.map((doc) => doc.id));
      throw createError(`Requested checklist(s) not found; no archive was generated: ${selected.filter((id) => !found.has(id)).join(', ')}`, 404, 'NOT_FOUND');
    }
    for (const doc of docs) assertScope(actor, doc.collectionId, 'export:generate');
    const allRules = await db.getRepository(ChecklistRuleEntity).find({
      where: { checklistId: In(selected) }, order: { benchmarkIndex: 'ASC', ruleIndex: 'ASC' },
    });
    const entries: Record<string, Uint8Array> = {};
    const manifest: { checklistId: string; revision: number; sourceFilename: string; sourceHash: string; filename: string; exportHash: string; batchIds: string[] }[] = [];
    let totalBytes = 0;
    for (const doc of docs) {
      const rules = allRules.filter((rule) => rule.checklistId === doc.id);
      const result = renderChecklist(doc, rules);
      totalBytes += Buffer.byteLength(result, 'utf8');
      if (totalBytes > CHECKLIST_LIMITS.totalBytes) throw createError('Requested export exceeds 100 MiB; select a smaller explicit checklist set', 413, 'EXPORT_TOO_LARGE');
      const name = filename(doc);
      entries[name] = strToU8(result);
      manifest.push({
        checklistId: doc.id, revision: doc.revision, sourceFilename: doc.sourceFilename, sourceHash: doc.sourceHash,
        filename: name, exportHash: checklistHash(result),
        batchIds: [...new Set(rules.map((rule) => rule.lastBatchId).filter((id): id is string => id !== null))].sort(),
      });
    }
    let content: Uint8Array;
    if (archive) {
      entries['manifest.json'] = strToU8(JSON.stringify({ exportedAt: new Date().toISOString(), checklists: manifest }, null, 2));
      content = await checklistZip(entries);
    } else content = entries[manifest[0].filename];
    await auditChecklist(db, actor, 'checklist.exported', archive ? randomUUID() : selected[0], null, { archive, manifest });
    return {
      content: Buffer.from(content), filename: archive ? 'individual-checklists.zip' : manifest[0].filename,
      contentType: archive ? 'application/zip' : 'application/json; charset=utf-8', manifest,
    };
  });
}
