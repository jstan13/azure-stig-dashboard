import { GuestConfigurationClient, GuestConfigurationAssignmentReport } from '@azure/arm-guestconfiguration';
import { buildAssignmentName, getMachineGcComplianceReport } from '../scanning/guestConfigDeployer';
import { checklistRetentionPolicy } from '../checklists/retention';

describe('Azure and Arc Guest Configuration report contracts', () => {
  const start = new Date('2026-01-01T10:00:00Z');
  const end = new Date('2026-01-01T11:00:00Z');
  const vm = { list: jest.fn(), get: jest.fn() };
  const arc = { list: jest.fn(), get: jest.fn() };
  const client: Pick<GuestConfigurationClient, 'guestConfigurationAssignmentReports' | 'guestConfigurationHcrpAssignmentReports'> = {
    guestConfigurationAssignmentReports: vm, guestConfigurationHcrpAssignmentReports: arc,
  };
  const fullReport = (): GuestConfigurationAssignmentReport => ({
    name: 'completed', properties: {
      startTime: start, endTime: end, complianceStatus: 'NonCompliant', assignment: { name: 'STIG-test' },
      details: { resources: [{
        resourceId: '[Registry]V-123', complianceStatus: 'NonCompliant',
        reasons: [{ phrase: 'Wrong registry value', code: 'Registry:Value' }],
        properties: { complianceStatus: 'Compliant' },
      }] },
    },
  });
  beforeEach(() => jest.resetAllMocks());

  it.each(['vm', 'arc'] as const)('fetches full %s details for the latest completed report, not a newer pending report', async (target) => {
    const api = target === 'vm' ? vm : arc;
    api.list.mockResolvedValue({ value: [
      { name: 'pending', properties: { startTime: new Date('2026-02-01'), complianceStatus: 'Pending' } },
      { name: 'completed', properties: { startTime: start, endTime: end, complianceStatus: 'NonCompliant' } },
      { name: 'older', properties: { startTime: start, endTime: new Date('2026-01-01T10:30:00Z'), complianceStatus: 'Compliant' } },
    ] });
    api.get.mockResolvedValue(fullReport());
    const report = await getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', target, client);
    expect(api.list).toHaveBeenCalledWith('rg', 'STIG-test', 'host');
    expect(api.get).toHaveBeenCalledWith('rg', 'STIG-test', 'completed', 'host');
    expect(report).toMatchObject({
      reportId: 'completed', startTime: start, endTime: end,
      resources: [{ resourceId: '[Registry]V-123', complianceStatus: 'NonCompliant', reasons: ['Wrong registry value'] }],
    });
    expect(report?.resources[0]).toMatchObject({ properties: { complianceStatus: 'Compliant' }, reasonDetails: [{ code: 'Registry:Value' }] });
    expect(target === 'vm' ? arc.list : vm.list).not.toHaveBeenCalled();
  });

  it('does not fabricate findings or timestamps for pending, incomplete, or mismatched reports', async () => {
    vm.list.mockResolvedValue({ value: [{ name: 'pending', properties: { startTime: start, complianceStatus: 'Pending' } }] });
    expect(await getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', 'vm', client)).toBeNull();
    expect(vm.get).not.toHaveBeenCalled();
    vm.list.mockResolvedValue({ value: [{ name: 'completed', properties: { endTime: end, complianceStatus: 'Compliant' } }] });
    vm.get.mockResolvedValue({ ...fullReport(), properties: { startTime: start, endTime: end, complianceStatus: 'Compliant' } });
    await expect(getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', 'vm', client)).rejects.toThrow('resource-level details');
    const wrong = fullReport();
    wrong.properties!.vm = { id: '/subscriptions/other/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/host' };
    vm.get.mockResolvedValue(wrong);
    await expect(getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', 'vm', client)).rejects.toThrow('different machine');
    const wrongAssignment = fullReport();
    wrongAssignment.properties!.assignment = { name: 'another-STIG' };
    vm.get.mockResolvedValue(wrongAssignment);
    await expect(getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', 'vm', client)).rejects.toThrow('different assignment');
  });

  it('keeps long benchmark assignment names release-qualified instead of truncating away the release', () => {
    const benchmark = 'Synthetic_long_operating_system_benchmark_identifier_'.repeat(2);
    const first = buildAssignmentName(benchmark, 'V1R1');
    const next = buildAssignmentName(benchmark, 'V1R2');
    expect(first).toHaveLength(64);
    expect(next).toHaveLength(64);
    expect(first).not.toBe(next);
    expect(buildAssignmentName('Windows_STIG', 'V1R1')).toBe('stig-windows-stig-v1r1');
  });

  it('treats a missing assignment as absent but propagates permission and service failures', async () => {
    vm.list.mockRejectedValue(Object.assign(new Error('missing'), { statusCode: 404 }));
    expect(await getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', 'vm', client)).toBeNull();
    vm.list.mockRejectedValue(Object.assign(new Error('forbidden'), { statusCode: 403 }));
    await expect(getMachineGcComplianceReport('subscription', 'rg', 'host', 'STIG-test', 'vm', client)).rejects.toThrow('forbidden');
  });
});

it('requires explicit valid retention opt-in', () => {
  expect(checklistRetentionPolicy({}).enabled).toBe(false);
  expect(checklistRetentionPolicy({ CHECKLIST_RETENTION_ENABLED: 'true' }).enabled).toBe(true);
  expect(() => checklistRetentionPolicy({ CHECKLIST_RETENTION_ENABLED: 'yes' })).toThrow('must be true or false');
});
