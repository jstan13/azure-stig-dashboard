import express from 'express';
import request from 'supertest';

jest.mock('../database/dataSource', () => ({
  AppDataSource: { getRepository: jest.fn() },
}));

import { AppDataSource } from '../database/dataSource';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { errorHandler } from '../middleware/errorHandler';
import stigsRouter from '../routes/stigs';

/**
 * Production mounts `authenticate` on /api before the routers, so these bare
 * apps must supply a principal or the routes' permission guards reject them.
 */
function buildApp() {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).principal = { objectId: 'test-oid', appRoles: ['admin'], groups: [] };
    next();
  });
  app.use('/api/stigs', stigsRouter);
  app.use(errorHandler);
  return app;
}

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