import { ResourceGraphClient } from '@azure/arm-resourcegraph';
import { LogsQueryClient, LogsQueryResultStatus } from '@azure/monitor-query';
import { azureClientOptions, azureCredential } from '../connectors/azureClientOptions';
import { ScanOptions } from '../connectors/baseConnector';
import { ProductEntity } from '../models/Product';
import { MachineEntity } from '../models/Machine';
import { createHash } from 'crypto';

export interface InventoryFeed {
  source: string;
  state: 'complete' | 'incomplete' | 'error';
  message: string;
  queriedAt: Date;
  products: Partial<ProductEntity>[];
}
type Row = Record<string, any>;
export const RESOURCE_PRODUCT_QUERY = `Resources
| project id, name, type, subscriptionId, resourceGroup, kind, sku
| order by id asc`;
export const GUEST_PRODUCT_QUERY = `guestconfigurationresources
| where type in~ ('microsoft.guestconfiguration/applications',
 'microsoft.guestconfiguration/softwares', 'microsoft.guestconfiguration/windowsroles',
 'microsoft.guestconfiguration/services', 'microsoft.guestconfiguration/daemons')
| project id, name, type, subscriptionId, resourceGroup, properties
| order by id asc`;
export const SOFTWARE_PRODUCT_QUERY = `ConfigurationData
| where ConfigDataType =~ "Software"
| summarize arg_max(TimeGenerated, *) by _ResourceId, SoftwareName, CurrentVersion, Publisher, SoftwareType, Architecture
| project TimeGenerated, _ResourceId, SoftwareName, CurrentVersion, Publisher, SoftwareType, Architecture`;
export const SOFTWARE_REMOVAL_QUERY = `ConfigurationChange
| where ConfigChangeType =~ "Software" and ChangeCategory =~ "Removed"
| summarize TimeGenerated=max(TimeGenerated) by _ResourceId, SoftwareName, Publisher, SoftwareType
| project TimeGenerated, _ResourceId, SoftwareName, Publisher, SoftwareType`;

const resourcePattern = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/[^/]+\/.+$/i;
const hostPattern = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.(Compute\/virtualMachines|HybridCompute\/machines)\/[^/]+$/i;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value: unknown): string | null => typeof value === 'string' && value.length ? value : null;

