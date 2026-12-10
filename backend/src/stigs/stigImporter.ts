/**
 * STIG Importer
 *
 * Orchestrates the full pipeline: catalog lookup → download → parse → upsert to DB.
 * Used both on initial install and for quarterly updates.
 *
 * In MOCK_MODE it loads STIG content from the bundled docs/example-mapping.json
 * rather than calling DISA.
 */

import { DataSource, EntityManager } from 'typeorm';
import axios from 'axios';
import crypto from 'crypto';
import { unzipSync } from 'fflate';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { AuditLogEntity } from '../models/AuditLog';
import { downloadStigZip } from './xccdfDownloader';
import { parseXccdf, ParsedBenchmark } from './xccdfParser';
import {
  CatalogEntry, fetchStigCatalog, filterCatalog, normaliseVersionString,
} from './stigCatalog';
import { rebuildControlMappings } from '../data/controlMappingSeeder';
import { POWERSTIG_MODULE_VERSION } from '../scanning/powerStigSupport';
import { compareStigVersions, isCompatibleBenchmarkIdentity, validateRelease } from './releaseValidation';
import { logger } from '../utils/logger';
import {
  persistPublisherManifest, provenanceSummary, resolveConfiguredPublisherArtifact,
  verifyConfiguredPublisherArtifact, VerifiedPublisherArtifact,
} from './publisherProvenance';

export interface ImportOptions {
  /** Which benchmark titles to import (substring-matched against DISA catalog). */
  benchmarkTitles?: string[];
  /** Force re-import even if the same version is already installed. */
  force?: boolean;
  /** Parse only; do not write to the database. */
  dryRun?: boolean;
  /** Data source to write to. If omitted, import is parsed only (dry run). */
  dataSource?: DataSource;
  /** Require the downloaded archive to match the package that was staged and reviewed. */
  expectedHash?: string;
  expectedBenchmarkId?: string;
  expectedVersion?: string;
  replacesBenchmarkId?: string;
}

export interface ImportResult {
  benchmarkId: string;
  title: string;
  version: string;
  controlsImported: number;
  controlsUpdated: number;
  skipped: boolean;
  error?: string;
}

const POWERSTIG_PACKAGE_VERSION = POWERSTIG_MODULE_VERSION;
const DEFAULT_POWERSTIG_PACKAGE_URL =
  `https://www.powershellgallery.com/api/v2/package/PowerSTIG/${POWERSTIG_PACKAGE_VERSION}`;
const POWERSTIG_SERVER_2022_MS_XCCDF =
  'StigData/Archive/Windows.Server.2022/U_MS_Windows_Server_2022_MS_STIG_V2R8_Manual-xccdf.xml';

export async function importPowerStigServer2022MemberServer(
  dataSource: DataSource,
): Promise<ImportResult> {
  const packageUrl = process.env.POWERSTIG_PACKAGE_URL || DEFAULT_POWERSTIG_PACKAGE_URL;
  const declared = await resolveConfiguredPublisherArtifact(packageUrl, 'powerstig-package');
  logger.info(`[STIGImporter] Downloading PowerSTIG ${POWERSTIG_PACKAGE_VERSION}`);
  const response = await axios.get(packageUrl, {
    responseType: 'arraybuffer',
    timeout: 120_000,
    maxContentLength: 200 * 1024 * 1024,
    maxBodyLength: 200 * 1024 * 1024,
    maxRedirects: 0,
    headers: { 'User-Agent': 'azure-stig-dashboard/1.0' },
  });
  const publisherProvenance = await verifyConfiguredPublisherArtifact({
    sourceUrl: packageUrl, sha256: crypto.createHash('sha256').update(Buffer.from(response.data)).digest('hex'),
    benchmarkId: 'MS_Windows_Server_2022_MS_STIG', version: 'V2R8', kind: 'powerstig-package',
  }, declared.envelope);
  const entries = unzipSync(new Uint8Array(response.data), {
    filter: (entry) => entry.name === POWERSTIG_SERVER_2022_MS_XCCDF,
  });
  const xccdf = entries[POWERSTIG_SERVER_2022_MS_XCCDF];
  if (!xccdf) {
    throw new Error(
      `PowerSTIG ${POWERSTIG_PACKAGE_VERSION} does not contain ${POWERSTIG_SERVER_2022_MS_XCCDF}`,
    );
  }

  const parsed = parseXccdf(Buffer.from(xccdf).toString('utf-8'), { strict: true });
  if (parsed.benchmarkId !== 'MS_Windows_Server_2022_MS_STIG' || parsed.version !== 'V2R8') {
    throw new Error(`Unexpected embedded PowerSTIG benchmark ${parsed.benchmarkId} ${parsed.version}`);
  }
  const sha256 = crypto.createHash('sha256').update(xccdf).digest('hex');
  return persistParsedBenchmark(
    parsed,
    sha256,
    `PowerSTIG-${POWERSTIG_PACKAGE_VERSION}/${POWERSTIG_SERVER_2022_MS_XCCDF}`,
    publisherProvenance,
    dataSource,
    packageUrl,
  );
}

