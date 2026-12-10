import { spawnSync } from 'child_process';
import path from 'path';
import { buildAssessment } from '../exporters/assessment';
import { generateXccdf } from '../exporters/xccdfExporter';
import { generateOscal } from '../exporters/oscalExporter';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';

const schemaTest = process.env.INTERCHANGE_SCHEMA_VALIDATION === 'true' ? it : it.skip;
describe('authoritative offline interchange schemas (requires Python lxml and jsonschema)', () => {
  schemaTest('validates generated mixed and entirely missing evidence against pinned NIST schemas', () => {
    const version = {
      id: 'release-1', version: 'V1R2', sourceHash: 'a'.repeat(64), releaseInfo: 'Release: 2',
      benchmark: { benchmarkId: 'Test_STIG', title: 'Test benchmark' },
    } as StigVersionEntity;
    const controls = [1, 2, 3].map((n) => ({
      id: `c-${n}`, stigVersionId: version.id, vulnId: `V-${n}`, ruleId: `SV-${n}r123_rule`,
      title: 'Rule <test> & "quotes"', severity: 'medium', ccis: [],
    })) as unknown as ControlEntity[];
    const findings = [
      { id: 'f1', controlId: 'c-1', status: 'not_a_finding', sourceType: 'openscap', reviewedAt: new Date('2026-01-01T00:00:00Z') },
      { id: 'f2', controlId: 'c-2', status: 'not_applicable', sourceType: 'manual', reviewedAt: new Date('2026-01-02T00:00:00Z') },
    ] as FindingEntity[];
    const documents = [findings, []].map((rows) => {
      const data = buildAssessment({ id: 'm1', name: 'host & <test>' }, [version], controls, rows, new Date('2026-12-01T00:00:00Z'));
      return { xccdf: generateXccdf(data, 0), oscal: generateOscal(data, 'urn:example:assessment-plan:fixture') };
    });
    const result = spawnSync(process.env.PYTHON ?? 'python', [
      path.resolve(__dirname, '..', '..', 'tests', 'fixtures', 'interchange', 'validate_schemas.py'),
    ], { input: JSON.stringify(documents), encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr ?? result.stdout);
    expect(result.stdout).toContain('2 document pairs valid');
  });
});
