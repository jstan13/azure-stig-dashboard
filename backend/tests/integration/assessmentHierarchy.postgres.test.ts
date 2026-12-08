import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { join } from 'path';
import express from 'express';
import request from 'supertest';
import { Client } from 'pg';
import { DataSource, DataSourceOptions, In } from 'typeorm';
import { AppDataSource } from '../../src/database/dataSource';
import * as databaseModule from '../../src/database/dataSource';
import { AssetPoolEntity } from '../../src/models/AssetPool';
import { AssetPoolMemberEntity } from '../../src/models/AssetPoolMember';
import { ControlEntity } from '../../src/models/Control';
import { FindingEntity } from '../../src/models/Finding';
import { MachineEntity } from '../../src/models/Machine';
import { ManualAnswerEntity } from '../../src/models/ManualAnswer';
import { AuditLogEntity } from '../../src/models/AuditLog';
import { AssessmentHierarchy1700000022000 } from '../../src/database/migrations/1700000022000-AssessmentHierarchy';
import { answerTransaction } from '../../src/services/assessmentHierarchy';
import { previewSharedAssessment } from '../../src/services/assessmentPreview';
import {
  reapplyAllForMachine, reconcileAllAnswers, revertManualAnswer, upsertAndApplyManualAnswer,
} from '../../src/services/manualAnswers';
import poolsRouter from '../../src/routes/pools';
import machinesRouter from '../../src/routes/machines';
import { errorHandler } from '../../src/middleware/errorHandler';
import { Auditor, auditMiddleware } from '../../src/auth';
import { TypeOrmAuditWriter } from '../../src/auth/writers';

