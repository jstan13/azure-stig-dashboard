import { createHash } from 'crypto';
import { DataSource } from 'typeorm';
import { ProductEntity } from '../models/Product';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { MachineEntity } from '../models/Machine';
import { POWERSTIG_MODULE_VERSION, isPowerStigProductVersionSupported } from '../scanning/powerStigSupport';
import { loadVerifiedPublisherArtifact } from '../stigs/publisherProvenance';
import { evidenceFreshnessOf } from './evidenceFreshness';
import type { ApplicableStig } from './stigApplicability';

export function productSignature(p: Pick<ProductEntity, 'source' | 'resourceId' | 'instanceKey' | 'kind' | 'name' | 'version' | 'publisher'>): string {
  return createHash('sha256').update(JSON.stringify([
    p.source, p.resourceId.toLowerCase(), p.instanceKey, p.kind, p.name, p.version, p.publisher,
  ])).digest('hex');
}

export function productBindingIsCurrent(p: ProductEntity): boolean {
  return !!p.binding && p.binding.inventorySignature === productSignature(p);
}

/** Reviewed applicability is retained through feed failures; lack of evidence is not an exclusion. */
export function resolveProductStigs(
  benchmarks: StigBenchmarkEntity[], products: ProductEntity[], _now = new Date(),
): ApplicableStig[] {
  const selected = new Map<string, ApplicableStig>();
  for (const p of products) {
    if (!productBindingIsCurrent(p)) continue;
    const benchmark = benchmarks.find((b) => b.id === p.binding!.benchmarkId && b.active);
    const version = benchmark?.versions.find((v) => v.id === p.binding!.stigVersionId);
    if (benchmark && version) selected.set(version.id, { benchmark, version });
  }
  return [...selected.values()];
}

export function productAssessmentProblem(p: ProductEntity, siblings: ProductEntity[], now = new Date()): string | null {
  if (!productBindingIsCurrent(p)) return 'No reviewed exact-release applicability for this inventory identity';
  if (!p.machineId || !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.(Compute\/virtualMachines|HybridCompute\/machines)\/[^/]+$/i.test(p.resourceId)) {
    return 'Guest assessment requires a linked Azure-native or Arc machine';
  }
  if (p.state !== 'observed' || evidenceFreshnessOf({ status: 'not_reviewed', reviewedAt: p.observedAt }, now).state !== 'current') {
    return 'Product inventory must have a current trustworthy observation (less than 90 days old)';
  }
  if (!p.version) return 'Product version is unknown; no exact installed-product evaluator selection is possible';
  if (p.binding!.scope !== 'host') return 'Instance-scoped evaluators are not supported by host-scoped findings';
  if (siblings.some((s) => s.id !== p.id && s.machineId === p.machineId && s.kind !== 'feed'
    && (s.binding?.stigVersionId === p.binding!.stigVersionId
      || (s.state === 'observed' && s.name.toLowerCase() === p.name.toLowerCase()
        && (s.publisher ?? '').toLowerCase() === (p.publisher ?? '').toLowerCase())))) {
    return 'Multiple product instances or feeds require reconciliation; one host report cannot prove each instance';
  }
  return null;
}

export async function machineProducts(ds: Pick<DataSource, 'getRepository'>, machineId: string): Promise<ProductEntity[]> {
  return ds.getRepository(ProductEntity).find({ where: { machineId } });
}

export async function verifyPowerStigProductAssessment(
  db: Pick<DataSource, 'getRepository'>, benchmark: StigBenchmarkEntity, version: StigVersionEntity,
  machine: MachineEntity, product: ProductEntity, siblings: ProductEntity[],
): Promise<string | null> {
  const problem = productAssessmentProblem(product, siblings);
  if (problem) return problem;
  if (product.machineId !== machine.id || product.resourceId.toLowerCase() !== machine.resourceId?.toLowerCase()
    || product.binding!.benchmarkId !== benchmark.id || product.binding!.stigVersionId !== version.id) {
    return 'Reviewed product inventory does not match the exact Azure/Arc assessment target and release';
  }
  if (machine.osType.toLowerCase() !== 'windows' || !/\bwindows\b/i.test(benchmark.platform ?? '')
    || !['software', 'applications'].includes(product.kind)) {
    return 'PowerSTIG browser assessment requires versioned Windows software inventory on the exact linked Windows host';
  }
  if (product.binding!.powerStigModuleVersion !== POWERSTIG_MODULE_VERSION || product.binding!.scapConfigurationHash) {
    return 'Explicit review of the pinned PowerSTIG browser evaluator is required; no implicit evaluator selection';
  }
  if (!isPowerStigProductVersionSupported(benchmark.benchmarkId, version.version)) {
    return 'The pinned PowerSTIG module does not support this exact browser benchmark and release';
  }
  const proof = version.publisherProvenance;
  if (!proof || !version.sourceHash || proof.artifactSha256 !== version.sourceHash
    || proof.benchmarkId !== benchmark.benchmarkId || proof.version !== version.version
    || !['stig-archive', 'powerstig-package'].includes(proof.kind)) {
    return 'Browser assessment requires publisher-verified exact-release source content';
  }
  await loadVerifiedPublisherArtifact(db, proof, {
    sourceUrl: proof.sourceUrl, sha256: version.sourceHash,
    benchmarkId: benchmark.benchmarkId, version: version.version, kind: proof.kind,
  });
  return null;
}

export function productCoverage(p: ProductEntity, siblings: ProductEntity[], now = new Date()) {
  const problem = productAssessmentProblem(p, siblings, now);
  return {
    ...p, inventorySignature: productSignature(p),
    freshness: evidenceFreshnessOf({ status: 'not_reviewed', reviewedAt: p.observedAt }, now),
    applicability: productBindingIsCurrent(p) ? 'reviewed' : 'unknown',
    assessmentStatus: 'not_reviewed',
    evaluator: !problem && p.binding?.powerStigModuleVersion === POWERSTIG_MODULE_VERSION
      ? 'pinned-exact-release-powerstig-candidate'
      : !problem && p.binding?.scapConfigurationHash ? 'approved-exact-release-scap-candidate' : 'unsupported',
    assessmentReason: problem ?? (p.binding?.powerStigModuleVersion
      ? 'Candidate only: exact Windows browser release, current publisher proof and explicitly pinned evaluator must be revalidated before execution; PowerSTIG must already be installed'
      : p.binding?.scapConfigurationHash
      ? 'Candidate only: Linux target, approved unchanged SCAP content and host scope must be validated before execution; inventory is not compliance evidence'
      : 'No approved exact-release evaluator; inventory is not compliance evidence'),
  };
}
