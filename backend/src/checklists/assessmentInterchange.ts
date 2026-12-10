import { z } from 'zod';
import { parseCklb, checklistHash, CHECKLIST_LIMITS, isLosslessChecklistText } from './cklb';
import { child, parseScapXml, XmlNode } from '../scanning/scapXml';
import { shouldReplaceFinding } from '../scanning/sourceFidelity';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { StigVersionEntity } from '../models/StigVersion';
import { createError } from '../middleware/errorHandler';
import { INTERCHANGE_NS } from '../exporters/assessment';
import { XCCDF_NS } from '../exporters/xccdfExporter';
import { evidenceFreshnessOf } from '../services/evidenceFreshness';

export const externalAssessmentSchema = z.object({
  machineId: z.string().min(1).max(200),
  stigVersionId: z.string().min(1).max(200),
  format: z.enum(['ckl', 'cklb', 'xccdf']),
  content: z.string().min(1).refine(isLosslessChecklistText, 'Invalid Unicode or NUL characters'),
  observedAt: z.iso.datetime({ offset: true }).optional(),
  rationale: z.string().trim().min(1).max(10000).refine(isLosslessChecklistText),
}).strict();
export const externalAssessmentCommitSchema = externalAssessmentSchema.extend({
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  confirmed: z.literal(true),
});
export type ExternalAssessmentInput = z.infer<typeof externalAssessmentSchema>;
export interface ExternalRow {
  ruleId: string;
  vulnId: string;
  status: string;
  comments: string;
  findingDetails: string;
  observedAt: string | null;
}

function invalid(message: string): never {
  throw createError(message, 400, 'ASSESSMENT_INVALID');
}
const decode = (s: string) => s.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (token) => {
  const known: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
  if (known[token]) return known[token];
  const n = parseInt(token.slice(token[2] === 'x' ? 3 : 2, -1), token[2] === 'x' ? 16 : 10);
  if (!Number.isInteger(n) || n < 1 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) invalid('Invalid XML character reference');
  return String.fromCodePoint(n);
});
function one(node: XmlNode, name: string, required = true): XmlNode | undefined {
  const matches = node.children.filter((c) => c.name === name);
  if (matches.length > 1 || (required && matches.length !== 1)) invalid(`Expected one ${name}`);
  return matches[0];
}
function text(node: XmlNode, name: string, required = true): string {
  return decode(one(node, name, required)?.text ?? '');
}
function exactRelease(version: string, releaseInfo: string, expected: StigVersionEntity): void {
  let canonical = version.trim();
  if (!/^V\d+R\d+(?:\.\d+)?$/i.test(canonical)) {
    const number = canonical.match(/^(?:Version\s*)?(\d+)$/i)?.[1];
    const release = releaseInfo.match(/\bRelease:\s*(\d+(?:\.\d+)?)(?:\s|$)/i)?.[1];
    if (!number || !release) invalid('Exact benchmark version AND release metadata are required');
    canonical = `V${number}R${release}`;
  }
  if (canonical.toUpperCase() !== expected.version.toUpperCase()) invalid('Assessment does not match the explicitly selected exact release');
  const statedRelease = releaseInfo.match(/\bRelease:\s*(\d+(?:\.\d+)?)(?:\s|$)/i)?.[1];
  if (statedRelease && !expected.version.toUpperCase().endsWith(`R${statedRelease}`)) invalid('Conflicting release metadata');
}
function timestamp(value: string | undefined | null, now: Date): string | null {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) invalid('Observation date requires an explicit timezone');
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || !Number.isFinite(day.getTime())
    || day.toISOString().slice(0, 10) !== value.slice(0, 10) || time > now) invalid('Invalid or future observation date');
  return time.toISOString();
}
function retainedObservation(comments: string, asserted: string | null, now: Date): string | null {
  const marker = `${INTERCHANGE_NS} `;
  const offset = comments.lastIndexOf(marker);
  if (offset < 0) return asserted;
  try {
    const annotation = JSON.parse(comments.slice(offset + marker.length));
    const value: unknown = annotation?.freshness?.observedAt;
    if (value !== null && typeof value !== 'string') invalid('Invalid retained observation metadata');
    return timestamp(value as string | null, now);
  } catch { return invalid('Invalid retained observation metadata'); }
}
const states: Record<string, string> = {
  Open: 'open', NotAFinding: 'not_a_finding', Not_Applicable: 'not_applicable', Not_Reviewed: 'not_reviewed',
  pass: 'not_a_finding', fail: 'open', notapplicable: 'not_applicable',
  notchecked: 'not_reviewed', notselected: 'not_reviewed', informational: 'not_reviewed',
  error: 'not_reviewed', unknown: 'not_reviewed', fixed: 'not_reviewed',
};

