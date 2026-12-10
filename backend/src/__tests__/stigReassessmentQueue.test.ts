import { DataSource, InsertQueryBuilder, SelectQueryBuilder } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { StigAssessmentJobEntity } from '../models/StigAssessmentJob';
import { ScapContentEntity } from '../models/ScapContent';
import { ProductEntity } from '../models/Product';
import { assessRequiredStig, AssessmentBusyError } from '../services/stigAssessmentService';
import { processStigAssessmentJob, reconcileStigAssessmentJobs, runStigReassessments } from '../stigs/stigReassessmentQueue';
import { resolveApplicableStigs } from '../services/stigApplicability';
import { productSignature } from '../services/productCoverage';
import { PublisherManifestEntity } from '../models/PublisherManifest';
import { publisherFixture } from './fixtures/publisher';

jest.mock('../services/stigAssessmentService', () => ({
  ...jest.requireActual('../services/stigAssessmentService'), assessRequiredStig: jest.fn(),
}));

function fixture() {
  const ds = new DataSource({ type: 'postgres' });
  const machine = Object.assign(new MachineEntity(), {
    id: 'machine', name: 'host', osType: 'Windows', osVersion: 'Windows Server 2022 Datacenter',
    isActive: true, isArcConnected: false, status: 'online',
  });
  const version = Object.assign(new StigVersionEntity(), {
    id: 'version', version: 'V2R8', status: 'active', importedAt: new Date(),
  });
  const benchmark = Object.assign(new StigBenchmarkEntity(), {
    id: 'benchmark', benchmarkId: 'Windows_Server_2022_STIG', title: 'Windows Server 2022 STIG',
    category: 'Operating System', platform: 'Windows', active: true, versions: [version],
  });
  const job = Object.assign(new StigAssessmentJobEntity(), {
    id: 'job', machineId: machine.id, stigVersionId: version.id, status: 'pending', attempts: 0,
    nextAttemptAt: new Date(), errorMessage: null, completedAt: null,
  });
  const machineRepo = ds.getRepository(MachineEntity);
  jest.spyOn(machineRepo, 'findOne').mockResolvedValue(machine);
  jest.spyOn(machineRepo, 'find').mockResolvedValue([machine]);
  jest.spyOn(ds.getRepository(StigBenchmarkEntity), 'find').mockResolvedValue([benchmark]);
  jest.spyOn(ds.getRepository(ScapContentEntity), 'find').mockResolvedValue([]);
  jest.spyOn(ds.getRepository(ProductEntity), 'find').mockResolvedValue([]);
  const jobRepo = ds.getRepository(StigAssessmentJobEntity);
  jest.spyOn(jobRepo, 'save').mockImplementation(async (value) => Object.assign(new StigAssessmentJobEntity(), value));
  jest.spyOn(jobRepo, 'find').mockResolvedValue([job]);
  const insert = new InsertQueryBuilder<StigAssessmentJobEntity>(ds);
  jest.spyOn(insert, 'values').mockReturnThis();
  jest.spyOn(insert, 'orIgnore').mockReturnThis();
  jest.spyOn(insert, 'execute').mockResolvedValue({ identifiers: [], generatedMaps: [], raw: [] });
  const select = new SelectQueryBuilder<StigAssessmentJobEntity>(ds);
  jest.spyOn(select, 'insert').mockReturnValue(insert);
  jest.spyOn(jobRepo, 'createQueryBuilder').mockReturnValue(select);
  const runner = ds.createQueryRunner();
  jest.spyOn(runner, 'connect').mockResolvedValue(undefined);
  jest.spyOn(runner, 'query').mockResolvedValue([{ acquired: true }]);
  jest.spyOn(runner, 'release').mockResolvedValue(undefined);
  jest.spyOn(ds, 'createQueryRunner').mockReturnValue(runner);
  jest.spyOn(ds, 'query').mockResolvedValue([]);
  jest.mocked(assessRequiredStig).mockResolvedValue(undefined);
  return { ds, machine, version, benchmark, job, jobRepo, insert, runner };
}

