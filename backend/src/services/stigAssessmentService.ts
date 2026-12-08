import { DataSource } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { runPowerStigAudit } from '../scanning/powerStigRunner';
import { parseStigResults } from '../scanning/dscResultParser';
import { runOpenScapScan } from '../scanning/openScapRunner';
import { logger } from '../utils/logger';
import { recomputeMachineCompliance } from './machineCompliance';
import { ApplicableStig, isOperatingSystemBenchmark, resolveApplicableStigs } from './stigApplicability';
import { isPowerStigVersionSupported } from '../scanning/powerStigSupport';
import { reapplyAllForMachine } from './manualAnswers';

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
  benchmark: Pick<ApplicableStig['benchmark'], 'benchmarkId' | 'title' | 'category'>,
  version?: string | null,
): { supported: true; reason: null } | { supported: false; reason: string } {
  if (!isOperatingSystemBenchmark(benchmark)) {
    return { supported: false, reason: 'Automatic applicability and assessment are currently limited to OS benchmarks' };
  }
  if (!version) return { supported: false, reason: 'No imported release is available for assessment' };
  if (descriptor(`${benchmark.benchmarkId} ${benchmark.title}`).includes('windows')) {
    return isPowerStigVersionSupported(benchmark.benchmarkId, version)
      ? { supported: true, reason: null }
      : { supported: false, reason: `PowerSTIG does not yet support ${benchmark.benchmarkId} ${version}; current rules remain unevaluated` };
  }
  return {
    supported: false,
    reason: 'Linux reassessment requires a verified executable SCAP data stream/profile; imported manual STIG packages cannot supply it',
  };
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
    const support = getBenchmarkAssessmentSupport(benchmark, version.version);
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
      if (!benchmark.sourceUrl) throw new Error('Linux STIG has no benchmark content URL');
      await runOpenScapScan(machine, scan, {
        benchmarkXccdfUrl: benchmark.sourceUrl,
        profileName: 'xccdf_mil.disa.stig_profile_CAT_I_II_III',
        stigVersionId: version.id,
        dataStream: benchmark.benchmarkId,
      }, dataSource);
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