/** Untrusted external assessments are evidence, not human overrides or publisher-verified content. */
export function parseExternalAssessment(
  format: ExternalAssessmentInput['format'], content: string, version: StigVersionEntity,
  controls: ControlEntity[], now: Date, assertedObservedAt?: string,
): { rows: ExternalRow[]; sourceHash: string; sourceType: string; target: string } {
  if (Buffer.byteLength(content) > CHECKLIST_LIMITS.fileBytes) invalid('Assessment exceeds 10 MiB');
  if (!version.benchmark || !version.sourceHash || !/^[a-f0-9]{64}$/i.test(version.sourceHash)) invalid('Selected release lacks source provenance');
  const rows: ExternalRow[] = [];
  let target: string;
  const asserted = timestamp(assertedObservedAt, now);
  if (format === 'cklb') {
    const parsed = parseCklb(content);
    if (parsed.benchmarks.length !== 1) invalid('Select a file containing exactly one benchmark release');
    const benchmark = parsed.benchmarks[0];
    if (benchmark.id !== version.benchmark.benchmarkId) invalid('Benchmark ID does not match the selected release');
    exactRelease(benchmark.version, benchmark.releaseInfo, version);
    const source = JSON.parse(content.replace(/^\uFEFF/, '')).stigs[0];
    if (source.source_sha256 && source.source_sha256 !== version.sourceHash) invalid('Release source SHA-256 does not match');
    target = parsed.hostName;
    for (const rule of parsed.rules) rows.push({
      ruleId: rule.ruleId, vulnId: rule.vulnId, status: rule.status,
      comments: rule.comments ?? '', findingDetails: rule.findingDetails ?? '',
      observedAt: retainedObservation(rule.comments ?? '', asserted, now),
    });
  } else {
    const root = parseScapXml(content, CHECKLIST_LIMITS.fileBytes);
    if (format === 'ckl') {
      if (root.name !== 'CHECKLIST' || root.namespace) invalid('Expected a CKL CHECKLIST document');
      const assertCklNamespace = (node: XmlNode): void => {
        if (node.namespace) invalid('Foreign CKL element namespace');
        node.children.forEach(assertCklNamespace);
      };
      assertCklNamespace(root);
      const stigs = one(root, 'STIGS')!;
      const stig = one(stigs, 'iSTIG')!;
      if (stigs.children.length !== 1) invalid('Select a file containing exactly one benchmark release');
      const metadata = new Map<string, string>();
      for (const si of one(stig, 'STIG_INFO')!.children) {
        if (si.name !== 'SI_DATA') invalid('Unexpected CKL metadata');
        const key = text(si, 'SID_NAME');
        if (metadata.has(key)) invalid('Duplicate CKL metadata');
        metadata.set(key, text(si, 'SID_DATA'));
      }
      if (metadata.get('stigid') !== version.benchmark.benchmarkId) invalid('Benchmark ID does not match the selected release');
      exactRelease(metadata.get('version') ?? '', metadata.get('releaseinfo') ?? '', version);
      if (metadata.get('source-sha256') && metadata.get('source-sha256') !== version.sourceHash) invalid('Release source SHA-256 does not match');
      target = text(one(root, 'ASSET')!, 'HOST_NAME');
      for (const vuln of stig.children.filter((c) => c.name === 'VULN')) {
        const data = new Map<string, string>();
        for (const n of vuln.children.filter((c) => c.name === 'STIG_DATA')) {
          const key = text(n, 'ATTRIBUTE_NAME');
          if (data.has(key) && key !== 'CCI_REF') invalid('Duplicate CKL rule metadata');
          data.set(key, text(n, 'ATTRIBUTE_DATA'));
        }
        const status = states[text(vuln, 'STATUS')];
        if (!status) invalid('Unsupported CKL status');
        const comments = text(vuln, 'COMMENTS', false);
        rows.push({
          ruleId: data.get('Rule_ID') ?? '', vulnId: data.get('Vuln_Num') ?? '', status,
          comments, findingDetails: text(vuln, 'FINDING_DETAILS', false),
          observedAt: retainedObservation(comments, asserted, now),
        });
      }
    } else {
      if (root.namespace !== XCCDF_NS || !['Benchmark', 'TestResult'].includes(root.name)) invalid('Only XCCDF 1.2 Benchmark or standalone TestResult is supported');
      const result = root.name === 'TestResult' ? root : one(root, 'TestResult')!;
      if (result.namespace !== XCCDF_NS || result.children.some((c) => c.namespace !== XCCDF_NS)) invalid('Foreign XCCDF result namespace');
      const benchmarkId = root.name === 'Benchmark' ? root.attrs.id : one(result, 'benchmark')!.attrs.id;
      if (benchmarkId !== version.benchmark.benchmarkId) invalid('Benchmark ID does not match the selected release');
      const reference = one(result, 'benchmark', false);
      if (reference?.attrs.id && reference.attrs.id !== benchmarkId) invalid('Conflicting XCCDF benchmark references');
      const endedAt = timestamp(result.attrs['end-time'], now);
      const startedAt = timestamp(result.attrs['start-time'], now);
      if (!endedAt || (startedAt && startedAt > endedAt)) invalid('XCCDF assessment interval is missing or invalid');
      const metadata = one(result, 'metadata', false);
      const releaseMetadata = metadata?.children.find((c) => c.namespace === INTERCHANGE_NS && c.name === 'release');
      const releaseInfo = releaseMetadata ? decode(releaseMetadata.attrs['release-info'] ?? '')
        : root.children.find((c) => c.name === 'plain-text' && c.attrs.id === 'release-info')?.text ?? '';
      exactRelease(result.attrs.version ?? child(root, 'version')?.text ?? '', releaseInfo, version);
      if (root.name === 'Benchmark') exactRelease(child(root, 'version')?.text ?? '', releaseInfo, version);
      if (releaseMetadata && (releaseMetadata.attrs['source-sha256'] !== version.sourceHash
        || releaseMetadata.attrs['benchmark-id'] !== benchmarkId
        || releaseMetadata.attrs.version !== version.version)) invalid('Conflicting exact-release provenance');
      target = text(result, 'target');
      for (const rule of result.children.filter((c) => c.name === 'rule-result')) {
        if (rule.children.some((c) => c.namespace !== XCCDF_NS)) invalid('Foreign rule result namespace');
        const control = controls.find((c) => c.ruleId === rule.attrs.idref);
        const status = states[text(rule, 'result')];
        if (!status) invalid('Unsupported XCCDF result');
        const messages = rule.children.filter((c) => c.name === 'message').map((c) => decode(c.text));
        const observedAt = timestamp(rule.attrs.time ?? (releaseMetadata ? null : result.attrs['end-time']), now);
        if (observedAt && (observedAt > endedAt || (startedAt && observedAt < startedAt))) invalid('Rule observation is outside the stated assessment interval');
        rows.push({
          ruleId: rule.attrs.idref, vulnId: control?.vulnId ?? '', status,
          comments: '', findingDetails: messages.filter((m) => !m.startsWith(INTERCHANGE_NS)).join('\n'),
          // A projection's end-time is never promoted into a fresh observation.
          observedAt,
        });
      }
    }
  }
  const seen = new Set<string>();
  if (!rows.length) invalid('Assessment contains no results');
  for (const row of rows) {
    const exact = controls.filter((c) => c.stigVersionId === version.id && c.ruleId === row.ruleId && c.vulnId === row.vulnId);
    if (seen.has(row.ruleId) || exact.length !== 1) invalid('Unknown, duplicate, or non-exact-release rule identity');
    seen.add(row.ruleId);
  }
  return { rows, target, sourceHash: checklistHash(content), sourceType: format === 'xccdf' ? 'scap' : 'external-checklist' };
}

export function planExternalAssessment(
  rows: ExternalRow[], controls: ControlEntity[], findings: FindingEntity[], sourceType: string, now = new Date(),
) {
  return rows.map((row) => {
    const control = controls.find((c) => c.ruleId === row.ruleId && c.vulnId === row.vulnId)!;
    const existing = findings.filter((f) => f.controlId === control.id);
    let outcome = 'apply';
    if (existing.some((f) => f.manualAnswerScope || f.sourceType === 'manual' || f.sourceType === 'stig-manager')) outcome = 'preserved_human';
    else if (existing.length > 1) outcome = 'ambiguous_finding';
    else if (!row.observedAt) outcome = 'undated';
    else if (existing.some((f) => {
      const observedAt = evidenceFreshnessOf(f, now).observedAt;
      return observedAt && Date.parse(observedAt) >= Date.parse(row.observedAt!);
    })) outcome = 'preserved_newer';
    else if (existing.some((f) => !shouldReplaceFinding(f.sourceType, sourceType))) outcome = 'preserved_source';
    return { controlId: control.id, ruleId: row.ruleId, outcome, row, before: existing };
  });
}
