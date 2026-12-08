import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { DataSource, FindOperator, ObjectLiteral, Table, TableForeignKey, TableIndex } from 'typeorm';
import { AppDataSource } from '../database/dataSource';
import { AssetPoolEntity } from '../models/AssetPool';
import { AssetPoolMemberEntity } from '../models/AssetPoolMember';
import { MachineEntity } from '../models/Machine';
import { FindingEntity } from '../models/Finding';
import { ManualAnswerEntity } from '../models/ManualAnswer';
import { ControlEntity } from '../models/Control';
import {
  answerTransaction, effectivePools, poolPath, resolveSharedAnswer, validatePoolParent,
} from '../services/assessmentHierarchy';
import {
  materializeSharedAnswer, reconcileAllAnswers, reapplyAllForMachine, revertManualAnswer,
  upsertAndApplyManualAnswer,
} from '../services/manualAnswers';
import { previewSharedAssessment } from '../services/assessmentPreview';
import poolsRouter from '../routes/pools';
import machinesRouter from '../routes/machines';
import { errorHandler } from '../middleware/errorHandler';
import { recordAudit } from '../auth';
import { AssessmentHierarchy1700000022000 } from '../database/migrations/1700000022000-AssessmentHierarchy';

jest.mock('../services/machineCompliance', () => ({
  recomputeMachineCompliance: jest.fn().mockResolvedValue({ score: 100 }),
  loadMachineCompliance: jest.fn(async (_db, machines: MachineEntity[]) => new Map(machines.map((m) =>
    [m.id, { breakdown: { score: 0 }, findings: [] }]))),
}));
jest.mock('../auth', () => ({
  ...jest.requireActual('../auth'), recordAudit: jest.fn().mockResolvedValue(undefined),
}));

const pool = (id: string, parentId: string | null = null, tags?: Record<string, string>) =>
  Object.assign(new AssetPoolEntity(), {
    id, parentId, name: id, status: 'active', selectionMode: tags ? 'tag' : 'explicit', tagRule: tags ?? null,
  });
const machine = (id: string, tags: Record<string, string> = {}) =>
  Object.assign(new MachineEntity(), { id, name: id, tags, isActive: true, isArcConnected: false });
const member = (poolId: string, machineId: string) =>
  Object.assign(new AssetPoolMemberEntity(), { id: `${poolId}-${machineId}`, poolId, machineId });
const answer = (scopeId: string, status = 'not_a_finding', controlId = 'Windows2022|V2R8|V-1') =>
  Object.assign(new ManualAnswerEntity(), {
    id: `${scopeId}-${controlId}`, scopeType: 'pool', scopeId, controlId, status,
    comments: 'Verified GPO', findingDetails: 'GPO GUID, setting, scope and verification reference',
    updatedAt: new Date('2026-11-20T12:00:00Z'),
  });
const finding = (machineId: string, controlId = 'Windows2022|V2R8|V-1') =>
  Object.assign(new FindingEntity(), {
    id: randomUUID(), machineId, controlId, status: 'open', comments: 'Scanner comment',
    findingDetails: 'Original per-host evidence', sourceType: 'scc', reviewedAt: new Date('2026-11-01'),
    manualAnswerScope: null, manualAnswerScopeId: null, inheritedAnswerBaseline: null,
  });

