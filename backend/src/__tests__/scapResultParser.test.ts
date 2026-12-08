import { DataSource } from 'typeorm';
import { parseScapResults } from '../scanning/scapResultParser';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { ComplianceHistoryEntity } from '../models/ComplianceHistory';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { computeMachineCompliance } from '../services/machineCompliance';
import { summariseCompliance } from '../services/complianceScore';

jest.mock('../services/machineCompliance', () => ({ computeMachineCompliance: jest.fn() }));

const machine = { id: 'm1', name: 'linux-host' } as MachineEntity;
const options = { stigVersionId: 'current-release', arfBlobUrl: 'https://storage.example/arf.xml' };
const xml = '<TestResult><rule-result idref="xccdf_mil.disa.stig_rule_SV-123r1_rule"><result>fail</result></rule-result></TestResult>';

function fixture(hasControl = true) {
  const controlRepo = {
    findOne: jest.fn().mockResolvedValue(hasControl ? { id: 'current-control', vulnId: 'V-123', severity: 'high' } : null),
  };
  const findingRepo = { findOne: jest.fn().mockResolvedValue(null), create: jest.fn((value) => value), save: jest.fn() };
  const historyRepo = { findOne: jest.fn().mockResolvedValue(null), create: jest.fn((value) => value), save: jest.fn() };
  const repos = new Map<unknown, unknown>([
    [ControlEntity, controlRepo], [FindingEntity, findingRepo], [ComplianceHistoryEntity, historyRepo],
  ]);
  const ds = { getRepository: (entity: unknown) => repos.get(entity) } as unknown as DataSource;
  const scan = { id: 's1' } as ScanEntity;
  return { ds, scan, controlRepo, findingRepo, historyRepo };
}

beforeEach(() => {
  jest.mocked(computeMachineCompliance).mockResolvedValue(summariseCompliance(
    [{ scopeKey: 'a', status: 'open' }], new Set(['a', 'b', 'c', 'd', 'e']),
  ));
});

describe('version-scoped SCAP results', () => {
  it('fails explicitly on an empty report rather than marking an assessment complete', async () => {
    const { ds, scan } = fixture();
    await expect(parseScapResults('<TestResult/>', machine, scan, ds, options)).rejects.toThrow('contains no rule results');
  });

  it('does not use matching V-IDs from another release', async () => {
    const { ds, scan, controlRepo, findingRepo } = fixture(false);
    await expect(parseScapResults(xml, machine, scan, ds, options)).rejects.toThrow('No SCAP results match');
    expect(controlRepo.findOne).toHaveBeenCalledWith({ where: { vulnId: 'V-123', stigVersionId: 'current-release' } });
    expect(findingRepo.save).not.toHaveBeenCalled();
  });

  it('records rule artefact provenance, actual scan counts and required-rule scoring', async () => {
    const { ds, scan, findingRepo, historyRepo } = fixture();
    await parseScapResults(xml, machine, scan, ds, options);
    expect(findingRepo.save).toHaveBeenCalledWith(expect.objectContaining({
      controlId: 'current-control', status: 'open',
      evidence: { ...options, scanId: 's1' },
    }));
    expect(scan).toMatchObject({ totalControls: 1, openFindings: 1, compliantControls: 0 });
    expect(historyRepo.save).toHaveBeenCalledWith(expect.objectContaining({
      score: 0, totalControls: 5, catIOpen: 1,
    }));
  });
});
