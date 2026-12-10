import { DataSource } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { runPowerStigAudit } from '../scanning/powerStigRunner';
import { parseStigResults } from '../scanning/dscResultParser';
import { runOpenScapScan } from '../scanning/openScapRunner';
import { logger } from '../utils/logger';
import { recomputeMachineCompliance } from './machineCompliance';
import { ApplicableStig, isOperatingSystemBenchmark, resolveApplicableStigs } from './stigApplicability';
import { isPowerStigVersionSupported, isPowerStigProductVersionSupported } from '../scanning/powerStigSupport';
import { reapplyAllForMachine } from './manualAnswers';
import { approvedScapContent } from '../scanning/scapContent';
import { StigVersionEntity } from '../models/StigVersion';
import { machineProducts, productAssessmentProblem, verifyPowerStigProductAssessment } from './productCoverage';
import { PublisherProvenanceError } from '../stigs/publisherProvenance';

export {
  benchmarkAppliesToMachine,
  isOperatingSystemBenchmark,
  resolveApplicableStigs,
} from './stigApplicability';
export type { ApplicableStig } from './stigApplicability';

export interface AssessmentSummary {
  attempted: number;
  completed: number;
  failed: number;
  skipped: number;
}

function descriptor(value: string | undefined): string {
  return (value ?? '').toLowerCase().replace(/[_-]+/g, ' ');
}

export function getBenchmarkAssessmentSupport(
  benchmark: Pick<ApplicableStig['benchmark'], 'benchmarkId' | 'title' | 'category'> & Partial<Pick<ApplicableStig['benchmark'], 'platform'>>,
  version?: string | null,
  hasApprovedScapContent = false,
  hasReviewedProduct = false,
): { supported: true; reason: null } | { supported: false; reason: string } {
  if (!isOperatingSystemBenchmark(benchmark)) {
    if (!version) return { supported: false, reason: 'No imported release is available for assessment' };
    if (/\bwindows\b/i.test(benchmark.platform ?? '') && hasReviewedProduct
      && isPowerStigProductVersionSupported(benchmark.benchmarkId, version)) {
      return { supported: true, reason: null };
    }
    if (!/\blinux\b/i.test(benchmark.platform ?? '')) {
      return { supported: false, reason: 'No verified automatic evaluator for this non-OS platform; discovery is not guest compliance' };
    }
    if (!hasReviewedProduct) return { supported: false, reason: 'Non-OS Linux assessment requires reviewed exact-release product inventory applicability and host scope' };
    return hasApprovedScapContent ? { supported: true, reason: null }
      : { supported: false, reason: 'Non-OS Linux assessment requires approved executable SCAP content for the exact release and reviewed inventory binding' };
  }
  if (!version) return { supported: false, reason: 'No imported release is available for assessment' };
  if (descriptor(`${benchmark.benchmarkId} ${benchmark.title}`).includes('windows')) {
    return isPowerStigVersionSupported(benchmark.benchmarkId, version)
      ? { supported: true, reason: null }
      : { supported: false, reason: `PowerSTIG does not yet support ${benchmark.benchmarkId} ${version}; current rules remain unevaluated` };
  }
  if (hasApprovedScapContent) return { supported: true, reason: null };
  return {
    supported: false,
    reason: 'Linux reassessment requires a verified executable SCAP data stream/profile; imported manual STIG packages cannot supply it',
  };
}

export async function getReleaseAssessmentSupport(
  ds: DataSource,
  benchmark: ApplicableStig['benchmark'],
  version: StigVersionEntity,
  machine?: MachineEntity,
) {
  try {
    if (!isOperatingSystemBenchmark(benchmark)) {
      if (!machine) {
        return getBenchmarkAssessmentSupport(benchmark, version.version);
      }
      const products = await machineProducts(ds, machine.id);
      const product = products.find((p) => p.binding?.stigVersionId === version.id);
      if (!product) return { supported: false as const, reason: 'No reviewed product inventory binding for this exact release' };
      if (machine.osType.toLowerCase() === 'windows') {
        const problem = await verifyPowerStigProductAssessment(ds, benchmark, version, machine, product, products);
        return problem ? { supported: false as const, reason: problem } : { supported: true as const, reason: null };
      }
      if (product.resourceId.toLowerCase() !== machine.resourceId?.toLowerCase()
        || product.binding!.benchmarkId !== benchmark.id) {
        return { supported: false as const, reason: 'Reviewed product inventory does not match the exact Azure/Arc assessment target and benchmark' };
      }
      const problem = productAssessmentProblem(product, products);
      if (problem) return { supported: false as const, reason: problem };
      const content = await approvedScapContent(ds, version.id);
      const exactContent = !!content && product.binding!.scapConfigurationHash === content.configurationHash;
      return getBenchmarkAssessmentSupport(benchmark, version.version, exactContent, true);
    }
    const support = getBenchmarkAssessmentSupport(benchmark, version.version);
    if (support.supported || descriptor(`${benchmark.benchmarkId} ${benchmark.title}`).includes('windows')
      || !isOperatingSystemBenchmark(benchmark)) return support;
    return getBenchmarkAssessmentSupport(benchmark, version.version, !!await approvedScapContent(ds, version.id));
  } catch (error) {
    if (error instanceof PublisherProvenanceError) {
      return { supported: false as const, reason: `Publisher verification blocks automatic assessment: ${error.message}` };
    }
    throw error;
  }
}

