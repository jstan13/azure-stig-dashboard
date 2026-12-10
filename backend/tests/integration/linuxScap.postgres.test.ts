import 'reflect-metadata';
import { createHash, randomUUID } from 'crypto';
import axios from 'axios';
import express from 'express';
import request from 'supertest';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import * as databaseModule from '../../src/database/dataSource';
import { AppDataSource } from '../../src/database/dataSource';
import { LinuxScapContent1700000025000 } from '../../src/database/migrations/1700000025000-LinuxScapContent';
import { ScapContentEntity } from '../../src/models/ScapContent';
import { AuditLogEntity } from '../../src/models/AuditLog';
import { FindingEntity } from '../../src/models/Finding';
import { MachineEntity } from '../../src/models/Machine';
import { ControlEntity } from '../../src/models/Control';
import { ScanEntity } from '../../src/models/Scan';
import { StigBenchmarkEntity } from '../../src/models/StigBenchmark';
import { StigVersionEntity } from '../../src/models/StigVersion';
import { parseScapResults, ScapResultOptions } from '../../src/scanning/scapResultParser';
import { approvedScapContent } from '../../src/scanning/scapContent';
import { contentInput, controls as syntheticControls, report, ruleId } from '../../src/__tests__/fixtures/scap';
import router from '../../src/routes/scapContent';
import { errorHandler } from '../../src/middleware/errorHandler';
import { publisherFixture } from '../../src/__tests__/fixtures/publisher';
import { PublisherManifestEntity } from '../../src/models/PublisherManifest';
import { PublisherProvenance1700000028000 } from '../../src/database/migrations/1700000028000-PublisherProvenance';
import { ProductEntity } from '../../src/models/Product';
import { ProductInventory1700000027000 } from '../../src/database/migrations/1700000027000-ProductInventory';

