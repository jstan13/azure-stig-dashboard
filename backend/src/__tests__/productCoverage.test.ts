import { productAssessmentProblem, productSignature, resolveProductStigs } from '../services/productCoverage';
import { ProductEntity } from '../models/Product';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { getBenchmarkAssessmentSupport, getReleaseAssessmentSupport } from '../services/stigAssessmentService';
import { DataSource } from 'typeorm';
import { ScapContentEntity } from '../models/ScapContent';
import { MachineEntity } from '../models/Machine';
import * as scapContent from '../scanning/scapContent';
import { PublisherProvenanceError } from '../stigs/publisherProvenance';
import * as publisher from '../stigs/publisherProvenance';

const now = new Date('2026-12-09T12:00:00Z');
const product = (overrides: Partial<ProductEntity> = {}) => ({
  id: 'product', machineId: 'machine', kind: 'software', source: 'change-tracking',
  resourceId: '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm',
  instanceKey: 'package:a', name: 'Apache HTTP Server', version: '2.4.62', publisher: 'Apache',
  observedAt: new Date('2026-12-08T12:00:00Z'), state: 'observed',
  raw: {}, binding: null, ...overrides,
} as ProductEntity);
const benchmark = {
  id: 'benchmark', benchmarkId: 'Apache_Server_2-4_UNIX_STIG', title: 'Apache UNIX',
  category: 'Application', active: true,
  versions: [{ id: 'release', version: 'V3R1', status: 'active', importedAt: now }],
} as StigBenchmarkEntity;
const bound = () => {
  const p = product();
  p.binding = {
    benchmarkId: 'benchmark', stigVersionId: 'release', inventorySignature: productSignature(p),
    reviewedBy: 'reviewer', reviewedAt: now.toISOString(), notes: 'Reviewed host-wide applicability',
    scope: 'host', scapConfigurationHash: 'a'.repeat(64),
  };
  return p;
};