async function assessMachineStig(
  dataSource: DataSource,
  machine: MachineEntity,
  applicable: ApplicableStig,
  triggeredBy = 'comprehensive-scan',
): Promise<void> {
  const { benchmark, version } = applicable;
  const scanRepo = dataSource.getRepository(ScanEntity);
  const scan = await scanRepo.save(scanRepo.create({
    machineId: machine.id,
    machineName: machine.name,
    subscriptionId: machine.subscriptionId,
    resourceGroupName: machine.resourceGroupName,
    triggeredBy,
    scanType: 'stig-assessment',
    status: 'running',
    startedAt: new Date(),
  }));

  try {
    const support = await getReleaseAssessmentSupport(dataSource, benchmark, version, machine);
    if (!support.supported) throw new Error(support.reason);
    const machineOs = descriptor(`${machine.osType} ${machine.osVersion ?? ''}`);
    if (machineOs.includes('windows')) {
      const result = await runPowerStigAudit({
        machineId: machine.id,
        machineName: machine.name,
        resourceGroupName: machine.resourceGroupName,
        subscriptionId: machine.subscriptionId,
        benchmarkId: benchmark.benchmarkId,
        stigVersion: version.version,
        osType: machine.osType,
        isArcConnected: machine.isArcConnected,
        resourceId: machine.resourceId,
        location: machine.location,
      });
      if (result.status !== 'succeeded' || !result.rawOutput) {
        throw new Error(result.error || `PowerSTIG assessment ${result.status}`);
      }
      const parsed = await parseStigResults({
        rawOutput: result.rawOutput,
        machineId: machine.id,
        stigVersionId: version.id,
        runCommandJobId: result.jobId,
      }, dataSource);
      if (parsed.rulesProcessed === 0) throw new Error('PowerSTIG returned no matching rule results');
      scan.totalControls = parsed.rulesProcessed;
      scan.openFindings = parsed.failCount;
      scan.compliantControls = parsed.passCount;
    } else {
      const content = await approvedScapContent(dataSource, version.id);
      if (!content) throw new Error('No approved executable SCAP content/profile for this exact STIG release');
      await runOpenScapScan(machine, scan, content, dataSource);
    }
    await reapplyAllForMachine(dataSource, machine);
    scan.status = 'completed';
  } catch (error: any) {
    scan.status = 'failed';
    scan.errorMessage = String(error?.message ?? error).slice(0, 2000);
    throw error;
  } finally {
    scan.completedAt = new Date();
    await scanRepo.save(scan);
    machine.lastScanDate = new Date();
    await recomputeMachineCompliance(dataSource, machine);
  }
}

export async function assessApplicableStigs(
  dataSource: DataSource,
  machines: MachineEntity[],
  benchmarkId?: string,
  versionName?: string,
): Promise<AssessmentSummary> {
  return withAssessmentLock(dataSource, () =>
    assessApplicableStigsUnlocked(dataSource, machines, benchmarkId, versionName),
  );
}

async function assessApplicableStigsUnlocked(
  dataSource: DataSource,
  machines: MachineEntity[],
  benchmarkId?: string,
  versionName?: string,
): Promise<AssessmentSummary> {
  const summary: AssessmentSummary = { attempted: 0, completed: 0, failed: 0, skipped: 0 };
  for (const machine of machines) {
    const applicableStigs = await resolveApplicableStigs(dataSource, machine, benchmarkId, versionName);
    if (machine.status === 'offline') {
      summary.skipped += applicableStigs.length;
      continue;
    }
    for (const applicable of applicableStigs) {
      summary.attempted++;
      try {
        await assessMachineStig(dataSource, machine, applicable);
        summary.completed++;
      } catch (error: any) {
        summary.failed++;
        logger.error(
          `[STIGAssessment] ${machine.name}/${applicable.benchmark.benchmarkId} failed: ${error?.message ?? error}`,
        );
      }
    }
  }
  return summary;
}

export class AssessmentBusyError extends Error {
  constructor() {
    super('Another remote STIG assessment is running; retry after it completes');
    this.name = 'AssessmentBusyError';
  }
}

export async function assessRequiredStig(
  ds: DataSource,
  machine: MachineEntity,
  applicable: ApplicableStig,
): Promise<void> {
  return withAssessmentLock(ds, () => assessMachineStig(ds, machine, applicable, 'baseline-reassessment'));
}

async function withAssessmentLock<T>(ds: DataSource, action: () => Promise<T>): Promise<T> {
  const runner = ds.createQueryRunner();
  await runner.connect();
  let acquired = false;
  try {
    const rows: Array<{ acquired: boolean }> = await runner.query(
      'SELECT pg_try_advisory_lock($1) AS acquired', [739_842_333],
    );
    acquired = rows[0]?.acquired === true;
    if (!acquired) throw new AssessmentBusyError();
    return await action();
  } finally {
    try {
      if (acquired) await runner.query('SELECT pg_advisory_unlock($1)', [739_842_333]);
    } finally {
      await runner.release();
    }
  }
}
