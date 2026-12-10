import { DataSource } from 'typeorm';
import { ControlEntity } from '../models/Control';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { StigReleaseCandidateEntity } from '../models/StigReleaseCandidate';
import { applyReadyReleases, applyReleaseCandidate, compareControls, findCatalogEntry, stageAvailableReleases } from '../stigs/stigReleaseService';
import { ParsedControl } from '../stigs/xccdfParser';
import { CatalogEntry, fetchStigCatalog } from '../stigs/stigCatalog';
import { downloadStigZip } from '../stigs/xccdfDownloader';
import { importCatalogEntry } from '../stigs/stigImporter';
import { PublisherManifestEntity } from '../models/PublisherManifest';
import { publisherFixture } from './fixtures/publisher';

jest.mock('../stigs/publisherProvenance', () => ({
  ...jest.requireActual('../stigs/publisherProvenance'), persistPublisherManifest: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../stigs/stigCatalog', () => ({
  ...jest.requireActual('../stigs/stigCatalog'), fetchStigCatalog: jest.fn(),
}));
jest.mock('../stigs/xccdfDownloader', () => ({ downloadStigZip: jest.fn() }));
jest.mock('../stigs/stigImporter', () => ({ importCatalogEntry: jest.fn() }));

function installed(overrides: Partial<ControlEntity> = {}): ControlEntity {
  return Object.assign(new ControlEntity(), {
    id: 'Example|V1R1|V-1',
    vulnId: 'V-1',
    ruleId: 'SV-1r1_rule',
    stigId: 'EX-01',
    title: 'Example rule',
    severity: 'medium',
    description: 'Discussion',
    checkContent: 'Check it',
    fixText: 'Fix it',
    ccis: ['CCI-000001'],
  }, overrides);
}

function available(overrides: Partial<ParsedControl> = {}): ParsedControl {
  return {
    id: 'Example|V-1',
    vulnId: 'V-1',
    ruleId: 'SV-1r1_rule',
    stigId: 'EX-01',
    groupId: 'SRG-1',
    title: 'Example rule',
    severity: 'medium',
    description: 'Discussion',
    checkContent: 'Check it',
    fixText: 'Fix it',
    checkType: 'Manual',
    checkParameters: {},
    ccis: ['CCI-000001'],
    stigName: 'Example',
    ...overrides,
  };
}

