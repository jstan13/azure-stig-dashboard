import { Router, json } from 'express';
import { z } from 'zod';
import { AppDataSource, mockStore } from '../database/dataSource';
import { requirePermission, resolveRoles, scopeByMachineParam } from '../middleware/authz';
import { permittedGlobally } from '../auth/can';
import { recordAudit } from '../auth';
import { ProductEntity } from '../models/Product';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { ScapContentEntity } from '../models/ScapContent';
import { AuditLogEntity } from '../models/AuditLog';
import { isOperatingSystemBenchmark } from '../services/stigApplicability';
import { productAssessmentProblem, productCoverage, productSignature, verifyPowerStigProductAssessment } from '../services/productCoverage';
import { normalizeInventoryRows } from '../services/productDiscovery';
import { productMutationTransaction, refreshProductInventory } from '../services/productInventory';
import { createError } from '../middleware/errorHandler';
import { isPublisherVerifiedScapContent } from '../scanning/scapContent';
import { POWERSTIG_MODULE_VERSION, isPowerStigProductVersionSupported } from '../scanning/powerStigSupport';
import { PublisherProvenanceError } from '../stigs/publisherProvenance';

const router = Router();
const mock = () => process.env.MOCK_MODE === 'true';
const inventoryIds = z.object({
  subscriptionIds: z.array(z.string().uuid()).min(1).max(100).optional(),
}).strict();
export const productBindingInput = z.object({
  benchmarkId: z.string().uuid(), stigVersionId: z.string().uuid(),
  inventorySignature: z.string().regex(/^[a-f0-9]{64}$/),
  notes: z.string().trim().min(20).max(4000), scope: z.enum(['host', 'instance']),
  scapConfigurationHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  powerStigModuleVersion: z.literal(POWERSTIG_MODULE_VERSION).nullable().optional(),
  approvalConfirmed: z.literal(true),
}).strict().refine((value) => !(value.scapConfigurationHash && value.powerStigModuleVersion), 'Select only one automatic evaluator');
export const productReviewReason = z.object({ reason: z.string().trim().min(20).max(4000) }).strict();

export function mockProductInventory(machines: MachineEntity[]): ProductEntity[] {
  const queriedAt = new Date();
  return [
    ...normalizeInventoryRows(machines.map((m) => ({
      id: m.resourceId, name: m.name, type: m.isArcConnected ? 'microsoft.hybridcompute/machines' : 'microsoft.compute/virtualmachines',
    })), 'azure-resources', machines, queriedAt).map((p, index) => ({ ...p, id: `mock-resource-${index}`, binding: null } as ProductEntity)),
    ...machines.map((m) => ({
      id: `mock-feed-${m.id}`, resourceId: m.resourceId, machineId: m.id,
      subscriptionId: m.subscriptionId, resourceGroupName: m.resourceGroupName,
      source: 'machine-inventory', instanceKey: '__feed__', name: 'Machine Inventory availability',
      kind: 'feed', state: 'incomplete', message: 'Mock inventory has no verified guest collection; installed products are unknown.',
      observedAt: null, queriedAt, version: null, publisher: null, binding: null, raw: {},
    } as ProductEntity)),
  ];
}

function response(products: ProductEntity[]) {
  return {
    data: products.map((p) => productCoverage(p, products)),
    boundary: 'Inventory is not compliance evidence. Unmapped, stale, unavailable and unsupported products remain Not Reviewed. Azure Policy/Defender cloud posture is not guest compliance.',
    supportedEvaluators: [
      'OS: pinned PowerSTIG 4.30 exact supported Windows OS releases; approved exact-release Linux SCAP.',
      'Non-OS Linux: explicitly reviewed current versioned Azure/Arc software inventory, single host-wide scope, unchanged approved executable SCAP configuration with exact-release mappings.',
      'Windows browsers: explicitly reviewed host-wide Chrome V2R10/V2R11, Edge V2R3/V2R4 and Firefox V6R6/V6R7 using preinstalled pinned PowerSTIG 4.30.0; current publisher-verified release proof required. Firefox requires the standard 64-bit Program Files installation and passing autoconfiguration prerequisites. No implicit activation.',
      'No built-in arbitrary vendor, instance-scoped, or Azure PaaS guest evaluator. Azure resource types are inventoried without inventing STIG mappings.',
    ],
  };
}