describe('reviewed product applicability and evaluator boundaries', () => {
  afterEach(() => jest.restoreAllMocks());
  function browserFixture() {
    const ds = new DataSource({ type: 'postgres' });
    const p = bound();
    p.name = 'Microsoft Edge'; p.version = '131.0'; p.observedAt = new Date();
    p.binding!.inventorySignature = productSignature(p);
    p.binding!.scapConfigurationHash = null;
    p.binding!.powerStigModuleVersion = '4.30.0';
    const browser = Object.assign(new StigBenchmarkEntity(), {
      ...benchmark, benchmarkId: 'MS_Edge_STIG', title: 'Microsoft Edge STIG', platform: 'Windows',
    });
    const version: StigVersionEntity = Object.assign(new StigVersionEntity(), {
      id: 'release', version: 'V2R4', sourceHash: 'd'.repeat(64),
      publisherProvenance: {
        state: 'verified', artifactSha256: 'd'.repeat(64), sourceUrl: 'https://dl.dod.cyber.mil/edge.zip',
        benchmarkId: browser.benchmarkId, version: 'V2R4', kind: 'stig-archive',
        publisher: 'Synthetic publisher', kid: 'synthetic-key', alg: 'EdDSA', manifestSha256: 'e'.repeat(64),
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
        verifiedAt: new Date().toISOString(),
      },
    } satisfies Partial<StigVersionEntity>);
    jest.spyOn(ds.getRepository(ProductEntity), 'find').mockResolvedValue([p]);
    const proof = jest.spyOn(publisher, 'loadVerifiedPublisherArtifact').mockImplementation(async (_db, _proof, artifact) => ({
      state: 'verified', publisher: 'Synthetic publisher', kid: 'synthetic-key', alg: 'EdDSA',
      manifestSha256: 'e'.repeat(64), issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86400000).toISOString(), verifiedAt: new Date().toISOString(),
      ...artifact, benchmarkId: 'MS_Edge_STIG', version: 'V2R4',
      artifactSha256: artifact.sha256, envelope: 'synthetic-only',
    }));
    const host = { id: 'machine', resourceId: p.resourceId, osType: 'Windows' } as MachineEntity;
    return { ds, p, browser, version, host, proof };
  }
  it('supports reviewed Windows browsers only after explicit pinning and current publisher proof verification', async () => {
    const { ds, p, browser, version, host, proof } = browserFixture();
    expect(await getReleaseAssessmentSupport(ds, browser, version, host)).toEqual({ supported: true, reason: null });
    expect(proof).toHaveBeenCalledWith(ds, version.publisherProvenance, expect.objectContaining({
      benchmarkId: 'MS_Edge_STIG', version: 'V2R4', sha256: version.sourceHash,
    }));
    p.binding!.powerStigModuleVersion = null;
    expect(await getReleaseAssessmentSupport(ds, browser, version, host)).toMatchObject({
      supported: false, reason: expect.stringContaining('Explicit review'),
    });
    p.binding!.powerStigModuleVersion = '4.30.0';
    proof.mockRejectedValue(new PublisherProvenanceError('Publisher key was revoked'));
    expect(await getReleaseAssessmentSupport(ds, browser, version, host)).toMatchObject({
      supported: false, reason: expect.stringContaining('revoked'),
    });
  });
  it('does not execute unsigned, changed, ambiguous or instance-scoped Windows browser reviews', async () => {
    const { ds, p, browser, version, host, proof } = browserFixture();
    version.publisherProvenance = null;
    expect((await getReleaseAssessmentSupport(ds, browser, version, host)).supported).toBe(false);
    expect(proof).not.toHaveBeenCalled();
    p.binding!.scope = 'instance';
    expect(await getReleaseAssessmentSupport(ds, browser, version, host)).toMatchObject({
      supported: false, reason: expect.stringContaining('Instance-scoped'),
    });
    p.binding!.scope = 'host';
    p.version = '132.0';
    expect((await getReleaseAssessmentSupport(ds, browser, version, host)).supported).toBe(false);
    p.binding!.inventorySignature = productSignature(p);
    jest.mocked(ds.getRepository(ProductEntity).find).mockResolvedValue([p, { ...p, id: 'second-browser' }]);
    expect(await getReleaseAssessmentSupport(ds, browser, version, host)).toMatchObject({
      supported: false, reason: expect.stringContaining('Multiple'),
    });
  });
  it('does not infer products or applicability from names, tags, or cloud resource metadata', () => {
    expect(resolveProductStigs([benchmark], [product()], now)).toEqual([]);
    expect(productAssessmentProblem(product({ kind: 'azure-resource' }), [product()], now))
      .toContain('reviewed exact-release');
  });
  it('selects only the explicitly reviewed exact release, including unsupported required coverage', () => {
    expect(resolveProductStigs([benchmark], [bound()], now).map((s) => s.version.id)).toEqual(['release']);
    const changed = bound(); changed.version = '2.4.63';
    expect(resolveProductStigs([benchmark], [changed], now)).toEqual([]);
  });
  it('retains reviewed applicability when inventory becomes stale but blocks execution', () => {
    const p = bound(); p.observedAt = new Date('2026-01-01T00:00:00Z');
    expect(resolveProductStigs([benchmark], [p], now)).toHaveLength(1);
    expect(productAssessmentProblem(p, [p], now)).toContain('current');
    expect(productAssessmentProblem({ ...p, observedAt: null } as ProductEntity, [p], now)).toContain('current');
  });
  it('blocks absent, duplicate and machine-unlinked products rather than treating discovery as compliance', () => {
    const p = bound();
    expect(productAssessmentProblem({ ...p, state: 'not-observed' } as ProductEntity, [p], now)).toContain('current');
    expect(productAssessmentProblem(p, [p, { ...p, id: 'second' }], now)).toContain('Multiple');
    expect(productAssessmentProblem({ ...p, machineId: null } as ProductEntity, [p], now)).toContain('Azure');
    expect(productAssessmentProblem(p, [p], now)).toBeNull();
  });
  it('only advertises product SCAP with explicit Linux platform, exact content and reviewed inventory context', () => {
    const linux = { ...benchmark, platform: 'Linux' };
    expect(getBenchmarkAssessmentSupport(linux, 'V3R1', true).supported).toBe(false);
    expect(getBenchmarkAssessmentSupport(linux, 'V3R1', true, true).supported).toBe(true);
    expect(getBenchmarkAssessmentSupport({ ...linux, platform: 'Windows' }, 'V3R1', true, true).supported).toBe(false);
    expect(getBenchmarkAssessmentSupport(linux, 'V3R1', false, true).supported).toBe(false);
  });
  it('requires exact unchanged approved content and target identity before reusing the existing Linux executor', async () => {
    const ds = new DataSource({ type: 'postgres' });
    const p = bound(); p.observedAt = new Date();
    const products = ds.getRepository(ProductEntity);
    jest.spyOn(products, 'find').mockResolvedValue([p]);
    const content = Object.assign(new ScapContentEntity(), {
      id: 'content', stigVersionId: 'release', kind: 'official-disa',
      configurationHash: 'a'.repeat(64), sha256: 'b'.repeat(64),
      sourceUrl: 'https://dl.dod.cyber.mil/synthetic.xml',
      publisherProvenance: { state: 'verified', kind: 'scap-content',
        artifactSha256: 'b'.repeat(64), sourceUrl: 'https://dl.dod.cyber.mil/synthetic.xml' },
    });
    jest.spyOn(ds.getRepository(ScapContentEntity), 'find').mockResolvedValue([content]);
    const host = { id: 'machine', resourceId: p.resourceId, osType: 'Linux' } as MachineEntity;
    const linux = { ...benchmark, platform: 'Linux' };
    expect(await getReleaseAssessmentSupport(ds, linux, benchmark.versions[0], host)).toEqual({ supported: true, reason: null });
    content.configurationHash = 'c'.repeat(64);
    expect((await getReleaseAssessmentSupport(ds, linux, benchmark.versions[0], host)).supported).toBe(false);
    content.configurationHash = 'a'.repeat(64);
    host.resourceId += '-different-host';
    expect(await getReleaseAssessmentSupport(ds, linux, benchmark.versions[0], host)).toMatchObject({
      supported: false, reason: expect.stringContaining('target'),
    });
  });
  it.each(['OS', 'product'])('reports unverified legacy %s content as unsupported but propagates database and unknown failures', async (kind) => {
      const ds = new DataSource({ type: 'postgres' });
      const p = bound(); p.observedAt = new Date();
      jest.spyOn(ds.getRepository(ProductEntity), 'find').mockResolvedValue([p]);
      const host = { id: 'machine', resourceId: p.resourceId, osType: 'Linux' } as MachineEntity;
      const selected = kind === 'product' ? { ...benchmark, platform: 'Linux' }
        : { ...benchmark, benchmarkId: 'RHEL_9_STIG', title: 'Red Hat Enterprise Linux 9 STIG', category: 'Operating System', platform: 'Linux' };
      const lookup = jest.spyOn(scapContent, 'approvedScapContent').mockRejectedValue(
        new PublisherProvenanceError('Executable SCAP publisher verification is missing; reapprove publisher-signed content before execution'),
      );
      await expect(getReleaseAssessmentSupport(ds, selected, benchmark.versions[0], host)).resolves.toMatchObject({
        supported: false, reason: expect.stringContaining('publisher verification is missing'),
      });
      const databaseError = Object.assign(new Error('Database connection unavailable'), { code: '08006' });
      lookup.mockRejectedValue(databaseError);
      await expect(getReleaseAssessmentSupport(ds, selected, benchmark.versions[0], host)).rejects.toBe(databaseError);
      const unknownError = new Error('Unknown content lookup failure');
      lookup.mockRejectedValue(unknownError);
      await expect(getReleaseAssessmentSupport(ds, selected, benchmark.versions[0], host)).rejects.toBe(unknownError);
  });
});
