import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { AppDataSource } from '../../src/database/dataSource';
import { ExternalAssessmentImportEntity } from '../../src/models/ExternalAssessmentImport';
import { ExternalAssessmentInterchange1700000030000 } from '../../src/database/migrations/1700000030000-ExternalAssessmentInterchange';
import { MachineEntity } from '../../src/models/Machine';
import { FindingEntity } from '../../src/models/Finding';
import { AuditLogEntity } from '../../src/models/AuditLog';
import { ControlEntity } from '../../src/models/Control';
import { StigBenchmarkEntity } from '../../src/models/StigBenchmark';
import { StigVersionEntity } from '../../src/models/StigVersion';
import { buildAssessment } from '../../src/exporters/assessment';
import { generateXccdf } from '../../src/exporters/xccdfExporter';
import { applyExternalAssessment, externalAssessmentTransaction, previewExternalAssessment } from '../../src/checklists/externalAssessmentIngestion';
import { ChecklistActor } from '../../src/checklists/workspace';
import { ExternalAssessmentInput } from '../../src/checklists/assessmentInterchange';

const databaseUrl = process.env.INTERCHANGE_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('transactional external assessment interchange on PostgreSQL', () => {
  jest.setTimeout(60000);
  let admin: Client;
  let db: DataSource;
  let schema: string;
  let machine: MachineEntity;
  let version: StigVersionEntity;
  let control: ControlEntity;
  const actor: ChecklistActor = {
    id: 'synthetic-reviewer', role: 'admin', correlationId: randomUUID(), ip: '127.0.0.1',
    roles: { global: new Set(['admin']), byCollection: new Map() },
  };
  function input(): ExternalAssessmentInput {
    const data = buildAssessment(machine, [version], [control], [{
      id: randomUUID(), controlId: control.id, machineId: machine.id,
      sourceType: 'openscap', status: 'not_a_finding',
      reviewedAt: new Date(Date.now() - 86_400_000),
    }] as FindingEntity[], new Date());
    return {
      machineId: machine.id, stigVersionId: version.id, format: 'xccdf',
      content: generateXccdf(data, 0), rationale: 'Synthetic explicitly approved scan evidence',
    };
  }
  beforeAll(async () => {
    if (new URL(databaseUrl!).pathname !== '/stig_interchange_validation') throw new Error('Requires dedicated stig_interchange_validation database');
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    const current = await admin.query('SELECT current_database() AS name');
    if (current.rows[0].name !== 'stig_interchange_validation') throw new Error('Refusing non-test database');
  });
  beforeEach(async () => {
    if (AppDataSource.options.type !== 'postgres') throw new Error('PostgreSQL metadata required');
    schema = `interchange_test_${randomUUID().replace(/-/g, '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = new DataSource({
      ...AppDataSource.options, type: 'postgres', url: databaseUrl, database: 'stig_interchange_validation',
      host: undefined, port: undefined, username: undefined, password: undefined,
      schema, ssl: false, logging: false, synchronize: false,
      entities: [...new Set([
        ...(Array.isArray(AppDataSource.options.entities) ? AppDataSource.options.entities : []),
        ExternalAssessmentImportEntity,
      ])],
      migrations: [ExternalAssessmentInterchange1700000030000],
      extra: { max: 5, options: `-c search_path=${schema},public` },
    });
    await db.initialize();
    await db.synchronize();
    const runner = db.createQueryRunner();
    try { await ExternalAssessmentInterchange1700000030000.installReceiptGuards(runner); } finally { await runner.release(); }
    const benchmark = await db.getRepository(StigBenchmarkEntity).save({
      benchmarkId: 'Windows_10_STIG', title: 'Windows 10 STIG', platform: 'Windows 10', category: 'OS', active: true,
    });
    const savedVersion = await db.getRepository(StigVersionEntity).save({
      benchmarkId: benchmark.id, version: 'V1R2', status: 'active', sourceHash: 'a'.repeat(64),
      releaseInfo: 'Release: 2 Benchmark Date: 01 Jan 2026', ruleCount: 1,
    });
    version = await db.getRepository(StigVersionEntity).findOneOrFail({ where: { id: savedVersion.id }, relations: ['benchmark'] });
    control = await db.getRepository(ControlEntity).save({
      id: `${version.id}|V-1`, stigVersionId: version.id, vulnId: 'V-1',
      ruleId: 'SV-1r123_rule', stigId: 'TEST-000001', title: 'Synthetic rule', severity: 'medium', ccis: [],
    });
    machine = await db.getRepository(MachineEntity).save({
      name: 'synthetic-host', osType: 'Windows', osVersion: 'Windows 10',
      resourceId: `/subscriptions/${randomUUID()}/resourceGroups/synthetic/providers/Microsoft.Compute/virtualMachines/synthetic-host`,
      subscriptionId: randomUUID(), resourceGroupName: 'synthetic', status: 'online',
    });
  });
  afterEach(async () => {
    if (db?.isInitialized) await db.destroy();
    if (schema && /^interchange_test_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { if (admin) await admin.end(); });

  it('round-trips the receipt migration while retaining machine and exact release controls', async () => {
    const freshRunner = db.createQueryRunner();
    try {
      expect((await freshRunner.getTable('external_assessment_imports'))?.foreignKeys.map((fk) => fk.columnNames[0]).sort())
        .toEqual(['machineId', 'stigVersionId']);
    } finally { await freshRunner.release(); }
    await db.runMigrations({ fake: true });
    await db.undoLastMigration();
    expect(await db.getRepository(ControlEntity).count()).toBe(1);
    await db.runMigrations();
    const runner = db.createQueryRunner();
    try {
      const table = await runner.getTable('external_assessment_imports');
      expect(table?.foreignKeys.map((fk) => fk.columnNames[0]).sort()).toEqual(['machineId', 'stigVersionId']);
    } finally { await runner.release(); }
    const source = input();
    const preview = await externalAssessmentTransaction(db, (manager) => previewExternalAssessment(manager, actor, source));
    const result = await applyExternalAssessment(db, actor, source, preview.previewHash);
    await expect(db.getRepository(ExternalAssessmentImportEntity).delete(result.receiptId)).rejects.toThrow(/append-only/i);
  });

  it('commits exact evidence, immutable source receipt, score and audit together', async () => {
    const source = input();
    const preview = await externalAssessmentTransaction(db, (manager) => previewExternalAssessment(manager, actor, source));
    expect(await db.getRepository(FindingEntity).count()).toBe(0);
    const result = await applyExternalAssessment(db, actor, source, preview.previewHash);
    expect(result.applied).toBe(1);
    const finding = await db.getRepository(FindingEntity).findOneByOrFail({ machineId: machine.id, controlId: control.id });
    expect(finding.sourceType).toBe('scap');
    expect(finding.mappingChain?.ruleId).toBe(control.ruleId);
    expect(finding.evidence.publisherVerified).toBe(false);
    expect(await db.getRepository(AuditLogEntity).count()).toBe(2);
    expect((await db.getRepository(ExternalAssessmentImportEntity).findOneByOrFail({ id: result.receiptId })).sourceText).toBe(source.content);
    await expect(db.getRepository(ExternalAssessmentImportEntity).update(result.receiptId, { rationale: 'Altered original review' })).rejects.toThrow(/append-only/i);
    await expect(db.getRepository(ExternalAssessmentImportEntity).delete(result.receiptId)).rejects.toThrow(/append-only/i);
    await expect(db.query('TRUNCATE external_assessment_imports')).rejects.toThrow(/append-only/i);
    expect((await db.getRepository(MachineEntity).findOneByOrFail({ id: machine.id })).complianceScore).toBe(100);
  });

  it('rolls back findings, raw source receipt and score if the transaction audit fails', async () => {
    const source = input();
    const preview = await externalAssessmentTransaction(db, (manager) => previewExternalAssessment(manager, actor, source));
    await db.query(`CREATE FUNCTION reject_external_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic external assessment audit rejection'; END; $$`);
    await db.query(`CREATE TRIGGER reject_external_audit BEFORE INSERT ON audit_logs
      FOR EACH ROW WHEN (NEW.action = 'assessment.external_imported') EXECUTE FUNCTION reject_external_audit()`);
    await expect(applyExternalAssessment(db, actor, source, preview.previewHash)).rejects.toThrow('synthetic external assessment audit rejection');
    expect(await db.getRepository(FindingEntity).count()).toBe(0);
    expect(await db.getRepository(ExternalAssessmentImportEntity).count()).toBe(0);
    expect(await db.getRepository(AuditLogEntity).count()).toBe(0);
    expect((await db.getRepository(MachineEntity).findOneByOrFail({ id: machine.id })).complianceScore).toBe(0);
  });

  it('uses the existing remote-assessment lock and does not ingest during a running scan', async () => {
    const runner = db.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('SELECT pg_advisory_lock($1)', [739_842_333]);
      await expect(externalAssessmentTransaction(db, async () => true)).rejects.toMatchObject({ code: 'ASSESSMENT_BUSY' });
    } finally {
      await runner.query('SELECT pg_advisory_unlock($1)', [739_842_333]);
      await runner.release();
    }
    expect(await db.getRepository(ExternalAssessmentImportEntity).count()).toBe(0);
  });
});