describe('STIG release comparison', () => {
  it('reports added, removed, changed, and severity-changed rules', () => {
    const diff = compareControls(
      [
        installed(),
        installed({ id: 'Example|V1R1|V-2', vulnId: 'V-2' }),
        installed({ id: 'Example|V1R1|V-3', vulnId: 'V-3', severity: 'low' }),
      ],
      [
        available({ title: 'Revised example rule' }),
        available({ id: 'Example|V-3', vulnId: 'V-3', severity: 'high' }),
        available({ id: 'Example|V-4', vulnId: 'V-4' }),
      ],
    );

    expect(diff).toEqual({
      added: ['V-4'],
      removed: ['V-2'],
      changed: ['V-1', 'V-3'],
      severityChanged: ['V-3'],
    });
  });

  function lifecycleFixture() {
    const ds = new DataSource({ type: 'postgres' });
    const benchmark = Object.assign(new StigBenchmarkEntity(), {
      id: 'benchmark', benchmarkId: 'Example_STIG', title: 'Example STIG',
      active: true, latestInstalledVersion: 'V2R8', latestAvailableVersion: 'V2R9',
    });
    const entry: CatalogEntry = {
      title: 'Example STIG - Ver 2, Rel 9', version: 'V2R9', releaseDate: '2026-01-01',
      downloadUrl: 'https://dl.dod.cyber.mil/Example_V2R9.zip', filename: 'Example_V2R9.zip', type: 'STIG',
    };
    const candidate = Object.assign(new StigReleaseCandidateEntity(), {
      id: 'candidate', benchmarkId: benchmark.id, title: benchmark.title, version: 'V2R9',
      status: 'ready', sourceHash: 'a'.repeat(64), downloadUrl: entry.downloadUrl, filename: entry.filename,
      releaseDate: null, errorMessage: null,
    });
    const proof = publisherFixture({
      sourceUrl: entry.downloadUrl, sha256: candidate.sourceHash, benchmarkId: benchmark.benchmarkId,
      version: candidate.version, kind: 'stig-archive',
    });
    candidate.publisherProvenance = proof;
    jest.spyOn(ds.getRepository(PublisherManifestEntity), 'findOne')
      .mockResolvedValue(Object.assign(new PublisherManifestEntity(), { id: proof.manifestSha256, envelope: proof.envelope }));
    const benchmarkRepo = ds.getRepository(StigBenchmarkEntity);
    jest.spyOn(benchmarkRepo, 'find').mockResolvedValue([benchmark]);
    jest.spyOn(benchmarkRepo, 'findOne').mockResolvedValue(benchmark);
    jest.spyOn(benchmarkRepo, 'save').mockImplementation(async (value) => Object.assign(new StigBenchmarkEntity(), value));
    const candidateRepo = ds.getRepository(StigReleaseCandidateEntity);
    jest.spyOn(candidateRepo, 'find').mockResolvedValue([candidate]);
    jest.spyOn(candidateRepo, 'findOne').mockResolvedValue(null);
    jest.spyOn(candidateRepo, 'create').mockImplementation((value) => Object.assign(new StigReleaseCandidateEntity(), { id: 'candidate' }, value));
    const saved: StigReleaseCandidateEntity[] = [];
    jest.spyOn(candidateRepo, 'save').mockImplementation(async (value) => {
      const entity = Object.assign(new StigReleaseCandidateEntity(), value);
      saved.push(entity);
      return entity;
    });
    jest.spyOn(candidateRepo, 'update').mockResolvedValue({ affected: 0, raw: [], generatedMaps: [] });
    jest.spyOn(ds.getRepository(StigVersionEntity), 'findOne').mockResolvedValue(null);
    jest.spyOn(ds.getRepository(ControlEntity), 'find').mockResolvedValue([]);
    const runner = ds.createQueryRunner();
    jest.spyOn(runner, 'connect').mockResolvedValue(undefined);
    jest.spyOn(runner, 'query').mockResolvedValue([{ acquired: true }]);
    jest.spyOn(runner, 'release').mockResolvedValue(undefined);
    jest.spyOn(ds, 'createQueryRunner').mockReturnValue(runner);
    const xml = `<Benchmark id="Example_STIG"><title>Example STIG</title><version>V2R9</version>
        <Group id="V-1"><Rule id="SV-1r1_rule" severity="medium"><title>Rule</title></Rule></Group></Benchmark>`;
    jest.mocked(fetchStigCatalog).mockResolvedValue({ entries: [entry], fetchedAt: new Date() });
    jest.mocked(downloadStigZip).mockResolvedValue({
      xccdfXml: xml, sha256: 'a'.repeat(64), filename: entry.filename, fromCache: false,
      publisherProvenance: proof,
    });
    jest.mocked(importCatalogEntry).mockResolvedValue({
      benchmarkId: benchmark.benchmarkId, title: benchmark.title, version: candidate.version,
      controlsImported: 1, controlsUpdated: 0, skipped: false,
    });
    return { ds, benchmark, entry, candidate, candidateRepo, saved, runner, xml };
  }

  describe('STIG release staging and activation', () => {
    beforeEach(() => jest.clearAllMocks());

    it('does not substring-match a different product or pick an ambiguous exact match', () => {
      const { benchmark, entry } = lifecycleFixture();
      expect(findCatalogEntry(benchmark, [{ ...entry, title: 'Example STIG Application' }])).toBeUndefined();
      expect(() => findCatalogEntry(benchmark, [entry, { ...entry }])).toThrow('Ambiguous');
    });

    it('stages only a strictly validated newer release', async () => {
      const { ds, saved } = lifecycleFixture();
      const results = await stageAvailableReleases(ds);
      expect(results[0]).toMatchObject({ updateAvailable: true, candidateId: 'candidate' });
      expect(saved.at(-1)).toMatchObject({ status: 'ready', sourceHash: 'a'.repeat(64), addedRules: 1 });
    });

    it('stages the recognized Windows identity transition with the new exact identity pinned', async () => {
      const { ds, benchmark, entry, xml, saved } = lifecycleFixture();
      benchmark.benchmarkId = 'MS_Windows_Server_2022_MS_STIG';
      benchmark.title = 'Microsoft Windows Server 2022 Security Technical Implementation Guide';
      jest.mocked(fetchStigCatalog).mockResolvedValue({
        entries: [{ ...entry, title: 'Microsoft Windows Server 2022 STIG - Ver 2, Rel 9' }], fetchedAt: new Date(),
      });
      jest.mocked(downloadStigZip).mockResolvedValue({
        xccdfXml: xml.replace('Example_STIG', 'MS_Windows_Server_2022_STIG').replace('Example STIG', benchmark.title),
        sha256: 'a'.repeat(64), filename: entry.filename, fromCache: false,
        publisherProvenance: publisherFixture({
          sourceUrl: entry.downloadUrl, sha256: 'a'.repeat(64), benchmarkId: 'MS_Windows_Server_2022_STIG', version: 'V2R9', kind: 'stig-archive',
        }),
      });
      const results = await stageAvailableReleases(ds);
      expect(results[0].error).toBeUndefined();
      expect(saved.at(-1)).toMatchObject({ status: 'ready', validatedBenchmarkId: 'MS_Windows_Server_2022_STIG' });
    });

    it('never downloads or advertises a catalog downgrade', async () => {
      const { ds, benchmark, entry } = lifecycleFixture();
      jest.mocked(fetchStigCatalog).mockResolvedValue({
        entries: [{ ...entry, version: 'V2R7' }], fetchedAt: new Date(),
      });
      expect((await stageAvailableReleases(ds))[0].updateAvailable).toBe(false);
      expect(benchmark.latestAvailableVersion).toBe('V2R8');
      expect(downloadStigZip).not.toHaveBeenCalled();
    });

    it('persists first-discovery validation failures and reports them to the caller', async () => {
      const { ds, xml, saved } = lifecycleFixture();
      jest.mocked(downloadStigZip).mockResolvedValue({
        xccdfXml: xml.replace('V2R9', 'V2R8'), sha256: 'a'.repeat(64), filename: 'Example.zip', fromCache: false,
        publisherProvenance: publisherFixture({
          sourceUrl: 'https://dl.dod.cyber.mil/Example.zip', sha256: 'a'.repeat(64), benchmarkId: 'Example_STIG', version: 'V2R9', kind: 'stig-archive',
        }),
      });
      const results = await stageAvailableReleases(ds);
      expect(results[0].error).toContain('Release mismatch');
      expect(saved.at(-1)).toMatchObject({ status: 'failed', sourceHash: '', errorMessage: expect.stringContaining('Release mismatch') });
    });

    it('continues staging healthy benchmarks after an earlier package fails', async () => {
      const { ds, benchmark, entry, xml } = lifecycleFixture();
      const other = Object.assign(new StigBenchmarkEntity(), {
        ...benchmark, id: 'other', benchmarkId: 'Other_STIG', title: 'Other STIG',
      });
      jest.mocked(ds.getRepository(StigBenchmarkEntity).find).mockResolvedValue([benchmark, other]);
      jest.mocked(fetchStigCatalog).mockResolvedValue({
        entries: [entry, { ...entry, title: 'Other STIG - Ver 2, Rel 9' }], fetchedAt: new Date(),
      });
      jest.mocked(downloadStigZip).mockRejectedValueOnce(new Error('Download failed'))
        .mockResolvedValueOnce({
          xccdfXml: xml.replace(/Example/g, 'Other'), sha256: 'b'.repeat(64), filename: 'Other.zip', fromCache: false,
          publisherProvenance: publisherFixture({
            sourceUrl: entry.downloadUrl, sha256: 'b'.repeat(64), benchmarkId: 'Other_STIG', version: 'V2R9', kind: 'stig-archive',
          }),
        });
      const results = await stageAvailableReleases(ds);
      expect(results).toHaveLength(2);
      expect(results[0].error).toBe('Download failed');
      expect(results[1]).toMatchObject({ updateAvailable: true });
      expect(results[1].error).toBeUndefined();
    });

    it('pins identity, version, and hash again at activation', async () => {
      const { ds, candidate, candidateRepo, saved, runner } = lifecycleFixture();
      jest.mocked(candidateRepo.findOne).mockResolvedValue(candidate);
      await applyReleaseCandidate(ds, candidate.id, 'operator');
      expect(importCatalogEntry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        expectedHash: candidate.sourceHash, expectedBenchmarkId: 'Example_STIG', expectedVersion: 'V2R9',
      }));
      expect(saved.at(-1)?.status).toBe('applied');
      expect(runner.release).toHaveBeenCalled();
    });

    it('fails and reports a previously staged release after publisher trust is revoked, without importing it', async () => {
      const { ds, candidate, candidateRepo, saved } = lifecycleFixture();
      jest.mocked(candidateRepo.findOne).mockResolvedValue(candidate);
      delete process.env.STIG_PUBLISHER_TRUST_JSON;
      await expect(applyReleaseCandidate(ds, candidate.id, 'operator')).rejects.toThrow('No trusted publisher keys');
      expect(importCatalogEntry).not.toHaveBeenCalled();
      expect(saved.at(-1)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('No trusted publisher keys') });
    });

    it('does not apply an unvalidated failed package', async () => {
      const { ds, candidate, candidateRepo } = lifecycleFixture();
      candidate.sourceHash = '';
      candidate.status = 'failed';
      jest.mocked(candidateRepo.findOne).mockResolvedValue(candidate);
      await expect(applyReleaseCandidate(ds, candidate.id, 'operator')).rejects.toThrow('no validated package hash');
      expect(importCatalogEntry).not.toHaveBeenCalled();
    });

    it('prevents concurrent application and releases the lock connection', async () => {
      const { ds, runner } = lifecycleFixture();
      jest.mocked(runner.query).mockResolvedValue([{ acquired: false }]);
      await expect(applyReleaseCandidate(ds, 'candidate', 'operator')).rejects.toThrow('already being applied');
      expect(importCatalogEntry).not.toHaveBeenCalled();
      expect(runner.release).toHaveBeenCalled();
    });

    it('recovers an importing state only after acquiring its exclusive lock', async () => {
      const { ds, candidate, candidateRepo, saved } = lifecycleFixture();
      candidate.status = 'importing';
      jest.mocked(candidateRepo.findOne).mockResolvedValue(candidate);
      await applyReleaseCandidate(ds, candidate.id, 'scheduler');
      expect(saved.at(-1)?.status).toBe('applied');
    });

    it.each(['importing', 'failed'] as const)('recovers a committed identity transition from %s without rerunning an inactive original benchmark', async (state) => {
      const { ds, benchmark, candidate, candidateRepo, saved } = lifecycleFixture();
      benchmark.active = false;
      candidate.status = state;
      candidate.validatedBenchmarkId = 'Replacement_STIG';
      const proof = publisherFixture({
        sourceUrl: candidate.downloadUrl, sha256: candidate.sourceHash, benchmarkId: 'Replacement_STIG',
        version: candidate.version, kind: 'stig-archive',
      });
      candidate.publisherProvenance = proof;
      jest.mocked(ds.getRepository(PublisherManifestEntity).findOne)
        .mockResolvedValue(Object.assign(new PublisherManifestEntity(), { id: proof.manifestSha256, envelope: proof.envelope }));
      jest.mocked(candidateRepo.findOne).mockResolvedValue(candidate);
      jest.mocked(ds.getRepository(StigBenchmarkEntity).findOne).mockResolvedValueOnce(benchmark)
        .mockResolvedValueOnce(Object.assign(new StigBenchmarkEntity(), { id: 'replacement', title: benchmark.title }));
      jest.mocked(ds.getRepository(StigVersionEntity).findOne).mockResolvedValue(Object.assign(new StigVersionEntity(), {
        id: 'new', status: 'active', version: candidate.version, sourceHash: candidate.sourceHash, importedAt: new Date(),
      }));
      expect(await applyReleaseCandidate(ds, candidate.id, 'scheduler')).toMatchObject({ benchmarkId: 'Replacement_STIG', skipped: true });
      expect(importCatalogEntry).not.toHaveBeenCalled();
      expect(saved.at(-1)?.status).toBe('applied');
    });

    it('keeps committed content recoverable when the final candidate-state write fails', async () => {
      const { ds, candidate, candidateRepo } = lifecycleFixture();
      jest.mocked(candidateRepo.findOne).mockResolvedValue(candidate);
      let failed = false;
      jest.mocked(candidateRepo.save).mockImplementation(async (value) => {
        if (value.status === 'applied' && !failed) {
          failed = true;
          throw new Error('Final state write failed');
        }
        return Object.assign(new StigReleaseCandidateEntity(), value);
      });
      await expect(applyReleaseCandidate(ds, candidate.id, 'scheduler')).rejects.toThrow('Final state write failed');
      expect(candidate.status).toBe('importing');
      await applyReleaseCandidate(ds, candidate.id, 'scheduler');
      expect(candidate.status).toBe('applied');
    });

    it('isolates a failed activation from the remaining ready releases', async () => {
      const { ds, candidate, candidateRepo } = lifecycleFixture();
      const other = Object.assign(new StigReleaseCandidateEntity(), candidate, { id: 'other' });
      jest.mocked(candidateRepo.find).mockResolvedValue([candidate, other]);
      jest.mocked(candidateRepo.findOne).mockImplementation(async (options) =>
        options?.where && 'id' in options.where && options.where.id === 'other' ? other : candidate,
      );
      jest.mocked(importCatalogEntry).mockRejectedValueOnce(new Error('Hash changed'));
      const results = await applyReadyReleases(ds);
      expect(results).toHaveLength(2);
      expect(results[0].error).toBe('Hash changed');
      expect(results[1].error).toBeUndefined();
    });
  });

  it('does not flag unchanged rule content', () => {
    expect(compareControls([installed()], [available()])).toEqual({
      added: [],
      removed: [],
      changed: [],
      severityChanged: [],
    });
  });
});