describe('assessment hierarchy migration', () => {
  function fixture(existing: boolean) {
    const runner = new DataSource({ type: 'postgres' }).createQueryRunner();
    jest.spyOn(runner, 'hasColumn').mockResolvedValue(existing);
    jest.spyOn(runner, 'getTable').mockResolvedValue(new Table({
      name: 'asset_pools',
      indices: existing ? [new TableIndex({ name: 'idx_asset_pool_parent', columnNames: ['parentId'] })] : [],
      foreignKeys: existing ? [new TableForeignKey({
        name: 'fk_asset_pool_parent', columnNames: ['parentId'],
        referencedTableName: 'asset_pools', referencedColumnNames: ['id'],
      })] : [],
    }));
    jest.spyOn(runner, 'addColumn').mockResolvedValue(undefined);
    jest.spyOn(runner, 'createIndex').mockResolvedValue(undefined);
    jest.spyOn(runner, 'createForeignKey').mockResolvedValue(undefined);
    return runner;
  }

  it('adds persistent parent linkage, an index and saved finding baselines', async () => {
    const runner = fixture(false);
    await new AssessmentHierarchy1700000022000().up(runner);
    expect(runner.addColumn).toHaveBeenCalledWith('asset_pools', expect.objectContaining({ name: 'parentId', type: 'uuid' }));
    expect(runner.addColumn).toHaveBeenCalledWith('findings', expect.objectContaining({ name: 'inheritedAnswerBaseline', type: 'jsonb' }));
    expect(runner.createForeignKey).toHaveBeenCalledWith('asset_pools', expect.objectContaining({ onDelete: 'RESTRICT' }));
  });

  it('also handles a development schema already synchronized from entity metadata', async () => {
    const runner = fixture(true);
    await new AssessmentHierarchy1700000022000().up(runner);
    expect(runner.addColumn).not.toHaveBeenCalled();
    expect(runner.createIndex).not.toHaveBeenCalled();
    expect(runner.createForeignKey).not.toHaveBeenCalled();
  });
});