export async function importStigs(options: ImportOptions = {}): Promise<ImportResult[]> {
  const results: ImportResult[] = [];

  const requestedTitles = options.benchmarkTitles?.filter(Boolean);
  logger.info(`[STIGImporter] Starting import for ${requestedTitles?.length ?? 'all'} benchmark(s)`);

  // 1. Fetch catalog
  const catalog = await fetchStigCatalog();
  const matching = requestedTitles?.length
    ? filterCatalog(catalog, requestedTitles)
    : catalog.entries;

  if (matching.length === 0) {
    throw new Error('No matching benchmarks found in the DISA catalog');
  }

  logger.info(`[STIGImporter] Found ${matching.length} matching benchmarks`);

  // 2. For each match, download + parse + persist
  for (const entry of matching) {
    try {
      const result = await importCatalogEntry(entry, options);
      results.push(result);
    } catch (err: any) {
      const version = normaliseVersionString(entry.version);
      logger.error(`[STIGImporter] Failed to import "${entry.title}": ${err.message}`);
      results.push({
        benchmarkId: '',
        title: entry.title,
        version,
        controlsImported: 0,
        controlsUpdated: 0,
        skipped: false,
        error: err.message,
      });
    }
  }

  logger.info(`[STIGImporter] Import complete. ${results.filter((r) => !r.skipped && !r.error).length} benchmarks updated.`);
  return results;
}

export async function importCatalogEntry(
  entry: CatalogEntry,
  options: ImportOptions,
): Promise<ImportResult> {
  const version = normaliseVersionString(entry.version);
  const ds = options.dataSource;

  // Check if already installed
  if (ds && !options.expectedHash && !options.expectedBenchmarkId && !options.expectedVersion) {
    const benchmarkRepo = ds.getRepository(StigBenchmarkEntity);
    const existing = await benchmarkRepo.findOne({
      where: { title: entry.title },
      relations: ['versions'],
    });

    if (existing && !options.force) {
      const alreadyHave = existing.versions?.find((v) => v.version === version);
      if (alreadyHave && alreadyHave.status === 'active') {
        logger.info(`[STIGImporter] Skipping "${entry.title}" ${version} — already active`);
        return {
          benchmarkId: existing.benchmarkId,
          title: entry.title,
          version,
          controlsImported: 0,
          controlsUpdated: 0,
          skipped: true,
        };
      }
    }
  }

  // Download + parse
  const { xccdfXml, sha256, filename, publisherProvenance } = await downloadStigZip(
    entry.downloadUrl,
    options.expectedHash,
  );
  if (options.expectedHash && sha256 !== options.expectedHash) {
    throw new Error(
      `Staged package hash changed: expected ${options.expectedHash}, received ${sha256}`,
    );
  }
  const parsed = parseXccdf(xccdfXml, { strict: true });
  validateRelease(parsed, {
    benchmarkId: options.expectedBenchmarkId,
    version: options.expectedVersion || version,
  });
  const verified = await verifyConfiguredPublisherArtifact({
    sourceUrl: entry.downloadUrl, sha256, kind: 'stig-archive',
    benchmarkId: parsed.benchmarkId, version: parsed.version,
  }, publisherProvenance?.envelope);

  if (!ds) {
    // Dry run
    return {
      benchmarkId: parsed.benchmarkId,
      title: parsed.title,
      version: parsed.version,
      controlsImported: parsed.controls.length,
      controlsUpdated: 0,
      skipped: false,
    };
  }

  return persistParsedBenchmark(parsed, sha256, filename, verified, ds, entry.downloadUrl, options.replacesBenchmarkId);
}

