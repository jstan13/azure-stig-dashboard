import express from 'express';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';
import axios from 'axios';

jest.mock('../database/dataSource', () => ({
  AppDataSource: { getRepository: jest.fn(), transaction: jest.fn() },
}));

import { AppDataSource } from '../database/dataSource';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { errorHandler } from '../middleware/errorHandler';
import stigsRouter from '../routes/stigs';
import { ScapContentEntity } from '../models/ScapContent';
import { AuditLogEntity } from '../models/AuditLog';
import { contentInput, contentPack, controls, version as scapVersion } from './fixtures/scap';
import { publisherFixture } from './fixtures/publisher';

jest.mock('axios');
jest.mock('../stigs/publisherProvenance', () => ({
  ...jest.requireActual('../stigs/publisherProvenance'), persistPublisherManifest: jest.fn().mockResolvedValue(undefined),
}));

/**
 * Production mounts `authenticate` on /api before the routers, so these bare
 * apps must supply a principal or the routes' permission guards reject them.
 */
function buildApp(appRoles = ['admin']) {
  const app = express();
  app.use((req, _res, next) => {
    req.principal = {
      subject: 'test-oid', objectId: 'test-oid', appRoles, groups: [],
      upn: 'test-oid', name: 'Synthetic Reviewer', groupsOverage: false, rawPayload: {},
    };
    next();
  });
  app.use('/api/stigs', stigsRouter);
  app.use(errorHandler);
  return app;
}

