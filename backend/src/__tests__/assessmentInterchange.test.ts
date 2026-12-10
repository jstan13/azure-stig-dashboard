import { buildAssessment, findingAnnotation, INTERCHANGE_NS, stableUuid } from '../exporters/assessment';
import { generateAssessmentCklb } from '../exporters/cklbExporter';
import { generateCKL } from '../exporters/cklExporter';
import { generateXccdf } from '../exporters/xccdfExporter';
import { generateOscal } from '../exporters/oscalExporter';
import { parseExternalAssessment, planExternalAssessment } from '../checklists/assessmentInterchange';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { StigVersionEntity } from '../models/StigVersion';

const asOf = new Date('2026-12-01T00:00:00Z');
const release = {
  id: 'release-1', version: 'V1R2', sourceHash: 'a'.repeat(64), benchmarkDate: '2026-01-01',
  releaseInfo: 'Release: 2 Benchmark Date: 01 Jan 2026',
  benchmark: { benchmarkId: 'Windows_Test_STIG', title: 'Test benchmark' },
} as StigVersionEntity;
const controls = [1, 2, 3].map((n) => ({
  id: `release-1|V-${n}`, stigVersionId: 'release-1', vulnId: `V-${n}`,
  ruleId: `SV-${n}r123_rule`, stigId: `TEST-00000${n}`, title: `Rule <${n}>`,
  severity: 'medium', ccis: ['CCI-000001'],
})) as ControlEntity[];
const findings = [
  { id: 'f1', controlId: controls[0].id, sourceType: 'openscap', status: 'not_a_finding',
    reviewedAt: new Date('2026-01-02T00:00:00Z'), evidence: { reportSha256: 'abc' } },
  { id: 'f2', controlId: controls[1].id, sourceType: 'manual', status: 'not_applicable',
    reviewedAt: new Date('2026-01-02T00:00:00Z'), comments: 'Human decision' },
] as unknown as FindingEntity[];
const machine = { id: 'machine-1', name: 'host', resourceId: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/host' };
const assessment = () => buildAssessment(machine, [release], controls, findings, asOf);

describe('exact-release assessment interchange', () => {
  it('exports the complete release, never a similarly named rule from another release', () => {
    const foreign = { ...findings[0], controlId: 'release-2|V-3', status: 'not_a_finding' };
    const data = buildAssessment(machine, [release], controls, [...findings, foreign], asOf);
    expect(data.releases[0].findings.map((f) => [f.ruleId, f.status, f.originalStatus])).toEqual([
      ['SV-1r123_rule', 'not_reviewed', 'not_a_finding'],
      ['SV-2r123_rule', 'not_applicable', 'not_applicable'],
      ['SV-3r123_rule', 'not_reviewed', 'not_reviewed'],
    ]);
    expect(data.releases[0].findings[2].missing).toBe(true);
    expect(data.releases[0].publisherProvenance).toBeNull();
    expect(JSON.stringify(findings)).not.toContain('effectiveStatus');
  });

  it('is deterministic and retains original observation provenance without claiming a new scan', () => {
    expect(generateXccdf(assessment(), 0)).toBe(generateXccdf(assessment(), 0));
    const xml = generateXccdf(assessment(), 0);
    expect(xml).toContain('version="V1R2"');
    expect(xml).toContain('http://checklists.nist.gov/xccdf/1.2');
    expect(xml).toContain('2026-01-02T00:00:00.000Z');
    expect(xml).toContain('Stored assessment projection; not a new scan');
    const oscal = generateOscal(assessment(), 'urn:example:assessment-plan:fixture');
    expect(oscal['assessment-results'].metadata['oscal-version']).toBe('1.1.3');
    expect(oscal).toEqual(generateOscal(assessment(), 'urn:example:assessment-plan:fixture'));
    expect(stableUuid('abc')).toMatch(/^[a-f0-9-]{36}$/);
  });

  it('round-trips XCCDF exact rule identity and original observation dates', () => {
    const parsed = parseExternalAssessment('xccdf', generateXccdf(assessment(), 0), release, controls, asOf);
    expect(parsed.rows.map((r) => r.ruleId)).toEqual(controls.map((c) => c.ruleId));
    expect(parsed.rows[0]).toMatchObject({ status: 'not_reviewed', observedAt: '2026-01-02T00:00:00.000Z' });
    expect(parsed.rows[2].observedAt).toBeNull();
    expect(() => parseExternalAssessment('xccdf', generateXccdf(assessment(), 0), { ...release, version: 'V1R3' }, controls, asOf)).toThrow();
    expect(() => parseExternalAssessment('xccdf', generateXccdf(assessment(), 0).replace('SV-1r123_rule', 'SV-1r999_rule'), release, controls, asOf)).toThrow();
  });

  it('never overwrites humans, inherited answers, higher-fidelity sources or newer observations', () => {
    const rows = controls.map((c) => ({ ruleId: c.ruleId, vulnId: c.vulnId, status: 'open',
      comments: '', findingDetails: '', observedAt: '2026-11-01T00:00:00.000Z' }));
    const existing = [
      { ...findings[0], sourceType: 'manual' },
      { ...findings[1], sourceType: 'openscap', status: 'open', reviewedAt: new Date('2026-11-02T00:00:00Z') },
      { id: 'f3', controlId: controls[2].id, sourceType: 'powerstig', status: 'open' },
    ] as FindingEntity[];
    expect(planExternalAssessment(rows, controls, existing, 'scap').map((r) => r.outcome))
      .toEqual(['preserved_human', 'preserved_newer', 'preserved_source']);
    expect(planExternalAssessment(rows, controls, [{ ...existing[0], sourceType: 'scap', manualAnswerScope: 'pool' }], 'scap')[0].outcome)
      .toBe('preserved_human');
  });

  it('preserves a newer legacy policy evaluation time rather than confusing its missing reviewedAt with no observation', () => {
    const row = { ruleId: controls[0].ruleId, vulnId: controls[0].vulnId, status: 'open',
      comments: '', findingDetails: '', observedAt: '2026-11-01T00:00:00.000Z' };
    const legacy = {
      ...findings[0], sourceType: 'azure-policy', reviewedAt: null,
      evidence: { evaluatedAt: '2026-11-02T00:00:00.000Z' },
    };
    expect(planExternalAssessment([row], controls, [legacy], 'scap')[0].outcome).toBe('preserved_newer');
  });

  it('rejects duplicate rules, foreign namespaces, DTDs and ambiguous release metadata', () => {
    const xml = generateXccdf(assessment(), 0);
    expect(() => parseExternalAssessment('xccdf', xml.replace('SV-2r123_rule', 'SV-1r123_rule'), release, controls, asOf)).toThrow();
    expect(() => parseExternalAssessment('xccdf', xml.replace('http://checklists.nist.gov/xccdf/1.2', 'urn:other'), release, controls, asOf)).toThrow();
    expect(() => parseExternalAssessment('xccdf', '<!DOCTYPE x []>' + xml, release, controls, asOf)).toThrow();
    expect(() => parseExternalAssessment('xccdf', xml.replace(/ end-time="[^"]+"/, ''), release, controls, asOf)).toThrow();
  });

  it('round-trips native CKLB and CKL without turning export time or uploader assertions into a newer observation', () => {
    const data = assessment();
    const cklb = JSON.stringify(generateAssessmentCklb(data));
    const section = data.releases[0];
    const ckl = generateCKL({
      machineId: machine.id, machineName: machine.name, findings: section.findings,
      benchmarks: [{
        ...section, id: section.benchmarkId,
        findings: section.findings.map((f) => ({
          ...f, comments: [f.comments, `${INTERCHANGE_NS} ${findingAnnotation(f)}`].join('\n'),
        })),
      }],
    });
    for (const [format, source] of [['cklb', cklb], ['ckl', ckl]] as const) {
      const parsed = parseExternalAssessment(format, source, release, controls, asOf, asOf.toISOString());
      expect(parsed.rows.map((r) => r.ruleId)).toEqual(controls.map((c) => c.ruleId));
      expect(parsed.rows[0].observedAt).toBe('2026-01-02T00:00:00.000Z');
      expect(parsed.rows[2].observedAt).toBeNull();
      expect(parsed.rows[0].status).toBe('not_reviewed');
      expect(() => parseExternalAssessment(format, source, { ...release, version: 'V1R3' }, controls, asOf)).toThrow();
    }
  });
});