describe('hierarchy membership and precedence', () => {
  const pools = [pool('Cloud'), pool('Azure', 'Cloud'), pool('Domain', 'Azure'), pool('OU', 'Domain'), pool('Role', 'OU')];
  const m = machine('host');
  const memberships = [member('Role', m.id)];
  const context = { pools, memberships, answers: [answer('Azure'), answer('Domain', 'open')] };

  it('includes every ancestor without requiring redundant memberships', () => {
    expect(effectivePools(pools, memberships, m).map((p) => p.id)).toEqual(['Cloud', 'Azure', 'Domain', 'OU', 'Role']);
    expect(poolPath(pools, 'Role').map((p) => p.id)).toEqual(['Cloud', 'Azure', 'Domain', 'OU', 'Role']);
  });

  it('takes the closest actual ancestor and not the last-written parent answer', () => {
    expect(resolveSharedAnswer(context, m, answer('x').controlId)?.scopeId).toBe('Domain');
    expect(resolveSharedAnswer({ ...context, answers: [...context.answers].reverse() }, m, answer('x').controlId)?.status).toBe('open');
  });

  it('takes a child exception over a domain GPO assessment', () => {
    expect(resolveSharedAnswer({ ...context, answers: [...context.answers, answer('Role', 'not_applicable')] },
      m, answer('x').controlId)?.status).toBe('not_applicable');
  });

  it('matches future machines by exact tags and includes their ancestors', () => {
    const tagged = [...pools, pool('NewMembers', 'Domain', { adDomain: 'corp.mil', serverRole: 'member' })];
    expect(effectivePools(tagged, [], machine('new', { adDomain: 'corp.mil', serverRole: 'member' })).map((p) => p.id))
      .toEqual(['Cloud', 'Azure', 'Domain', 'NewMembers']);
    expect(effectivePools(tagged, [], machine('wrong-domain', { adDomain: 'other.mil', serverRole: 'member' }))).toEqual([]);
  });

  it('does not apply an empty tag selector to all machines', () => {
    expect(effectivePools([pool('empty', null, {})], [], m)).toEqual([]);
  });

  it('rejects cycles and missing or archived parents', () => {
    expect(() => validatePoolParent(pools, 'Domain', 'Role')).toThrow('own descendant');
    expect(() => validatePoolParent(pools, 'Domain', 'Domain')).toThrow('own descendant');
    expect(() => validatePoolParent(pools, 'Domain', 'missing')).toThrow('active parent');
    expect(() => poolPath([pool('a', 'b'), pool('b', 'a')], 'a')).toThrow('cycle');
  });

  it('stops inheritance from an archived branch', () => {
    expect(effectivePools(pools.map((p) => p.id === 'Domain' ? { ...p, status: 'archived' } : p), memberships, m)).toEqual([]);
  });

  it('does not match another release merely by V-number', () => {
    expect(resolveSharedAnswer(context, m, 'Windows2022|V2R9|V-1')).toBeUndefined();
  });

  it('rejects conflicting overlapping branches even at unequal depths', () => {
    const other = pool('Other');
    expect(() => resolveSharedAnswer({
      pools: [...pools, other], memberships: [...memberships, member('Other', m.id)],
      answers: [answer('Role'), answer('Other', 'open')],
    }, m, answer('x').controlId)).toThrow('Conflicting shared answers');
  });

  it('uses platform answers only when there is no matching pool answer', () => {
    const platform = { ...answer('azure', 'open'), scopeType: 'platform' as const };
    expect(resolveSharedAnswer({ ...context, answers: [platform] }, m, platform.controlId)?.scopeType).toBe('platform');
    expect(resolveSharedAnswer({ ...context, answers: [platform, answer('Domain')] }, m, platform.controlId)?.scopeId).toBe('Domain');
  });

  it('preserves explicit machine answers and their evidence', () => {
    const f = { ...finding(m.id), status: 'open', manualAnswerScope: 'machine' as const, sourceType: 'manual' };
    const original = { ...f };
    expect(materializeSharedAnswer(f, answer('Domain'))).toBe(false);
    expect(f).toEqual(original);
  });

  it('keeps a baseline and restores it when an inherited answer no longer applies', () => {
    const f = finding(m.id);
    const original = { ...f };
    materializeSharedAnswer(f, answer('Domain'));
    expect(f.status).toBe('not_a_finding');
    expect(f.manualAnswerScopeId).toBe('Domain');
    materializeSharedAnswer(f, answer('Role', 'not_applicable'));
    materializeSharedAnswer(f);
    expect(f).toEqual(original);
  });

  it('distinguishes explicit clearing from leaving original evidence unchanged', () => {
    const f = finding(m.id);
    materializeSharedAnswer(f, { ...answer('Domain'), comments: '', findingDetails: null });
    expect(f.comments).toBe('');
    expect(f.findingDetails).toBe('Original per-host evidence');
  });

  it('withdraws legacy inheritance without leaving a stale passing result', () => {
    const f = { ...finding(m.id), status: 'not_a_finding', sourceType: 'manual',
      manualAnswerScope: 'pool' as const, manualAnswerScopeId: 'old' };
    materializeSharedAnswer(f);
    expect(f.status).toBe('not_reviewed');
    expect(f.findingDetails).toBe('');
  });
});

  describe('domain assessment API', () => {
    const domainId = 'c491391a-a503-4fdc-b080-9f4bac05c901';
    const childId = 'c491391a-a503-4fdc-b080-9f4bac05c902';
    const controlId = 'Windows2022|V2R8|V-1';
    const input = {
      controlId, status: 'not_a_finding', comments: 'Verified GPO',
      findingDetails: 'GPO GUID and verification reference',
    };
    let store: Awaited<ReturnType<typeof hierarchyFixture>>;
    const initialized = AppDataSource.isInitialized;

    function app(role = 'admin') {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.principal = {
          objectId: 'operator-oid', appRoles: [role], groups: [],
          subject: 'operator', upn: 'operator@test', name: 'Operator', groupsOverage: false, rawPayload: {},
        };
        next();
      });
      app.use('/api/pools', poolsRouter);
      app.use('/api/machines', machinesRouter);
      app.use(errorHandler);
      return app;
    }

    beforeEach(async () => {
      process.env.MOCK_MODE = 'false';
      store = await hierarchyFixture();
      store.insert(AssetPoolEntity, [pool(domainId), pool(childId, domainId, { adDomain: 'corp.mil' })]);
      store.insert(MachineEntity, [machine('host', { adDomain: 'corp.mil' })]);
      store.insert(FindingEntity, [finding('host')]);
      store.insert(ControlEntity, [Object.assign(new ControlEntity(), { id: controlId, vulnId: 'V-1', title: 'Test rule' })]);
      jest.spyOn(AppDataSource, 'getRepository').mockImplementation(store.ds.getRepository.bind(store.ds));
      jest.spyOn(AppDataSource, 'transaction').mockImplementation(store.ds.transaction.bind(store.ds));
      Object.defineProperty(AppDataSource, 'isInitialized', { value: true, writable: true });
      jest.mocked(recordAudit).mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
      Object.defineProperty(AppDataSource, 'isInitialized', { value: initialized, writable: true });
      process.env.MOCK_MODE = 'true';
    });

    it('previews without writing, then commits a confirmed ongoing answer and audit history', async () => {
      const preview = await request(app('operator')).post(`/api/pools/${domainId}/assessment-preview`).send(input);
      expect(preview.status).toBe(200);
      expect(preview.body.applies).toBe(1);
      expect(store.read(ManualAnswerEntity)).toEqual([]);
      const response = await request(app('operator')).post(`/api/pools/${domainId}/assessments`).send({
        ...input, confirmed: true, previewHash: preview.body.previewHash,
      });
      expect(response.status).toBe(200);
      expect(response.body.applied).toBe(1);
      expect(store.read(FindingEntity)[0]).toMatchObject({ status: 'not_a_finding', manualAnswerScopeId: domainId });
      expect(recordAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'assessment.inherited', before: [expect.objectContaining({ status: 'open' })],
        after: expect.objectContaining({ targets: [expect.objectContaining({ outcome: 'apply' })] }),
      }));
    });

    it('rejects stale previews without creating an answer', async () => {
      const preview = await request(app()).post(`/api/pools/${domainId}/assessment-preview`).send(input);
      store.data.get(FindingEntity)![0].findingDetails = 'New machine review evidence';
      const response = await request(app()).post(`/api/pools/${domainId}/assessments`).send({
        ...input, confirmed: true, previewHash: preview.body.previewHash,
      });
      expect(response.status).toBe(409);
      expect(response.body.error).toBe('STALE_PREVIEW');
      expect(store.read(ManualAnswerEntity)).toEqual([]);
    });

    it('requires confirmation and nonempty verification evidence', async () => {
      const unconfirmed = await request(app()).post(`/api/pools/${domainId}/assessments`).send(input);
      expect(unconfirmed.status).toBe(400);
      const noEvidence = await request(app()).post(`/api/pools/${domainId}/assessment-preview`)
        .send({ ...input, findingDetails: ' ' });
      expect(noEvidence.status).toBe(400);
    });

    it('denies read-only users and does not pretend demo mode persists assessments', async () => {
      expect((await request(app('auditor')).post(`/api/pools/${domainId}/assessment-preview`).send(input)).status).toBe(403);
      process.env.MOCK_MODE = 'true';
      const demo = await request(app()).post(`/api/pools/${domainId}/assessment-preview`).send(input);
      expect(demo.status).toBe(503);
      expect(demo.body.error).toBe('DATABASE_REQUIRED');
    });

    it('blocks cyclic reparenting and archiving a parent with active children', async () => {
      const cycle = await request(app()).patch(`/api/pools/${domainId}`).send({ parentId: childId });
      expect(cycle.status).toBe(409);
      expect(store.read(AssetPoolEntity)[0].parentId).toBeNull();
      const archived = await request(app()).delete(`/api/pools/${domainId}`);
      expect(archived.status).toBe(409);
    });

    it('reparents descendants and removes answers from machines leaving the original domain', async () => {
      await upsertAndApplyManualAnswer(store.ds, { ...input, scopeType: 'pool', scopeId: domainId });
      const otherId = randomUUID();
      store.insert(AssetPoolEntity, [pool(otherId)]);
      const response = await request(app()).patch(`/api/pools/${childId}`).send({ parentId: otherId });
      expect(response.status).toBe(200);
      expect(store.read(FindingEntity)[0]).toMatchObject({
        status: 'open', manualAnswerScope: null, findingDetails: 'Original per-host evidence',
      });
    });

    it('includes new explicit members in an existing inherited assessment immediately', async () => {
      await upsertAndApplyManualAnswer(store.ds, { ...input, scopeType: 'pool', scopeId: domainId });
      const id = randomUUID();
      store.insert(MachineEntity, [machine(id)]);
      store.insert(FindingEntity, [finding(id)]);
      const response = await request(app()).post(`/api/pools/${childId}/members`).send({ machineIds: [id] });
      expect(response.status).toBe(200);
      expect(store.read(FindingEntity).find((f) => f.machineId === id)?.status).toBe('not_a_finding');
      const removed = await request(app()).delete(`/api/pools/${childId}/members/${id}`);
      expect(removed.status).toBe(200);
      expect(store.read(FindingEntity).find((f) => f.machineId === id)?.status).toBe('open');
    });

    it('does not create a scope when its tag selector is empty or parent is invalid', async () => {
      const empty = await request(app()).post('/api/pools').send({ name: 'Domain', selectionMode: 'tag', tagRule: {} });
      expect(empty.status).toBe(400);
      const badParent = await request(app()).post('/api/pools').send({ name: 'Domain', parentId: randomUUID() });
      expect(badParent.status).toBe(400);
      expect(store.read(AssetPoolEntity)).toHaveLength(2);
    });

    it('can remove a machine exception and resume its inherited domain answer', async () => {
      await upsertAndApplyManualAnswer(store.ds, { ...input, scopeType: 'pool', scopeId: domainId });
      const current = store.data.get(FindingEntity)![0];
      Object.assign(current, {
        status: 'open', manualAnswerScope: 'machine', manualAnswerScopeId: null,
        inheritedAnswerBaseline: null, sourceType: 'manual', findingDetails: 'Machine exception',
      });
      const response = await request(app()).delete(`/api/machines/host/findings/${current.id}/manual-answer`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        status: 'not_a_finding', manualAnswerScopeId: domainId, findingDetails: input.findingDetails,
      });
    });
  });