const databaseUrl = process.env.HIERARCHY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('assessment hierarchy on live PostgreSQL', () => {
  const originalOptions = { ...AppDataSource.options };
  const originalMockMode = process.env.MOCK_MODE;
  const controlId = 'Hierarchy_Test_Windows_2022|V2R8|V-1';
  const domainId = randomUUID();
  const roleId = randomUUID();
  const machineIds: string[] = Array.from({ length: 30 }, () => randomUUID());
  let admin: Client;
  let schema: string;
  let options: DataSourceOptions;
  let restoreDataSource: (() => void) | undefined;

  const input = {
    scopeType: 'pool' as const, scopeId: domainId, controlId,
    status: 'not_a_finding', comments: 'Verified test GPO',
    findingDetails: 'Synthetic GPO GUID; verified scope, settings and gpresult reference',
    answeredBy: 'integration-operator',
  };

  function app() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.principal = {
        subject: 'integration-operator', objectId: 'integration-operator',
        upn: 'operator@example.invalid', name: 'Integration Operator', appRoles: ['admin'],
        groups: [], groupsOverage: false, rawPayload: {},
      };
      req.auth = { oid: 'integration-operator', sub: 'integration-operator', email: 'operator@example.invalid', roles: ['admin'] };
      next();
    });
    app.use(auditMiddleware({ auditor: new Auditor(new TypeOrmAuditWriter(AppDataSource)) }));
    app.use('/api/pools', poolsRouter);
    app.use('/api/machines', machinesRouter);
    app.use(errorHandler);
    return app;
  }

  async function seed() {
    const pools = AppDataSource.getRepository(AssetPoolEntity);
    await pools.save(pools.create({ id: domainId, name: 'corp.example.invalid', parentId: null }));
    await pools.save(pools.create({
      id: roleId, name: 'Server 2022 Member Servers', parentId: domainId,
      selectionMode: 'tag', tagRule: { adDomain: 'corp.example.invalid' },
    }));
    const controls = AppDataSource.getRepository(ControlEntity);
    await controls.save(controls.create({
      id: controlId, vulnId: 'V-1', stigId: 'WN22-TEST', title: 'Synthetic GPO requirement',
    }));
    const machines = AppDataSource.getRepository(MachineEntity);
    const findings = AppDataSource.getRepository(FindingEntity);
    for (let i = 0; i < machineIds.length; i++) {
      await machines.save(machines.create({
        id: machineIds[i], resourceId: `/integration-tests/machines/${machineIds[i]}`, name: `host-${i}`,
        subscriptionId: 'integration-subscription', resourceGroupName: 'integration-rg',
        tags: { adDomain: i < 20 ? 'corp.example.invalid' : 'other.example.invalid' },
      }));
      await findings.save(findings.create({
        machineId: machineIds[i], controlId, status: 'open', comments: `Scanner comment ${i}`,
        findingDetails: `Original host evidence ${i}`, sourceType: 'scc', reviewedAt: new Date('2026-11-01T12:00:00Z'),
      }));
    }
  }

  async function storedFindings() {
    return AppDataSource.getRepository(FindingEntity).find({ order: { machineId: 'ASC', id: 'ASC' } });
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/stig_hierarchy_validation') {
      throw new Error('Live hierarchy tests require the dedicated stig_hierarchy_validation database');
    }
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    const result = await admin.query<{ name: string }>('SELECT current_database() AS name');
    if (result.rows[0]?.name !== 'stig_hierarchy_validation') throw new Error('Refusing to use a non-test database');
    process.env.MOCK_MODE = 'false';
  });

  beforeEach(async () => {
    if (originalOptions.type !== 'postgres') throw new Error('Hierarchy integration tests require PostgreSQL entity metadata');
    schema = `hierarchy_test_${randomUUID().replace(/-/g, '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    options = {
      ...originalOptions, type: 'postgres', url: databaseUrl,
      host: undefined, port: undefined, username: undefined, password: undefined,
      database: 'stig_hierarchy_validation', schema, ssl: false,
      synchronize: false, migrations: [AssessmentHierarchy1700000022000], logging: false,
      extra: { max: 5, options: `-c search_path=${schema},public` },
    };
    restoreDataSource = jest.replaceProperty(databaseModule, 'AppDataSource', new DataSource(options)).restore;
    await AppDataSource.initialize();
    await AppDataSource.synchronize();
    await seed();
  });

  afterEach(async () => {
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
    restoreDataSource?.();
    restoreDataSource = undefined;
    if (schema && /^hierarchy_test_[a-f0-9]{32}$/.test(schema)) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  });

  afterAll(async () => {
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
    if (admin) await admin.end();
    if (originalMockMode === undefined) delete process.env.MOCK_MODE;
    else process.env.MOCK_MODE = originalMockMode;
  });

  it('migrates a populated pre-hierarchy schema without losing existing findings', async () => {
    const before = (await storedFindings()).map(({ id, status, comments, findingDetails }) =>
      ({ id, status, comments, findingDetails }));
    await AppDataSource.runMigrations({ fake: true });
    await AppDataSource.undoLastMigration();
    await expect(AppDataSource.runMigrations()).resolves.toHaveLength(1);
    await expect(AppDataSource.runMigrations()).resolves.toHaveLength(0);
    expect((await storedFindings()).map(({ id, status, comments, findingDetails }) =>
      ({ id, status, comments, findingDetails }))).toEqual(before);
    const runner = AppDataSource.createQueryRunner();
    try {
      const table = await runner.getTable('asset_pools');
      expect(table?.indices.some((index) => index.name === 'idx_asset_pool_parent')).toBe(true);
      expect(table?.columns.find((column) => column.name === 'parentId')?.type).toBe('uuid');
      expect(table?.foreignKeys.find((key) => key.name === 'fk_asset_pool_parent')?.onDelete).toBe('RESTRICT');
      expect((await runner.getTable('findings'))?.columns.find((column) => column.name === 'inheritedAnswerBaseline')?.type)
        .toBe('jsonb');
    } finally { await runner.release(); }
  });

  it('also records an already synchronized fresh schema without duplicate columns or constraints', async () => {
    await expect(AppDataSource.runMigrations()).resolves.toHaveLength(1);
    expect(await AppDataSource.showMigrations()).toBe(false);
    expect(await AppDataSource.getRepository(MachineEntity).count()).toBe(30);
  });

  it('records the complete migration chain as applied for a metadata-created schema', async () => {
    await AppDataSource.destroy();
    restoreDataSource?.();
    restoreDataSource = jest.replaceProperty(databaseModule, 'AppDataSource', new DataSource({
      ...options, migrations: [join(__dirname, '..', '..', 'src', 'database', 'migrations', '*.ts')],
    })).restore;
    await AppDataSource.initialize();
    await AppDataSource.runMigrations({ transaction: 'each', fake: true });
    expect(AppDataSource.migrations.length).toBeGreaterThan(1);
    expect(await AppDataSource.showMigrations()).toBe(false);
    const rows: { count: string }[] = await AppDataSource.query(`SELECT count(*) FROM "${schema}"."migrations"`);
    expect(Number(rows[0].count)).toBe(AppDataSource.migrations.length);
    expect(await AppDataSource.getRepository(FindingEntity).count()).toBe(30);
  });

  it('updates exactly 20 descendants and leaves the other 10 completely unchanged', async () => {
    const before = await storedFindings();
    const preview = await answerTransaction(AppDataSource, (db) => previewSharedAssessment(db, input));
    expect(preview.applies).toBe(20);
    const result = await upsertAndApplyManualAnswer(AppDataSource, input);
    expect(result.applied).toBe(20);
    const after = await storedFindings();
    expect(after.filter((finding) => finding.status === 'not_a_finding')).toHaveLength(20);
    const outsiders = new Set<string>(machineIds.slice(20));
    expect(after.filter((finding) => outsiders.has(finding.machineId)))
      .toEqual(before.filter((finding) => outsiders.has(finding.machineId)));
    const machines = await AppDataSource.getRepository(MachineEntity).findBy({ id: In(machineIds.slice(0, 20)) });
    expect(machines.every((machine) => machine.complianceScore === 99.9)).toBe(true);
  });

  it('persists the hierarchy, decision, per-host baseline and score after destroying and reopening connections', async () => {
    await upsertAndApplyManualAnswer(AppDataSource, input);
    const before = await storedFindings();
    await AppDataSource.destroy();
    AppDataSource.setOptions(options);
    await AppDataSource.initialize();
    expect(await storedFindings()).toEqual(before);
    expect(await AppDataSource.getRepository(AssetPoolEntity).findOneByOrFail({ id: roleId }))
      .toMatchObject({ parentId: domainId });
    expect(await AppDataSource.getRepository(ManualAnswerEntity).findOneByOrFail({ scopeId: domainId }))
      .toMatchObject({ findingDetails: input.findingDetails, answeredBy: input.answeredBy });
    expect(await AppDataSource.getRepository(MachineEntity).findOneByOrFail({ id: machineIds[0] }))
      .toMatchObject({ complianceScore: 99.9 });
  });

  it('preserves child and machine exceptions when the domain answer changes', async () => {
    await upsertAndApplyManualAnswer(AppDataSource, { ...input, scopeId: roleId, status: 'not_applicable' });
    const findings = AppDataSource.getRepository(FindingEntity);
    const direct = await findings.findOneByOrFail({ machineId: machineIds[0] });
    Object.assign(direct, {
      status: 'open', sourceType: 'manual', manualAnswerScope: 'machine',
      manualAnswerScopeId: null, inheritedAnswerBaseline: null, findingDetails: 'Host-specific exception',
    });
    await findings.save(direct);
    await upsertAndApplyManualAnswer(AppDataSource, input);
    expect(await findings.findOneByOrFail({ machineId: machineIds[0] })).toMatchObject({
      status: 'open', findingDetails: 'Host-specific exception', manualAnswerScope: 'machine',
    });
    expect(await findings.findOneByOrFail({ machineId: machineIds[1] }))
      .toMatchObject({ status: 'not_applicable', manualAnswerScopeId: roleId });
  });

  it('protects duplicate-source results and resumes inheritance through the machine API', async () => {
    const findings = AppDataSource.getRepository(FindingEntity);
    const direct = await findings.findOneByOrFail({ machineId: machineIds[0] });
    Object.assign(direct, {
      status: 'open', sourceType: 'manual', manualAnswerScope: 'machine', findingDetails: 'Host-specific exception',
    });
    await findings.save(direct);
    const duplicate = await findings.save(findings.create({
      machineId: machineIds[0], controlId, status: 'open', sourceType: 'azure-policy', findingDetails: 'Duplicate source evidence',
    }));
    await upsertAndApplyManualAnswer(AppDataSource, input);
    expect(await findings.findOneByOrFail({ id: duplicate.id })).toMatchObject({
      status: 'open', findingDetails: 'Duplicate source evidence', manualAnswerScope: null,
    });
    const response = await request(app()).delete(`/api/machines/${machineIds[0]}/findings/${direct.id}/manual-answer`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'not_a_finding', manualAnswerScopeId: domainId });
    const rows = await findings.findBy({ machineId: machineIds[0], controlId });
    expect(rows.every((finding) => finding.status === 'not_a_finding' && finding.manualAnswerScopeId === domainId)).toBe(true);
  });

  it('lets a future matching machine inherit on scan, then restores its baseline after leaving the domain', async () => {
    await upsertAndApplyManualAnswer(AppDataSource, input);
    const machines = AppDataSource.getRepository(MachineEntity);
    const future = await machines.save(machines.create({
      name: 'future-host', resourceId: `/integration-tests/machines/${randomUUID()}`,
      subscriptionId: 'test-sub', resourceGroupName: 'test-rg', tags: { adDomain: 'corp.example.invalid' },
    }));
    const findings = AppDataSource.getRepository(FindingEntity);
    await findings.save(findings.create({
      machineId: future.id, controlId, status: 'open', sourceType: 'scc', findingDetails: 'Future host original evidence',
    }));
    await reapplyAllForMachine(AppDataSource, future);
    expect(await findings.findOneByOrFail({ machineId: future.id }))
      .toMatchObject({ status: 'not_a_finding', manualAnswerScopeId: domainId });
    future.tags = { adDomain: 'other.example.invalid' };
    await machines.save(future);
    await reapplyAllForMachine(AppDataSource, future);
    expect(await findings.findOneByOrFail({ machineId: future.id }))
      .toMatchObject({ status: 'open', sourceType: 'scc', findingDetails: 'Future host original evidence' });
  });

  it('falls back from child to domain to the saved original result', async () => {
    await upsertAndApplyManualAnswer(AppDataSource, input);
    await upsertAndApplyManualAnswer(AppDataSource, { ...input, scopeId: roleId, status: 'open' });
    await revertManualAnswer(AppDataSource, 'pool', roleId, controlId);
    expect(await AppDataSource.getRepository(FindingEntity).findOneByOrFail({ machineId: machineIds[0] }))
      .toMatchObject({ status: 'not_a_finding', manualAnswerScopeId: domainId });
    await revertManualAnswer(AppDataSource, 'pool', domainId, controlId);
    expect(await AppDataSource.getRepository(FindingEntity).findOneByOrFail({ machineId: machineIds[0] }))
      .toMatchObject({ status: 'open', sourceType: 'scc', findingDetails: 'Original host evidence 0', inheritedAnswerBaseline: null });
  });

  it('reconciles descendants when a branch is moved through the hierarchy API', async () => {
    await upsertAndApplyManualAnswer(AppDataSource, input);
    const pools = AppDataSource.getRepository(AssetPoolEntity);
    const otherDomain = await pools.save(pools.create({ name: 'second.example.invalid', parentId: null }));
    await upsertAndApplyManualAnswer(AppDataSource, { ...input, scopeId: otherDomain.id, status: 'not_applicable' });
    const before = await storedFindings();
    const http = app();
    const response = await request(http).patch(`/api/pools/${roleId}`).send({ parentId: otherDomain.id });
    expect(response.status).toBe(200);
    expect(await pools.findOneByOrFail({ id: roleId })).toMatchObject({ parentId: otherDomain.id });
    const after = await storedFindings();
    const descendants = after.filter((finding) => machineIds.slice(0, 20).includes(finding.machineId));
    expect(descendants).toHaveLength(20);
    expect(descendants.every((finding) => finding.status === 'not_applicable' && finding.manualAnswerScopeId === otherDomain.id))
      .toBe(true);
    const outsiders = new Set<string>(machineIds.slice(20));
    expect(after.filter((finding) => outsiders.has(finding.machineId)))
      .toEqual(before.filter((finding) => outsiders.has(finding.machineId)));
    const detach = await request(http).patch(`/api/pools/${roleId}`).send({ parentId: null });
    expect(detach.status).toBe(200);
    expect(await AppDataSource.getRepository(FindingEntity).findOneByOrFail({ machineId: machineIds[0] }))
      .toMatchObject({ status: 'open', sourceType: 'scc', findingDetails: 'Original host evidence 0' });
  });

  it('rolls back the shared answer, all per-host changes and scores when scopes conflict', async () => {
    const pools = AppDataSource.getRepository(AssetPoolEntity);
    const other = await pools.save(pools.create({ name: 'Overlapping unrelated scope' }));
    const members = AppDataSource.getRepository(AssetPoolMemberEntity);
    await members.save(members.create({ poolId: other.id, machineId: machineIds[19] }));
    await upsertAndApplyManualAnswer(AppDataSource, { ...input, scopeId: other.id, status: 'open' });
    const before = await storedFindings();
    const beforeMachines = await AppDataSource.getRepository(MachineEntity).find({ order: { id: 'ASC' } });
    await expect(upsertAndApplyManualAnswer(AppDataSource, input)).rejects.toMatchObject({ code: 'INHERITANCE_CONFLICT' });
    expect(await storedFindings()).toEqual(before);
    expect(await AppDataSource.getRepository(MachineEntity).find({ order: { id: 'ASC' } })).toEqual(beforeMachines);
    expect(await AppDataSource.getRepository(ManualAnswerEntity).countBy({ scopeId: domainId })).toBe(0);
  });

  it('rolls back membership and inherited results together when reconciliation fails', async () => {
    await upsertAndApplyManualAnswer(AppDataSource, input);
    const before = await storedFindings();
    await expect(answerTransaction(AppDataSource, async (db) => {
      await db.getRepository(MachineEntity).update(machineIds[0], { tags: { adDomain: 'other.example.invalid' } });
      await reconcileAllAnswers(db);
      throw new Error('Synthetic failure after reconciliation');
    })).rejects.toThrow('Synthetic failure');
    expect(await storedFindings()).toEqual(before);
    expect(await AppDataSource.getRepository(MachineEntity).findOneByOrFail({ id: machineIds[0] }))
      .toMatchObject({ tags: { adDomain: 'corp.example.invalid' } });
  });

  it('holds real PostgreSQL row locks while validating a commit preview', async () => {
    await answerTransaction(AppDataSource, async (db) => {
      await previewSharedAssessment(db, input, true);
      await admin.query("SET lock_timeout = '200ms'");
      try {
        await expect(admin.query(
          `UPDATE "${schema}"."findings" SET "comments" = $1 WHERE "machineId" = $2`,
          ['Concurrent review', machineIds[0]],
        )).rejects.toMatchObject({ code: '55P03' });
      } finally { await admin.query("SET lock_timeout = '0'"); }
    });
  });

  it('commits through the API, saves audit history, and rejects a repeated or stale preview', async () => {
    const http = app();
    const body = { controlId, status: input.status, comments: input.comments, findingDetails: input.findingDetails };
    const before = await storedFindings();
    const preview = await request(http).post(`/api/pools/${domainId}/assessment-preview`).send(body);
    expect(preview.status).toBe(200);
    expect(await storedFindings()).toEqual(before);
    expect(await AppDataSource.getRepository(ManualAnswerEntity).count()).toBe(0);
    expect(await AppDataSource.getRepository(AuditLogEntity).count()).toBe(0);
    const commit = { ...body, confirmed: true, previewHash: preview.body.previewHash };
    const responses = await Promise.all([
      request(http).post(`/api/pools/${domainId}/assessments`).send(commit),
      request(http).post(`/api/pools/${domainId}/assessments`).send(commit),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await AppDataSource.getRepository(ManualAnswerEntity).countBy({ scopeId: domainId })).toBe(1);
    const audit = await AppDataSource.getRepository(AuditLogEntity).findOneByOrFail({ action: 'assessment.inherited' });
    expect(audit.before).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'open' })]));
  });

  it('rejects a preview after concurrent host review without writing answers, findings or scores', async () => {
    const http = app();
    const body = { controlId, status: input.status, comments: input.comments, findingDetails: input.findingDetails };
    const preview = await request(http).post(`/api/pools/${domainId}/assessment-preview`).send(body);
    expect(preview.status).toBe(200);
    await AppDataSource.getRepository(FindingEntity).update({ machineId: machineIds[0] }, { comments: 'Concurrent review' });
    const before = await storedFindings();
    const beforeMachines = await AppDataSource.getRepository(MachineEntity).find({ order: { id: 'ASC' } });
    const response = await request(http).post(`/api/pools/${domainId}/assessments`)
      .send({ ...body, confirmed: true, previewHash: preview.body.previewHash });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe('STALE_PREVIEW');
    expect(await storedFindings()).toEqual(before);
    expect(await AppDataSource.getRepository(MachineEntity).find({ order: { id: 'ASC' } })).toEqual(beforeMachines);
    expect(await AppDataSource.getRepository(ManualAnswerEntity).count()).toBe(0);
    expect(await AppDataSource.getRepository(AuditLogEntity).countBy({ action: 'assessment.inherited' })).toBe(0);
  });
});
