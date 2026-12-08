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
import { ImportedChecklistEntity } from '../../src/models/ImportedChecklist';
import { ChecklistRuleEntity } from '../../src/models/ChecklistRule';
import { ChecklistBatchEntity } from '../../src/models/ChecklistBatch';
import { CollectionEntity } from '../../src/models/Collection';
import { AuditLogEntity } from '../../src/models/AuditLog';
import { FindingEntity } from '../../src/models/Finding';
import { ManualAnswerEntity } from '../../src/models/ManualAnswer';
import { MachineEntity } from '../../src/models/Machine';
import { ControlEntity } from '../../src/models/Control';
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
      logging: false, synchronize: false, migrations: [ImportedChecklists1700000023000],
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
    expect(await AppDataSource.getRepository(CollectionEntity).count()).toBe(2);
    expect(await AppDataSource.runMigrations()).toHaveLength(1);
    expect(await AppDataSource.runMigrations()).toHaveLength(0);
    const runner = AppDataSource.createQueryRunner();
    try {
      expect((await runner.getTable('imported_checklists'))?.columns.find((column) => column.name === 'originalText')?.type).toBe('text');
      expect((await runner.getTable('checklist_rules'))?.indices.some((index) => index.name === 'idx_checklist_rule_identity')).toBe(true);
      expect((await runner.getTable('checklist_batches'))?.columns.find((column) => column.name === 'changes')?.type).toBe('jsonb');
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