router.get('/releases', requirePermission('stig:import'), async (_req, res, next) => {
  try {
    if (mock()) return res.json({ data: [], message: 'Persistent reviewed applicability is unavailable in mock mode' });
    const [benchmarks, packs] = await Promise.all([
      AppDataSource.getRepository(StigBenchmarkEntity).find({ where: { active: true }, relations: ['versions'] }),
      AppDataSource.getRepository(ScapContentEntity).find({ where: { status: 'approved' }, select: {
        id: true, stigVersionId: true, configurationHash: true, profileId: true, kind: true,
        publisherProvenance: true, sha256: true, sourceUrl: true,
      } }),
    ]);
    return res.json({ data: benchmarks.filter((b) => !isOperatingSystemBenchmark(b)).flatMap((b) => b.versions.map((v) => ({
      benchmarkId: b.id, benchmarkIdentifier: b.benchmarkId, title: b.title, platform: b.platform,
      stigVersionId: v.id, version: v.version, status: v.status,
      powerStigModuleVersion: /\bwindows\b/i.test(b.platform ?? '') && v.publisherProvenance?.state === 'verified'
        && isPowerStigProductVersionSupported(b.benchmarkId, v.version) ? POWERSTIG_MODULE_VERSION : null,
      content: packs.filter((p) => p.stigVersionId === v.id && isPublisherVerifiedScapContent(p)),
    }))) });
  } catch (error) { return next(error); }
});

router.get('/machine/:machineId', requirePermission('dashboard:read', scopeByMachineParam()), async (req, res, next) => {
  try {
    const machineId = z.string().uuid().parse(req.params.machineId);
    if (mock()) {
      const machine = mockStore.machines.find((m) => m.id === machineId);
      if (!machine) return res.status(404).json({ error: 'Machine not found' });
      return res.json(response(mockProductInventory([machine as MachineEntity])));
    }
    const machine = await AppDataSource.getRepository(MachineEntity).findOneBy({ id: machineId });
    if (!machine) return res.status(404).json({ error: 'Machine not found' });
    const products = await AppDataSource.getRepository(ProductEntity).find({ where: { machineId }, order: { name: 'ASC' } });
    return res.json(response(products));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid machine ID' });
    return next(error);
  }
});

router.get('/', requirePermission('dashboard:read'), async (req, res, next) => {
  try {
    const roles = await resolveRoles(req.principal!);
    if (!permittedGlobally(roles, 'dashboard:read')) return res.status(403).json({ error: 'Global inventory requires global dashboard read access' });
    const page = z.coerce.number().int().min(1).max(100000).parse(req.query.page ?? 1);
    const pageSize = z.coerce.number().int().min(1).max(200).parse(req.query.pageSize ?? 100);
    if (mock()) {
      const products = mockProductInventory(mockStore.machines as MachineEntity[]);
      return res.json({ ...response(products.slice((page - 1) * pageSize, page * pageSize)), total: products.length, page, pageSize });
    }
    const [products, total] = await AppDataSource.getRepository(ProductEntity).findAndCount({
      order: { name: 'ASC', id: 'ASC' }, skip: (page - 1) * pageSize, take: pageSize,
    });
    // This listing does not advertise an executable candidate from a partial page of siblings.
    const body = response(products);
    return res.json({
      ...body, data: body.data.map((p) => ({
        ...p, evaluator: 'not-evaluated',
        assessmentReason: `${p.assessmentReason}. Use the machine-scoped view to validate all sibling instances before evaluation.`,
      })), total, page, pageSize,
    });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid inventory pagination' });
    return next(error);
  }
});

router.post('/discover', requirePermission('collection:manage'), json({ limit: '16kb' }), async (req, res, next) => {
  try {
    const input = inventoryIds.parse(req.body ?? {});
    if (mock()) return res.json({ mode: 'mock', feeds: [], message: 'Deterministic mock inventory; no Azure requests or guest execution' });
    const machines = await AppDataSource.getRepository(MachineEntity).find({ where: { isActive: true } });
    const feeds = await refreshProductInventory(AppDataSource, machines, input);
    await recordAudit(req, { action: 'product.inventory.refreshed', entityType: 'inventory', entityId: 'azure-arc', result: 'Success', after: feeds });
    return res.json({ feeds, remoteExecution: false });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid inventory scope', details: error.issues });
    return next(error);
  }
});