export function normalizeInventoryRows(
  rows: Row[], source: string, machines: MachineEntity[], queriedAt: Date,
): Partial<ProductEntity>[] {
  const hosts = new Map(machines.map((m) => [m.resourceId.toLowerCase(), m]));
  return rows.map((row) => {
    const logs = source.startsWith('change-tracking:');
    const guest = source === 'machine-inventory';
    const id = text(logs ? row._ResourceId : row.id);
    if (!id) throw new Error('Inventory record is missing its Azure resource identity');
    const resourceId = guest ? id.split(/\/providers\/microsoft\.guestconfiguration\//i)[0] : id;
    const match = resourceId.match(resourcePattern);
    if (!match) throw new Error('Inventory record is not Azure-native or Arc-linked');
    if ((logs || guest) && !hostPattern.test(resourceId)) {
      throw new Error('Guest inventory record is not linked to an Azure VM or Arc machine');
    }
    const host = hosts.get(resourceId.toLowerCase());
    const props = row.properties ?? {};
    const kind = logs ? 'software' : guest ? String(row.type).split('/').pop()! : 'azure-resource';
    // Linux Machine Inventory's schema is not documented as equivalent to Windows applications.
    const windowsApplication = guest && String(row.type).toLowerCase() === 'microsoft.guestconfiguration/applications';
    const name = text(logs ? row.SoftwareName : row.name);
    if (!name) throw new Error('Inventory record has no product identity');
    const version = logs ? text(row.CurrentVersion) : windowsApplication ? text(props.version) : null;
    const publisher = logs ? text(row.Publisher) : windowsApplication ? text(props.publisher) : null;
    const observed = logs ? new Date(row.TimeGenerated) : !guest ? queriedAt : null;
    if (observed && (!Number.isFinite(observed.getTime()) || observed > queriedAt)) {
      throw new Error('Inventory feed returned an invalid or future observation time');
    }
    return {
      resourceId, subscriptionId: match[1], resourceGroupName: match[2], machineId: host?.id ?? null,
      source, kind, instanceKey: logs
        ? digest([name, version, publisher, row.SoftwareType, row.Architecture]) : id.toLowerCase(),
      name, version, publisher, state: 'observed' as const, observedAt: observed, queriedAt,
      message: guest ? 'Collected inventory; source observation time is unavailable. Absence is not proof of removal.' : null,
      raw: logs ? { softwareType: row.SoftwareType ?? null, architecture: row.Architecture ?? null }
        : guest ? props : { resourceType: row.type, kind: row.kind ?? null, sku: row.sku ?? null },
    };
  }).filter((p): p is NonNullable<typeof p> => p !== null);
}

export function applySoftwareRemovalReports(products: Partial<ProductEntity>[], rows: Row[], queriedAt: Date) {
  for (const row of rows) {
    const time = new Date(row.TimeGenerated);
    if (!text(row._ResourceId) || !hostPattern.test(row._ResourceId)
      || !text(row.SoftwareName) || !Number.isFinite(time.getTime()) || time > queriedAt) {
      throw new Error('Invalid software removal identity or observation date');
    }
    for (const product of products) {
      if (product.resourceId?.toLowerCase() !== row._ResourceId.toLowerCase()
        || product.name !== row.SoftwareName || (product.publisher ?? '') !== (text(row.Publisher) ?? '')
        || product.raw?.softwareType !== (row.SoftwareType ?? null)
        || !product.observedAt || product.observedAt > time) continue;
      product.state = 'removal-reported';
      product.message = 'Software removal was reported after this inventory observation. The feed cannot identify the exact removed instance/version; re-inventory before assessment. Not automatically Not Applicable.';
      product.raw = { ...product.raw, removalReportedAt: time.toISOString() };
    }
  }
  return products;
}

export function applySoftwareObservationOrdering(products: Partial<ProductEntity>[]) {
  const key = (p: Partial<ProductEntity>) => JSON.stringify([
    p.resourceId?.toLowerCase(), p.name, p.publisher, p.raw?.softwareType, p.raw?.architecture,
  ]);
  const latest = new Map<string, number>();
  for (const p of products) latest.set(key(p), Math.max(latest.get(key(p)) ?? 0, p.observedAt?.getTime() ?? 0));
  for (const p of products) {
    if (p.state === 'observed' && p.observedAt && p.observedAt.getTime() < latest.get(key(p))!) {
      p.state = 'not-observed';
      p.message = 'A newer observation exists for the same software identity. Replacement versus side-by-side installation is unknown; older versions are retained for review, not assumed currently installed or Not Applicable.';
    }
  }
  return products;
}

export async function collectGraphRows(
  client: Pick<ResourceGraphClient, 'resources'>, subscriptions: string[], query: string,
): Promise<Row[]> {
  const rows: Row[] = [];
  const seen = new Set<string>();
  let skipToken: string | undefined;
  do {
    const result = await client.resources({
      subscriptions, query, options: { resultFormat: 'objectArray', top: 1000, skipToken, allowPartialScopes: false },
    });
    if (!Array.isArray(result.data)) throw new Error('Resource Graph returned an invalid inventory page');
    rows.push(...result.data);
    skipToken = result.skipToken;
    if (skipToken && seen.has(skipToken)) throw new Error('Resource Graph repeated a pagination token');
    if (skipToken) seen.add(skipToken);
    if (!skipToken && String(result.resultTruncated).toLowerCase() === 'true') {
      throw new Error('Resource Graph inventory is truncated without a continuation token');
    }
  } while (skipToken);
  return rows;
}

export async function discoverProducts(
  machines: MachineEntity[], options: ScanOptions = {},
): Promise<InventoryFeed[]> {
  const queriedAt = new Date();
  const subscriptions = [...new Set(options.subscriptionIds?.length ? options.subscriptionIds
    : machines.map((m) => m.subscriptionId).concat(process.env.AZURE_SUBSCRIPTION_ID ?? '').filter(Boolean))];
  if (!subscriptions.length) throw new Error('Product inventory requires an explicit Azure subscription scope');
  const graph = new ResourceGraphClient(azureCredential(), azureClientOptions());
  const feeds: InventoryFeed[] = [];
  for (const [source, query] of [['azure-resources', RESOURCE_PRODUCT_QUERY], ['machine-inventory', GUEST_PRODUCT_QUERY]]) {
    try {
      const rows = await collectGraphRows(graph, subscriptions, query);
      feeds.push({
        source, queriedAt, state: source === 'azure-resources' ? 'complete' : 'incomplete',
        message: source === 'azure-resources'
          ? 'Complete Resource Graph query in the authorized scope; cloud metadata is not guest compliance.'
          : 'Machine Inventory is optional/preview. Query success does not prove enabled collection, completeness, current observations or uninstallation.',
        products: normalizeInventoryRows(rows, source, machines, queriedAt),
      });
    } catch {
      feeds.push({ source, queriedAt, state: 'error', products: [],
        message: 'Inventory query failed or was truncated; prior observations are retained. Check reader permissions, feed availability and Azure diagnostics.' });
    }
  }
  const workspaces = [...new Set((process.env.PRODUCT_INVENTORY_WORKSPACE_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
  if (!workspaces.length) feeds.push({
    source: 'change-tracking', queriedAt, state: 'incomplete', products: [],
    message: 'No existing Change Tracking ConfigurationData workspace configured; guest software coverage is unknown. No agents are installed.',
  });
  for (const workspace of workspaces) {
    const source = `change-tracking:${workspace}`;
    try {
      if (!/^[a-f0-9-]{36}$/i.test(workspace)) throw new Error('Invalid workspace ID');
      const logs = new LogsQueryClient(azureCredential(), azureClientOptions());
      async function query(text: string): Promise<Row[]> {
        const result = await logs.queryWorkspace(workspace, text, { duration: 'P90D' });
        if (result.status !== LogsQueryResultStatus.Success || result.tables.length !== 1) {
          throw new Error('ConfigurationData/ConfigurationChange query incomplete');
        }
        const table = result.tables[0];
        return table.rows.map((values) => Object.fromEntries(table.columnDescriptors.map((c, i) => [c.name, values[i]])));
      }
      const [rows, removals] = await Promise.all([query(SOFTWARE_PRODUCT_QUERY), query(SOFTWARE_REMOVAL_QUERY)]);
      feeds.push({ source, queriedAt, state: 'incomplete',
        message: 'Last software observations and reported removals within 90 days. Change Tracking coverage is not guaranteed; absence is unknown.',
        products: applySoftwareRemovalReports(applySoftwareObservationOrdering(
          normalizeInventoryRows(rows, source, machines, queriedAt),
        ), removals, queriedAt) });
    } catch {
      feeds.push({ source, queriedAt, state: 'error', products: [],
        message: 'ConfigurationData software query failed, unavailable or partial; prior observations are retained.' });
    }
  }
  return feeds;
}