async function persistRelease(
  parsed: ParsedBenchmark,
  sha256: string,
  filename: string,
  proof: VerifiedPublisherArtifact,
  manager: EntityManager,
  sourceUrl?: string,
  replacesBenchmarkId?: string,
): Promise<{ versionId: string; result: ImportResult }> {
  const benchmarkRepo = manager.getRepository(StigBenchmarkEntity);
  const versionRepo = manager.getRepository(StigVersionEntity);
  const controlRepo = manager.getRepository(ControlEntity);
  const auditRepo = manager.getRepository(AuditLogEntity);
  const verified = await verifyConfiguredPublisherArtifact({
    sourceUrl: proof.sourceUrl, sha256: proof.artifactSha256, kind: proof.kind,
    benchmarkId: parsed.benchmarkId, version: parsed.version,
  }, proof.envelope);
  await persistPublisherManifest(manager, verified);

  let replaced = replacesBenchmarkId
    ? await benchmarkRepo.findOne({ where: { id: replacesBenchmarkId } })
    : null;
  if (replacesBenchmarkId && !replaced) throw new Error('Replaced benchmark no longer exists');
  const identities = [...new Set([parsed.benchmarkId, ...(replaced ? [replaced.benchmarkId] : [])])].sort();
  for (const identity of identities) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`stig:${identity}`]);
  }
  if (replaced) {
    replaced = await benchmarkRepo.findOne({ where: { id: replaced.id } });
    if (!replaced || !isCompatibleBenchmarkIdentity(replaced, parsed)) {
      throw new Error('Replacement is not the same verified Windows benchmark family');
    }
    if (replaced.latestInstalledVersion && compareStigVersions(parsed.version, replaced.latestInstalledVersion) <= 0) {
      throw new Error('Benchmark identity replacement must be a newer release');
    }
  }

  // Upsert benchmark
  let benchmark = await benchmarkRepo.findOne({ where: { benchmarkId: parsed.benchmarkId } });
  if (benchmark?.latestInstalledVersion &&
    compareStigVersions(parsed.version, benchmark.latestInstalledVersion) < 0) {
    throw new Error(`Refusing STIG downgrade from ${benchmark.latestInstalledVersion} to ${parsed.version}`);
  }
  if (!benchmark) {
    benchmark = benchmarkRepo.create({
      benchmarkId: parsed.benchmarkId,
      title: parsed.title,
      lastContentUpdate: new Date(),
      active: true,
      category: replaced?.category,
      platform: replaced?.platform,
    });
  }
  benchmark.title = parsed.title;
  benchmark.latestInstalledVersion = parsed.version;
  if (!benchmark.latestAvailableVersion || compareStigVersions(parsed.version, benchmark.latestAvailableVersion) >= 0) {
    benchmark.latestAvailableVersion = parsed.version;
  }
  if (sourceUrl) benchmark.sourceUrl = sourceUrl;
  benchmark.lastContentUpdate = new Date();
  await benchmarkRepo.save(benchmark);

  // Create version record
  let versionRecord = await versionRepo.findOne({
    where: { benchmarkId: benchmark.id, version: parsed.version },
  });
  if (!versionRecord) {
    versionRecord = versionRepo.create({
      benchmarkId: benchmark.id,
      version: parsed.version,
      releaseInfo: parsed.releaseInfo,
      benchmarkDate: parsed.benchmarkDate,
      sourceFilename: filename,
      sourceHash: sha256,
      status: 'parsing',
    });
  } else {
    versionRecord.status = 'parsing';
    versionRecord.sourceHash = sha256;
    versionRecord.sourceFilename = filename;
    versionRecord.releaseInfo = parsed.releaseInfo;
    versionRecord.benchmarkDate = parsed.benchmarkDate;
  }
  versionRecord.publisherProvenance = provenanceSummary(verified);
  await versionRepo.save(versionRecord);

  // Upsert controls
  let imported = 0;
  let updated = 0;
  const BATCH_SIZE = 100;

  for (let i = 0; i < parsed.controls.length; i += BATCH_SIZE) {
    const batch = parsed.controls.slice(i, i + BATCH_SIZE);
    for (const c of batch) {
      const versionedId = `${parsed.benchmarkId}|${parsed.version}|${c.vulnId}`;
      const existing = await controlRepo.findOne({ where: { id: versionedId } });
      if (existing) {
        Object.assign(existing, {
          vulnId: c.vulnId,
          ruleId: c.ruleId,
          stigId: c.stigId,
          groupId: c.groupId,
          title: c.title,
          severity: c.severity,
          description: c.description,
          checkContent: c.checkContent,
          fixText: c.fixText,
          checkType: c.checkType,
          checkParameters: c.checkParameters,
          ccis: c.ccis,
          stigName: c.stigName,
          stigVersionId: versionRecord!.id,
        });
        await controlRepo.save(existing);
        updated++;
      } else {
        await controlRepo.save(
          controlRepo.create({
            ...c,
            id: versionedId,
            stigVersionId: versionRecord!.id,
          }),
        );
        imported++;
      }
    }
  }

  // Mark version active and update counts
  versionRecord.status = 'active';
  versionRecord.ruleCount = parsed.controls.length;
  versionRecord.catICount = parsed.controls.filter((c) => c.severity === 'high').length;
  versionRecord.catIICount = parsed.controls.filter((c) => c.severity === 'medium').length;
  versionRecord.catIIICount = parsed.controls.filter((c) => c.severity === 'low').length;
  await versionRepo.save(versionRecord);

  // Mark previous versions superseded
  const allVersions = await versionRepo.find({ where: { benchmarkId: benchmark.id } });
  for (const v of allVersions) {
    if (v.id !== versionRecord.id && v.status === 'active') {
      v.status = 'superseded';
      await versionRepo.save(v);
    }
  }
  if (replaced && replaced.id !== benchmark.id) {
    replaced.active = false;
    await benchmarkRepo.save(replaced);
    for (const old of await versionRepo.find({ where: { benchmarkId: replaced.id, status: 'active' } })) {
      old.status = 'superseded';
      await versionRepo.save(old);
    }
  }

  // Audit log
  await auditRepo.save(
    auditRepo.create({
      action: 'stig.imported',
      actor: 'system',
      targetId: benchmark.id,
      targetType: 'stig_benchmark',
      details: {
        version: parsed.version,
        controlsImported: imported,
        controlsUpdated: updated,
        totalControls: parsed.controls.length,
        replacesBenchmarkId: replaced?.id,
        publisherProvenance: provenanceSummary(verified),
      },
    }),
  );

  return {
    versionId: versionRecord.id,
    result: {
      benchmarkId: parsed.benchmarkId,
      title: parsed.title,
      version: parsed.version,
      controlsImported: imported,
      controlsUpdated: updated,
      skipped: false,
    },
  };
}

