import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import express from 'express';
import request from 'supertest';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import * as databaseModule from '../../src/database/dataSource';
import { AppDataSource } from '../../src/database/dataSource';
import { FindingHistory1700000026000 } from '../../src/database/migrations/1700000026000-FindingHistory';
import { FindingHistoryEntity } from '../../src/models/FindingHistory';
import { FindingEntity } from '../../src/models/Finding';
import { MachineEntity } from '../../src/models/Machine';
import { ControlEntity } from '../../src/models/Control';
import { loadFindingHistory } from '../../src/services/findingHistory';
import router from '../../src/routes/machines';
import { errorHandler } from '../../src/middleware/errorHandler';

const databaseUrl = process.env.HISTORY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres('append-only rule evidence history on PostgreSQL', () => {
  jest.setTimeout(90000);
  const originalOptions = { ...AppDataSource.options };
  const originalMock = process.env.MOCK_MODE;
  let admin: Client, connection: DataSource, schema: string;
  let restore: (() => void) | undefined;
  let machine: MachineEntity;
  let control: ControlEntity;
  const observedAt = new Date('2026-11-20T12:34:56.789Z');
  const history = () => connection.getRepository(FindingHistoryEntity);
  const findings = () => connection.getRepository(FindingEntity);
  function app(roles = ['admin'], authenticated = true) {
    const app = express();
    app.use((req, _res, next) => {
      if (authenticated) req.principal = {
        subject: 'synthetic-reader', objectId: 'synthetic-reader', upn: 'reader@example.invalid',
        name: 'Synthetic Reader', appRoles: roles, groups: [], groupsOverage: false, rawPayload: {},
      };
      next();
    });
    app.use('/api/machines', router);
    app.use(errorHandler);
    return app;
  }
  const path = (findingId: string, machineId = machine.id) =>
    `/api/machines/${machineId}/findings/${findingId}/history`;
  async function fixture(install = true) {
    await connection.synchronize();
    const machines = connection.getRepository(MachineEntity);
    machine = await machines.save(machines.create({
      name: 'synthetic-host', resourceId: `/synthetic/${randomUUID()}`, resourceGroupName: 'synthetic-rg',
      subscriptionId: randomUUID(), osType: 'Linux', osVersion: 'RHEL 9', location: 'test-region',
    }));
    const controls = connection.getRepository(ControlEntity);
    control = await controls.save(controls.create({
      id: 'Synthetic_Linux|V1R2|V-1', vulnId: 'V-1', ruleId: 'SV-1r1_rule',
      stigId: 'LINUX-TEST', title: 'Original imported title', severity: 'medium',
    }));
    if (install) {
      const runner = connection.createQueryRunner();
      try { await new FindingHistory1700000026000().up(runner); }
      finally { await runner.release(); }
    }
  }
  async function finding(extra: Partial<FindingEntity> = {}) {
    return findings().save(findings().create({
      machineId: machine.id, controlId: control.id, sourceType: 'openscap', status: 'not_a_finding',
      severity: 'medium', reviewedAt: observedAt, evidence: { artifactHash: 'synthetic-sha256' }, ...extra,
    }));
  }
  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/stig_drift_validation') {
      throw new Error('History tests require the dedicated stig_drift_validation database');
    }
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    const result = await admin.query<{ name: string }>('SELECT current_database() AS name');
    if (result.rows[0]?.name !== 'stig_drift_validation') throw new Error('Refusing a non-test database');
    process.env.MOCK_MODE = 'false';
  });
  beforeEach(async () => {
    if (originalOptions.type !== 'postgres') throw new Error('PostgreSQL metadata required');
    schema = `history_test_${randomUUID().replace(/-/g, '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    connection = new DataSource({
      ...originalOptions, type: 'postgres', url: databaseUrl, database: 'stig_drift_validation',
      host: undefined, port: undefined, username: undefined, password: undefined, schema, ssl: false,
      synchronize: false, logging: false, migrations: [FindingHistory1700000026000],
      extra: { max: 5, options: `-c search_path=${schema},public` },
    });
    restore = jest.replaceProperty(databaseModule, 'AppDataSource', connection).restore;
    await connection.initialize();
  });
  afterEach(async () => {
    if (connection?.isInitialized) await connection.destroy();
    restore?.(); restore = undefined;
    if (schema && /^history_test_[a-f0-9]{32}$/.test(schema)) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => {
    if (admin) await admin.end();
    if (originalMock === undefined) delete process.env.MOCK_MODE;
    else process.env.MOCK_MODE = originalMock;
  });

  it('backfills honest baselines, captures ORM and bulk changes, ignores metadata-only writes, and retains deleted results', async () => {
    await fixture(false);
    const result = await finding();
    await connection.runMigrations();
    await connection.runMigrations();
    expect(await history().count()).toBe(1);
    expect((await history().findOneByOrFail({ findingId: result.id })).operation).toBe('baseline');
    await findings().update(result.id, { updatedAt: new Date() });
    expect(await history().count()).toBe(1);
    await findings().createQueryBuilder().update().set({ status: 'open' }).where('id = :id', { id: result.id }).execute();
    // SQL capture is sub-millisecond; this assertion covers all committed mutations, not the current millisecond cutoff.
    const page = await loadFindingHistory(connection, machine.id, result.id, { pageSize: 20, asOf: new Date(Date.now() + 1000) });
    expect(page?.data[0]).toMatchObject({
      kind: 'automated_verdict_changed',
      before: { status: 'not_a_finding', evidence: { artifactHash: 'synthetic-sha256' } },
      after: { status: 'open', reviewedAt: observedAt.toISOString() },
      control: { title: 'Original imported title' },
    });
    expect(page?.coverage?.startsWithBaseline).toBe(true);
    await findings().delete(result.id);
    expect(await history().count()).toBe(3);
    const deleted = await request(app()).get(path(result.id));
    expect(deleted.status).toBe(200);
    expect(deleted.body.data[0].kind).toBe('finding_removed');
    await connection.undoLastMigration();
    expect(await connection.getRepository(ControlEntity).count()).toBe(1);
    await connection.runMigrations();
    expect(await history().count()).toBe(0);
  });

  it('rolls back result and history together and fails the finding write if the journal cannot be written', async () => {
    await fixture();
    const result = await finding();
    await expect(connection.transaction(async (db) => {
      await db.getRepository(FindingEntity).update(result.id, { status: 'open' });
      throw new Error('Synthetic late assessment failure');
    })).rejects.toThrow('Synthetic late assessment failure');
    expect(await history().count()).toBe(1);
    expect((await findings().findOneByOrFail({ id: result.id })).status).toBe('not_a_finding');
    await connection.query(`CREATE FUNCTION reject_history() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic journal failure'; END; $$;
      CREATE TRIGGER reject_history BEFORE INSERT ON finding_history FOR EACH ROW EXECUTE FUNCTION reject_history()`);
    await expect(findings().update(result.id, { status: 'open' })).rejects.toThrow('synthetic journal failure');
    expect((await findings().findOneByOrFail({ id: result.id })).status).toBe('not_a_finding');
    expect(await history().count()).toBe(1);
  });

  it('blocks rewriting, deleting and truncating history while preserving normal finding updates', async () => {
    await fixture();
    const result = await finding();
    await expect(history().createQueryBuilder().update().set({ operation: 'delete' }).execute()).rejects.toThrow('append-only');
    await expect(history().createQueryBuilder().delete().execute()).rejects.toThrow('append-only');
    await expect(connection.query('TRUNCATE finding_history')).rejects.toThrow('append-only');
    await expect(connection.query('TRUNCATE findings CASCADE')).rejects.toThrow('bypasses evidence history');
    await findings().update(result.id, { status: 'open' });
    expect(await history().count()).toBe(2);
  });

  it('paginates all sources of the exact rule, preserves rule identity and enforces machine ownership and input bounds', async () => {
    await fixture();
    const first = await finding();
    await finding({ sourceType: 'azure-policy' });
    await findings().update(first.id, { status: 'open' });
    const anotherRelease = await connection.getRepository(ControlEntity).save({
      ...control, id: 'Synthetic_Linux|V1R3|V-1',
    });
    await finding({ controlId: anotherRelease.id });
    const anotherMachine = await connection.getRepository(MachineEntity).save({
      ...machine, id: randomUUID(), resourceId: `/synthetic/${randomUUID()}`,
    });
    await connection.getRepository(ControlEntity).update(control.id, { title: 'Later edited title' });
    const initial = await request(app(['auditor'])).get(path(first.id)).query({ pageSize: 1 });
    expect(initial.status).toBe(200);
    expect(initial.body.data).toHaveLength(1);
    expect(initial.body.data[0].control.title).toBe('Original imported title');
    const ids = [initial.body.data[0].id];
    let cursor = initial.body.nextCursor;
    while (cursor) {
      const next = await request(app()).get(path(first.id)).query({ pageSize: 1, beforeId: cursor, asOf: initial.body.asOf });
      expect(next.status).toBe(200);
      ids.push(...next.body.data.map((event: { id: string }) => event.id));
      cursor = next.body.nextCursor;
    }
    expect(new Set(ids).size).toBe(3);
    expect(ids).toHaveLength(3);
    expect((await request(app()).get(path(first.id, anotherMachine.id))).status).toBe(404);
    expect((await request(app()).get(path(first.id, randomUUID()))).status).toBe(404);
    expect((await request(app()).get(path(randomUUID()))).status).toBe(404);
    expect((await request(app()).get(path(first.id, 'not-a-uuid'))).status).toBe(400);
    expect((await request(app()).get(path(first.id)).query({ beforeId: '9223372036854775808' })).status).toBe(400);
    expect((await request(app()).get(path(first.id)).query({ beforeId: 'not-a-cursor' })).status).toBe(400);
    expect((await request(app()).get(path(first.id)).query({ pageSize: 51 })).status).toBe(400);
    expect((await request(app()).get(path(first.id)).query({ asOf: '2999-01-01T00:00:00Z' })).status).toBe(400);
    expect((await request(app([], false)).get(path(first.id))).status).toBe(401);
    expect((await request(app([])).get(path(first.id))).status).toBe(403);
  });

  it('reports absent capture and demo mode explicitly instead of returning an empty successful history', async () => {
    await fixture(false);
    const result = await finding();
    expect((await request(app()).get(path(result.id))).status).toBe(409);
    process.env.MOCK_MODE = 'true';
    try {
      const response = await request(app()).get(path(result.id));
      expect(response.status).toBe(409);
      expect(response.body.message).toMatch(/unavailable in demo mode/);
    } finally { process.env.MOCK_MODE = 'false'; }
  });

  it('installs journal and source-receipt guards on fresh bootstrap even though migrations are marked applied', async () => {
    await connection.destroy();
    const url = new URL(databaseUrl!);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    const child = await promisify(execFile)(process.execPath, ['-r', 'ts-node/register', '-e', `
      const { AppDataSource, initializeDatabase } = require('./src/database/dataSource');
      (async () => {
        await initializeDatabase();
        const rows = await AppDataSource.query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'findings'::regclass AND tgname = 'capture_finding_history'");
        if (rows.length !== 1) throw new Error('Fresh install did not activate history capture');
        const receipts = await AppDataSource.query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'external_assessment_imports'::regclass AND NOT tgisinternal");
        if (receipts.length !== 2) throw new Error('Fresh install did not protect assessment receipts');
        const keys = await AppDataSource.query("SELECT conname FROM pg_constraint WHERE conrelid = 'external_assessment_imports'::regclass AND contype = 'f'");
        if (keys.length !== 2) throw new Error('Fresh receipt metadata lacks machine/release foreign keys');
        await AppDataSource.destroy();
        console.log('Fresh bootstrap journal verified');
      })().catch(error => { console.error(error); process.exit(1); });
    `], {
      cwd: process.cwd(), timeout: 60000,
      env: {
        ...process.env, MOCK_MODE: 'false', NODE_ENV: 'test', DB_SSL: 'false',
        SKIP_AUTO_MIGRATIONS: 'false', DATABASE_URL: url.toString(), DB_NAME: 'stig_drift_validation',
      },
    });
    expect(child.stdout).toContain('Fresh bootstrap journal verified');
    await connection.initialize();
    await fixture(false);
    const result = await finding();
    expect(await history().countBy({ findingId: result.id })).toBe(1);
  });
});
