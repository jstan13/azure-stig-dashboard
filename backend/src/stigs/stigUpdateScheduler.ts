import cron from 'node-cron';
import { DataSource } from 'typeorm';
import { AuditLogEntity } from '../models/AuditLog';
import { logger } from '../utils/logger';
import { startStigReassessmentScheduler } from './stigReassessmentQueue';
import { applyReadyReleases, stageAvailableReleases, StagedReleaseResult } from './stigReleaseService';

const LOCK_ID = 739_842_332;

export function getStigUpdateConfiguration() {
  const enabled = (name: string) => {
    const value = process.env[name]?.trim().toLowerCase();
    if (!value) return true;
    if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
    return value === 'true';
  };
  return {
    checkCron: process.env.STIG_CHECK_CRON || '0 * * * *',
    importCron: process.env.STIG_IMPORT_CRON || process.env.STIG_CHECK_CRON || '0 * * * *',
    autoImport: enabled('STIG_AUTO_IMPORT'),
    reassessmentEnabled: enabled('STIG_REASSESS_ENABLED'),
  };
}

export async function runStigUpdateCycle(
  ds: DataSource,
  activate = getStigUpdateConfiguration().autoImport,
): Promise<StagedReleaseResult[] | null> {
  const runner = ds.createQueryRunner();
  await runner.connect();
  let acquired = false;
  try {
    const rows: Array<{ acquired: boolean }> = await runner.query(
      'SELECT pg_try_advisory_lock($1) AS acquired', [LOCK_ID],
    );
    acquired = rows[0]?.acquired === true;
    if (!acquired) return null;
    const auditRepo = ds.getRepository(AuditLogEntity);
    const previous = await auditRepo.findOne({
      where: { action: 'stig.update.checked' }, order: { timestamp: 'DESC' },
    });
    if (previous?.result === 'Running') {
      previous.result = 'Error';
      previous.details = { ...previous.details, error: 'Update check interrupted before completion', completedAt: new Date().toISOString() };
      await auditRepo.save(previous);
    }
    const audit = await auditRepo.save(auditRepo.create({
      action: 'stig.update.checked',
      actor: 'system',
      result: 'Running',
      details: { activationEnabled: activate, startedAt: new Date().toISOString() },
    }));
    try {
      const results = await stageAvailableReleases(ds);
      const imports = activate ? await applyReadyReleases(ds) : [];
      const errors = [
        ...results.filter((r) => r.error).map((r) => `${r.title}: ${r.error}`),
        ...imports.filter((r) => r.error).map((r) => `${r.title}: ${r.error}`),
      ];
      audit.result = errors.length ? 'Error' : 'Success';
      audit.details = {
        ...audit.details,
        completedAt: new Date().toISOString(),
        checked: results.length,
        applied: imports.filter((r) => !r.error && !r.skipped).length,
        errors,
      };
      await auditRepo.save(audit);
      logger.info(`[STIGScheduler] Checked ${results.length} benchmarks; applied ${audit.details.applied}; errors ${errors.length}`);
      return results;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      audit.result = 'Error';
      audit.details = { ...audit.details, completedAt: new Date().toISOString(), error: message };
      await auditRepo.save(audit);
      throw error;
    }
  } finally {
    try {
      if (acquired) await runner.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
    } finally {
      await runner.release();
    }
  }
}

export function startStigUpdateScheduler(ds: DataSource): void {
  const config = getStigUpdateConfiguration();
  const separateImportSchedule = config.autoImport && config.importCron !== config.checkCron;
  for (const schedule of [config.checkCron, config.importCron]) {
    if (!cron.validate(schedule)) throw new Error(`Invalid STIG update schedule: ${schedule}`);
  }
  const run = (activate: boolean) => {
    void runStigUpdateCycle(ds, activate).catch((error: unknown) =>
      logger.error('[STIGScheduler] Update cycle failed:', error instanceof Error ? error.message : String(error)),
    );
  };
  logger.info(`[STIGScheduler] Discovery ${config.checkCron}; automatic activation ${config.autoImport}; import schedule ${config.importCron}`);
  cron.schedule(config.checkCron, () => run(config.autoImport && !separateImportSchedule));
  if (separateImportSchedule) cron.schedule(config.importCron, () => run(true));
  run(config.autoImport && !separateImportSchedule);
  startStigReassessmentScheduler(ds, config.reassessmentEnabled);
}

/** Manual checks stage packages without granting approval to activate them. */
export async function checkForUpdates(ds: DataSource): Promise<StagedReleaseResult[]> {
  const results = await runStigUpdateCycle(ds, false);
  if (!results) throw new Error('Another STIG update check is already running');
  return results;
}

/** Retained for callers using the previous scheduler API. */
export async function runQuarterlyImport(ds: DataSource): Promise<void> {
  const results = await runStigUpdateCycle(ds, true);
  if (!results) throw new Error('Another STIG update check is already running');
}

export type UpdateCheckResult = StagedReleaseResult;