async function persistParsedBenchmark(
  parsed: ParsedBenchmark,
  sha256: string,
  filename: string,
  proof: VerifiedPublisherArtifact,
  ds: DataSource,
  sourceUrl?: string,
  replacesBenchmarkId?: string,
): Promise<ImportResult> {
  validateRelease(parsed);
  const committed = await ds.transaction((manager) =>
    persistRelease(parsed, sha256, filename, proof, manager, sourceUrl, replacesBenchmarkId),
  );

  logger.info(`[STIGImporter] "${parsed.title}" ${parsed.version}: ${committed.result.controlsImported} new, ${committed.result.controlsUpdated} updated controls`);

  // Build out Azure Policy / Defender control mappings for the freshly imported
  // version: direct mappings from the curated file + per-control columns, then
  // transitive expansion across shared NIST 800-53 controls (CCI-derived).
  try {
    const coverage = await rebuildControlMappings(ds, committed.versionId);
    logger.info(
      `[STIGImporter] Control mappings for "${parsed.title}" ${parsed.version}: ` +
      `${coverage.controlsMapped}/${coverage.controlsTotal} controls (${coverage.coveragePercent}%)`,
    );
  } catch (mapErr: any) {
    logger.warn(`[STIGImporter] Control mapping build-out failed: ${mapErr?.message}`);
  }

  return committed.result;
}