const databaseUrl = process.env.SCAP_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('Linux SCAP approvals and atomic evidence on PostgreSQL', () => {
  jest.setTimeout(60000);
  const originalOptions = { ...AppDataSource.options };
  const originalMock = process.env.MOCK_MODE;
  const originalTrust = process.env.STIG_PUBLISHER_TRUST_JSON;
  const originalManifest = process.env.STIG_PUBLISHER_MANIFEST_URL;
  let manifestRequest: jest.SpyInstance;
  let admin: Client, connection: DataSource, schema: string;
  let restore: (() => void) | undefined;
  let version: StigVersionEntity, machine: MachineEntity, scan: ScanEntity;
  const base = () => `/api/stigs/RHEL_9_STIG/scap-content/${version.id}`;
  function app() {
    const app = express();
    app.use((req, _res, next) => {
      req.principal = {
        subject: 'synthetic-reviewer', objectId: 'synthetic-reviewer', upn: 'reviewer@example.invalid',
        name: 'Synthetic Reviewer', appRoles: ['admin'], groups: [], groupsOverage: false, rawPayload: {},
      };
      next();
    });
    app.use('/api/stigs/:benchmarkId/scap-content', router);
    app.use(errorHandler);
    return app;
  }
  async function approve() {
    const preview = await request(app()).post(`${base()}/preview`).send(contentInput());
    expect(preview.status).toBe(200);
    const response = await request(app()).post(`${base()}/approve`).send({
      ...contentInput(), previewHash: preview.body.configurationHash, approvalConfirmed: true,
    });
    expect(response.status).toBe(201);
    return connection.getRepository(ScapContentEntity).findOneByOrFail({ id: String(response.body.id) });
  }
  function options(content: ScapContentEntity): ScapResultOptions {
    return {
      content, selectedRuleIds: [ruleId], knownRuleIds: [ruleId], targetHostnames: ['linux-host'],
      arfBlobUrl: `https://account.blob.core.windows.net/stig-scan-results/${scan.id}/arf.xml`,
      completedAt: new Date('2026-12-09T10:02:00Z'),
    };
  }
  async function rejectAudit(action: string) {
    if (!/^[a-z._]+$/.test(action)) throw new Error('Invalid synthetic trigger action');
    await connection.query(`CREATE FUNCTION reject_scap_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic SCAP audit rejection'; END; $$`);
    await connection.query(`CREATE TRIGGER reject_scap_audit BEFORE INSERT ON audit_logs
      FOR EACH ROW WHEN (NEW.action = '${action}') EXECUTE FUNCTION reject_scap_audit()`);
  }
  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/stig_scap_validation') {
      throw new Error('SCAP PostgreSQL tests require the dedicated stig_scap_validation database');
    }
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    const result = await admin.query<{ name: string }>('SELECT current_database() AS name');
    if (result.rows[0]?.name !== 'stig_scap_validation') throw new Error('Refusing a non-test database');
    process.env.MOCK_MODE = 'false';
  });
  beforeEach(async () => {
    if (originalOptions.type !== 'postgres') throw new Error('PostgreSQL metadata required');
    schema = `scap_test_${randomUUID().replace(/-/g, '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    connection = new DataSource({
      ...originalOptions, type: 'postgres', url: databaseUrl, database: 'stig_scap_validation',
      host: undefined, port: undefined, username: undefined, password: undefined, schema, ssl: false,
      logging: false, synchronize: false, migrations: [LinuxScapContent1700000025000],
      extra: { max: 5, options: `-c search_path=${schema},public` },
    });
    restore = jest.replaceProperty(databaseModule, 'AppDataSource', connection).restore;
    await connection.initialize();
    await connection.synchronize();
    const benchmarkRepo = connection.getRepository(StigBenchmarkEntity);
    const benchmark = await benchmarkRepo.save(benchmarkRepo.create({
      benchmarkId: 'RHEL_9_STIG', title: 'Red Hat Enterprise Linux 9 STIG', platform: 'Linux', category: 'Operating System',
    }));
    const versions = connection.getRepository(StigVersionEntity);
    version = await versions.save(versions.create({
      benchmarkId: benchmark.id, version: 'V1R2', sourceHash: contentInput().releaseSourceHash, status: 'active', ruleCount: 2,
    }));
    const controls = connection.getRepository(ControlEntity);
    await controls.save(syntheticControls.map((c) => controls.create({ ...c, stigVersionId: version.id })));
    const machines = connection.getRepository(MachineEntity);
    machine = await machines.save(machines.create({
      name: 'linux-host', osType: 'Linux', osVersion: 'Red Hat Enterprise Linux 9', subscriptionId: randomUUID(),
      resourceGroupName: 'synthetic-rg', resourceId: `/synthetic/${randomUUID()}`, location: 'eastus',
    }));
    const scans = connection.getRepository(ScanEntity);
    scan = await scans.save(scans.create({
      machineId: machine.id, status: 'running', scanType: 'stig-assessment', startedAt: new Date('2026-12-09T10:00:00Z'),
    }));
    const input = contentInput();
    const proof = publisherFixture({
      sourceUrl: input.sourceUrl, sha256: createHash('sha256').update(input.xml).digest('hex'),
      benchmarkId: 'RHEL_9_STIG', version: 'V1R2', kind: 'scap-content',
    });
    process.env.STIG_PUBLISHER_MANIFEST_URL = 'https://dl.dod.cyber.mil/synthetic-test-manifest.jws';
    manifestRequest = jest.spyOn(axios, 'get').mockResolvedValue({ data: proof.envelope });
  });
  afterEach(async () => {
    manifestRequest?.mockRestore();
    if (connection?.isInitialized) await connection.destroy();
    restore?.(); restore = undefined;
    if (schema && /^scap_test_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => {
    if (admin) await admin.end();
    if (originalMock === undefined) delete process.env.MOCK_MODE;
    else process.env.MOCK_MODE = originalMock;
    if (originalTrust === undefined) delete process.env.STIG_PUBLISHER_TRUST_JSON;
    else process.env.STIG_PUBLISHER_TRUST_JSON = originalTrust;
    if (originalManifest === undefined) delete process.env.STIG_PUBLISHER_MANIFEST_URL;
    else process.env.STIG_PUBLISHER_MANIFEST_URL = originalManifest;
  });

  it('runs the migration forward/backward without altering imported release requirements', async () => {
    await connection.runMigrations({ fake: true });
    await connection.undoLastMigration();
    expect(await connection.getRepository(ControlEntity).count()).toBe(2);
    expect(await connection.runMigrations()).toHaveLength(1);
    expect(await connection.runMigrations()).toHaveLength(0);
    const runner = connection.createQueryRunner();
    try {
      const table = await runner.getTable('scap_content');
      expect(table?.columns.find((c) => c.name === 'mappings')?.type).toBe('jsonb');
      expect(table?.foreignKeys.some((key) => key.columnNames.includes('stigVersionId'))).toBe(true);
    } finally { await runner.release(); }
  });
  it('previews, approves and revokes pinned bytes with persistent audit and no public XML exposure', async () => {
    const pack = await approve();
    expect(pack.xml).toBeUndefined();
    expect(pack.publisherProvenance).toMatchObject({ state: 'verified', benchmarkId: 'RHEL_9_STIG', version: 'V1R2' });
    expect(await connection.getRepository(PublisherManifestEntity).count()).toBe(1);
    expect((await approvedScapContent(connection, version.id))?.id).toBe(pack.id);
    const list = await request(app()).get(base());
    expect(list.status).toBe(200);
    expect(list.body.data[0].xml).toBeUndefined();
    expect(await connection.getRepository(AuditLogEntity).countBy({ action: 'scap.content_approved' })).toBe(1);
    const revoked = await request(app()).post(`${base()}/${pack.id}/revoke`).send({ reason: 'Synthetic equivalence approval withdrawn' });
    expect(revoked.status).toBe(200);
    expect(await approvedScapContent(connection, version.id)).toBeNull();
    expect(await connection.getRepository(AuditLogEntity).countBy({ action: 'scap.content_revoked' })).toBe(1);
    await expect(parseScapResults(report(), machine, scan, connection, options(pack))).rejects.toThrow('revoked');
    expect(await connection.getRepository(FindingEntity).count()).toBe(0);
  });
  it('rolls approval back if the required audit write fails', async () => {
    await rejectAudit('scap.content_approved');
    const preview = await request(app()).post(`${base()}/preview`).send(contentInput());
    const response = await request(app()).post(`${base()}/approve`).send({
      ...contentInput(), previewHash: preview.body.configurationHash, approvalConfirmed: true,
    });
    expect(response.status).toBe(500);
    expect(await connection.getRepository(ScapContentEntity).count()).toBe(0);
    expect(await connection.getRepository(AuditLogEntity).count()).toBe(0);
    expect(await connection.getRepository(PublisherManifestEntity).count()).toBe(0);
  });
  it('blocks unsigned activation without altering the installed release or recording an approval', async () => {
    delete process.env.STIG_PUBLISHER_TRUST_JSON;
    const preview = await request(app()).post(`${base()}/preview`).send(contentInput());
    expect(preview.status).toBe(200);
    const response = await request(app()).post(`${base()}/approve`).send({
      ...contentInput(), previewHash: preview.body.configurationHash, approvalConfirmed: true,
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: 'PUBLISHER_PROVENANCE_INVALID', message: expect.stringContaining('activation is blocked') });
    expect(await connection.getRepository(ScapContentEntity).count()).toBe(0);
    expect(await connection.getRepository(StigVersionEntity).findOneByOrFail({ id: version.id })).toMatchObject({ status: 'active' });
  });
  it('migrates nullable legacy provenance and stored proofs forward and backward without certifying legacy releases', async () => {
    const runner = connection.createQueryRunner();
    try {
      const migration = new PublisherProvenance1700000028000();
      await migration.down(runner);
      await migration.up(runner);
      expect((await connection.getRepository(StigVersionEntity).findOneByOrFail({ id: version.id })).publisherProvenance).toBeNull();
      await approve();
      expect(await connection.getRepository(PublisherManifestEntity).count()).toBe(1);
    } finally { await runner.release(); }
  });
  it('rolls findings and provenance back together on a late database/audit failure, then accepts a complete report', async () => {
    const pack = await approve();
    await rejectAudit('finding.openscap_assessed');
    await expect(parseScapResults(report(), machine, scan, connection, options(pack))).rejects.toThrow('synthetic SCAP audit rejection');
    expect(await connection.getRepository(FindingEntity).count()).toBe(0);
    expect(await connection.getRepository(AuditLogEntity).countBy({ action: 'scap.assessment_ingested' })).toBe(0);
    await connection.query('DROP TRIGGER reject_scap_audit ON audit_logs');
    await parseScapResults(report(), machine, scan, connection, options(pack));
    const findings = await connection.getRepository(FindingEntity).find();
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      controlId: syntheticControls[0].id, sourceType: 'openscap', status: 'open',
      reviewedAt: new Date('2026-12-09T10:01:00Z'),
      evidence: expect.objectContaining({ contentId: pack.id, scanId: scan.id, contentSha256: pack.sha256 }),
    });
    expect(await connection.getRepository(ControlEntity).count()).toBe(2);
    expect(await connection.getRepository(AuditLogEntity).countBy({ action: 'finding.openscap_assessed' })).toBe(1);
    expect(scan.totalControls).toBe(1);
  });
  it('enforces product inventory invariants on fresh metadata and after a migration round trip', async () => {
    const runner = connection.createQueryRunner();
    async function check(phase: string) {
      const table = await runner.getTable('products');
      expect(table?.foreignKeys.some((key) => key.columnNames.includes('machineId') && key.onDelete === 'RESTRICT')).toBe(true);
      expect(table?.indices.some((index) => index.columnNames.includes('machineId'))).toBe(true);
      expect(table?.indices.some((index) => index.columnNames.includes('subscriptionId'))).toBe(true);
      const repo = connection.getRepository(ProductEntity);
      const saved = await repo.save(repo.create({
        machineId: machine.id, resourceId: machine.resourceId, subscriptionId: machine.subscriptionId,
        resourceGroupName: machine.resourceGroupName, source: 'synthetic', instanceKey: phase,
        kind: 'software', name: 'Synthetic product', version: '1.0',
        state: 'observed', queriedAt: new Date(), observedAt: new Date(),
      }));
      await expect(repo.save({ ...saved, id: randomUUID() })).rejects.toThrow(/unique/i);
      await expect(repo.save({ ...saved, id: randomUUID(), instanceKey: `${phase}-invalid-machine`, machineId: randomUUID() })).rejects.toThrow(/foreign key/i);
      await expect(connection.query('UPDATE products SET state = $1 WHERE id = $2', ['invalid', saved.id])).rejects.toThrow(/check constraint/i);
    }
    try {
      await check('fresh');
      const migration = new ProductInventory1700000027000();
      await migration.down(runner);
      await migration.up(runner);
      await check('migrated');
      expect((await connection.getRepository(StigVersionEntity).findOneByOrFail({ id: version.id })).status).toBe('active');
    } finally { await runner.release(); }
  });
});