router.put('/:productId/applicability', requirePermission('stig:import'), json({ limit: '16kb' }), async (req, res, next) => {
  try {
    const productId = z.string().uuid().parse(req.params.productId);
    const input = productBindingInput.parse(req.body);
    if (mock()) return res.status(409).json({ error: 'Reviewed applicability requires a persistent inventory database; mock discovery does not create approvals' });
    const actor = req.principal?.upn || req.principal?.objectId;
    if (!actor) return res.status(403).json({ error: 'Authenticated reviewer required' });
    const result = await productMutationTransaction(AppDataSource, async (db) => {
      const repo = db.getRepository(ProductEntity);
      const product = await repo.findOne({ where: { id: productId }, lock: { mode: 'pessimistic_write' } });
      if (!product || product.kind === 'feed') throw createError('Product not found', 404, 'NOT_FOUND');
      if (productSignature(product) !== input.inventorySignature) throw createError('Inventory identity changed; review the new observation', 409, 'INVENTORY_CHANGED');
      const benchmark = await db.getRepository(StigBenchmarkEntity).findOne({
        where: { id: input.benchmarkId, active: true }, relations: ['versions'],
      });
      if (!benchmark || isOperatingSystemBenchmark(benchmark)
        || !benchmark.versions.some((v) => v.id === input.stigVersionId)) {
        throw createError('Select an exact imported non-OS benchmark release', 400, 'VALIDATION_ERROR');
      }
      const before = product.binding;
      const { approvalConfirmed: _confirmed, ...binding } = input;
      product.binding = { ...binding, reviewedBy: actor, reviewedAt: new Date().toISOString() };
      if (input.powerStigModuleVersion) {
        const machine = product.machineId ? await db.getRepository(MachineEntity).findOneBy({ id: product.machineId }) : null;
        if (!machine) throw createError('PowerSTIG browser assessment requires a linked Azure or Arc Windows host', 400, 'VALIDATION_ERROR');
        const siblings = await repo.find({ where: { machineId: machine.id } });
        const version = benchmark.versions.find((v) => v.id === input.stigVersionId)!;
        const problem = await verifyPowerStigProductAssessment(db, benchmark, version, machine, product, siblings);
        if (problem) throw createError(problem, 400, 'VALIDATION_ERROR');
      } else if (input.scapConfigurationHash) {
        const machine = product.machineId ? await db.getRepository(MachineEntity).findOneBy({ id: product.machineId }) : null;
        if (!machine || machine.resourceId.toLowerCase() !== product.resourceId.toLowerCase()) {
          throw createError('Automatic product assessment requires an exact linked Azure or Arc Linux host', 400, 'VALIDATION_ERROR');
        }
        const siblings = await repo.find({ where: { machineId: machine.id } });
        const problem = productAssessmentProblem(product, siblings);
        const content = await db.getRepository(ScapContentEntity).findOneBy({
          stigVersionId: input.stigVersionId, status: 'approved', configurationHash: input.scapConfigurationHash,
        });
        if (problem || !machine || machine.osType.toLowerCase() !== 'linux'
          || !/\blinux\b/i.test(benchmark.platform ?? '') || !content || !isPublisherVerifiedScapContent(content)) {
          throw createError(problem ?? 'Automatic product assessment requires a Linux host/platform and publisher-verified approved exact-release SCAP configuration', 400, 'VALIDATION_ERROR');
        }
      }
      await repo.save(product);
      await db.getRepository(AuditLogEntity).save(db.getRepository(AuditLogEntity).create({
        action: 'product.applicability.reviewed', actor, actorRole: 'content-reviewer',
        targetType: 'product', targetId: product.id, result: 'Success',
        before: { binding: before }, after: { binding: product.binding },
        correlationId: req.headers['x-correlation-id']?.toString() ?? null, ipAddress: req.ip,
      }));
      return productCoverage(product, await repo.find({ where: { resourceId: product.resourceId } }));
    });
    await recordAudit(req, {
      action: 'product.applicability.reviewed', entityType: 'product', entityId: productId,
      result: 'Success', after: result.binding,
    });
    return res.json(result);
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid exact-release applicability review', details: error.issues });
    if (error instanceof PublisherProvenanceError) return next(createError(error.message, 400, 'PUBLISHER_VERIFICATION_REQUIRED'));
    return next(error);
  }
});

router.delete('/:productId/applicability', requirePermission('stig:import'), json({ limit: '16kb' }), async (req, res, next) => {
  try {
    const productId = z.string().uuid().parse(req.params.productId);
    const { reason } = productReviewReason.parse(req.body);
    if (mock()) return res.status(409).json({ error: 'Applicability review requires persistent inventory' });
    const actor = req.principal?.upn || req.principal?.objectId;
    if (!actor) return res.status(403).json({ error: 'Authenticated reviewer required' });
    await productMutationTransaction(AppDataSource, async (db) => {
      const repo = db.getRepository(ProductEntity);
      const product = await repo.findOne({ where: { id: productId }, lock: { mode: 'pessimistic_write' } });
      if (!product) throw createError('Product not found', 404, 'NOT_FOUND');
      const before = product.binding;
      product.binding = null;
      await repo.save(product);
      await db.getRepository(AuditLogEntity).save(db.getRepository(AuditLogEntity).create({
        action: 'product.applicability.withdrawn', actor, actorRole: 'content-reviewer',
        targetType: 'product', targetId: product.id, result: 'Success',
        before: { binding: before }, after: { binding: null, reason },
        correlationId: req.headers['x-correlation-id']?.toString() ?? null, ipAddress: req.ip,
      }));
    });
    await recordAudit(req, {
      action: 'product.applicability.withdrawn', entityType: 'product', entityId: productId,
      result: 'Success', after: { reason },
    });
    return res.json({ applicability: 'unknown', assessmentStatus: 'not_reviewed', findingsPreserved: true });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Provide a valid product ID and withdrawal reason (20–4000 characters)' });
    return next(error);
  }
});

export default router;
