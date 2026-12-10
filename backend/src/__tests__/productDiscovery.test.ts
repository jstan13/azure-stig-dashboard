import { ResourceGraphClient } from '@azure/arm-resourcegraph';
import { MachineEntity } from '../models/Machine';
import { applySoftwareObservationOrdering, applySoftwareRemovalReports, collectGraphRows, normalizeInventoryRows } from '../services/productDiscovery';
import { persistProductInventory } from '../services/productInventory';
import { ProductEntity } from '../models/Product';
import { createHttpHeaders } from '@azure/core-rest-pipeline';

const resourceId = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm';
const machine = { id: 'machine', resourceId, subscriptionId: 'sub', resourceGroupName: 'rg' } as MachineEntity;
const now = new Date('2026-12-09T12:00:00Z');

describe('read-only Azure / Arc product discovery', () => {
  it('retains every resource type including previously unknown Azure and Arc products without claiming guest software', () => {
    const products = normalizeInventoryRows([
      { id: resourceId, name: 'apache-sql-guess-from-name', type: 'microsoft.compute/virtualmachines' },
      { id: '/subscriptions/sub/resourceGroups/rg/providers/Contoso.Future/widgets/widget', name: 'widget', type: 'contoso.future/widgets' },
    ], 'azure-resources', [machine], now);
    expect(products).toHaveLength(2);
    expect(products[0]).toMatchObject({ kind: 'azure-resource', machineId: 'machine', version: null });
    expect(products[1]).toMatchObject({ machineId: null, raw: { resourceType: 'contoso.future/widgets' } });
  });
  it('keeps Linux Machine Inventory raw schema and undated observation explicit rather than assuming Windows fields', () => {
    const [p] = normalizeInventoryRows([{
      id: `${resourceId}/providers/Microsoft.GuestConfiguration/softwares/package-a`,
      name: 'package-a', type: 'microsoft.guestconfiguration/softwares',
      properties: { version: 'not-a-documented-linux-field', installDate: '2026-12-01T00:00:00Z' },
    }], 'machine-inventory', [machine], now);
    expect(p).toMatchObject({ observedAt: null, version: null, kind: 'softwares', machineId: 'machine' });
    expect(p.raw).toHaveProperty('version', 'not-a-documented-linux-field');
  });
  it('preserves multiple software versions as distinct instances and original dated observations', () => {
    const rows = ['1.0', '2.0'].map((version) => ({
      _ResourceId: resourceId, SoftwareName: 'product', CurrentVersion: version,
      Publisher: 'vendor', SoftwareType: 'Application', TimeGenerated: '2026-12-01T00:00:00Z',
    }));
    const products = normalizeInventoryRows(rows, 'change-tracking:workspace', [machine], now);
    expect(products[0].instanceKey).not.toBe(products[1].instanceKey);
    expect(products[0].observedAt).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(() => normalizeInventoryRows([{ ...rows[0], TimeGenerated: 'bad-date' }], 'change-tracking:workspace', [machine], now)).toThrow('observation');
  });
  it('refuses arbitrary non-Azure guest assets even if a computer name resembles a tracked machine', () => {
    expect(() => normalizeInventoryRows([{
      _ResourceId: 'vm', Computer: 'vm', SoftwareName: 'product',
    }], 'change-tracking:workspace', [machine], now)).toThrow('Azure');
  });
  it('distinguishes removal reports without guessing which installed instance was removed', () => {
    const products = normalizeInventoryRows([{
      _ResourceId: resourceId, SoftwareName: 'product', CurrentVersion: '1.0',
      Publisher: 'vendor', SoftwareType: 'Package', TimeGenerated: '2026-12-01T00:00:00Z',
    }], 'change-tracking:workspace', [machine], now);
    applySoftwareRemovalReports(products, [{
      _ResourceId: resourceId, SoftwareName: 'product', Publisher: 'vendor', SoftwareType: 'Package',
      TimeGenerated: '2026-12-08T00:00:00Z',
    }], now);
    expect(products[0].state).toBe('removal-reported');
    expect(products[0].observedAt).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(products[0].raw?.removalReportedAt).toBe('2026-12-08T00:00:00.000Z');
  });
  it('does not present an older software version as installed when a newer observation may describe replacement or side-by-side instances', () => {
    const products = normalizeInventoryRows(['1.0', '2.0'].map((version, index) => ({
      _ResourceId: resourceId, SoftwareName: 'product', CurrentVersion: version,
      Publisher: 'vendor', SoftwareType: 'Package', Architecture: 'x64',
      TimeGenerated: index ? '2026-12-08T00:00:00Z' : '2026-12-01T00:00:00Z',
    })), 'change-tracking:workspace', [machine], now);
    applySoftwareObservationOrdering(products);
    expect(products[0].state).toBe('not-observed');
    expect(products[1].state).toBe('observed');
    expect(products[0].message).toContain('side-by-side');
  });
  it('paginates Graph results and rejects a successful-looking truncated response', async () => {
    const resources = jest.fn().mockResolvedValueOnce({ data: [{ id: 'first' }], skipToken: 'next' })
      .mockResolvedValueOnce({ data: [{ id: 'second' }], resultTruncated: 'false' });
    const client = { resources } as unknown as ResourceGraphClient;
    expect(await collectGraphRows(client, ['sub'], 'Resources')).toHaveLength(2);
    expect(resources.mock.calls[0][0].options.allowPartialScopes).toBe(false);
    expect(resources.mock.calls[1][0].options.skipToken).toBe('next');
    resources.mockResolvedValue({ data: [], resultTruncated: 'true' });
    await expect(collectGraphRows(client, ['sub'], 'Resources')).rejects.toThrow('truncated');
    resources.mockRejectedValue(new Error('Forbidden'));
    await expect(collectGraphRows(client, ['sub'], 'Resources')).rejects.toThrow('Forbidden');
  });
  it('uses the real Resource Graph SDK serializer with explicit read-only scoped paging options', async () => {
    let body: Record<string, any> = {};
    const client = new ResourceGraphClient({
      getToken: async () => ({ token: 'synthetic-no-network-token', expiresOnTimestamp: Date.now() + 60000 }),
    }, {
      httpClient: { sendRequest: async (request) => {
        expect(request.method).toBe('POST');
        expect(request.url).toContain('/providers/Microsoft.ResourceGraph/resources');
        body = JSON.parse(String(request.body));
        return {
          request, status: 200, headers: createHttpHeaders(),
          bodyAsText: JSON.stringify({ totalRecords: 0, count: 0, resultTruncated: 'false', data: [] }),
        };
      } },
    });
    expect(await collectGraphRows(client, ['sub'], 'Resources | project id')).toEqual([]);
    expect(body).toMatchObject({
      subscriptions: ['sub'], query: 'Resources | project id',
      options: { '$top': 1000, resultFormat: 'objectArray', allowPartialScopes: false },
    });
  });
});

