import 'reflect-metadata';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { unzipSync, strFromU8 } from 'fflate';
import * as databaseModule from '../../src/database/dataSource';
import { AppDataSource } from '../../src/database/dataSource';
import { ImportedChecklists1700000023000 } from '../../src/database/migrations/1700000023000-ImportedChecklists';
import { ChecklistLifecycle1700000024000 } from '../../src/database/migrations/1700000024000-ChecklistLifecycle';
import { ImportedChecklistEntity } from '../../src/models/ImportedChecklist';
import { ChecklistRuleEntity } from '../../src/models/ChecklistRule';
import { ChecklistBatchEntity } from '../../src/models/ChecklistBatch';
import { CollectionEntity } from '../../src/models/Collection';
import { AuditLogEntity } from '../../src/models/AuditLog';
import { FindingEntity } from '../../src/models/Finding';
import { ManualAnswerEntity } from '../../src/models/ManualAnswer';
import { MachineEntity } from '../../src/models/Machine';
import { ControlEntity } from '../../src/models/Control';
import { CollectionAssetEntity } from '../../src/models/CollectionAsset';
import { AssetPoolEntity } from '../../src/models/AssetPool';
import { AssetPoolMemberEntity } from '../../src/models/AssetPoolMember';
import { StigBenchmarkEntity } from '../../src/models/StigBenchmark';
import { StigVersionEntity } from '../../src/models/StigVersion';
import { checklistFilters, filterChecklists, listChecklistInventory, linkChecklistInventory } from '../../src/checklists/inventory';
import { changeChecklistLifecycle, checklistRetentionPolicy, previewChecklistRetention, runChecklistRetention } from '../../src/checklists/retention';
import { GcAssignmentReport, syncGcReportToDb } from '../../src/scanning/guestConfigDeployer';
import { upsertAndApplyManualAnswer, reapplyAllForMachine } from '../../src/services/manualAnswers';
import {
  ChecklistActor, ChecklistAssessment, ChecklistCommit, previewChecklistImport, importChecklists,
  previewChecklistAssessment, applyChecklistAssessment, undoChecklistAssessment, exportChecklists, checklistTransaction,
} from '../../src/checklists/workspace';
import { CHECKLIST_LIMITS, checklistHash, parseCklb } from '../../src/checklists/cklb';
import router from '../../src/routes/checklists';
import { errorHandler } from '../../src/middleware/errorHandler';
import { syntheticCklb } from '../fixtures/syntheticCklb';

