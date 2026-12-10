import { AssessmentExport, findingAnnotation, INTERCHANGE_NS, requireQualifiedAssessment, stableUuid } from './assessment';

export const OSCAL_VERSION = '1.1.3';
export const OSCAL_SCHEMA = 'https://github.com/usnistgov/OSCAL/releases/download/v1.1.3/oscal_assessment-results_schema.json';
const prop = (name: string, value: string) => ({ name, ns: INTERCHANGE_NS, value: value.trim().replace(/[\r\n\t]/g, ' ') });
export function isAssessmentPlanUri(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const uri = new URL(value);
  return ['https:', 'urn:'].includes(uri.protocol) && !uri.username && !uri.password;
}

/** STIG-native objectives: this does not assert an unreviewed STIG → NIST control crosswalk. */
export function generateOscal(data: AssessmentExport, assessmentPlanHref: string) {
  requireQualifiedAssessment(data);
  if (!assessmentPlanHref || !isAssessmentPlanUri(assessmentPlanHref)) throw new Error('An actual OSCAL assessment plan HTTPS URI or URN is required');
  const uuid = (kind: string, key = '') => stableUuid(`${kind}:${JSON.stringify(data)}:${assessmentPlanHref}:${key}`);
  return {
    $schema: OSCAL_SCHEMA,
    'assessment-results': {
      uuid: uuid('document'),
      metadata: {
        title: `${data.machine.name} STIG assessment results`,
        'last-modified': data.exportDate, version: '1', 'oscal-version': OSCAL_VERSION,
        remarks: 'Stored assessment projection, not a new scan. STIG rule IDs are native objectives; no universal NIST mapping or publisher verification is asserted. The caller-supplied assessment plan must define those objectives; its content has not been remotely verified.',
      },
      'import-ap': { href: assessmentPlanHref },
      results: data.releases.map((release) => {
        const dated = release.findings.flatMap((f) => f.freshness?.observedAt ? [f.freshness.observedAt] : []).sort();
        return {
          uuid: uuid('result', release.id), title: `${release.title} ${release.version}`,
          description: 'Projection of stored exact-release findings; dates describe retained observations, not export-time testing. Undated-only result start is the projection time.',
          start: dated[0] ?? data.exportDate,
          end: dated[dated.length - 1] ?? data.exportDate,
          props: [
            prop('benchmark-id', release.benchmarkId), prop('release', release.version),
            prop('release-source-sha256', release.sourceHash!), prop('release-info', release.releaseInfo),
            prop('release-publisher-provenance', JSON.stringify(release.publisherProvenance)),
            prop('machine-id', data.machine.id), prop('azure-resource-id', data.machine.resourceId ?? ''),
            prop('exported-at', data.exportDate),
          ].filter((p) => p.value),
          'reviewed-controls': {
            description: 'Native STIG rule identifiers, not a NIST control crosswalk.',
            'control-selections': [{ 'include-controls': release.findings.map((f) => ({ 'control-id': f.ruleId })) }],
          },
          ...(dated.length ? { observations: release.findings.filter((f) => f.freshness?.observedAt).map((f) => ({
            uuid: uuid('observation', f.controlId), description: f.findingDetails || f.comments || 'Stored assessment',
            methods: [['powerstig', 'scc', 'scap', 'openscap', 'guest-configuration'].includes(f.sourceType ?? '') ? 'TEST' : 'EXAMINE'],
            collected: f.freshness!.observedAt!,
            ...(f.freshness?.expiresAt ? { expires: f.freshness.expiresAt } : {}),
            props: [prop('provenance', findingAnnotation(f))],
          })) } : {}),
          findings: release.findings.map((f) => ({
            uuid: uuid('finding', f.controlId), title: f.title || f.ruleId,
            description: f.comments || f.findingDetails || 'No stored assessment',
            props: [prop('assessment', findingAnnotation(f)), prop('vuln-id', f.vulnId)],
            target: {
              type: 'objective-id', 'target-id': f.ruleId,
              status: { state: f.status === 'not_a_finding' ? 'satisfied' : 'not-satisfied' },
              remarks: `STIG verdict: ${f.status}. Not Applicable and Not Reviewed do not assert objective satisfaction.`,
            },
            ...(f.freshness?.observedAt ? { 'related-observations': [{ 'observation-uuid': uuid('observation', f.controlId) }] } : {}),
          })),
        };
      }),
    },
  };
}