describe('Linux content approval lifecycle API', () => {
    const versionId = 'cfe28eb3-3fb9-4583-9bc5-5a9a0f8acbed';
    const contentId = 'ea47736d-2f19-467c-8e8d-81dfabf6fb78';
    const base = `/api/stigs/RHEL_9_STIG/scap-content/${versionId}`;
    function fixture() {
      process.env.MOCK_MODE = 'false';
      const ds = new DataSource({ type: 'postgres' });
      const db = ds.manager;
      const version = Object.assign(new StigVersionEntity(), scapVersion, {
        id: versionId, benchmark: Object.assign(new StigBenchmarkEntity(), {
          benchmarkId: 'RHEL_9_STIG', title: 'Red Hat Enterprise Linux 9 STIG', platform: 'Linux', category: 'Operating System',
        }),
      });
      jest.spyOn(db, 'query').mockResolvedValue([]);
      jest.spyOn(db.getRepository(StigVersionEntity), 'findOne').mockResolvedValue(version);
      jest.spyOn(db.getRepository(ControlEntity), 'find').mockResolvedValue(
        controls.map((c) => Object.assign(new ControlEntity(), c, { stigVersionId: versionId })),
      );
      const packs = db.getRepository(ScapContentEntity);
      jest.spyOn(packs, 'create').mockImplementation((value) => Object.assign(new ScapContentEntity(), value));
      jest.spyOn(packs, 'save').mockImplementation(async (value) => Object.assign(new ScapContentEntity(), { id: contentId }, value));
      jest.spyOn(packs, 'findOne').mockResolvedValue(contentPack({ id: contentId, stigVersionId: versionId }));
      const pack = contentPack();
      const proof = publisherFixture({
        sourceUrl: pack.sourceUrl, sha256: pack.sha256, benchmarkId: 'RHEL_9_STIG', version: 'V1R2', kind: 'scap-content',
      });
      process.env.STIG_PUBLISHER_MANIFEST_URL = 'https://dl.dod.cyber.mil/synthetic-test-manifest.jws';
      jest.mocked(axios.get).mockResolvedValue({ data: proof.envelope });
      const audit = db.getRepository(AuditLogEntity);
      jest.spyOn(audit, 'create').mockImplementation((value) => Object.assign(new AuditLogEntity(), value));
      jest.spyOn(audit, 'save').mockImplementation(async (value) => Object.assign(new AuditLogEntity(), value));
      jest.mocked(AppDataSource.transaction).mockImplementation(
        async (action: string | ((manager: EntityManager) => Promise<unknown>), callback?: (manager: EntityManager) => Promise<unknown>) => {
          if (typeof action === 'function') return action(db);
          if (!callback) throw new Error('Transaction callback missing');
          return callback(db);
        },
      );
      return { db, packs, audit };
    }
    it('previews without writes and requires explicit unchanged-hash approval; audits approval atomically', async () => {
      const { db, packs, audit } = fixture();
      const app = buildApp();
      const input = contentInput();
      const preview = await request(app).post(`${base}/preview`).send(input);
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ coveredRules: 1, totalRules: 2 });
      expect(packs.save).not.toHaveBeenCalled();
      const missingConsent = await request(app).post(`${base}/approve`).send({ ...input, previewHash: preview.body.configurationHash });
      expect(missingConsent.status).toBe(409);
      const altered = await request(app).post(`${base}/approve`).send({
        ...input, reviewNotes: 'Changed review after the original preview.', previewHash: preview.body.configurationHash, approvalConfirmed: true,
      });
      expect(altered.status).toBe(409);
      expect(packs.save).not.toHaveBeenCalled();
      const approved = await request(app).post(`${base}/approve`).send({
        ...input, previewHash: preview.body.configurationHash, approvalConfirmed: true,
      });
      expect(approved.status).toBe(201);
      expect(approved.body.xml).toBeUndefined();
      expect(approved.body).toMatchObject({ status: 'approved', approvedBy: 'test-oid', sha256: preview.body.sha256 });
      expect(audit.save).toHaveBeenCalledWith(expect.objectContaining({
        action: 'scap.content_approved', actor: 'test-oid', after: expect.not.objectContaining({ xml: expect.anything() }),
      }));
      expect(db.query).toHaveBeenCalledWith(expect.stringContaining('"status" = \'pending\''), [versionId]);
    });
    it('rejects invalid mapping input and cross-benchmark registration without writes', async () => {
      const { packs } = fixture();
      const invalid = await request(buildApp()).post(`${base}/preview`).send({
        ...contentInput({ kind: 'alternative', mappings: [{ ...contentPack().mappings[0], controlId: 'other-release' }] }),
      });
      expect(invalid.status).toBe(400);
      expect(packs.save).not.toHaveBeenCalled();
      const wrongBenchmark = await request(buildApp()).post(base.replace('RHEL_9_STIG', 'Ubuntu_22_STIG') + '/preview').send(contentInput());
      expect(wrongBenchmark.status).toBe(404);
    });
    it('requires a reason and records revocation without deleting content/history', async () => {
      const { packs, audit } = fixture();
      expect((await request(buildApp()).post(`${base}/${contentId}/revoke`).send({ reason: 'short' })).status).toBe(400);
      const response = await request(buildApp()).post(`${base}/${contentId}/revoke`).send({ reason: 'Release mapping review withdrawn' });
      expect(response.status).toBe(200);
      expect(packs.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'revoked', revokedAt: expect.any(Date) }));
      expect(audit.save).toHaveBeenCalledWith(expect.objectContaining({ action: 'scap.content_revoked' }));
    });
    it('never pretends content can be approved in mock mode', async () => {
      fixture(); process.env.MOCK_MODE = 'true';
      expect((await request(buildApp()).post(`${base}/preview`).send(contentInput())).status).toBe(409);
    });
    it('requires import permission before parsing reviewer uploads or revoking approval', async () => {
      const { packs } = fixture();
      expect((await request(buildApp(['auditor'])).post(`${base}/preview`).send(contentInput())).status).toBe(403);
      expect((await request(buildApp(['auditor'])).post(`${base}/${contentId}/revoke`).send({ reason: 'Unprivileged revoke attempt' })).status).toBe(403);
      expect(packs.save).not.toHaveBeenCalled();
    });
});

