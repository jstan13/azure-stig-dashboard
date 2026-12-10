import express from 'express';
import request from 'supertest';
import router from '../routes/products';
import { AppDataSource } from '../database/dataSource';
import { ProductEntity } from '../models/Product';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { AuditLogEntity } from '../models/AuditLog';
import { productSignature } from '../services/productCoverage';
import { errorHandler } from '../middleware/errorHandler';
import { MachineEntity } from '../models/Machine';
import { ScapContentEntity } from '../models/ScapContent';
import { contentPack } from './fixtures/scap';
import { publisherFixture } from './fixtures/publisher';
import { PublisherManifestEntity } from '../models/PublisherManifest';

const productId = '00000000-0000-4000-8000-000000000001';
const benchmarkId = '00000000-0000-4000-8000-000000000002';
const versionId = '00000000-0000-4000-8000-000000000003';
const product = () => ({
  id: productId, source: 'azure-resources', machineId: null,
  resourceId: '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Sql/servers/sql/databases/db',
  subscriptionId: 'sub', resourceGroupName: 'rg', instanceKey: 'database-instance',
  name: 'database', version: null, publisher: null, kind: 'azure-resource',
  observedAt: new Date(), queriedAt: new Date(), state: 'observed', binding: null, raw: {},
} as ProductEntity);

function app(roles = ['admin']) {
  const instance = express();
  instance.use((req, _res, next) => {
    req.principal = {
      subject: 'reviewer', objectId: 'reviewer', upn: 'reviewer@example.invalid', name: 'Reviewer',
      appRoles: roles, groups: [], groupsOverage: false, rawPayload: {},
    };
    next();
  });
  instance.use('/api/products', router);
  instance.use(errorHandler);
  return instance;
}

