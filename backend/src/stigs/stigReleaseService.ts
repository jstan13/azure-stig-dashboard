import { DataSource, In, Not } from 'typeorm';
import { ControlEntity } from '../models/Control';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import {
  StigReleaseCandidateEntity, StigReleaseDiff,
} from '../models/StigReleaseCandidate';
import { StigVersionEntity } from '../models/StigVersion';
import { logger } from '../utils/logger';
import { CatalogEntry, fetchStigCatalog, normaliseVersionString } from './stigCatalog';
import { downloadStigZip } from './xccdfDownloader';
import { importCatalogEntry, ImportResult } from './stigImporter';
import { parseXccdf, ParsedControl } from './xccdfParser';
import { compareStigVersions, isCompatibleBenchmarkIdentity, stigProductKey, validateRelease } from './releaseValidation';
import {
  loadVerifiedPublisherArtifact, persistPublisherManifest, provenanceSummary, verifyConfiguredPublisherArtifact,
} from './publisherProvenance';

export interface StagedReleaseResult {
  benchmarkId: string;
  title: string;
  installedVersion: string;
  availableVersion: string;
  updateAvailable: boolean;
  candidateId?: string;
  error?: string;
}

export function findCatalogEntry(
  benchmark: StigBenchmarkEntity,
  entries: CatalogEntry[],
): CatalogEntry | undefined {
  const installedKey = stigProductKey(benchmark.title);
  const matches = entries.filter((entry) => stigProductKey(entry.title) === installedKey);
  if (matches.length > 1) throw new Error(`Ambiguous DISA catalog match for ${benchmark.title}`);
  return matches[0];
}

function controlFingerprint(control: ParsedControl | ControlEntity): string {
  return JSON.stringify({
    ruleId: control.ruleId,
    stigId: control.stigId,
    title: control.title,
    severity: control.severity,
    description: control.description,
    checkContent: control.checkContent,
    fixText: control.fixText,
    ccis: control.ccis ?? [],
  });
}

export function compareControls(
  installed: ControlEntity[],
  available: ParsedControl[],
): StigReleaseDiff {
  const oldByVuln = new Map(installed.map((control) => [control.vulnId, control]));
  const newByVuln = new Map(available.map((control) => [control.vulnId, control]));
  const added = [...newByVuln.keys()].filter((id) => !oldByVuln.has(id)).sort();
  const removed = [...oldByVuln.keys()].filter((id) => !newByVuln.has(id)).sort();
  const changed: string[] = [];
  const severityChanged: string[] = [];

  for (const [vulnId, current] of newByVuln) {
    const previous = oldByVuln.get(vulnId);
    if (!previous) continue;
    if (controlFingerprint(previous) !== controlFingerprint(current)) changed.push(vulnId);
    if (previous.severity !== current.severity) severityChanged.push(vulnId);
  }

  return { added, removed, changed: changed.sort(), severityChanged: severityChanged.sort() };
}

