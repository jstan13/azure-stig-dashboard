import { DataSource } from 'typeorm';
import { AuditLogEntity } from '../models/AuditLog';
import { getStigUpdateConfiguration, runStigUpdateCycle } from '../stigs/stigUpdateScheduler';
import { applyReadyReleases, stageAvailableReleases } from '../stigs/stigReleaseService';

jest.mock('../stigs/stigReleaseService', () => ({
  applyReadyReleases: jest.fn(), stageAvailableReleases: jest.fn(),
}));
jest.mock('../stigs/stigReassessmentQueue', () => ({ startStigReassessmentScheduler: jest.fn() }));

function fixture() {
  const ds = new DataSource({ type: 'postgres' });
  const repo = ds.getRepository(AuditLogEntity);
  jest.spyOn(repo, 'findOne').mockResolvedValue(null);
  jest.spyOn(repo, 'create').mockImplementation((value) => Object.assign(new AuditLogEntity(), value));
  jest.spyOn(repo, 'save').mockImplementation(async (value) => Object.assign(new AuditLogEntity(), value));
  const runner = ds.createQueryRunner();
  jest.spyOn(runner, 'connect').mockResolvedValue(undefined);
  jest.spyOn(runner, 'query').mockResolvedValue([{ acquired: true }]);
  jest.spyOn(runner, 'release').mockResolvedValue(undefined);
  jest.spyOn(ds, 'createQueryRunner').mockReturnValue(runner);
  jest.mocked(stageAvailableReleases).mockResolvedValue([]);
  jest.mocked(applyReadyReleases).mockResolvedValue([]);
  return { ds, repo, runner };
}

describe('automatic STIG update cycle', () => {
  const keys = ['STIG_CHECK_CRON', 'STIG_IMPORT_CRON', 'STIG_AUTO_IMPORT', 'STIG_REASSESS_ENABLED'];
  const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  beforeEach(() => {
    jest.clearAllMocks();
    keys.forEach((key) => delete process.env[key]);
  });
  afterAll(() => keys.forEach((key) => {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }));

  it('defaults to hourly discovery/activation and automatic baseline reassessment', () => {
    expect(getStigUpdateConfiguration()).toEqual({
      checkCron: '0 * * * *', importCron: '0 * * * *', autoImport: true, reassessmentEnabled: true,
    });
  });

  it('honors explicit opt-outs and the legacy separate import schedule', () => {
    process.env.STIG_AUTO_IMPORT = 'false';
    process.env.STIG_REASSESS_ENABLED = 'FALSE';
    process.env.STIG_IMPORT_CRON = '0 3 1 1,4,7,10 *';
    expect(getStigUpdateConfiguration()).toMatchObject({
      autoImport: false, reassessmentEnabled: false, importCron: '0 3 1 1,4,7,10 *',
    });
  });

  it('does not enable automation for an invalid flag', () => {
    process.env.STIG_AUTO_IMPORT = 'invalid';
    expect(() => getStigUpdateConfiguration()).toThrow('must be true or false');
  });

  it('stages and activates in the same default cycle with a durable success audit', async () => {
    const { ds, repo } = fixture();
    await runStigUpdateCycle(ds);
    expect(stageAvailableReleases).toHaveBeenCalledWith(ds);
    expect(applyReadyReleases).toHaveBeenCalledWith(ds);
    expect(repo.save).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'Success', details: expect.objectContaining({ checked: 0, applied: 0 }),
    }));
  });

  it('does not activate during approval-only checks', async () => {
    const { ds } = fixture();
    await runStigUpdateCycle(ds, false);
    expect(applyReadyReleases).not.toHaveBeenCalled();
  });

  it('records partial failure rather than an unconditional successful check', async () => {
    const { ds, repo } = fixture();
    jest.mocked(stageAvailableReleases).mockResolvedValue([{
      benchmarkId: 'Example', title: 'Example', installedVersion: 'V1R1',
      availableVersion: 'V1R2', updateAvailable: true, error: 'Version mismatch',
    }]);
    await runStigUpdateCycle(ds);
    expect(repo.save).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'Error', details: expect.objectContaining({ errors: ['Example: Version mismatch'] }),
    }));
    expect(applyReadyReleases).toHaveBeenCalled();
  });

  it('persists a catalog outage and releases its leader lock', async () => {
    const { ds, repo, runner } = fixture();
    jest.mocked(stageAvailableReleases).mockRejectedValue(new Error('Catalog unavailable'));
    await expect(runStigUpdateCycle(ds)).rejects.toThrow('Catalog unavailable');
    expect(repo.save).toHaveBeenLastCalledWith(expect.objectContaining({
      result: 'Error', details: expect.objectContaining({ error: 'Catalog unavailable' }),
    }));
    expect(runner.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock($1)', [739_842_332]);
    expect(runner.release).toHaveBeenCalled();
  });

  it('repairs an interrupted check after acquiring the released leader lock', async () => {
    const { ds, repo } = fixture();
    const previous = Object.assign(new AuditLogEntity(), { result: 'Running', details: {} });
    jest.mocked(repo.findOne).mockResolvedValue(previous);
    await runStigUpdateCycle(ds);
    expect(previous.result).toBe('Error');
    expect(previous.details.error).toContain('interrupted');
  });

  it('does not discover or import from a competing instance', async () => {
    const { ds, runner } = fixture();
    jest.mocked(runner.query).mockResolvedValue([{ acquired: false }]);
    expect(await runStigUpdateCycle(ds)).toBeNull();
    expect(stageAvailableReleases).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalled();
  });
});