/** Real TypeORM entities/repositories with a deterministic persistence adapter. */
async function hierarchyFixture() {
  const ds = new DataSource({ ...AppDataSource.options, synchronize: false });
  await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
  const data = new Map<new () => ObjectLiteral, ObjectLiteral[]>();
  const matches = (row: ObjectLiteral, where?: ObjectLiteral): boolean => !where || Object.entries(where).every(([key, value]) => {
    if (value instanceof FindOperator) return value.type === 'in' && value.value.includes(row[key]);
    return row[key] === value;
  });
  for (const entity of [AssetPoolEntity, AssetPoolMemberEntity, MachineEntity, FindingEntity, ManualAnswerEntity, ControlEntity]) {
    data.set(entity, []);
    const repo = ds.getRepository<ObjectLiteral>(entity);
    jest.spyOn(repo, 'find').mockImplementation(async (options) => {
      const where = options?.where;
      const rows = data.get(entity)!.filter((row) =>
        Array.isArray(where) ? where.some((w) => matches(row, w)) : matches(row, where));
      return structuredClone(rows);
    });
    jest.spyOn(repo, 'findOne').mockImplementation(async (options) =>
      (await repo.find({ where: options.where }))[0] ?? null);
    jest.spyOn(repo, 'findOneBy').mockImplementation(async (where) =>
      (await repo.find({ where }))[0] ?? null);
    jest.spyOn(repo, 'findOneByOrFail').mockImplementation(async (where) => {
      const row = (await repo.find({ where }))[0];
      if (!row) throw new Error('Entity not found');
      return row;
    });
    jest.spyOn(repo, 'findByIds').mockImplementation(async (ids) =>
      structuredClone(data.get(entity)!.filter((row) => ids.includes(row.id))));
    jest.spyOn(repo, 'existsBy').mockImplementation(async (where) =>
      (await repo.find({ where })).length > 0);
    jest.spyOn(repo, 'count').mockImplementation(async (options) => (await repo.find(options)).length);
    jest.spyOn(repo, 'save').mockImplementation(async (row) => {
      row.id ??= randomUUID();
      row.updatedAt = new Date();
      const rows = data.get(entity)!;
      const index = rows.findIndex((r) => r.id === row.id);
      if (index >= 0) rows[index] = structuredClone(row);
      else rows.push(structuredClone(row));
      return row;
    });
    jest.spyOn(repo, 'remove').mockImplementation(async (row) => {
      const rows = data.get(entity)!;
      data.set(entity, rows.filter((r) => r.id !== row.id));
      return row;
    });
  }
  jest.spyOn(ds.manager, 'query').mockResolvedValue([]);
  jest.spyOn(ds, 'transaction').mockImplementation(async (...args) => {
    const action = typeof args[0] === 'function' ? args[0] : args[1]!;
    const original = new Map([...data].map(([entity, rows]) => [entity, structuredClone(rows)]));
    try { return await action(ds.manager); }
    catch (err) {
      data.clear();
      for (const [entity, rows] of original) data.set(entity, rows);
      throw err;
    }
  });
  const insert = <T extends ObjectLiteral>(entity: new () => T, rows: T[]) => data.get(entity)!.push(...structuredClone(rows));
  const read = <T extends ObjectLiteral>(entity: new () => T): T[] => structuredClone(data.get(entity)!) as T[];
  return { ds, insert, read, data };
}