describe('durable current-release reassessment', () => {
  beforeEach(() => jest.clearAllMocks());

  it('reconciles an explicit browser requirement but blocks execution when publisher trust is revoked', async () => {
    const originalTrust = process.env.STIG_PUBLISHER_TRUST_JSON;
    try {
      const { ds, machine, benchmark, version, job, insert } = fixture();
      machine.resourceId = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/host';
      benchmark.benchmarkId = 'MS_Edge_STIG'; benchmark.title = 'Microsoft Edge STIG'; benchmark.category = 'Browser';
      version.version = 'V2R4'; version.sourceHash = 'a'.repeat(64);
      const proof = publisherFixture({
        sourceUrl: 'https://dl.dod.cyber.mil/synthetic-edge.zip', sha256: version.sourceHash,
        benchmarkId: benchmark.benchmarkId, version: version.version, kind: 'stig-archive',
      });
      version.publisherProvenance = proof;
      const p = Object.assign(new ProductEntity(), {
        id: 'browser', machineId: machine.id, resourceId: machine.resourceId, name: 'Microsoft Edge',
        kind: 'software', source: 'change-tracking:synthetic', instanceKey: 'browser',
        version: '131.0', publisher: 'Microsoft', state: 'observed', observedAt: new Date(),
      });
      p.binding = {
        benchmarkId: benchmark.id, stigVersionId: version.id, scope: 'host',
        inventorySignature: productSignature(p), powerStigModuleVersion: '4.30.0', scapConfigurationHash: null,
        reviewedBy: 'reviewer', reviewedAt: new Date().toISOString(), notes: 'Explicit host-wide browser review',
      };
      jest.mocked(ds.getRepository(ProductEntity).find).mockResolvedValue([p]);
      jest.spyOn(ds.getRepository(PublisherManifestEntity), 'findOne').mockResolvedValue(
        Object.assign(new PublisherManifestEntity(), { id: proof.manifestSha256, envelope: proof.envelope }),
      );
      await reconcileStigAssessmentJobs(ds);
      expect(insert.values).toHaveBeenCalledWith([{ machineId: machine.id, stigVersionId: version.id }]);
      await processStigAssessmentJob(ds, job);
      expect(job.status).toBe('completed');
      expect(assessRequiredStig).toHaveBeenCalledWith(ds, machine, { benchmark, version });
      jest.mocked(assessRequiredStig).mockClear();
      process.env.STIG_PUBLISHER_TRUST_JSON = JSON.stringify({ publishers: [] });
      await processStigAssessmentJob(ds, job);
      expect(job.status).toBe('blocked');
      expect(job.errorMessage).toMatch(/publisher/i);
      expect(assessRequiredStig).not.toHaveBeenCalled();
    } finally {
      if (originalTrust === undefined) delete process.env.STIG_PUBLISHER_TRUST_JSON;
      else process.env.STIG_PUBLISHER_TRUST_JSON = originalTrust;
    }
  });

  it('reconciles required versions idempotently without resetting completed jobs', async () => {
    const { ds, machine, version, insert } = fixture();
    await reconcileStigAssessmentJobs(ds);
    expect(insert.values).toHaveBeenCalledWith([{ machineId: machine.id, stigVersionId: version.id }]);
    expect(insert.orIgnore).toHaveBeenCalled();
    expect(ds.getRepository(MachineEntity).find).toHaveBeenCalledWith({ where: { isActive: true } });
    expect(ds.query).toHaveBeenCalledWith(expect.stringContaining('NOT EXISTS'), [
      'superseded', expect.any(String), ['pending', 'blocked', 'failed', 'running'],
      JSON.stringify([{ machineId: machine.id, stigVersionId: version.id }]),
    ]);
  });

  it('records a successful exact-release assessment', async () => {
    const { ds, machine, version, benchmark, job } = fixture();
    await processStigAssessmentJob(ds, job);
    expect(assessRequiredStig).toHaveBeenCalledWith(ds, machine, { benchmark, version });
    expect(job.status).toBe('completed');
    expect(job.completedAt).toBeInstanceOf(Date);
    expect(job.attempts).toBe(1);
  });

  it('blocks an unsupported newer release instead of auditing the old supported baseline', async () => {
    const { ds, version, job } = fixture();
    version.version = 'V2R9';
    const now = new Date();
    await processStigAssessmentJob(ds, job, now);
    expect(assessRequiredStig).not.toHaveBeenCalled();
    expect(job.status).toBe('blocked');
    expect(job.errorMessage).toContain('V2R9');
    expect(job.nextAttemptAt.getTime()).toBe(now.getTime() + 3_600_000);
  });

  it('also keeps comprehensive assessment selection on the current release, not an older executable one', async () => {
    const { ds, machine, benchmark, version } = fixture();
    version.version = 'V2R9';
    benchmark.versions.push(Object.assign(new StigVersionEntity(), {
      id: 'old', version: 'V2R8', status: 'superseded', importedAt: new Date(),
    }));
    const selections = await resolveApplicableStigs(ds, machine);
    expect(selections).toHaveLength(1);
    expect(selections[0].version.version).toBe('V2R9');
  });

  it('retains offline work for a later connectivity check', async () => {
    const { ds, machine, job } = fixture();
    machine.status = 'offline';
    await processStigAssessmentJob(ds, job);
    expect(job.status).toBe('blocked');
    expect(job.errorMessage).toContain('offline');
    expect(assessRequiredStig).not.toHaveBeenCalled();
  });

  it('does not attempt Linux manual content as executable SCAP', async () => {
    const { ds, machine, benchmark, job } = fixture();
    machine.osType = 'Linux';
    machine.osVersion = 'Ubuntu 22.04 LTS';
    machine.isArcConnected = true;
    benchmark.benchmarkId = 'Ubuntu_22_STIG';
    benchmark.title = 'Ubuntu 22 STIG';
    benchmark.platform = 'Linux';
    await processStigAssessmentJob(ds, job);
    expect(job.status).toBe('blocked');
    expect(job.errorMessage).toContain('manual STIG packages');
    expect(assessRequiredStig).not.toHaveBeenCalled();
  });

  it.each([true, false])('runs approved Linux release work on a valid Azure target (Arc=%s)', async (arc) => {
    const { ds, machine, benchmark, version, job } = fixture();
    Object.assign(machine, {
      osType: 'Linux', osVersion: 'Ubuntu 22.04 LTS', isArcConnected: arc,
      subscriptionId: 'sub', resourceGroupName: 'rg', location: 'eastus',
      resourceId: `/subscriptions/sub/resourceGroups/rg/providers/${arc ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines'}/host`,
    });
    Object.assign(benchmark, { benchmarkId: 'Ubuntu_22_STIG', title: 'Ubuntu 22 STIG', platform: 'Linux' });
    jest.mocked(ds.getRepository(ScapContentEntity).find).mockResolvedValue([
      Object.assign(new ScapContentEntity(), {
        id: 'approved', stigVersionId: version.id, kind: 'official-disa',
        sha256: 'a'.repeat(64), sourceUrl: 'https://dl.dod.cyber.mil/synthetic.xml',
        publisherProvenance: {
          state: 'verified', kind: 'scap-content', artifactSha256: 'a'.repeat(64),
          sourceUrl: 'https://dl.dod.cyber.mil/synthetic.xml',
        },
      }),
    ]);
    await processStigAssessmentJob(ds, job);
    expect(job.status).toBe('completed');
    expect(assessRequiredStig).toHaveBeenCalledWith(ds, machine, { benchmark, version });
    expect(ds.getRepository(ScapContentEntity).find).toHaveBeenCalledWith(expect.objectContaining({
      where: { stigVersionId: version.id, status: 'approved' },
    }));
  });

  it.each(['inactive', 'superseded'])('does not execute %s work', async (reason) => {
    const { ds, machine, version, job } = fixture();
    if (reason === 'inactive') machine.isActive = false;
    else version.status = 'superseded';
    await processStigAssessmentJob(ds, job);
    expect(job.status).toBe('superseded');
    expect(assessRequiredStig).not.toHaveBeenCalled();
  });

  it('records scanner failure and keeps the work retryable', async () => {
    const { ds, job } = fixture();
    jest.mocked(assessRequiredStig).mockRejectedValue(new Error('Azure Run Command permission denied'));
    await processStigAssessmentJob(ds, job);
    expect(job.status).toBe('failed');
    expect(job.errorMessage).toContain('permission denied');
    expect(job.completedAt).toBeNull();
  });

  it('records inventory lookup failures without aborting processing of the next independent job', async () => {
    const { ds, job } = fixture();
    jest.mocked(ds.getRepository(ProductEntity).find).mockRejectedValueOnce(new Error('Product inventory read failed'));
    await processStigAssessmentJob(ds, job);
    expect(job).toMatchObject({ status: 'failed', attempts: 0, errorMessage: 'Product inventory read failed' });
    expect(assessRequiredStig).not.toHaveBeenCalled();
    const next = Object.assign(new StigAssessmentJobEntity(), job, { id: 'next', status: 'pending' });
    await processStigAssessmentJob(ds, next);
    expect(next.status).toBe('completed');
  });

  it('postpones a busy scanner rather than reporting a successful assessment', async () => {
    const { ds, job } = fixture();
    jest.mocked(assessRequiredStig).mockRejectedValue(new AssessmentBusyError());
    await processStigAssessmentJob(ds, job);
    expect(job.status).toBe('pending');
    expect(job.errorMessage).toContain('Another remote');
    expect(job.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('prevents duplicate workers and releases their connection', async () => {
    const { ds, runner, insert } = fixture();
    jest.mocked(runner.query).mockResolvedValue([{ acquired: false }]);
    await runStigReassessments(ds);
    expect(insert.execute).not.toHaveBeenCalled();
    expect(assessRequiredStig).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalled();
  });

  it('can recover expired running work while limiting each worker pass', async () => {
    const { ds, job, jobRepo } = fixture();
    job.status = 'running';
    job.nextAttemptAt = new Date(Date.now() - 1);
    await runStigReassessments(ds);
    expect(jobRepo.find).toHaveBeenCalledWith(expect.objectContaining({
      take: 5,
      where: expect.objectContaining({ status: expect.objectContaining({ value: expect.arrayContaining(['running']) }) }),
    }));
    expect(job.status).toBe('completed');
  });
});
