import { DataSource, InsertQueryBuilder, SelectQueryBuilder } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { StigAssessmentJobEntity } from '../models/StigAssessmentJob';
import { assessRequiredStig, AssessmentBusyError } from '../services/stigAssessmentService';
import { processStigAssessmentJob, reconcileStigAssessmentJobs, runStigReassessments } from '../stigs/stigReassessmentQueue';
import { resolveApplicableStigs } from '../services/stigApplicability';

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