const databaseUrl = process.env.CKLB_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('CKLB workspace with real PostgreSQL repositories and routes', () => {
  jest.setTimeout(120000);
  const originalOptions = { ...AppDataSource.options };
  const originalMock = process.env.MOCK_MODE;
  const originalFlag = process.env.CKLB_WORKSPACE_ENABLED;
  const boundaryA = randomUUID();
  const boundaryB = randomUUID();
  const actor: ChecklistActor = {
    id: 'synthetic-operator', role: 'admin', ip: '127.0.0.1', correlationId: 'integration-test',
    roles: { global: new Set(['admin']), byCollection: new Map() },
  };
  let admin: Client;
  let schema: string;
  let restore: (() => void) | undefined;
  let connection: DataSource;
  const day = 86400000;
  const enabledRetention = checklistRetentionPolicy({ CHECKLIST_RETENTION_ENABLED: 'true' });
  async function machine(name: string, osType = 'Windows', tags: Record<string, string> = {}) {
    const repo = AppDataSource.getRepository(MachineEntity);
    const subscriptionId = randomUUID();
    return repo.save(repo.create({
      name, osType, tags, subscriptionId, resourceGroupName: 'synthetic-rg',
      resourceId: `/subscriptions/${subscriptionId}/resourceGroups/synthetic-rg/providers/Microsoft.Compute/virtualMachines/${name}`,
    }));
  }

  const makeInput = (ids: string[]): ChecklistAssessment => ({
    ruleIds: ids, status: 'not_a_finding', comments: { mode: 'keep' },
    findingDetails: { mode: 'replace', value: 'Synthetic GPO verification \u03a9\nMultiline reference' },
    rationale: 'Verified artificial GPO GUID and exact machine selection',
  });
  async function load(count = 30, collectionId: string | null = boundaryA, rules = 2) {
    const files = Array.from({ length: count }, (_, i) => ({
      filename: 'same-source-name.cklb',
      content: JSON.stringify(syntheticCklb({ host: `host-${i}`, multiStig: true, rules })),
    }));
    const input = { collectionId, files };
    const preview = await previewChecklistImport(AppDataSource, actor, input);
    const result = await importChecklists(AppDataSource, actor, input, preview.previewHash);
    const first = parseCklb(files[0].content).rules[0];
    const targets = await AppDataSource.getRepository(ChecklistRuleEntity).find({
      where: { ruleKey: first.ruleKey }, order: { checklistId: 'ASC' },
    });
    return { files, result, targets };
  }
  async function commit(ids: string[], who = actor): Promise<ChecklistCommit> {
    const input = makeInput(ids);
    const preview = await previewChecklistAssessment(AppDataSource, who, input);
    return { ...input, previewHash: preview.previewHash, requestId: randomUUID(), confirmed: true, overwriteReviewed: true };
  }
  async function snapshot() {
    return {
      rules: await AppDataSource.getRepository(ChecklistRuleEntity).find({ order: { id: 'ASC' } }),
      docs: await AppDataSource.getRepository(ImportedChecklistEntity).find({ order: { id: 'ASC' } }),
      batches: await AppDataSource.getRepository(ChecklistBatchEntity).find({ order: { id: 'ASC' } }),
      audit: await AppDataSource.getRepository(AuditLogEntity).find({ order: { id: 'ASC' } }),
    };
  }
  function app(role = 'admin') {
    const app = express();
    app.use((req, _res, next) => {
      req.principal = {
        subject: actor.id, objectId: actor.id, upn: 'operator@example.invalid', name: 'Synthetic Operator',
        appRoles: [role], groups: [], groupsOverage: false, rawPayload: {},
      };
      next();
    });
    app.use('/api/checklists', router);
    app.use(errorHandler);
    return app;
  }
  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/stig_checklist_validation') {
      throw new Error('CKLB PostgreSQL tests require the dedicated stig_checklist_validation database');
    }
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    const result = await admin.query<{ name: string }>('SELECT current_database() AS name');
    if (result.rows[0]?.name !== 'stig_checklist_validation') throw new Error('Refusing a non-test database');
    process.env.MOCK_MODE = 'false';
    process.env.CKLB_WORKSPACE_ENABLED = 'true';
  });
  beforeEach(async () => {
    if (originalOptions.type !== 'postgres') throw new Error('PostgreSQL metadata required');
    schema = `cklb_test_${randomUUID().replace(/-/g, '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    connection = new DataSource({
      ...originalOptions, type: 'postgres', url: databaseUrl, database: 'stig_checklist_validation',
      host: undefined, port: undefined, username: undefined, password: undefined, schema, ssl: false,
      logging: false, synchronize: false, migrations: [ImportedChecklists1700000023000, ChecklistLifecycle1700000024000],
      extra: { max: 5, options: `-c search_path=${schema},public` },
    });
    restore = jest.replaceProperty(databaseModule, 'AppDataSource', connection).restore;
    await connection.initialize();
    await connection.synchronize();
    const collections = connection.getRepository(CollectionEntity);
    await collections.save([
      collections.create({ id: boundaryA, name: 'Synthetic ATO A', status: 'active' }),
      collections.create({ id: boundaryB, name: 'Synthetic ATO B', status: 'active' }),
    ]);
  });
  afterEach(async () => {
    process.env.MOCK_MODE = 'false';
    process.env.CKLB_WORKSPACE_ENABLED = 'true';
    if (connection?.isInitialized) await connection.destroy();
    restore?.(); restore = undefined;
    if (schema && /^cklb_test_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => {
    if (admin) await admin.end();
    if (originalMock === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = originalMock;
    if (originalFlag === undefined) delete process.env.CKLB_WORKSPACE_ENABLED; else process.env.CKLB_WORKSPACE_ENABLED = originalFlag;
  });

  it('runs the real migration without losing existing collection boundaries', async () => {
    await AppDataSource.runMigrations({ fake: true });
    await AppDataSource.undoLastMigration();
    await AppDataSource.undoLastMigration();
    expect(await AppDataSource.getRepository(CollectionEntity).count()).toBe(2);
    expect(await AppDataSource.runMigrations()).toHaveLength(2);
    expect(await AppDataSource.runMigrations()).toHaveLength(0);
    const runner = AppDataSource.createQueryRunner();
    try {
      expect((await runner.getTable('imported_checklists'))?.columns.find((column) => column.name === 'originalText')?.type).toBe('text');
      expect((await runner.getTable('checklist_rules'))?.indices.some((index) => index.name === 'idx_checklist_rule_identity')).toBe(true);
      expect((await runner.getTable('checklist_batches'))?.columns.find((column) => column.name === 'changes')?.type).toBe('jsonb');
      expect((await runner.getTable('imported_checklists'))?.columns.find((column) => column.name === 'lastActivityAt')?.type).toBe('timestamp with time zone');
    } finally { await runner.release(); }
  });

  it('previews without persistence, rejects invalid whole imports, and detects byte-identical duplicates', async () => {
    const content = JSON.stringify(syntheticCklb({ multiStig: true, legacy: true }));
    const bad = { collectionId: boundaryA, files: [{ filename: 'good.cklb', content }, { filename: 'bad.cklb', content: '{}' }] };
    const preview = await previewChecklistImport(AppDataSource, actor, bad);
    expect(preview.files.map((file) => file.outcome)).toEqual(['valid', 'invalid']);
    expect(await AppDataSource.getRepository(ImportedChecklistEntity).count()).toBe(0);
    await expect(importChecklists(AppDataSource, actor, bad, preview.previewHash)).rejects.toMatchObject({ code: 'CKLB_INVALID' });
    expect(await AppDataSource.getRepository(ImportedChecklistEntity).count()).toBe(0);
    const input = { collectionId: boundaryA, files: [{ filename: 'same.cklb', content }, { filename: 'same-again.cklb', content }] };
    const result = await importChecklists(AppDataSource, actor, input, (await previewChecklistImport(AppDataSource, actor, input)).previewHash);
    expect(result.files.map((file) => file.outcome)).toEqual(['imported', 'duplicate']);
    expect(result.files[0].checklistId).toBe(result.files[1].checklistId);
    expect(await AppDataSource.getRepository(ImportedChecklistEntity).count()).toBe(1);
    expect((await previewChecklistImport(AppDataSource, actor, input)).files.every((file) => file.outcome === 'duplicate')).toBe(true);
    const exported = await exportChecklists(AppDataSource, actor, [result.files[0].checklistId], false);
    expect(exported.content.toString('utf8')).toBe(content);
  });

  it('backfills existing activity from the latest import, assessment, batch or undo without changing source content', async () => {
    const { targets, result, files } = await load(1);
    const applied = await applyChecklistAssessment(AppDataSource, actor, await commit([targets[0].id]));
    const undoAt = new Date('2029-01-04T00:00:00Z');
    await AppDataSource.getRepository(ImportedChecklistEntity).update(result.files[0].checklistId, { importedAt: new Date('2029-01-01T00:00:00Z') });
    await AppDataSource.getRepository(ChecklistRuleEntity).update(targets[0].id, { assessedAt: new Date('2029-01-02T00:00:00Z') });
    await AppDataSource.getRepository(ChecklistBatchEntity).update(applied.batch.id, {
      createdAt: new Date('2029-01-03T00:00:00Z'), undoneAt: undoAt,
    });
    await AppDataSource.runMigrations({ fake: true });
    await AppDataSource.undoLastMigration();
    expect(await AppDataSource.runMigrations()).toHaveLength(1);
    const doc = await AppDataSource.getRepository(ImportedChecklistEntity).createQueryBuilder('doc')
      .addSelect('doc.originalText').where('doc.id = :id', { id: result.files[0].checklistId }).getOneOrFail();
    expect(doc).toMatchObject({ lastActivityAt: undoAt, machineId: null, archivedAt: null, legalHold: false, originalText: files[0].content });
  });

  it('changes exactly 20 out of 30 hosts while preserving other rules, sources and future imports', async () => {
    const { targets, files, result } = await load();
    const ids = targets.slice(0, 20).map((rule) => rule.id);
    const before = await snapshot();
    const applied = await applyChecklistAssessment(AppDataSource, actor, await commit(ids));
    expect(applied.applied).toBe(20);
    const after = await snapshot();
    const selected = new Set(ids);
    expect(after.rules.filter((rule) => selected.has(rule.id)).every((rule) =>
      rule.status === 'not_a_finding' && rule.findingDetails === 'Synthetic GPO verification \u03a9\nMultiline reference')).toBe(true);
    expect(after.rules.filter((rule) => !selected.has(rule.id))).toEqual(before.rules.filter((rule) => !selected.has(rule.id)));
    for (const rule of after.rules.filter((rule) => selected.has(rule.id))) {
      expect(rule.comments).toBe(before.rules.find((previous) => previous.id === rule.id)!.comments);
    }
    for (let i = 0; i < result.files.length; i++) {
      const doc = await AppDataSource.getRepository(ImportedChecklistEntity).createQueryBuilder('doc')
        .addSelect('doc.originalText').where('doc.id = :id', { id: result.files[i].checklistId }).getOneOrFail();
      expect(doc.originalText).toBe(files[i].content);
    }
    const future = await load(1);
    expect(future.result.files[0].outcome).toBe('imported');
    expect(future.targets.filter((rule) => rule.checklistId === future.result.files[0].checklistId)[0].status).toBe('open');
    expect(await AppDataSource.getRepository(FindingEntity).count()).toBe(0);
    expect(await AppDataSource.getRepository(ManualAnswerEntity).count()).toBe(0);
  });

  it('keeps changed source revisions separate and prevents cross-release or cross-STIG batches', async () => {
    const base = syntheticCklb({ host: 'duplicate-host', multiStig: true });
    const changed = structuredClone(base);
    changed.title = 'Separate source revision';
    const otherRelease = syntheticCklb({ host: 'duplicate-host', release: '2' });
    const input = { collectionId: boundaryA, files: [base, changed, otherRelease].map((doc, i) => ({ filename: `revision-${i}.cklb`, content: JSON.stringify(doc) })) };
    const result = await importChecklists(AppDataSource, actor, input, (await previewChecklistImport(AppDataSource, actor, input)).previewHash);
    expect(new Set(result.files.map((file) => file.checklistId)).size).toBe(3);
    const rows = await AppDataSource.getRepository(ChecklistRuleEntity).find();
    const different = rows.filter((rule) => rule.vulnId === 'V-1');
    const first = different[0];
    const another = different.find((rule) => rule.ruleKey !== first.ruleKey)!;
    const before = await snapshot();
    await expect(previewChecklistAssessment(AppDataSource, actor, makeInput([first.id, another.id]))).rejects.toMatchObject({ code: 'MIXED_RULES' });
    expect(await snapshot()).toEqual(before);
  });

  it('accepts exactly 10 MiB per file and 100 MiB total, but rejects a larger requested import', async () => {
    const core = JSON.stringify(syntheticCklb());
    const content = core + ' '.repeat(CHECKLIST_LIMITS.fileBytes - Buffer.byteLength(core, 'utf8'));
    const files = Array.from({ length: 10 }, (_, i) => ({ filename: `limit-${i}.cklb`, content }));
    expect(Buffer.byteLength(content, 'utf8')).toBe(10 * 1024 * 1024);
    const preview = await previewChecklistImport(AppDataSource, actor, { collectionId: boundaryA, files });
    expect(preview.valid).toBe(true);
    expect(preview.files).toHaveLength(10);
    await expect(previewChecklistImport(AppDataSource, actor, { collectionId: boundaryA, files: [...files, files[0]] }))
      .rejects.toMatchObject({ code: 'IMPORT_TOO_LARGE' });
    const http = app();
    const input = { collectionId: boundaryA, files: [files[0]] };
    const checked = await request(http).post('/api/checklists/import-preview').send(input);
    expect(checked.status).toBe(200);
    const saved = await request(http).post('/api/checklists/imports').send({ ...input, confirmed: true, previewHash: checked.body.previewHash });
    expect(saved.status).toBe(200);
    const output = await exportChecklists(AppDataSource, actor, [saved.body.files[0].checklistId], false);
    expect(output.content.toString('utf8')).toBe(content);
  });

  it('does not apply inventory shared answers or scanner finding changes to imported checklists', async () => {
    await load(1);
    const machines = AppDataSource.getRepository(MachineEntity);
    const machine = await machines.save(machines.create({
      name: 'host-0', resourceId: `/synthetic/machines/${randomUUID()}`, subscriptionId: 'synthetic-subscription',
      resourceGroupName: 'synthetic-group',
    }));
    const controls = AppDataSource.getRepository(ControlEntity);
    const control = await controls.save(controls.create({
      id: 'Synthetic_Windows_2022|V1R1|V-1', vulnId: 'V-1', stigId: 'SYNTHETIC-1', title: 'Synthetic control',
    }));
    const findings = AppDataSource.getRepository(FindingEntity);
    const finding = await findings.save(findings.create({ machineId: machine.id, controlId: control.id, status: 'open', sourceType: 'scc' }));
    const before = await snapshot();
    await upsertAndApplyManualAnswer(AppDataSource, {
      scopeType: 'platform', scopeId: 'azure', controlId: control.id, status: 'not_a_finding',
      findingDetails: 'Synthetic inventory-wide assessment', answeredBy: actor.id,
    });
    await findings.update(finding.id, { status: 'open', sourceType: 'scc', comments: 'Synthetic scanner refresh' });
    await reapplyAllForMachine(AppDataSource, machine);
    expect(await snapshot()).toEqual(before);
    expect(await findings.findOneByOrFail({ id: finding.id })).toMatchObject({ status: 'not_a_finding' });
  });

  it('enforces every target boundary and rechecks authorization on idempotent retries', async () => {
    const a = await load(1, boundaryA);
    const b = await load(1, boundaryB);
    const scoped: ChecklistActor = { ...actor, id: 'scoped-operator', roles: { global: new Set(), byCollection: new Map([[boundaryA, new Set(['operator'])]]) } };
    const aId = a.targets.find((rule) => rule.checklistId === a.result.files[0].checklistId)!.id;
    const bId = b.targets.find((rule) => rule.checklistId === b.result.files[0].checklistId)!.id;
    const before = await snapshot();
    await expect(previewChecklistAssessment(AppDataSource, scoped, makeInput([aId, bId]))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(exportChecklists(AppDataSource, scoped, [a.result.files[0].checklistId, b.result.files[0].checklistId], true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await snapshot()).toEqual(before);
    const input = await commit([aId], scoped);
    await applyChecklistAssessment(AppDataSource, scoped, input);
    const revoked: ChecklistActor = { ...scoped, roles: { global: new Set(), byCollection: new Map() } };
    await expect(applyChecklistAssessment(AppDataSource, revoked, input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects stale previews and protects against concurrent and repeated commits', async () => {
    const { targets } = await load(2);
    const input = await commit(targets.map((rule) => rule.id));
    const outcomes = await Promise.allSettled([
      applyChecklistAssessment(AppDataSource, actor, input),
      applyChecklistAssessment(AppDataSource, actor, { ...input, requestId: randomUUID() }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(failed?.status === 'rejected' ? failed.reason.code : null).toBe('STALE_PREVIEW');
    const successful = outcomes.find((outcome) => outcome.status === 'fulfilled');
    if (successful?.status !== 'fulfilled') throw new Error('Expected a successful commit');
    const retry = await applyChecklistAssessment(AppDataSource, actor, { ...input, requestId: successful.value.batch.requestId });
    expect(retry.idempotent).toBe(true);
    expect(await AppDataSource.getRepository(ChecklistBatchEntity).count()).toBe(1);
    expect(await AppDataSource.getRepository(AuditLogEntity).countBy({ action: 'checklist.assessment.applied' })).toBe(1);
    await expect(applyChecklistAssessment(AppDataSource, actor, { ...input, requestId: successful.value.batch.requestId, rationale: 'Different intent' }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('rolls back rules, revisions, batch history and audit on a late database failure', async () => {
    const { targets } = await load(3);
    const input = await commit(targets.map((rule) => rule.id));
    await admin.query(`CREATE FUNCTION "${schema}".reject_assessment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'checklist.assessment.applied' THEN RAISE EXCEPTION 'Synthetic audit persistence failure'; END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER reject_assessment_audit BEFORE INSERT ON "${schema}".audit_logs
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_assessment_audit()`);
    const before = await snapshot();
    await expect(applyChecklistAssessment(AppDataSource, actor, input)).rejects.toThrow('Synthetic audit persistence failure');
    expect(await snapshot()).toEqual(before);
  });

  it('uses real PostgreSQL row locks during confirmed preview validation', async () => {
    const { targets } = await load(1);
    await checklistTransaction(AppDataSource, async (db) => {
      await previewChecklistAssessment(db, actor, makeInput([targets[0].id]), true);
      await admin.query("SET lock_timeout = '200ms'");
      try {
        await expect(admin.query(`UPDATE "${schema}".checklist_rules SET comments = 'Concurrent review' WHERE id = $1`, [targets[0].id]))
          .rejects.toMatchObject({ code: '55P03' });
      } finally { await admin.query("SET lock_timeout = '0'"); }
    });
  });

  it('guards all-or-nothing undo against later edits and restores byte-identical original exports', async () => {
    const { targets, result, files } = await load(2);
    const first = await applyChecklistAssessment(AppDataSource, actor, await commit(targets.map((rule) => rule.id)));
    const secondInput = await commit([targets[0].id]);
    secondInput.comments = { mode: 'replace', value: '' };
    secondInput.previewHash = (await previewChecklistAssessment(AppDataSource, actor, secondInput)).previewHash;
    const second = await applyChecklistAssessment(AppDataSource, actor, secondInput);
    const before = await snapshot();
    await expect(undoChecklistAssessment(AppDataSource, actor, first.batch.id)).rejects.toMatchObject({ code: 'UNDO_CONFLICT' });
    expect(await snapshot()).toEqual(before);
    await undoChecklistAssessment(AppDataSource, actor, second.batch.id);
    await undoChecklistAssessment(AppDataSource, actor, first.batch.id);
    expect((await undoChecklistAssessment(AppDataSource, actor, first.batch.id)).idempotent).toBe(true);
    const exportResult = await exportChecklists(AppDataSource, actor, [result.files[0].checklistId], false);
    expect(exportResult.content.toString('utf8')).toBe(files[0].content);
  });

  it('exports separate, collision-safe multi-STIG CKLBs with a verifiable manifest and no partial successes', async () => {
    const { result, targets } = await load(3);
    await applyChecklistAssessment(AppDataSource, actor, await commit(targets.slice(0, 2).map((rule) => rule.id)));
    const ids = result.files.map((file) => file.checklistId);
    const output = await exportChecklists(AppDataSource, actor, ids, true);
    const entries = unzipSync(output.content);
    expect(Object.keys(entries)).toHaveLength(4);
    for (const item of output.manifest) {
      const source = strFromU8(entries[item.filename]);
      expect(checklistHash(source)).toBe(item.exportHash);
      expect(parseCklb(source).benchmarks).toHaveLength(2);
      expect(JSON.parse(source).unknown_root).toEqual(syntheticCklb().unknown_root);
    }
    expect(new Set(output.manifest.map((item) => item.filename)).size).toBe(3);
    const before = await snapshot();
    await expect(exportChecklists(AppDataSource, actor, [...ids, randomUUID()], true)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
  });

  it('retains source documents and overlay decisions after connection teardown and reconnect', async () => {
    const { targets } = await load(2);
    await applyChecklistAssessment(AppDataSource, actor, await commit(targets.map((rule) => rule.id)));
    const before = await snapshot();
    await connection.destroy();
    await connection.initialize();
    expect(await snapshot()).toEqual(before);
  });

  it('serves real library, comparison, preview, assessment, history and download routes', async () => {
    const http = app();
    const input = { collectionId: boundaryA, files: [{ filename: 'api-test.cklb', content: JSON.stringify(syntheticCklb()) }] };
    const preview = await request(http).post('/api/checklists/import-preview').send(input);
    expect(preview.status).toBe(200);
    const imported = await request(http).post('/api/checklists/imports').send({ ...input, previewHash: preview.body.previewHash, confirmed: true });
    expect(imported.status).toBe(200);
    const library = await request(http).get('/api/checklists');
    expect(library.headers['cache-control']).toBe('no-store');
    expect(library.body.data[0]).not.toHaveProperty('originalText');
    const groups = await request(http).get('/api/checklists/groups');
    const rules = await request(http).get('/api/checklists/rules').query({ benchmarkKey: groups.body.data[0].key });
    const targets = await request(http).get('/api/checklists/targets').query({ ruleKey: rules.body.data[0].key });
    expect(targets.body.data).toHaveLength(1);
    const assessment = makeInput([targets.body.data[0].id]);
    const beforeInvalid = await snapshot();
    const invalidText = await request(http).post('/api/checklists/assessment-preview').send({
      ...assessment, findingDetails: { mode: 'replace', value: 'Invalid\u0000text' },
    });
    expect(invalidText.status).toBe(400);
    expect(await snapshot()).toEqual(beforeInvalid);
    const largePreview = await request(http).post('/api/checklists/assessment-preview').send({
      ...assessment,
      comments: { mode: 'replace', value: '\u0001'.repeat(100000) },
      findingDetails: { mode: 'replace', value: '\u0001'.repeat(100000) },
      rationale: '\u0001'.repeat(10000),
    });
    expect(largePreview.status).toBe(200);
    const compared = await request(http).post('/api/checklists/assessment-preview').send(assessment);
    const saved = await request(http).post('/api/checklists/assessments').send({
      ...assessment, previewHash: compared.body.previewHash, confirmed: true, overwriteReviewed: true, requestId: randomUUID(),
    });
    expect(saved.status).toBe(200);
    const history = await request(http).get('/api/checklists/batches');
    expect(history.body.data[0]).toMatchObject({ id: saved.body.batch.id, canUndo: true });
    const downloaded = await request(http).get(`/api/checklists/${imported.body.files[0].checklistId}/download`);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers['cache-control']).toBe('no-store');
    expect(downloaded.headers['content-disposition']).toMatch(/^attachment; filename=".*\.cklb"$/);
    expect(downloaded.body.stigs[0].rules[0].status).toBe('not_a_finding');
    const denied = await request(app('auditor')).post('/api/checklists/assessment-preview').send(assessment);
    expect(denied.status).toBe(403);
    const undone = await request(http).post(`/api/checklists/batches/${saved.body.batch.id}/undo`).send({ confirmed: true });
    expect(undone.status).toBe(200);
  });

  it('fails explicitly in disabled or demo mode rather than simulating persistent authoring', async () => {
    process.env.CKLB_WORKSPACE_ENABLED = 'false';
    expect((await request(app()).get('/api/checklists')).status).toBe(404);
    process.env.CKLB_WORKSPACE_ENABLED = 'true';
    process.env.MOCK_MODE = 'true';
    const response = await request(app()).get('/api/checklists');
    expect(response.status).toBe(503);
    expect(response.body.error).toBe('DATABASE_REQUIRED');
  });

  it('only links explicitly confirmed, visible Azure/Arc inventory without changing sources or assessments', async () => {
    const { targets, result, files } = await load(1);
    const id = result.files[0].checklistId;
    const visible = await machine('host-0');
    visible.resourceId = visible.resourceId.replace('Microsoft.Compute/virtualMachines', 'microsoft.hybridcompute/MACHINES');
    await AppDataSource.getRepository(MachineEntity).save(visible);
    const hidden = await machine('host-0');
    await AppDataSource.getRepository(CollectionAssetEntity).save({ collectionId: boundaryA, machineId: visible.id });
    await AppDataSource.getRepository(CollectionAssetEntity).save({ collectionId: boundaryB, machineId: hidden.id });
    const scoped: ChecklistActor = { ...actor, roles: { global: new Set(), byCollection: new Map([[boundaryA, new Set(['operator'])]]) } };
    const input = await commit([targets[0].id]);
    const beforeMachines = await AppDataSource.getRepository(MachineEntity).find();
    expect((await AppDataSource.getRepository(ImportedChecklistEntity).findOneByOrFail({ id })).machineId).toBeNull();
    expect((await listChecklistInventory(AppDataSource, scoped, '', id)).data.map((item) => item.id)).toEqual([visible.id]);
    await expect(linkChecklistInventory(AppDataSource, scoped, id, { machineId: hidden.id, revision: 0, confirmed: true }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await request(app()).patch(`/api/checklists/${id}/inventory-link`).send({ machineId: visible.id, revision: 0 })).status).toBe(400);
    const linked = await linkChecklistInventory(AppDataSource, scoped, id, { machineId: visible.id, revision: 0, confirmed: true });
    expect(linked).toMatchObject({ machineId: visible.id, revision: 1, linkedBy: scoped.id });
    await expect(applyChecklistAssessment(AppDataSource, actor, input)).rejects.toMatchObject({ code: 'STALE_PREVIEW' });
    expect((await exportChecklists(AppDataSource, actor, [id], false)).content.toString()).toBe(files[0].content);
    expect(await AppDataSource.getRepository(MachineEntity).find()).toEqual(beforeMachines);
    expect(await AppDataSource.getRepository(FindingEntity).count()).toBe(0);
    expect(await AppDataSource.getRepository(ManualAnswerEntity).count()).toBe(0);
    await linkChecklistInventory(AppDataSource, scoped, id, { machineId: null, revision: 1, confirmed: true });
    expect((await AppDataSource.getRepository(ImportedChecklistEntity).findOneByOrFail({ id })).machineId).toBeNull();
  });

  it('uses the same confirmed inventory, nested pool, OS, application and lifecycle filters for every comparison endpoint', async () => {
    const { targets } = await load(3);
    const windows = await machine('windows', 'Windows', { role: 'dc' });
    const linux = await machine('linux', 'Linux');
    await linkChecklistInventory(AppDataSource, actor, targets[0].checklistId, { machineId: windows.id, revision: 0, confirmed: true });
    await linkChecklistInventory(AppDataSource, actor, targets[1].checklistId, { machineId: linux.id, revision: 0, confirmed: true });
    const pools = AppDataSource.getRepository(AssetPoolEntity);
    const root = await pools.save(pools.create({ name: 'Root', status: 'active' }));
    const child = await pools.save(pools.create({ name: 'Tagged DCs', parentId: root.id, selectionMode: 'tag', tagRule: { role: 'dc' }, status: 'active' }));
    await AppDataSource.getRepository(AssetPoolMemberEntity).save({ poolId: root.id, machineId: linux.id });
    const filters = { poolId: root.id, os: 'windows', application: 'Synthetic', linkState: 'linked' };
    const http = app();
    const library = await request(http).get('/api/checklists').query(filters);
    expect(library.status).toBe(200);
    expect(library.body.data.map((doc: ImportedChecklistEntity) => doc.id)).toEqual([targets[0].checklistId]);
    const groups = await request(http).get('/api/checklists/groups').query(filters);
    expect(groups.body.data.every((group: { checklists: number }) => group.checklists === 1)).toBe(true);
    const rules = await request(http).get('/api/checklists/rules').query({ ...filters, benchmarkKey: targets[0].benchmarkKey });
    expect(rules.body.data.every((rule: { instances: number }) => rule.instances === 1)).toBe(true);
    const compared = await request(http).get('/api/checklists/targets').query({ ...filters, ruleKey: targets[0].ruleKey });
    expect(compared.body.total).toBe(1);
    const unlinked = await request(http).get('/api/checklists').query({ linkState: 'unlinked' });
    expect(unlinked.body.data.map((doc: ImportedChecklistEntity) => doc.id)).toEqual([targets[2].checklistId]);
    const explicit = await request(http).get('/api/checklists').query({ poolId: root.id, machineId: linux.id });
    expect(explicit.body.total).toBe(1);
    const scoped: ChecklistActor = { ...actor, roles: { global: new Set(), byCollection: new Map([[boundaryA, new Set(['operator'])]]) } };
    const query = AppDataSource.getRepository(ImportedChecklistEntity).createQueryBuilder('checklist');
    await filterChecklists(AppDataSource, scoped, query, checklistFilters.parse({ machineId: windows.id }));
    expect(await query.getCount()).toBe(0);
    await AppDataSource.getRepository(CollectionEntity).update(boundaryA, { selectionMode: 'tag', tagRule: { role: 'dc' } });
    const tagQuery = AppDataSource.getRepository(ImportedChecklistEntity).createQueryBuilder('checklist');
    await filterChecklists(AppDataSource, scoped, tagQuery, checklistFilters.parse({ machineId: windows.id }));
    expect(await tagQuery.getCount()).toBe(1);
    await pools.update(child.id, { status: 'archived' });
    expect((await request(http).get('/api/checklists').query(filters)).body.total).toBe(0);
    expect((await request(http).get('/api/checklists').query({ application: 'Uninstalled product' })).body.total).toBe(0);
  });

  it('archives at 365 days only when opted in, blocks assessment/undo while archived, and restores a fresh inactivity window', async () => {
    const { targets } = await load(3);
    const repo = AppDataSource.getRepository(ImportedChecklistEntity);
    const now = new Date('2030-01-01T00:00:00Z');
    const batch = await applyChecklistAssessment(AppDataSource, actor, await commit([targets[0].id]));
    await repo.update(targets[0].checklistId, { lastActivityAt: new Date(now.getTime() - 365 * day) });
    await repo.update(targets[1].checklistId, { lastActivityAt: new Date(now.getTime() - 365 * day + 1) });
    await repo.update(targets[2].checklistId, { lastActivityAt: new Date(now.getTime() - 366 * day), legalHold: true, holdReason: 'Synthetic hold' });
    const before = await snapshot();
    expect(await runChecklistRetention(AppDataSource, now, checklistRetentionPolicy({}))).toEqual({ archived: 0, purged: 0 });
    expect(await snapshot()).toEqual(before);
    expect(await runChecklistRetention(AppDataSource, now, enabledRetention)).toEqual({ archived: 1, purged: 0 });
    expect((await request(app()).get('/api/checklists')).body.total).toBe(2);
    expect((await request(app()).get('/api/checklists').query({ lifecycle: 'archived' })).body.total).toBe(1);
    await expect(previewChecklistAssessment(AppDataSource, actor, makeInput([targets[0].id]))).rejects.toMatchObject({ code: 'CHECKLIST_ARCHIVED' });
    await expect(undoChecklistAssessment(AppDataSource, actor, batch.batch.id)).rejects.toMatchObject({ code: 'CHECKLIST_ARCHIVED' });
    await expect(exportChecklists(AppDataSource, actor, [targets[0].checklistId], false)).resolves.toHaveProperty('content');
    const archived = await repo.findOneByOrFail({ id: targets[0].checklistId });
    const restored = await changeChecklistLifecycle(AppDataSource, actor, archived.id, {
      action: 'restore', revision: archived.revision, reason: 'Resume assessment', confirmed: true,
    }, now);
    expect(restored.archivedAt).toBeNull();
    expect(restored.lastActivityAt).toEqual(now);
    expect((await runChecklistRetention(AppDataSource, new Date(now.getTime() + 364 * day), enabledRetention)).archived).toBe(1);
    expect((await repo.findOneByOrFail({ id: restored.id })).archivedAt).toBeNull();
    await expect(changeChecklistLifecycle(AppDataSource, { ...actor, roles: { global: new Set(['operator']), byCollection: new Map() } },
      restored.id, { action: 'hold', enabled: true, revision: restored.revision, reason: 'Hold', confirmed: true })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const held = await repo.findOneByOrFail({ id: targets[2].checklistId });
    await expect(changeChecklistLifecycle(AppDataSource, actor, held.id, {
      action: 'archive', revision: held.revision, reason: 'Do not archive held data', confirmed: true,
    }, now)).rejects.toMatchObject({ code: 'LEGAL_HOLD' });
  });

  it('purges source/rule content only after 30 archived days, preserves held data and audit evidence, and rolls back on audit failure', async () => {
    const { targets } = await load(2);
    const repo = AppDataSource.getRepository(ImportedChecklistEntity);
    const now = new Date('2030-01-01T00:00:00Z');
    const applied = await applyChecklistAssessment(AppDataSource, actor, await commit([targets[0].id]));
    for (const target of targets) await repo.update(target.checklistId, { lastActivityAt: new Date(now.getTime() - 365 * day) });
    expect((await runChecklistRetention(AppDataSource, now, enabledRetention)).archived).toBe(2);
    const held = await repo.findOneByOrFail({ id: targets[1].checklistId });
    await changeChecklistLifecycle(AppDataSource, actor, held.id, { action: 'hold', enabled: true, reason: 'Preserve for audit', confirmed: true, revision: held.revision }, now);
    expect(await runChecklistRetention(AppDataSource, new Date(now.getTime() + 30 * day - 1), enabledRetention)).toEqual({ archived: 0, purged: 0 });
    await admin.query(`CREATE FUNCTION "${schema}".reject_retention_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'checklist.retention.purged' THEN RAISE EXCEPTION 'Synthetic retention audit failure'; END IF; RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER reject_retention_audit BEFORE INSERT ON "${schema}".audit_logs FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_retention_audit()`);
    const before = await snapshot();
    const due = new Date(now.getTime() + 30 * day);
    await expect(runChecklistRetention(AppDataSource, due, enabledRetention)).rejects.toThrow('Synthetic retention audit failure');
    expect(await snapshot()).toEqual(before);
    await admin.query(`DROP TRIGGER reject_retention_audit ON "${schema}".audit_logs`);
    const passes = await Promise.all([runChecklistRetention(AppDataSource, due, enabledRetention), runChecklistRetention(AppDataSource, due, enabledRetention)]);
    expect(passes.reduce((total, pass) => total + pass.purged, 0)).toBe(1);
    expect(await repo.findOneBy({ id: targets[0].checklistId })).toBeNull();
    expect(await AppDataSource.getRepository(ChecklistRuleEntity).countBy({ checklistId: targets[0].checklistId })).toBe(0);
    expect(await repo.findOneByOrFail({ id: held.id })).toMatchObject({ legalHold: true, archivedAt: now });
    expect(await AppDataSource.getRepository(ChecklistBatchEntity).findOneBy({ id: applied.batch.id })).not.toBeNull();
    const history = await request(app()).get('/api/checklists/batches');
    expect(history.body.data[0]).toMatchObject({ id: applied.batch.id, canUndo: false, purgedChecklistIds: [targets[0].checklistId] });
    await expect(exportChecklists(AppDataSource, actor, [targets[0].checklistId], false)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await previewChecklistRetention(AppDataSource, due, enabledRetention)).toMatchObject({ archiveCandidates: 0, purgeCandidates: 0, held: 1 });
    expect(await AppDataSource.getRepository(AuditLogEntity).countBy({ action: 'checklist.retention.purged' })).toBe(1);
  });

  it('aggregates all GC resources per exact release/rule and protects newer, manual and higher-fidelity results', async () => {
    const host = await machine('gc-test');
    const benchmarkRepo = AppDataSource.getRepository(StigBenchmarkEntity);
    const benchmark = await benchmarkRepo.save(benchmarkRepo.create({ benchmarkId: 'Synthetic_GC', title: 'Synthetic GC' }));
    const versionRepo = AppDataSource.getRepository(StigVersionEntity);
    const version = await versionRepo.save(versionRepo.create({ benchmarkId: benchmark.id, version: 'V1R1', sourceHash: 'a'.repeat(64), status: 'active' }));
    const other = await versionRepo.save(versionRepo.create({ benchmarkId: benchmark.id, version: 'V1R2', status: 'active' }));
    const controls = AppDataSource.getRepository(ControlEntity);
    for (const [index, release] of [[1, version], [2, version], [3, version], [4, version], [5, version], [1, other]] as const) {
      await controls.save(controls.create({
        id: `${release.version}|V-${index}`, stigVersionId: release.id, vulnId: `V-${index}`,
        stigId: `SYNTHETIC-${index}`, ruleId: `SV-${index}r1_rule`, ccis: ['CCI-000130'],
      }));
    }
    const findings = AppDataSource.getRepository(FindingEntity);
    await findings.save(findings.create({ machineId: host.id, controlId: 'V1R1|V-3', status: 'not_applicable', sourceType: 'manual' }));
    await findings.save(findings.create({ machineId: host.id, controlId: 'V1R1|V-4', status: 'not_a_finding', sourceType: 'powerstig' }));
    const report: GcAssignmentReport = {
      reportId: 'synthetic-report', complianceStatus: 'NonCompliant', startTime: new Date('2029-01-01'), endTime: new Date('2029-01-02'),
      resources: [
        { resourceId: '[Registry]V-1/a', complianceStatus: 'Compliant', reasons: [] },
        { resourceId: '[Registry]V-1/b', complianceStatus: 'NonCompliant', reasons: ['Wrong value'] },
        { resourceId: '[Registry]V-2/a', complianceStatus: 'Compliant', reasons: [] },
        { resourceId: '[Registry]V-2/b', complianceStatus: 'Unknown', reasons: [] },
        { resourceId: '[Registry]V-3', complianceStatus: 'NonCompliant', reasons: [] },
        { resourceId: '[Registry]V-4', complianceStatus: 'NonCompliant', reasons: [] },
        { resourceId: '[Registry]V-1/V-2', complianceStatus: 'Compliant', reasons: [] },
        { resourceId: '[Registry]V-5', complianceStatus: 'Compliant', reasons: [] },
        { resourceId: '[Registry]V-5/V-6', complianceStatus: 'Compliant', reasons: [] },
      ],
    };
    expect(await syncGcReportToDb(report, host.id, version.id, AppDataSource)).toEqual({ updated: 3, skipped: 4 });
    expect(await findings.findOneByOrFail({ controlId: 'V1R1|V-1' })).toMatchObject({
      status: 'open', reviewedAt: report.endTime, comments: 'Wrong value',
      evidence: { reportId: report.reportId, resources: expect.any(Array) },
      mappingChain: { stigBenchmarkId: 'Synthetic_GC', stigBenchmarkVersion: 'V1R1', cciRefs: ['CCI-000130'], nistControls: ['AU-3'] },
    });
    expect(await findings.findOneByOrFail({ controlId: 'V1R1|V-2' })).toMatchObject({ status: 'not_reviewed' });
    expect(await findings.findOneByOrFail({ controlId: 'V1R1|V-5' })).toMatchObject({
      status: 'not_reviewed', evidence: { ambiguousResources: [{ resourceId: '[Registry]V-5/V-6' }] },
    });
    expect(await findings.findOneByOrFail({ controlId: 'V1R1|V-3' })).toMatchObject({ status: 'not_applicable', sourceType: 'manual' });
    expect(await findings.findOneByOrFail({ controlId: 'V1R1|V-4' })).toMatchObject({ status: 'not_a_finding', sourceType: 'powerstig' });
    expect(await findings.findOneBy({ controlId: 'V1R2|V-1' })).toBeNull();
    const before = await findings.find({ order: { id: 'ASC' } });
    expect((await syncGcReportToDb({ ...report, endTime: new Date('2029-01-01T12:00:00Z') }, host.id, version.id, AppDataSource)).updated).toBe(0);
    expect(await findings.find({ order: { id: 'ASC' } })).toEqual(before);
  });

  it('measures 100 checklists with 500 rules each without truncating import, commit or export', async () => {
    const started = Date.now();
    const loaded = await load(100, boundaryA, 250);
    const importedMs = Date.now() - started;
    expect(await AppDataSource.getRepository(ChecklistRuleEntity).count()).toBe(50000);
    expect(await AppDataSource.getRepository(ImportedChecklistEntity).count()).toBe(100);
    const comparisonStart = Date.now();
    const comparison = await request(app()).get('/api/checklists/targets').query({ ruleKey: loaded.targets[0].ruleKey, limit: 20 });
    expect(comparison.status).toBe(200);
    expect(comparison.body.data).toHaveLength(20);
    expect(comparison.body.total).toBe(100);
    const comparisonMs = Date.now() - comparisonStart;
    const commitStart = Date.now();
    const result = await applyChecklistAssessment(AppDataSource, actor, await commit(loaded.targets.slice(0, 20).map((rule) => rule.id)));
    expect(result.applied).toBe(20);
    const commitMs = Date.now() - commitStart;
    const exportStart = Date.now();
    const output = await exportChecklists(AppDataSource, actor, loaded.result.files.map((file) => file.checklistId), true);
    expect(output.manifest).toHaveLength(100);
    expect(Object.keys(unzipSync(output.content))).toHaveLength(101);
    console.log(`Synthetic CKLB benchmark: 100 x 500 rules; import ${importedMs}ms; 20-row comparison ${comparisonMs}ms; 20-target preview/commit ${commitMs}ms; ZIP export ${Date.now() - exportStart}ms`);
  });
});
