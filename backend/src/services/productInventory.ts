import { DataSource, EntityManager } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { ProductEntity } from '../models/Product';
import { AuditLogEntity } from '../models/AuditLog';
import { ScanOptions } from '../connectors/baseConnector';
import { discoverProducts, InventoryFeed } from './productDiscovery';
import { randomUUID } from 'crypto';

/** Match assessment lock -> answer lock ordering, without holding the answer lock while waiting for a scan. */
export async function productMutationTransaction<T>(ds: DataSource, action: (manager: EntityManager) => Promise<T>): Promise<T> {
  return ds.transaction(async (manager) => {
    await manager.query('SELECT pg_advisory_xact_lock($1)', [739_842_333]);
    await manager.query('SELECT pg_advisory_xact_lock($1)', [739_842_335]);
    return action(manager);
  });
}

export async function persistProductInventory(
  ds: DataSource, feeds: InventoryFeed[], machines: MachineEntity[], options: ScanOptions = {},
): Promise<void> {
  const subscriptionIds = [...new Set(options.subscriptionIds?.length ? options.subscriptionIds
    : machines.map((m) => m.subscriptionId).concat(process.env.AZURE_SUBSCRIPTION_ID ?? '').filter(Boolean))];
  const inScope = (p: Partial<ProductEntity>) =>
    subscriptionIds.some((s) => s.toLowerCase() === p.subscriptionId?.toLowerCase())
    && (!options.resourceGroupNames?.length || options.resourceGroupNames.some((g) => g.toLowerCase() === p.resourceGroupName?.toLowerCase()))
    && (!options.resourceIds?.length || options.resourceIds.some((id) => id.toLowerCase() === p.resourceId?.toLowerCase()));
  await productMutationTransaction(ds, async (manager) => {
    const repo = manager.getRepository(ProductEntity);
    const old = await repo.find();
    const identity = (p: Partial<ProductEntity>) =>
      `${p.source}\n${p.resourceId!.toLowerCase()}\n${p.instanceKey}`;
    const byIdentity = new Map(old.map((p) => [identity(p), p]));
    for (const feed of feeds) {
      const snapshot = (p: Partial<ProductEntity>) => ({
        resourceId: p.resourceId, instanceKey: p.instanceKey, kind: p.kind,
        name: p.name, version: p.version, publisher: p.publisher, state: p.state,
        observedAt: p.observedAt, queriedAt: p.queriedAt, message: p.message,
      });
      const before = old.filter((p) => p.source === feed.source && inScope(p)).map(snapshot);
      const changed: Array<Partial<ProductEntity>> = [];
      const products = feed.products.filter(inScope);
      const seen = new Set<string>();
      for (const row of products) {
        const key = `${row.resourceId!.toLowerCase()}\n${row.instanceKey}`;
        if (seen.has(key)) throw new Error('Duplicate product instance in inventory feed');
        seen.add(key);
        const existing = byIdentity.get(identity(row));
        const updated = repo.create({ ...existing, ...row });
        await repo.save(updated);
        changed.push(updated);
      }
      // Resource Graph absence is only a not-observed state, never proof of guest uninstallation.
      if (feed.state === 'complete' && !options.since) {
        for (const previous of old.filter((p) => p.source === feed.source && p.kind !== 'feed' && inScope(p))) {
          if (!seen.has(`${previous.resourceId.toLowerCase()}\n${previous.instanceKey}`)) {
            previous.state = 'not-observed';
            previous.queriedAt = feed.queriedAt;
            previous.message = 'Not present in the last complete authorized-scope resource query; retained for review, not automatically Not Applicable.';
            await repo.save(previous);
            changed.push(previous);
          }
        }
      }
      const scopes = [
        ...machines.filter(inScope).map((m) => ({
          resourceId: m.resourceId, machineId: m.id, subscriptionId: m.subscriptionId, resourceGroupName: m.resourceGroupName,
        })),
        ...subscriptionIds.map((id) => ({ resourceId: `/subscriptions/${id}`, machineId: null, subscriptionId: id, resourceGroupName: '' })),
      ];
      for (const scope of scopes) {
        const previous = byIdentity.get(identity({ source: feed.source, resourceId: scope.resourceId, instanceKey: '__feed__' }));
        const availability = repo.create({
          ...previous, ...scope, source: feed.source, instanceKey: '__feed__', kind: 'feed',
          name: `${feed.source} availability`, state: feed.state === 'complete' ? 'observed' : feed.state,
          observedAt: null, queriedAt: feed.queriedAt, raw: {}, message: feed.message,
        });
        await repo.save(availability);
        changed.push(availability);
      }
      await manager.getRepository(AuditLogEntity).save(manager.getRepository(AuditLogEntity).create({
        action: 'product.inventory.collected', actor: 'system', targetType: 'inventory-feed', targetId: feed.source,
        actorRole: 'inventory-reader', ipAddress: 'system', correlationId: randomUUID(),
        result: feed.state === 'error' ? 'Error' : 'Success',
        before: { observations: before }, after: { observations: changed.map(snapshot) },
        details: { state: feed.state, records: products.length, subscriptions: subscriptionIds, message: feed.message },
      }));
    }
  });
}

export async function refreshProductInventory(ds: DataSource, machines: MachineEntity[], options: ScanOptions = {}) {
  const feeds = await discoverProducts(machines, options);
  await persistProductInventory(ds, feeds, machines, options);
  return feeds.map(({ products, ...feed }) => ({ ...feed, count: products.length }));
}
