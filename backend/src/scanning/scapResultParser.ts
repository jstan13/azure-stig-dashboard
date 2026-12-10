import { DataSource } from 'typeorm';
import { FindingEntity } from '../models/Finding';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { ControlEntity } from '../models/Control';
import { AuditLogEntity } from '../models/AuditLog';
import { ScapContentEntity } from '../models/ScapContent';
import { StigVersionEntity } from '../models/StigVersion';
import { answerTransaction } from '../services/assessmentHierarchy';
import { shouldReplaceFinding } from './sourceFidelity';
import { child, descendants, parseScapXml } from './scapXml';
import { isPublisherVerifiedScapContent, sha256 } from './scapContent';

const RESULT_MAP: Record<string, string> = {
  pass: 'not_a_finding', fail: 'open', notapplicable: 'not_applicable',
  notchecked: 'not_reviewed', notselected: 'not_reviewed', informational: 'not_reviewed',
  error: 'not_reviewed', unknown: 'not_reviewed',
};

export interface ScapResultOptions {
  content: ScapContentEntity;
  selectedRuleIds: string[];
  knownRuleIds: string[];
  arfBlobUrl: string;
  targetHostnames: string[];
  completedAt: Date;
}

function reportTime(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?$/.test(value ?? '')) {
    throw new Error('ARF assessment timestamp is not an XML dateTime');
  }
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new Error('ARF assessment timestamp has an invalid calendar date');
  }
  // The runner explicitly sets TZ=UTC; OpenSCAP versions may omit the UTC suffix.
  return new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`);
}

export function validateScapReport(xml: string, scan: ScanEntity, options: ScapResultOptions) {
  const root = parseScapXml(xml, 32 * 1024 * 1024);
  if (root.name !== 'asset-report-collection' || root.namespace !== 'http://scap.nist.gov/schema/asset-reporting-format/1.1') {
    throw new Error('Expected an OpenSCAP ARF asset-report-collection');
  }
  const reports = child(root, 'reports');
  const results = reports ? descendants(reports, 'TestResult') : [];
  if (results.length !== 1) throw new Error('ARF must contain exactly one TestResult');
  const result = results[0];
  if (!['http://checklists.nist.gov/xccdf/1.2', 'http://checklists.nist.gov/xccdf/1.1'].includes(result.namespace)) {
    throw new Error('Invalid ARF XCCDF result namespace');
  }
  if (result.children.some((n) => ['benchmark', 'profile', 'target', 'rule-result'].includes(n.name) && n.namespace !== result.namespace)
    || descendants(result, 'rule-result').some((n) => n.children.some((c) => c.name === 'result' && c.namespace !== result.namespace))) {
    throw new Error('Ambiguous ARF result element namespaces');
  }
  if (result.children.filter((n) => n.name === 'benchmark').length !== 1
    || result.children.filter((n) => n.name === 'profile').length !== 1
    || child(result, 'benchmark')?.attrs.id !== options.content.benchmarkId
    || child(result, 'profile')?.attrs.idref !== options.content.profileId) {
    throw new Error('ARF benchmark/profile identity does not match approved content');
  }
  const targets = result.children.filter((n) => n.name === 'target').map((n) => n.text.toLowerCase());
  if (!targets.length || !targets.some((t) => options.targetHostnames.some((h) => h.toLowerCase() === t))) {
    throw new Error('ARF target identity does not match the assessed host');
  }
  const start = reportTime(result.attrs['start-time']), end = reportTime(result.attrs['end-time']);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())
    || start > end || start.getTime() < scan.startedAt.getTime() - 300000
    || end.getTime() > options.completedAt.getTime()) {
    throw new Error('ARF assessment timestamps are invalid or outside this run');
  }
  const seen = new Set<string>();
  const expected = new Set(options.selectedRuleIds);
  const known = new Set(options.knownRuleIds);
  const rows = result.children.filter((n) => n.name === 'rule-result').map((n) => {
    const ruleId = n.attrs.idref;
    const resultNodes = n.children.filter((c) => c.name === 'result');
    const raw = resultNodes[0]?.text;
    if (!known.has(ruleId) || (!expected.has(ruleId) && raw !== 'notselected')
      || seen.has(ruleId) || resultNodes.length !== 1 || !RESULT_MAP[raw]) {
      throw new Error('ARF contains invalid, duplicate, or unexpected rule results');
    }
    seen.add(ruleId);
    return {
      ruleId, rawResult: raw, status: RESULT_MAP[raw],
      messages: n.children.filter((c) => c.name === 'message').map((c) => c.text).join('\n').slice(0, 16000),
    };
  });
  if (!rows.length || [...expected].some((id) => !seen.has(id))) {
    throw new Error('ARF contains no rule results or is a partial report');
  }
  return { rows, checkedAt: end };
}

export async function parseScapResults(
  arfXml: string, machine: MachineEntity, scan: ScanEntity, dataSource: DataSource,
  options: ScapResultOptions,
): Promise<void> {
  if (scan.machineId !== machine.id) throw new Error('SCAP scan identity does not belong to the assessed machine');
  const { rows, checkedAt } = validateScapReport(arfXml, scan, options);
  const content = options.content;
  if (!content.mappings.length) throw new Error('Approved SCAP content has no exact-release mappings');
  const reportSha256 = sha256(arfXml);
  const counts = await answerTransaction(dataSource, async (db) => {
    const approved = await db.getRepository(ScapContentEntity).findOne({
      where: { id: content.id, status: 'approved', configurationHash: content.configurationHash },
      lock: { mode: 'pessimistic_read' },
    });
    if (!approved) throw new Error('SCAP content approval was revoked or changed during assessment');
    if (!isPublisherVerifiedScapContent(approved)) throw new Error('Executable SCAP publisher verification is required before ingesting a new assessment');
    const version = await db.getRepository(StigVersionEntity).findOne({
      where: { id: content.stigVersionId }, relations: ['benchmark'],
    });
    if (!version?.benchmark) throw new Error('Imported SCAP release/benchmark identity is missing');
    if (version.sourceHash !== content.releaseSourceHash) throw new Error('Imported release identity changed after SCAP approval');
    const controls = await db.getRepository(ControlEntity).find({ where: { stigVersionId: content.stigVersionId } });
    // Validate the entire mapping before the first write.
    const mapped = content.mappings.map((m) => {
      const control = controls.find((c) => c.id === m.controlId);
      const row = rows.find((r) => r.ruleId === m.sourceRuleId);
      if (!control || !row || control.ruleId !== m.ruleId || control.stigId !== m.stigId || control.vulnId !== m.vulnId) {
        throw new Error('Approved SCAP exact-release mapping no longer matches imported controls');
      }
      return { control, row };
    });
    const repo = db.getRepository(FindingEntity);
    for (const { control, row } of mapped) {
      const existing = await repo.findOne({ where: { machineId: machine.id, controlId: control.id } });
      const previousCheckedAt: unknown = existing?.evidence?.checkedAt;
      const previousDate = existing?.reviewedAt
        ?? (typeof previousCheckedAt === 'string' ? new Date(previousCheckedAt) : undefined);
      if (existing && (existing.manualAnswerScope || !shouldReplaceFinding(existing.sourceType, 'openscap')
        || (previousDate && previousDate >= checkedAt))) continue;
      const evidence = {
        scanId: scan.id, stigVersionId: version.id, checkedAt: checkedAt.toISOString(),
        arfBlobUrl: options.arfBlobUrl, reportSha256,
        contentId: content.id, contentSha256: content.sha256, configurationHash: content.configurationHash,
        sourceUrl: content.sourceUrl, contentKind: content.kind,
        publisherProvenance: approved.publisherProvenance,
        approvedBy: content.approvedBy, approvedAt: content.approvedAt.toISOString(),
        releaseSourceHash: content.releaseSourceHash, profileId: content.profileId,
        dataStreamId: content.dataStreamId, sourceRuleId: row.ruleId, rawResult: row.rawResult,
      };
      const mappingChain = {
        source: 'openscap', sourceRef: `${content.id}:${scan.id}`, vulnNum: control.vulnId,
        ruleId: control.ruleId, cciRefs: control.ccis ?? [], nistControls: [],
        stigBenchmarkId: version.benchmark.benchmarkId, stigBenchmarkVersion: version.version,
        benchmarkSha256: content.releaseSourceHash, mappedAt: new Date().toISOString(),
        mappedBy: 'approved-scap-exact-release@1',
      };
      const finding = repo.create({
        ...(existing ?? {}), machineId: machine.id, controlId: control.id,
        status: row.status, severity: control.severity, sourceType: 'openscap', reviewedAt: checkedAt,
        evidence, mappingChain, findingDetails: row.messages,
      });
      await repo.save(finding);
      await db.getRepository(AuditLogEntity).save(db.getRepository(AuditLogEntity).create({
        action: 'finding.openscap_assessed', actor: 'system', targetId: finding.id, targetType: 'finding',
        result: 'Success',
        before: existing ? { status: existing.status, sourceType: existing.sourceType, evidence: existing.evidence,
          mappingChain: existing.mappingChain, findingDetails: existing.findingDetails, comments: existing.comments,
          reviewedAt: existing.reviewedAt } : null,
        after: { status: finding.status, evidence, mappingChain },
      }));
    }
    // Even when a higher-fidelity answer is retained, preserve the complete run's provenance.
    await db.getRepository(AuditLogEntity).save(db.getRepository(AuditLogEntity).create({
      action: 'scap.assessment_ingested', actor: 'system', targetId: scan.id, targetType: 'scan',
      result: 'Success', after: {
        machineId: machine.id, contentId: content.id, configurationHash: content.configurationHash,
        arfBlobUrl: options.arfBlobUrl, reportSha256, checkedAt: checkedAt.toISOString(),
        evaluatedRules: rows.length, mappedRules: mapped.length,
      },
    }));
    return {
      total: mapped.length, open: mapped.filter((r) => r.row.status === 'open').length,
      pass: mapped.filter((r) => r.row.status === 'not_a_finding').length,
    };
  });
  scan.totalControls = counts.total;
  scan.openFindings = counts.open;
  scan.compliantControls = counts.pass;
}