describe('persisted exact product applicability review API', () => {
  const originalMock = process.env.MOCK_MODE;
  const originalTrust = process.env.STIG_PUBLISHER_TRUST_JSON;
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalMock === undefined) delete process.env.MOCK_MODE;
    else process.env.MOCK_MODE = originalMock;
    if (originalTrust === undefined) delete process.env.STIG_PUBLISHER_TRUST_JSON;
    else process.env.STIG_PUBLISHER_TRUST_JSON = originalTrust;
  });
  function fixture() {
    process.env.MOCK_MODE = 'false';
    const p = product();
    const productRepo = {
      findOne: jest.fn().mockResolvedValue(p), find: jest.fn().mockImplementation(async () => [p]),
      save: jest.fn().mockImplementation(async (v) => v),
    };
    const benchmarks = { findOne: jest.fn().mockResolvedValue({
      id: benchmarkId, benchmarkId: 'Azure_Database_STIG', title: 'Reviewed database STIG',
      platform: 'Azure', category: 'Database', active: true, versions: [{ id: versionId }],
    }) };
    const auditRepo = { create: (v: unknown) => v, save: jest.fn() };
    const manager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn().mockImplementation((entity) => {
        if (entity === ProductEntity) return productRepo;
        if (entity === StigBenchmarkEntity) return benchmarks;
        if (entity === AuditLogEntity) return auditRepo;
        throw new Error('Review must not mutate findings or invoke an evaluator');
      }),
    };
    jest.spyOn(AppDataSource, 'transaction').mockImplementation(async (action: any) => action(manager));
    const body = {
      benchmarkId, stigVersionId: versionId, inventorySignature: productSignature(p),
      scope: 'instance', scapConfigurationHash: null, approvalConfirmed: true,
      notes: 'Verified exact discovered database resource and selected release.',
    };
    return { p, productRepo, auditRepo, manager, body, benchmarks };
  }
  it('records unsupported required coverage without treating an Azure resource as a guest evaluator or verdict', async () => {
    const { p, auditRepo, manager, body } = fixture();
    const result = await request(app()).put(`/api/products/${productId}/applicability`).send(body);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ applicability: 'reviewed', assessmentStatus: 'not_reviewed', evaluator: 'unsupported' });
    expect(p.binding).toMatchObject({ stigVersionId: versionId, reviewedBy: 'reviewer@example.invalid' });
    expect(auditRepo.save).toHaveBeenCalledWith(expect.objectContaining({ action: 'product.applicability.reviewed', result: 'Success' }));
    expect(manager.query.mock.calls.map((c) => c[1])).toEqual([[739_842_333], [739_842_335]]);
  });
  it('rejects stale review signatures and unconfirmed mappings', async () => {
    const { body, productRepo } = fixture();
    const changed = await request(app()).put(`/api/products/${productId}/applicability`).send({
      ...body, inventorySignature: '0'.repeat(64),
    });
    expect(changed.status).toBe(409);
    const unconfirmed = await request(app()).put(`/api/products/${productId}/applicability`).send({
      ...body, approvalConfirmed: false,
    });
    expect(unconfirmed.status).toBe(400);
    expect(productRepo.save).not.toHaveBeenCalled();
  });
  it('allows audited applicability withdrawal without changing historical or human findings', async () => {
    const { p, body, auditRepo } = fixture();
    p.binding = {
      ...body, scope: 'instance', reviewedBy: 'reviewer@example.invalid', reviewedAt: new Date().toISOString(),
    };
    const result = await request(app()).delete(`/api/products/${productId}/applicability`).send({
      reason: 'Prior applicability mapping was reviewed and withdrawn.',
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ assessmentStatus: 'not_reviewed', findingsPreserved: true });
    expect(p.binding).toBeNull();
    expect(auditRepo.save).toHaveBeenCalledWith(expect.objectContaining({ action: 'product.applicability.withdrawn' }));
  });
  it('does not grant a read-only auditor permission to review applicability or run discovery', async () => {
    const { body, productRepo } = fixture();
    expect((await request(app(['auditor'])).put(`/api/products/${productId}/applicability`).send(body)).status).toBe(403);
    expect((await request(app(['auditor'])).post('/api/products/discover').send({})).status).toBe(403);
    expect(productRepo.save).not.toHaveBeenCalled();
  });

  it('does not bind automatic execution to an unsigned legacy content approval', async () => {
    const { p, productRepo, auditRepo, manager, body, benchmarks } = fixture();
    p.machineId = '00000000-0000-4000-8000-000000000004';
    p.resourceId = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/host';
    p.kind = 'software'; p.name = 'Synthetic Linux product'; p.version = '1.0';
    const machineRepo = { findOneBy: jest.fn().mockResolvedValue({
      id: p.machineId, resourceId: p.resourceId, osType: 'Linux',
    }) };
    benchmarks.findOne.mockResolvedValue({
      id: benchmarkId, benchmarkId: 'Linux_Product_STIG', title: 'Linux product STIG',
      platform: 'Linux', category: 'Application', active: true, versions: [{ id: versionId }],
    });
    const content = contentPack({ stigVersionId: versionId, publisherProvenance: null });
    manager.getRepository.mockImplementation((entity) => {
      if (entity === ProductEntity) return productRepo;
      if (entity === StigBenchmarkEntity) return benchmarks;
      if (entity === AuditLogEntity) return auditRepo;
      if (entity === MachineEntity) return machineRepo;
      if (entity === ScapContentEntity) return { findOneBy: jest.fn().mockResolvedValue(content) };
      throw new Error('Unexpected repository');
    });
    const result = await request(app()).put(`/api/products/${productId}/applicability`).send({
      ...body, scope: 'host', scapConfigurationHash: content.configurationHash, inventorySignature: productSignature(p),
    });
    expect(result.status).toBe(400);
    expect(result.body.message).toMatch(/publisher/i);
    expect(productRepo.save).not.toHaveBeenCalled();
  });

  it.each([
    [false, 'MS_Edge_STIG', 'V2R4', 'Microsoft Edge', 'Microsoft'],
    [true, 'MS_Edge_STIG', 'V2R4', 'Microsoft Edge', 'Microsoft'],
    [false, 'MOZ_Firefox_STIG', 'V6R7', 'Mozilla Firefox', 'Mozilla'],
    [true, 'MOZ_Firefox_STIG', 'V6R6', 'Mozilla Firefox', 'Mozilla'],
  ])('requires explicit pinned browser review and valid publisher proof for Arc=%s, %s %s', async (isArcConnected, identity, releaseVersion, name, vendor) => {
    const { p, productRepo, auditRepo, manager, body, benchmarks } = fixture();
    p.machineId = '00000000-0000-4000-8000-000000000004';
    p.source = 'change-tracking:synthetic';
    p.resourceId = `/subscriptions/sub/resourceGroups/rg/providers/${isArcConnected ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines'}/host`;
    p.kind = 'software'; p.name = name; p.version = '131.0'; p.publisher = vendor;
    const proof = publisherFixture({
      sourceUrl: 'https://dl.dod.cyber.mil/synthetic-edge.zip', sha256: 'a'.repeat(64),
      benchmarkId: identity, version: releaseVersion, kind: 'stig-archive',
    });
    const release = { id: versionId, version: releaseVersion, sourceHash: 'a'.repeat(64), publisherProvenance: proof };
    benchmarks.findOne.mockResolvedValue({
      id: benchmarkId, benchmarkId: identity, title: `${name} STIG`,
      platform: 'Windows', category: 'Browser', active: true, versions: [release],
    });
    manager.getRepository.mockImplementation((entity) => {
      if (entity === ProductEntity) return productRepo;
      if (entity === StigBenchmarkEntity) return benchmarks;
      if (entity === AuditLogEntity) return auditRepo;
      if (entity === MachineEntity) return { findOneBy: jest.fn().mockResolvedValue({
        id: p.machineId, resourceId: p.resourceId, osType: 'Windows', isArcConnected,
      }) };
      if (entity === PublisherManifestEntity) return { findOne: jest.fn().mockResolvedValue({ id: proof.manifestSha256, envelope: proof.envelope }) };
      throw new Error('Review must not invoke an evaluator or mutate findings');
    });
    const input = {
      ...body, scope: 'host', inventorySignature: productSignature(p), powerStigModuleVersion: '4.30.0',
    };
    expect((await request(app()).put(`/api/products/${productId}/applicability`).send({
      ...input, powerStigModuleVersion: '99.0.0',
    })).status).toBe(400);
    expect(productRepo.save).not.toHaveBeenCalled();
    const accepted = await request(app()).put(`/api/products/${productId}/applicability`).send(input);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      assessmentStatus: 'not_reviewed', evaluator: 'pinned-exact-release-powerstig-candidate',
      binding: { powerStigModuleVersion: '4.30.0', scope: 'host' },
    });
    productRepo.save.mockClear();
    process.env.STIG_PUBLISHER_TRUST_JSON = JSON.stringify({ publishers: [] });
    const revoked = await request(app()).put(`/api/products/${productId}/applicability`).send(input);
    expect(revoked.status).toBe(400);
    expect(revoked.body.code ?? revoked.body.error).toBe('PUBLISHER_VERIFICATION_REQUIRED');
    expect(productRepo.save).not.toHaveBeenCalled();
  });
});