describe('STIG detail routes', () => {
  const getRepository = AppDataSource.getRepository as jest.Mock;
  const benchmark = {
    id: '727d0908-72ae-469a-bc3f-8cd1aa93e324',
    benchmarkId: 'Active_Directory_Forest',
    title: 'Active Directory Forest',
    category: 'Application',
    platform: 'Windows',
  };

  beforeEach(() => {
    process.env.MOCK_MODE = 'false';
    getRepository.mockReset();
  });

  afterAll(() => {
    process.env.MOCK_MODE = 'true';
  });

  it('does not advertise scanner support just because a benchmark is an OS STIG', async () => {
    process.env.MOCK_MODE = 'true';
    const app = buildApp();

    const osResponse = await request(app).get('/api/stigs/Windows_Server_2022_STIG');
    const browserResponse = await request(app).get('/api/stigs/MS_Edge_STIG');

    expect(osResponse.body.automaticAssessmentSupported).toBe(false);
    expect(osResponse.body.assessmentUnsupportedReason).toContain('V2R2');
    expect(browserResponse.body.automaticAssessmentSupported).toBe(false);
  });

  it('reports explicit mock lifecycle health without pretending to have checked DISA', async () => {
    process.env.MOCK_MODE = 'true';
    const response = await request(buildApp()).get('/api/stigs/update-health');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lastCheck: null, releases: {}, assessments: {}, mock: true });
    expect(typeof response.body.autoImport).toBe('boolean');
  });

  it('validates job status filters before returning a successful response', async () => {
    process.env.MOCK_MODE = 'true';
    expect((await request(buildApp()).get('/api/stigs/assessment-jobs?status=invalid')).status).toBe(400);
    const response = await request(buildApp()).get('/api/stigs/assessment-jobs?status=blocked&page=2');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ data: [], total: 0, page: 2 });
  });

  it('returns durable release/assessment counts and a sanitized latest check', async () => {
    const counts = (rows: Array<{ status: string; count: string }>) => {
      const builder = {
        select: jest.fn().mockReturnThis(), addSelect: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(), getRawMany: jest.fn().mockResolvedValue(rows),
      };
      return { createQueryBuilder: jest.fn().mockReturnValue(builder) };
    };
    getRepository.mockImplementation((entity) => {
      if (entity.name === 'AuditLogEntity') return {
        findOne: jest.fn().mockResolvedValue({ result: 'Error', timestamp: new Date(), details: { errors: ['Catalog unavailable'] }, actor: 'private actor' }),
      };
      if (entity.name === 'StigReleaseCandidateEntity') return counts([{ status: 'failed', count: '1' }]);
      if (entity.name === 'StigAssessmentJobEntity') return counts([{ status: 'blocked', count: '3' }]);
      throw new Error('Unexpected repository');
    });
    const response = await request(buildApp()).get('/api/stigs/update-health');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      releases: { failed: 1 }, assessments: { blocked: 3 }, lastCheck: { result: 'Error', details: { errors: ['Catalog unavailable'] } },
    });
    expect(response.body.lastCheck.actor).toBeUndefined();
  });

  it('returns a paginated filtered queue with machine and required-release context', async () => {
    const repo = {
      findAndCount: jest.fn().mockResolvedValue([[
        {
          id: 'job', machineId: 'machine', machine: { name: 'host' },
          version: { version: 'V2R9', benchmark: { benchmarkId: 'Windows_Server_2022_STIG', title: 'Windows Server 2022 STIG' } },
          status: 'blocked', attempts: 0, errorMessage: 'Scanner incompatible', nextAttemptAt: new Date(),
        },
      ], 51]),
    };
    getRepository.mockReturnValue(repo);
    const response = await request(buildApp()).get('/api/stigs/assessment-jobs?status=blocked&page=2&pageSize=25');
    expect(response.status).toBe(200);
    expect(repo.findAndCount).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'blocked' }, skip: 25, take: 25 }));
    expect(response.body).toMatchObject({
      total: 51, page: 2, data: [{ machineName: 'host', machineId: 'machine', version: 'V2R9', status: 'blocked' }],
    });
  });

  it('queries version history using the benchmark UUID', async () => {
    const benchmarkRepo = { findOne: jest.fn().mockResolvedValue(benchmark) };
    const versionRepo = { find: jest.fn().mockResolvedValue([]) };
    getRepository.mockImplementation((entity) => {
      if (entity === StigBenchmarkEntity) return benchmarkRepo;
      if (entity === StigVersionEntity) return versionRepo;
      throw new Error('Unexpected repository');
    });

    const app = buildApp();

    const response = await request(app).get('/api/stigs/Active_Directory_Forest');

    expect(response.status).toBe(200);
    expect(versionRepo.find).toHaveBeenCalledWith(expect.objectContaining({
      where: { benchmarkId: benchmark.id },
    }));
    expect(response.body.automaticAssessmentSupported).toBe(false);
  });

  it('resolves controls using the benchmark UUID', async () => {
    const benchmarkRepo = { findOne: jest.fn().mockResolvedValue(benchmark) };
    const versionRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'stig-version-uuid' }),
    };
    const queryBuilder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    const controlRepo = { createQueryBuilder: jest.fn().mockReturnValue(queryBuilder) };
    getRepository.mockImplementation((entity) => {
      if (entity === StigBenchmarkEntity) return benchmarkRepo;
      if (entity === StigVersionEntity) return versionRepo;
      if (entity === ControlEntity) return controlRepo;
      throw new Error('Unexpected repository');
    });

    const app = buildApp();

    const response = await request(app)
      .get('/api/stigs/Active_Directory_Forest/controls?page=1&pageSize=100');

    expect(response.status).toBe(200);
    expect(versionRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { benchmarkId: benchmark.id, status: 'active' },
    }));
  });
});