export async function stageAvailableReleases(
  dataSource: DataSource,
): Promise<StagedReleaseResult[]> {
  const catalog = await fetchStigCatalog();
  const benchmarkRepo = dataSource.getRepository(StigBenchmarkEntity);
  const versionRepo = dataSource.getRepository(StigVersionEntity);
  const controlRepo = dataSource.getRepository(ControlEntity);
  const candidateRepo = dataSource.getRepository(StigReleaseCandidateEntity);
  const installed = await benchmarkRepo.find({ where: { active: true } });
  const results: StagedReleaseResult[] = [];

  for (const benchmark of installed) {
    const installedVersion = benchmark.latestInstalledVersion || 'none';
    let availableVersion = installedVersion;
    let candidate: StigReleaseCandidateEntity | null = null;
    try {
      const entry = findCatalogEntry(benchmark, catalog.entries);
      if (!entry) throw new Error(`No exact DISA catalog match for ${benchmark.title}`);
      availableVersion = normaliseVersionString(entry.version);
      const updateAvailable = !benchmark.latestInstalledVersion
        ? compareStigVersions(availableVersion, availableVersion) === 0
        : compareStigVersions(availableVersion, installedVersion) > 0;

      benchmark.latestAvailableVersion = updateAvailable ? availableVersion : installedVersion;
      await benchmarkRepo.save(benchmark);
      await candidateRepo.update({
        benchmarkId: benchmark.id,
        version: Not(availableVersion),
        status: In(['ready', 'approved', 'failed']),
      }, { status: 'dismissed', errorMessage: 'Superseded or withdrawn catalog release' });

      if (!updateAvailable) {
        results.push({
          benchmarkId: benchmark.benchmarkId,
          title: benchmark.title,
          installedVersion,
          availableVersion,
          updateAvailable: false,
        });
        continue;
      }

      candidate = await candidateRepo.findOne({
        where: { benchmarkId: benchmark.id, version: availableVersion },
      });
      if (!candidate || candidate.status === 'failed' || !candidate.publisherProvenance) {
        candidate = await candidateRepo.save(candidateRepo.create({
          ...candidate,
          benchmarkId: benchmark.id,
          title: benchmark.title,
          version: availableVersion,
          downloadUrl: entry.downloadUrl,
          filename: entry.filename,
          sourceHash: candidate?.sourceHash || '',
          validatedBenchmarkId: null,
          publisherProvenance: null,
          status: 'failed',
          errorMessage: 'Package validation has not completed',
        }));
        const download = await downloadStigZip(entry.downloadUrl);
        const parsed = parseXccdf(download.xccdfXml, { strict: true });
        validateRelease(parsed, { version: availableVersion });
        if (!isCompatibleBenchmarkIdentity(benchmark, parsed)) {
          throw new Error(`Benchmark mismatch: expected ${benchmark.benchmarkId}, received ${parsed.benchmarkId}`);
        }
        const proof = await verifyConfiguredPublisherArtifact({
          sourceUrl: entry.downloadUrl, sha256: download.sha256, kind: 'stig-archive',
          benchmarkId: parsed.benchmarkId, version: parsed.version,
        }, download.publisherProvenance?.envelope);
        await persistPublisherManifest(dataSource, proof);
        const activeVersion = await versionRepo.findOne({
          where: { benchmarkId: benchmark.id, version: installedVersion, status: 'active' },
        });
        const activeControls = activeVersion
          ? await controlRepo.find({ where: { stigVersionId: activeVersion.id } })
          : [];
        const diff = compareControls(activeControls, parsed.controls);
        candidate = candidateRepo.create({
          ...candidate,
          benchmarkId: benchmark.id,
          title: benchmark.title,
          version: availableVersion,
          releaseDate: entry.releaseDate ? new Date(entry.releaseDate) : null,
          downloadUrl: entry.downloadUrl,
          filename: download.filename,
          sourceHash: download.sha256,
          publisherProvenance: provenanceSummary(proof),
          validatedBenchmarkId: parsed.benchmarkId,
          status: 'ready',
          addedRules: diff.added.length,
          removedRules: diff.removed.length,
          changedRules: diff.changed.length,
          severityChanges: diff.severityChanged.length,
          diff,
          approvedBy: null,
          approvedAt: null,
          appliedAt: null,
          errorMessage: null,
        });
        candidate = await candidateRepo.save(candidate);
      } else {
        await loadVerifiedPublisherArtifact(dataSource, candidate.publisherProvenance, {
          sourceUrl: candidate.downloadUrl, sha256: candidate.sourceHash, kind: 'stig-archive',
          benchmarkId: candidate.validatedBenchmarkId || benchmark.benchmarkId, version: candidate.version,
        });
      }

      results.push({
        benchmarkId: benchmark.benchmarkId,
        title: benchmark.title,
        installedVersion,
        availableVersion,
        updateAvailable: true,
        candidateId: candidate.id,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`[STIGRelease] Could not stage "${benchmark.title}": ${message}`);
      if (candidate) {
        candidate.status = 'failed';
        candidate.errorMessage = message;
        await candidateRepo.save(candidate);
      }
      results.push({
        benchmarkId: benchmark.benchmarkId,
        title: benchmark.title,
        installedVersion,
        availableVersion,
        updateAvailable: availableVersion !== installedVersion,
        candidateId: candidate?.id,
        error: message,
      });
    }
  }

  return results;
}

export async function listReleaseCandidates(
  dataSource: DataSource,
): Promise<StigReleaseCandidateEntity[]> {
  return dataSource.getRepository(StigReleaseCandidateEntity).find({
    where: { status: In(['ready', 'approved', 'importing', 'failed']) },
    order: { discoveredAt: 'DESC' },
  });
}

export async function applyReleaseCandidate(
  dataSource: DataSource,
  candidateId: string,
  actor: string,
): Promise<ImportResult> {
  const repo = dataSource.getRepository(StigReleaseCandidateEntity);
  const runner = dataSource.createQueryRunner();
  await runner.connect();
  let acquired = false;
  try {
    const rows: Array<{ acquired: boolean }> = await runner.query(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired', [`stig-release:${candidateId}`],
    );
    acquired = rows[0]?.acquired === true;
    if (!acquired) throw new Error('STIG release is already being applied');
    const candidate = await repo.findOne({ where: { id: candidateId } });
    if (!candidate) throw new Error('Staged STIG release not found');
    if (!['ready', 'approved', 'failed', 'importing'].includes(candidate.status)) {
      throw new Error(`STIG release is ${candidate.status} and cannot be applied`);
    }
    if (!/^[a-f0-9]{64}$/i.test(candidate.sourceHash)) {
      throw new Error('STIG release has no validated package hash; stage it again before applying');
    }
    const benchmark = await dataSource.getRepository(StigBenchmarkEntity).findOne({
      where: { id: candidate.benchmarkId },
    });
    if (!benchmark) throw new Error('The staged benchmark no longer exists');
    const validatedBenchmarkId = candidate.validatedBenchmarkId || benchmark.benchmarkId;
    try {
      await loadVerifiedPublisherArtifact(dataSource, candidate.publisherProvenance, {
        sourceUrl: candidate.downloadUrl, sha256: candidate.sourceHash, kind: 'stig-archive',
        benchmarkId: validatedBenchmarkId, version: candidate.version,
      });
    } catch (error) {
      candidate.status = 'failed';
      candidate.errorMessage = error instanceof Error ? error.message : String(error);
      await repo.save(candidate);
      throw error;
    }
    if (!benchmark.active) {
      if (!['importing', 'failed'].includes(candidate.status)) throw new Error('The staged benchmark is no longer active');
      const replacement = await dataSource.getRepository(StigBenchmarkEntity).findOne({
        where: { benchmarkId: validatedBenchmarkId },
      });
      if (!replacement) throw new Error('Interrupted activation has no matching replacement benchmark');
      const committed = await dataSource.getRepository(StigVersionEntity).findOne({
        where: { benchmarkId: replacement.id, version: candidate.version },
      });
      if (!committed || !['active', 'superseded'].includes(committed.status) || committed.sourceHash !== candidate.sourceHash) {
        throw new Error('Interrupted activation has no matching committed replacement');
      }
      candidate.status = 'applied';
      candidate.appliedAt = committed.importedAt;
      candidate.errorMessage = null;
      await repo.save(candidate);
      return {
        benchmarkId: validatedBenchmarkId, title: replacement.title, version: candidate.version,
        controlsImported: 0, controlsUpdated: 0, skipped: true,
      };
    }

    candidate.status = 'approved';
    candidate.approvedBy = actor;
    candidate.approvedAt = new Date();
    candidate.errorMessage = null;
    await repo.save(candidate);

    candidate.status = 'importing';
    await repo.save(candidate);
    let committed = false;
    try {
      const result = await importCatalogEntry({
        title: candidate.title,
        version: candidate.version,
        releaseDate: candidate.releaseDate?.toISOString() ?? '',
        downloadUrl: candidate.downloadUrl,
        filename: candidate.filename,
        type: 'STIG',
      }, {
        dataSource,
        expectedHash: candidate.sourceHash,
        expectedBenchmarkId: validatedBenchmarkId,
        expectedVersion: candidate.version,
        replacesBenchmarkId: validatedBenchmarkId !== benchmark.benchmarkId ? benchmark.id : undefined,
      });
      if (result.error) throw new Error(result.error);
      if (result.benchmarkId !== validatedBenchmarkId || result.version !== candidate.version) {
        throw new Error('Imported release does not match the staged release');
      }
      committed = true;
      candidate.status = 'applied';
      candidate.appliedAt = new Date();
      await repo.save(candidate);
      return result;
    } catch (error: any) {
      candidate.status = committed ? 'importing' : 'failed';
      candidate.errorMessage = error.message;
      await repo.save(candidate);
      throw error;
    }
  } finally {
    try {
      if (acquired) await runner.query('SELECT pg_advisory_unlock(hashtext($1))', [`stig-release:${candidateId}`]);
    } finally {
      await runner.release();
    }
  }
}

export async function applyReadyReleases(dataSource: DataSource): Promise<ImportResult[]> {
  const candidates = await dataSource.getRepository(StigReleaseCandidateEntity).find({
    where: { status: In(['ready', 'approved', 'importing', 'failed']) },
  });
  const results: ImportResult[] = [];
  for (const candidate of candidates) {
    const benchmark = await dataSource.getRepository(StigBenchmarkEntity).findOne({
      where: { id: candidate.benchmarkId },
    });
    if (!benchmark || (benchmark.active && candidate.status === 'failed') ||
        (!benchmark.active && !['importing', 'failed'].includes(candidate.status)) ||
        (benchmark.active && candidate.version !== benchmark.latestAvailableVersion)) continue;
    try {
      results.push(await applyReleaseCandidate(dataSource, candidate.id, 'scheduler'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`[STIGRelease] Could not apply ${candidate.title}/${candidate.version}: ${message}`);
      results.push({
        benchmarkId: benchmark.benchmarkId,
        title: candidate.title,
        version: candidate.version,
        controlsImported: 0,
        controlsUpdated: 0,
        skipped: false,
        error: message,
      });
    }
  }
  return results;
}
