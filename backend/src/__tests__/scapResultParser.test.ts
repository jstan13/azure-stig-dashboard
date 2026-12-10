import { DataSource, EntityManager } from 'typeorm';
import { parseScapResults, ScapResultOptions, validateScapReport } from '../scanning/scapResultParser';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { AuditLogEntity } from '../models/AuditLog';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { ScapContentEntity } from '../models/ScapContent';
import { StigVersionEntity } from '../models/StigVersion';
import { contentPack, controls, report, ruleId, version } from './fixtures/scap';

jest.mock('../services/assessmentHierarchy', () => ({
  answerTransaction: async (ds: DataSource, action: (db: EntityManager) => Promise<unknown>) => action(ds.manager),
}));
const machine = Object.assign(new MachineEntity(), { id: 'machine-id', name: 'linux-host' });
function fixture() {
  const ds = new DataSource({ type: 'postgres' });
  const pack = contentPack();
  const options: ScapResultOptions = {
    content: pack, selectedRuleIds: [ruleId], knownRuleIds: [ruleId], arfBlobUrl: 'https://account.blob.core.windows.net/stig-scan-results/run/arf.xml',
    targetHostnames: ['linux-host'], completedAt: new Date('2026-12-09T10:02:00Z'),
  };
  const scan = Object.assign(new ScanEntity(), { id: 'scan-id', machineId: machine.id, startedAt: new Date('2026-12-09T10:00:00Z') });
  jest.spyOn(ds.manager.getRepository(ScapContentEntity), 'findOne').mockResolvedValue(pack);
  jest.spyOn(ds.manager.getRepository(StigVersionEntity), 'findOne').mockResolvedValue(version);
  jest.spyOn(ds.manager.getRepository(ControlEntity), 'find').mockResolvedValue(controls);
  const findings = ds.manager.getRepository(FindingEntity);
  jest.spyOn(findings, 'findOne').mockResolvedValue(null);
  jest.spyOn(findings, 'create').mockImplementation((value) => Object.assign(new FindingEntity(), value));
  jest.spyOn(findings, 'save').mockImplementation(async (value) => Object.assign(new FindingEntity(), { id: 'finding' }, value));
  const audit = ds.manager.getRepository(AuditLogEntity);
  jest.spyOn(audit, 'create').mockImplementation((value) => Object.assign(new AuditLogEntity(), value));
  jest.spyOn(audit, 'save').mockImplementation(async (value) => Object.assign(new AuditLogEntity(), value));
  return { ds, pack, options, scan, findings, audit };
}

describe('approved exact-release SCAP results', () => {
  it('records complete traceability and report completion time, leaving uncovered requirements alone', async () => {
    const { ds, scan, options, findings, audit } = fixture();
    await parseScapResults(report(), machine, scan, ds, options);
    expect(findings.save).toHaveBeenCalledTimes(1);
    expect(findings.save).toHaveBeenCalledWith(expect.objectContaining({
      controlId: controls[0].id, status: 'open', reviewedAt: new Date('2026-12-09T10:01:00Z'),
      evidence: expect.objectContaining({ contentSha256: options.content.sha256, contentId: 'content-id', rawResult: 'fail' }),
      mappingChain: expect.objectContaining({ ruleId: 'SV-123r2_rule', stigBenchmarkVersion: 'V1R2', benchmarkSha256: version.sourceHash }),
    }));
    expect(scan).toMatchObject({ totalControls: 1, openFindings: 1, compliantControls: 0 });
    expect(audit.save).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['duplicate', `${report().match(/<rule-result[\s\S]*?<\/rule-result>/)?.[0]}`.repeat(2)],
    ['unknown rule', '<rule-result idref="unapproved"><result>pass</result></rule-result>'],
    ['invalid result', `<rule-result idref="${ruleId}"><result>fixed</result></rule-result>`],
    ['partial', ''],
  ])('rejects %s reports without writes', async (_label, results) => {
    const { ds, scan, options, findings, audit } = fixture();
    await expect(parseScapResults(report(results), machine, scan, ds, options)).rejects.toThrow();
    expect(findings.save).not.toHaveBeenCalled();
    expect(audit.save).not.toHaveBeenCalled();
  });

  it.each([
    ['profile', 'idref="profile"', 'idref="other"'],
    ['benchmark', 'id="benchmark"', 'id="other"'],
    ['target', '<target>linux-host</target>', '<target>other</target>'],
    ['future time', 'end-time="2026-12-09T10:01:00Z"', 'end-time="2027-01-01T10:01:00Z"'],
    ['missing time', 'end-time="2026-12-09T10:01:00Z"', ''],
  ])('rejects mismatched %s identity', (_label, from, to) => {
    const { scan, options } = fixture();
    expect(() => validateScapReport(report().replace(from, to), scan, options)).toThrow();
  });

  it('interprets timezone-less OpenSCAP timestamps as UTC, independent of the backend timezone', () => {
    const { scan, options } = fixture();
    const parsed = validateScapReport(report().replace(/T10:00:01Z/g, 'T10:00:01').replace(/T10:01:00Z/g, 'T10:01:00'), scan, options);
    expect(parsed.checkedAt.toISOString()).toBe('2026-12-09T10:01:00.000Z');
  });

  it('rejects revoked approval and late invalid mapping before any finding writes', async () => {
    const { ds, scan, options, findings } = fixture();
    options.content.mappings.push({ ...options.content.mappings[0], controlId: 'wrong-release-control' });
    await expect(parseScapResults(report(), machine, scan, ds, options)).rejects.toThrow('exact-release mapping');
    expect(findings.save).not.toHaveBeenCalled();
    jest.mocked(ds.manager.getRepository(ScapContentEntity).findOne).mockResolvedValue(null);
    await expect(parseScapResults(report(), machine, scan, ds, options)).rejects.toThrow('revoked');
    expect(findings.save).not.toHaveBeenCalled();
  });

  it('does not ingest new results under an unverified legacy content approval', async () => {
    const { ds, scan, options, findings, audit, pack } = fixture();
    pack.publisherProvenance = null;
    await expect(parseScapResults(report(), machine, scan, ds, options)).rejects.toThrow('publisher verification');
    expect(findings.save).not.toHaveBeenCalled();
    expect(audit.save).not.toHaveBeenCalled();
  });

  it.each([
    { sourceType: 'manual' },
    { sourceType: 'stig-manager' },
    { sourceType: 'openscap', manualAnswerScope: 'machine' },
    { sourceType: 'openscap', reviewedAt: new Date('2026-12-09T10:02:00Z') },
  ])('preserves higher-fidelity/manual/newer results: %j', async (previous) => {
    const { ds, scan, options, findings } = fixture();
    jest.mocked(findings.findOne).mockResolvedValue(Object.assign(new FindingEntity(), previous));
    await parseScapResults(report(), machine, scan, ds, options);
    expect(findings.save).not.toHaveBeenCalled();
  });

  it('retains original status, comments and evidence in immutable audit history', async () => {
    const { ds, scan, options, findings, audit } = fixture();
    jest.mocked(findings.findOne).mockResolvedValue(Object.assign(new FindingEntity(), {
      id: 'existing', sourceType: 'openscap', status: 'not_a_finding',
      comments: 'prior comments', evidence: { scanId: 'prior-run' }, reviewedAt: new Date('2026-12-08T10:00:00Z'),
    }));
    await parseScapResults(report(), machine, scan, ds, options);
    expect(audit.save).toHaveBeenCalledWith(expect.objectContaining({
      before: expect.objectContaining({ status: 'not_a_finding', comments: 'prior comments', evidence: { scanId: 'prior-run' } }),
    }));
  });
});