describe('persistent shared-answer workflow', () => {
  async function fixture() {
    const f = await hierarchyFixture();
    f.insert(AssetPoolEntity, [pool('Cloud'), pool('Domain', 'Cloud'), pool('Role', 'Domain', { adDomain: 'corp.mil' })]);
    f.insert(MachineEntity, Array.from({ length: 30 }, (_, i) =>
      machine(`host-${i}`, { adDomain: i < 20 ? 'corp.mil' : 'other.mil' })));
    f.insert(FindingEntity, Array.from({ length: 30 }, (_, i) => finding(`host-${i}`)));
    f.insert(ControlEntity, [Object.assign(new ControlEntity(), { id: answer('x').controlId, vulnId: 'V-1' })]);
    return f;
  }
  const input = {
    scopeType: 'pool' as const, scopeId: 'Domain', controlId: answer('x').controlId,
    status: 'not_a_finding', comments: 'GPO verified', findingDetails: 'GPO verification evidence',
  };

  it('updates exactly 20 descendants out of 30 and preserves the other 10 completely', async () => {
    const { ds, read } = await fixture();
    const before = read(FindingEntity);
    const preview = await previewSharedAssessment(ds, input);
    expect(preview.applies).toBe(20);
    const result = await upsertAndApplyManualAnswer(ds, input);
    expect(result.applied).toBe(20);
    const after = read(FindingEntity);
    expect(after.filter((f) => f.status === 'not_a_finding')).toHaveLength(20);
    expect(after.filter((f) => Number(f.machineId.split('-')[1]) >= 20))
      .toEqual(before.filter((f) => Number(f.machineId.split('-')[1]) >= 20));
    expect(ds.manager.query).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock($1)', [739_842_335]);
  });

  it('applies existing domain answers to a future matching machine on scan', async () => {
    const { ds, insert, read } = await fixture();
    await upsertAndApplyManualAnswer(ds, input);
    const future = machine('new', { adDomain: 'corp.mil' });
    insert(MachineEntity, [future]); insert(FindingEntity, [finding(future.id)]);
    await reapplyAllForMachine(ds, future);
    expect(read(FindingEntity).find((f) => f.machineId === 'new')).toMatchObject({
      status: 'not_a_finding', manualAnswerScopeId: 'Domain', findingDetails: input.findingDetails,
    });
  });

  it('preserves child and machine exceptions when a domain assessment is edited', async () => {
    const { ds, insert, data, read } = await fixture();
    insert(ManualAnswerEntity, [answer('Role', 'not_applicable')]);
    const f = data.get(FindingEntity)![0];
    Object.assign(f, { manualAnswerScope: 'machine', status: 'open', sourceType: 'manual' });
    const preview = await previewSharedAssessment(ds, input);
    expect(preview.preserved).toBe(20);
    await upsertAndApplyManualAnswer(ds, input);
    expect(read(FindingEntity)[0].status).toBe('open');
    expect(read(FindingEntity)[1].status).toBe('not_applicable');
  });

  it('does not undermine a machine exception through a second source row for the same control', async () => {
    const { ds, insert, data, read } = await fixture();
    Object.assign(data.get(FindingEntity)![0], {
      manualAnswerScope: 'machine', status: 'open', sourceType: 'manual',
    });
    insert(FindingEntity, [finding('host-0')]);
    const before = read(FindingEntity).filter((f) => f.machineId === 'host-0');
    const preview = await previewSharedAssessment(ds, input);
    expect(preview.targets.filter((t) => t.machineId === 'host-0').every((t) => t.outcome === 'preserved')).toBe(true);
    await upsertAndApplyManualAnswer(ds, input);
    expect(read(FindingEntity).filter((f) => f.machineId === 'host-0')).toEqual(before);
  });

  it('falls back to the ancestor answer when a child answer is removed', async () => {
    const { ds, read } = await fixture();
    await upsertAndApplyManualAnswer(ds, input);
    await upsertAndApplyManualAnswer(ds, { ...input, scopeId: 'Role', status: 'open' });
    await revertManualAnswer(ds, 'pool', 'Role', input.controlId);
    expect(read(FindingEntity)[0]).toMatchObject({ status: 'not_a_finding', manualAnswerScopeId: 'Domain' });
  });

  it('restores original per-host results when membership changes', async () => {
    const { ds, data, read } = await fixture();
    await upsertAndApplyManualAnswer(ds, input);
    data.get(MachineEntity)![0].tags = { adDomain: 'elsewhere.mil' };
    await answerTransaction(ds, (db) => reconcileAllAnswers(db));
    expect(read(FindingEntity)[0]).toMatchObject({
      status: 'open', sourceType: 'scc', findingDetails: 'Original per-host evidence', manualAnswerScope: null,
    });
  });

  it('reports absent results instead of synthesizing passing findings', async () => {
    const { ds, data, read } = await fixture();
    data.get(FindingEntity)!.splice(0, 1);
    const preview = await previewSharedAssessment(ds, input);
    expect(preview.missing).toBe(1);
    await upsertAndApplyManualAnswer(ds, input);
    expect(read(FindingEntity)).toHaveLength(29);
  });

  it('changes preview fingerprints when evidence, membership, or the target answer changes', async () => {
    const { ds, data } = await fixture();
    const first = await previewSharedAssessment(ds, input);
    expect((await previewSharedAssessment(ds, input)).previewHash).toBe(first.previewHash);
    expect((await previewSharedAssessment(ds, { ...input, findingDetails: 'different' })).previewHash).not.toBe(first.previewHash);
    data.get(FindingEntity)![0].comments = 'Another reviewer edited this';
    expect((await previewSharedAssessment(ds, input)).previewHash).not.toBe(first.previewHash);
  });

  it('rolls back the answer and every finding when overlapping branches conflict', async () => {
    const { ds, insert, read } = await fixture();
    insert(AssetPoolEntity, [pool('Other')]);
    insert(AssetPoolMemberEntity, [member('Other', 'host-19')]);
    insert(ManualAnswerEntity, [answer('Other', 'open')]);
    const before = read(FindingEntity);
    await expect(upsertAndApplyManualAnswer(ds, input)).rejects.toThrow('Conflicting shared answers');
    expect(read(FindingEntity)).toEqual(before);
    expect(read(ManualAnswerEntity)).toHaveLength(1);
  });

  it('rejects nonexistent controls and invalid statuses before persisting an answer', async () => {
    const { ds, read } = await fixture();
    await expect(upsertAndApplyManualAnswer(ds, { ...input, controlId: 'unknown' })).rejects.toThrow('Control not found');
    await expect(upsertAndApplyManualAnswer(ds, { ...input, status: 'remediated' })).rejects.toThrow('Invalid assessment status');
    expect(read(ManualAnswerEntity)).toEqual([]);
  });
});
