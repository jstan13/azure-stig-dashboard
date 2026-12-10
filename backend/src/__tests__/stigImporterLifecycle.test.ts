import { DataSource, EntityManager } from 'typeorm';
import { IsolationLevel } from 'typeorm/driver/types/IsolationLevel';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { AuditLogEntity } from '../models/AuditLog';
import { importCatalogEntry } from '../stigs/stigImporter';
import { downloadStigZip } from '../stigs/xccdfDownloader';
import { rebuildControlMappings } from '../data/controlMappingSeeder';
import { CatalogEntry } from '../stigs/stigCatalog';
import { publisherFixture } from './fixtures/publisher';
import { verifyConfiguredPublisherArtifact } from '../stigs/publisherProvenance';

jest.mock('../stigs/publisherProvenance', () => ({
  ...jest.requireActual('../stigs/publisherProvenance'), persistPublisherManifest: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../stigs/xccdfDownloader', () => ({ downloadStigZip: jest.fn() }));
jest.mock('../data/controlMappingSeeder', () => ({
  rebuildControlMappings: jest.fn().mockResolvedValue({ controlsTotal: 1, controlsMapped: 0, coveragePercent: 0 }),
}));

function fixture() {
  const ds = new DataSource({ type: 'postgres' });
  const benchmark = Object.assign(new StigBenchmarkEntity(), {
    id: 'benchmark', benchmarkId: 'Example_STIG', title: 'Example STIG',
    latestInstalledVersion: 'V2R8', latestAvailableVersion: 'V2R9',
  });
  const previous = Object.assign(new StigVersionEntity(), {
    id: 'old', benchmarkId: benchmark.id, version: 'V2R8', status: 'active',
  });
  const benchmarkRepo = ds.getRepository(StigBenchmarkEntity);
  jest.spyOn(benchmarkRepo, 'findOne').mockResolvedValue(benchmark);
  jest.spyOn(benchmarkRepo, 'save').mockImplementation(async (value) => Object.assign(new StigBenchmarkEntity(), value));
  const versionRepo = ds.getRepository(StigVersionEntity);
  jest.spyOn(versionRepo, 'findOne').mockResolvedValue(null);
  jest.spyOn(versionRepo, 'find').mockResolvedValue([previous]);
  jest.spyOn(versionRepo, 'create').mockImplementation((value) => Object.assign(new StigVersionEntity(), { id: 'new' }, value));
  jest.spyOn(versionRepo, 'save').mockImplementation(async (value) => Object.assign(new StigVersionEntity(), value));
  const controlRepo = ds.getRepository(ControlEntity);
  jest.spyOn(controlRepo, 'findOne').mockResolvedValue(null);
  jest.spyOn(controlRepo, 'create').mockImplementation((value) => Object.assign(new ControlEntity(), value));
  jest.spyOn(controlRepo, 'save').mockImplementation(async (value) => Object.assign(new ControlEntity(), value));
  const auditRepo = ds.getRepository(AuditLogEntity);
  jest.spyOn(auditRepo, 'create').mockImplementation((value) => Object.assign(new AuditLogEntity(), value));
  jest.spyOn(auditRepo, 'save').mockImplementation(async (value) => Object.assign(new AuditLogEntity(), value));
  jest.spyOn(ds.manager, 'query').mockResolvedValue([]);
  async function transaction<T>(
    isolationOrWork: IsolationLevel | ((manager: EntityManager) => Promise<T>),
    work?: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    const action = typeof isolationOrWork === 'function' ? isolationOrWork : work;
    if (!action) throw new Error('Missing transaction callback');
    return action(ds.manager);
  }
  jest.spyOn(ds, 'transaction').mockImplementation(transaction);
  const entry: CatalogEntry = {
    title: 'Example STIG', version: 'V2R9', releaseDate: '', type: 'STIG',
    downloadUrl: 'https://dl.dod.cyber.mil/Example.zip', filename: 'Example.zip',
  };
  const xml = `<Benchmark id="Example_STIG"><title>Example STIG</title><version>V2R9</version>
    <Group id="V-1"><Rule id="SV-1r1_rule" severity="medium"><title>Rule</title></Rule></Group></Benchmark>`;
  jest.mocked(downloadStigZip).mockResolvedValue({
    xccdfXml: xml, sha256: 'a'.repeat(64), filename: entry.filename, fromCache: false,
    publisherProvenance: publisherFixture({
      sourceUrl: entry.downloadUrl, sha256: 'a'.repeat(64), benchmarkId: 'Example_STIG', version: 'V2R9', kind: 'stig-archive',
    }),
  });
  const options = {
    dataSource: ds, expectedHash: 'a'.repeat(64), expectedBenchmarkId: benchmark.benchmarkId, expectedVersion: 'V2R9',
  };
  return { ds, entry, xml, options, benchmark, previous, controlRepo, auditRepo };
}

describe('transactional STIG import', () => {
  beforeEach(() => jest.clearAllMocks());

  it('validates and activates all content through one transaction before rebuilding mappings', async () => {
    const { ds, entry, options, previous, controlRepo } = fixture();
    expect(await importCatalogEntry(entry, options)).toMatchObject({ version: 'V2R9', controlsImported: 1 });
    expect(ds.transaction).toHaveBeenCalledTimes(1);
    expect(ds.manager.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))', ['stig:Example_STIG'],
    );
    expect(controlRepo.save).toHaveBeenCalledWith(expect.objectContaining({
      id: 'Example_STIG|V2R9|V-1', stigVersionId: 'new',
    }));
    expect(previous.status).toBe('superseded');
    expect(rebuildControlMappings).toHaveBeenCalledWith(ds, 'new');
  });

  it.each(['hash', 'benchmark', 'version'])('rejects a changed staged %s before database writes', async (field) => {
    const { ds, entry, xml, options } = fixture();
    jest.mocked(downloadStigZip).mockResolvedValue({
      xccdfXml: field === 'benchmark' ? xml.replace('id="Example_STIG"', 'id="Other_STIG"')
        : field === 'version' ? xml.replace('V2R9', 'V2R8') : xml,
      sha256: field === 'hash' ? 'b'.repeat(64) : 'a'.repeat(64), filename: 'Example.zip', fromCache: false,
      publisherProvenance: publisherFixture({
        sourceUrl: entry.downloadUrl, sha256: 'a'.repeat(64), benchmarkId: 'Example_STIG', version: 'V2R9', kind: 'stig-archive',
      }),
    });
    await expect(importCatalogEntry(entry, options)).rejects.toThrow();
    expect(ds.transaction).not.toHaveBeenCalled();
    expect(rebuildControlMappings).not.toHaveBeenCalled();
  });

  it('rejects downgrades under the transaction lock', async () => {
    const { ds, entry, options, benchmark, controlRepo } = fixture();
    benchmark.latestInstalledVersion = 'V2R10';
    await expect(importCatalogEntry(entry, options)).rejects.toThrow('Refusing STIG downgrade');
    expect(ds.transaction).toHaveBeenCalledTimes(1);
    expect(controlRepo.save).not.toHaveBeenCalled();
  });

  it('does not activate hash-pinned content after its publisher key is revoked', async () => {
    const { ds, entry, options, previous } = fixture();
    delete process.env.STIG_PUBLISHER_TRUST_JSON;
    await expect(importCatalogEntry(entry, options)).rejects.toThrow('No trusted publisher keys');
    expect(ds.transaction).not.toHaveBeenCalled();
    expect(previous.status).toBe('active');
    await expect(verifyConfiguredPublisherArtifact({
      sourceUrl: entry.downloadUrl, sha256: options.expectedHash, kind: 'stig-archive',
    })).rejects.toThrow('No trusted publisher keys');
  });

  it('propagates a transactional write failure without superseding the previous version or rebuilding mappings', async () => {
    const { ds, entry, options, previous, controlRepo, auditRepo } = fixture();
    jest.mocked(controlRepo.save).mockRejectedValue(new Error('Database write failed'));
    await expect(importCatalogEntry(entry, options)).rejects.toThrow('Database write failed');
    expect(ds.transaction).toHaveBeenCalledTimes(1);
    expect(previous.status).toBe('active');
    expect(auditRepo.save).not.toHaveBeenCalled();
    expect(rebuildControlMappings).not.toHaveBeenCalled();
  });

  it('atomically replaces a renamed Windows family while preserving the old benchmark and controls as history', async () => {
    const { ds, entry, xml, options, benchmark, previous } = fixture();
    benchmark.benchmarkId = 'MS_Windows_Server_2022_MS_STIG';
    benchmark.title = 'Microsoft Windows Server 2022 Security Technical Implementation Guide';
    benchmark.active = true;
    const newId = 'MS_Windows_Server_2022_STIG';
    const repo = ds.getRepository(StigBenchmarkEntity);
    jest.spyOn(repo, 'create').mockImplementation((value) => Object.assign(new StigBenchmarkEntity(), { id: 'replacement' }, value));
    jest.mocked(repo.findOne).mockImplementation(async (query) =>
      query?.where && 'id' in query.where ? benchmark : null,
    );
    jest.mocked(ds.getRepository(StigVersionEntity).find).mockResolvedValueOnce([]).mockResolvedValueOnce([previous]);
    jest.mocked(downloadStigZip).mockResolvedValue({
      xccdfXml: xml.replace('Example_STIG', newId).replace('Example STIG', benchmark.title),
      sha256: 'a'.repeat(64), filename: entry.filename, fromCache: false,
      publisherProvenance: publisherFixture({
        sourceUrl: entry.downloadUrl, sha256: 'a'.repeat(64), benchmarkId: newId, version: 'V2R9', kind: 'stig-archive',
      }),
    });
    const result = await importCatalogEntry(entry, {
      ...options, expectedBenchmarkId: newId, replacesBenchmarkId: benchmark.id,
    });
    expect(result.benchmarkId).toBe(newId);
    expect(ds.transaction).toHaveBeenCalledTimes(1);
    expect(benchmark.active).toBe(false);
    expect(previous.status).toBe('superseded');
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ benchmarkId: newId, active: true }));
    expect(ds.manager.query).toHaveBeenNthCalledWith(1, 'SELECT pg_advisory_xact_lock(hashtext($1))', ['stig:MS_Windows_Server_2022_MS_STIG']);
    expect(ds.manager.query).toHaveBeenNthCalledWith(2, 'SELECT pg_advisory_xact_lock(hashtext($1))', ['stig:MS_Windows_Server_2022_STIG']);
  });
});
