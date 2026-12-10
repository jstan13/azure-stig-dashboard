import { AssessmentExport, findingAnnotation, INTERCHANGE_NS, requireQualifiedAssessment, stableUuid } from './assessment';

export const XCCDF_NS = 'http://checklists.nist.gov/xccdf/1.2';
export const xmlEscape = (value: unknown): string => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const verdict: Record<string, string> = {
  open: 'fail', not_a_finding: 'pass', not_applicable: 'notapplicable', not_reviewed: 'notchecked',
};

/** A standalone TestResult is intentionally one exact release, never a synthetic merged benchmark. */
export function generateXccdf(data: AssessmentExport, releaseIndex: number): string {
  requireQualifiedAssessment(data);
  const release = data.releases[releaseIndex];
  if (!release) throw new Error('Unknown assessment release');
  const e = xmlEscape;
  const dated = release.findings.flatMap((f) => f.freshness?.observedAt ? [f.freshness.observedAt] : []).sort();
  const recordedAt = dated[dated.length - 1] ?? data.exportDate;
  const assessed = release.findings.filter((f) => f.status !== 'not_applicable');
  const score = assessed.length ? release.findings.filter((f) => f.status === 'not_a_finding').length * 100 / assessed.length : 0;
  return `<?xml version="1.0" encoding="UTF-8"?>
<TestResult xmlns="${XCCDF_NS}" xmlns:st="${INTERCHANGE_NS}" id="xccdf_org.stig-tracker_testresult_${stableUuid(JSON.stringify({ data, releaseId: release.id }))}" version="${e(release.version)}" end-time="${e(recordedAt)}">
  <benchmark href="urn:stig-tracker:release:${e(release.id)}:sha256:${e(release.sourceHash)}" id="${e(release.benchmarkId)}"/>
  <title>${e(release.title)} ${e(release.version)}</title>
  <remark>Stored assessment projection; not a new scan. Exported ${e(data.exportDate)}. Rule observation dates, original verdicts and provenance are in messages; undated rules have no claimed observation.</remark>
  <target>${e(data.machine.name)}</target>
  <target-id-ref system="${INTERCHANGE_NS}" href="${e(data.machine.resourceId || `urn:uuid:${data.machine.id}`)}" name="${e(data.machine.id)}"/>
${release.findings.map((f) => `  <rule-result idref="${e(f.ruleId)}"${f.freshness?.observedAt ? ` time="${e(f.freshness.observedAt)}"` : ''} severity="${e(f.severity)}">
    <result>${verdict[f.status] ?? 'notchecked'}</result>
    <message severity="info">${e(f.comments)}${f.findingDetails ? `\n${e(f.findingDetails)}` : ''}</message>
    <message severity="info">${e(`${INTERCHANGE_NS} ${findingAnnotation(f)}`)}</message>
  </rule-result>`).join('\n')}
  <score system="urn:xccdf:scoring:default" maximum="100">${score.toFixed(1)}</score>
  <metadata><st:release benchmark-id="${e(release.benchmarkId)}" version="${e(release.version)}" source-sha256="${e(release.sourceHash)}" release-info="${e(release.releaseInfo)}" export-date="${e(data.exportDate)}"/><st:publisher-provenance>${e(JSON.stringify(release.publisherProvenance))}</st:publisher-provenance></metadata>
</TestResult>`;
}