describe('transactional product snapshot reconciliation', () => {
  function fixture() {
    const previous = {
      id: 'previous', source: 'azure-resources', resourceId, subscriptionId: 'sub',
      resourceGroupName: 'rg', instanceKey: resourceId.toLowerCase(), kind: 'azure-resource', state: 'observed',
      observedAt: new Date('2026-12-01T00:00:00Z'), binding: { stigVersionId: 'release' },
    };
    const outside = { ...previous, id: 'outside', subscriptionId: 'other', resourceId: resourceId.replace('/sub/', '/other/') };
    const productRepo = { find: jest.fn().mockResolvedValue([previous, outside]), create: (v: unknown) => v, save: jest.fn() };
    const auditRepo = { create: (v: unknown) => v, save: jest.fn() };
    const manager = { query: jest.fn(), getRepository: (entity: unknown) => entity === ProductEntity ? productRepo : auditRepo };
    const ds = { transaction: (action: (m: unknown) => unknown) => action(manager) };
    return { previous, outside, productRepo, manager, ds };
  }
  it('preserves prior observations and records explicit error state instead of treating errors as successful empty removal', async () => {
    const { ds, previous, productRepo, manager } = fixture();
    await persistProductInventory(ds as never, [{
      source: 'azure-resources', state: 'error', products: [], queriedAt: now, message: 'Unavailable',
    }], [machine]);
    expect(previous.state).toBe('observed');
    expect(previous.observedAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(productRepo.save.mock.calls.some(([p]) => p.kind === 'feed' && p.state === 'error')).toBe(true);
    expect(manager.query.mock.calls.map((c) => c[1])).toEqual([[739_842_333], [739_842_335]]);
  });
  it('marks absence only inside the complete authorized query scope, retaining reviewed release and evidence time', async () => {
    const { ds, previous, outside } = fixture();
    await persistProductInventory(ds as never, [{
      source: 'azure-resources', state: 'complete', products: [], queriedAt: now, message: 'Complete',
    }], [machine]);
    expect(previous.state).toBe('not-observed');
    expect(previous.binding.stigVersionId).toBe('release');
    expect(previous.observedAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(outside.state).toBe('observed');
  });
  it('never reconciles removals from incremental scans', async () => {
    const { ds, previous } = fixture();
    await persistProductInventory(ds as never, [{
      source: 'azure-resources', state: 'complete', products: [], queriedAt: now, message: 'Complete',
    }], [machine], { since: now });
    expect(previous.state).toBe('observed');
  });
});
