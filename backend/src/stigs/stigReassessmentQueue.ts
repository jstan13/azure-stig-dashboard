import cron from 'node-cron';
import { DataSource, In, LessThanOrEqual } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { ProductEntity } from '../models/Product';
import { StigAssessmentJobEntity } from '../models/StigAssessmentJob';
import { assessRequiredStig, AssessmentBusyError, getBenchmarkAssessmentSupport, getReleaseAssessmentSupport } from '../services/stigAssessmentService';
import { linuxTargetProblem } from '../scanning/openScapRunner';
import { ApplicableStig, resolveRequiredStigs } from '../services/stigApplicability';
import { logger } from '../utils/logger';

const LOCK_ID = 739_842_334;
const RETRY_MS = 60 * 60 * 1000;

export function reassessmentBlockReason(machine: MachineEntity, applicable: ApplicableStig): string | null {
  if (machine.status === 'offline') return 'Machine is offline; awaiting connectivity';
  return getBenchmarkAssessmentSupport(applicable.benchmark, applicable.version.version).reason;
}

/** Reconciliation also repairs an activation interrupted before work was enqueued. */
export async function reconcileStigAssessmentJobs(ds: DataSource): Promise<void> {
  const benchmarks = await ds.getRepository(StigBenchmarkEntity).find({
    where: { active: true }, relations: ['versions'],
  });
  const machines = await ds.getRepository(MachineEntity).find({ where: { isActive: true } });
  const products = await ds.getRepository(ProductEntity).find({ where: { machineId: In(machines.map((machine) => machine.id)) } });
  const repo = ds.getRepository(StigAssessmentJobEntity);
  const jobs: Array<{ machineId: string; stigVersionId: string }> = [];
  for (const machine of machines) {
    for (const applicable of resolveRequiredStigs(benchmarks, machine, products.filter((product) => product.machineId === machine.id))) {
      jobs.push({ machineId: machine.id, stigVersionId: applicable.version.id });
    }
  }
  for (let i = 0; i < jobs.length; i += 500) {
    await repo.createQueryBuilder().insert().values(jobs.slice(i, i + 500)).orIgnore().execute();
  }
  await ds.query(`
    UPDATE "stig_assessment_jobs"
    SET "status" = $1, "errorMessage" = $2, "updatedAt" = now()
    WHERE "status" = ANY($3::varchar[])
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset($4::jsonb)
          AS required("machineId" uuid, "stigVersionId" uuid)
        WHERE required."machineId" = "stig_assessment_jobs"."machineId"
          AND required."stigVersionId" = "stig_assessment_jobs"."stigVersionId"
      )
  `, [
    'superseded',
    'Machine is inactive or this release is no longer its required baseline',
    ['pending', 'blocked', 'failed', 'running'],
    JSON.stringify(jobs),
  ]);
}

export async function processStigAssessmentJob(
  ds: DataSource,
  job: StigAssessmentJobEntity,
  now = new Date(),
): Promise<void> {
  const repo = ds.getRepository(StigAssessmentJobEntity);
  try {
    const machine = await ds.getRepository(MachineEntity).findOne({ where: { id: job.machineId } });
    if (!machine || !machine.isActive) {
      job.status = 'superseded';
      job.errorMessage = 'Machine no longer exists or is inactive';
      await repo.save(job);
      return;
    }
    const [benchmarks, products] = await Promise.all([
      ds.getRepository(StigBenchmarkEntity).find({ where: { active: true }, relations: ['versions'] }),
      ds.getRepository(ProductEntity).find({ where: { machineId: machine.id } }),
    ]);
    const applicable = resolveRequiredStigs(benchmarks, machine, products).find((s) => s.version.id === job.stigVersionId);
    if (!applicable) {
      job.status = 'superseded';
      job.errorMessage = 'This release is no longer the required baseline for this machine';
      await repo.save(job);
      return;
    }
    const support = await getReleaseAssessmentSupport(ds, applicable.benchmark, applicable.version, machine);
    const blocked = machine.status === 'offline' ? 'Machine is offline; awaiting connectivity'
      : support.reason ?? (machine.osType.toLowerCase() === 'linux' ? linuxTargetProblem(machine) : null);
    if (blocked) {
      job.status = 'blocked';
      job.errorMessage = blocked;
      job.nextAttemptAt = new Date(now.getTime() + RETRY_MS);
      await repo.save(job);
      logger.warn(`[STIGQueue] ${machine.name}: ${blocked}`);
      return;
    }
    job.status = 'running';
    job.startedAt = now;
    job.completedAt = null;
    job.errorMessage = null;
    job.attempts++;
    job.nextAttemptAt = new Date(now.getTime() + RETRY_MS);
    await repo.save(job);
    await assessRequiredStig(ds, machine, applicable);
    job.status = 'completed';
    job.completedAt = new Date();
    job.errorMessage = null;
  } catch (error) {
    job.status = error instanceof AssessmentBusyError ? 'pending' : 'failed';
    job.errorMessage = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
    job.nextAttemptAt = new Date(Date.now() + (error instanceof AssessmentBusyError ? 60_000 : RETRY_MS));
    logger.error(`[STIGQueue] ${job.machineId}/${job.stigVersionId}: ${job.errorMessage}`);
  }
  await repo.save(job);
}

export async function runStigReassessments(ds: DataSource): Promise<void> {
  const runner = ds.createQueryRunner();
  await runner.connect();
  let acquired = false;
  try {
    const rows: Array<{ acquired: boolean }> = await runner.query(
      'SELECT pg_try_advisory_lock($1) AS acquired', [LOCK_ID],
    );
    acquired = rows[0]?.acquired === true;
    if (!acquired) return;
    await reconcileStigAssessmentJobs(ds);
    const jobs = await ds.getRepository(StigAssessmentJobEntity).find({
      where: {
        status: In(['pending', 'blocked', 'failed', 'running']),
        nextAttemptAt: LessThanOrEqual(new Date()),
      },
      order: { nextAttemptAt: 'ASC', createdAt: 'ASC' },
      take: 5,
    });
    for (const job of jobs) await processStigAssessmentJob(ds, job);
  } finally {
    try {
      if (acquired) await runner.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    } finally {
      await runner.release();
    }
  }
}

export function startStigReassessmentScheduler(ds: DataSource, enabled: boolean): void {
  if (!enabled) {
    logger.warn('[STIGQueue] Automatic baseline reassessment is disabled');
    return;
  }
  const run = () => {
    void runStigReassessments(ds).catch((error: unknown) =>
      logger.error('[STIGQueue] Worker failed:', error instanceof Error ? error.message : String(error)),
    );
  };
  cron.schedule('* * * * *', run);
  run();
}
