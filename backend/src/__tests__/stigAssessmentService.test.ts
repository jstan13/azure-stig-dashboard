import { DataSource } from 'typeorm';
import { assessApplicableStigs, AssessmentBusyError, benchmarkAppliesToMachine, getBenchmarkAssessmentSupport, isOperatingSystemBenchmark } from '../services/stigAssessmentService';
import {
  buildAuditScript,
  isPowerStigVersionSupported,
  powerStigBenchmarkKey,
  resolvePowerStigBenchmark,
} from '../scanning/powerStigRunner';

const machine = (osVersion: string, isArcConnected = false) => ({
  osType: osVersion.includes('Ubuntu') ? 'Linux' : 'Windows',
  osVersion,
  isArcConnected,
});

const benchmark = (benchmarkId: string, title: string, category = 'Operating System', platform = 'Windows') => ({
  benchmarkId, title, category, platform,
});

describe('STIG applicability', () => {
  it('matches Windows Server 2022 only to Server 2022', () => {
    const server2022 = benchmark('Windows_Server_2022_STIG', 'Microsoft Windows Server 2022 STIG');
    expect(benchmarkAppliesToMachine(machine('Windows Server 2022 Datacenter'), server2022)).toBe(true);
    expect(benchmarkAppliesToMachine(machine('2022-datacenter-azure-edition'), server2022)).toBe(true);
    expect(benchmarkAppliesToMachine(machine('Windows Server 2019 Datacenter'), server2022)).toBe(false);
    expect(benchmarkAppliesToMachine(machine('Windows 10 Enterprise'), server2022)).toBe(false);
  });

  it('does not infer application STIG applicability from the operating system', () => {
    const edge = benchmark('MS_Edge_STIG', 'Microsoft Edge STIG', 'Browser');
    expect(isOperatingSystemBenchmark(edge)).toBe(false);
    expect(benchmarkAppliesToMachine(machine('Windows Server 2022 Datacenter'), edge)).toBe(false);
  });

  it('matches an Arc Ubuntu host to the same Ubuntu release', () => {
    const ubuntu22 = benchmark('Ubuntu_22_STIG', 'Canonical Ubuntu 22.04 LTS STIG', 'Operating System', 'Linux');
    expect(benchmarkAppliesToMachine(machine('Ubuntu 22.04 LTS', true), ubuntu22)).toBe(true);
    expect(benchmarkAppliesToMachine(machine('Ubuntu 24.04 LTS', true), ubuntu22)).toBe(false);
    expect(benchmarkAppliesToMachine(machine('Ubuntu 22.04 LTS', false), ubuntu22)).toBe(false);
  });

  it('rejects Windows benchmarks that PowerSTIG cannot audit', () => {
    const apache = benchmark('Apache_Server_2-4_Windows_Server_STIG', 'Apache Server 2.4 Windows STIG');
    const dns = benchmark('MS_Windows_Server_2022_DNS_STIG', 'Windows Server 2022 DNS STIG');

    expect(benchmarkAppliesToMachine(machine('Windows Server 2022 Datacenter'), apache)).toBe(false);
    expect(benchmarkAppliesToMachine(machine('Windows Server 2022 Datacenter'), dns)).toBe(false);
  });

  it('distinguishes executable release support from OS applicability', () => {
    const windows = benchmark('Windows_Server_2022_STIG', 'Microsoft Windows Server 2022 STIG');
    expect(getBenchmarkAssessmentSupport(windows, 'V2R8')).toEqual({ supported: true, reason: null });
    expect(getBenchmarkAssessmentSupport(windows, 'V2R11')).toMatchObject({ supported: false, reason: expect.stringContaining('V2R11') });
    expect(getBenchmarkAssessmentSupport(benchmark('Ubuntu_22_STIG', 'Ubuntu 22 STIG'), 'V2R10'))
      .toMatchObject({ supported: false, reason: expect.stringContaining('executable SCAP') });
  });
});

describe('shared remote assessment lock', () => {
  function fixture() {
    const ds = new DataSource({ type: 'postgres' });
    const runner = ds.createQueryRunner();
    jest.spyOn(runner, 'connect').mockResolvedValue(undefined);
    jest.spyOn(runner, 'query').mockResolvedValue([{ acquired: true }]);
    jest.spyOn(runner, 'release').mockResolvedValue(undefined);
    jest.spyOn(ds, 'createQueryRunner').mockReturnValue(runner);
    return { ds, runner };
  }

  it('holds and releases the same lock used by queued and comprehensive assessments', async () => {
    const { ds, runner } = fixture();
    expect(await assessApplicableStigs(ds, [])).toEqual({ attempted: 0, completed: 0, failed: 0, skipped: 0 });
    expect(runner.query).toHaveBeenNthCalledWith(1, 'SELECT pg_try_advisory_lock($1) AS acquired', [739_842_333]);
    expect(runner.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock($1)', [739_842_333]);
    expect(runner.release).toHaveBeenCalled();
  });

  it('surfaces contention instead of returning a successful empty assessment', async () => {
    const { ds, runner } = fixture();
    jest.mocked(runner.query).mockResolvedValue([{ acquired: false }]);
    await expect(assessApplicableStigs(ds, [])).rejects.toBeInstanceOf(AssessmentBusyError);
    expect(runner.release).toHaveBeenCalled();
    expect(runner.query).toHaveBeenCalledTimes(1);
  });

  it('releases its connection if lock acquisition fails', async () => {
    const { ds, runner } = fixture();
    jest.mocked(runner.query).mockRejectedValue(new Error('Database unavailable'));
    await expect(assessApplicableStigs(ds, [])).rejects.toThrow('Database unavailable');
    expect(runner.release).toHaveBeenCalled();
  });
});

describe('PowerSTIG audit script', () => {
  const originalAllowInstall = process.env.POWERSTIG_ALLOW_INSTALL;
  const originalRepository = process.env.POWERSTIG_REPOSITORY;

  afterEach(() => {
    if (originalAllowInstall === undefined) delete process.env.POWERSTIG_ALLOW_INSTALL;
    else process.env.POWERSTIG_ALLOW_INSTALL = originalAllowInstall;
    if (originalRepository === undefined) delete process.env.POWERSTIG_REPOSITORY;
    else process.env.POWERSTIG_REPOSITORY = originalRepository;
  });

  it('maps server benchmarks to supported PowerSTIG parameters', () => {
    expect(resolvePowerStigBenchmark('MS_Windows_Server_2022_STIG')).toEqual({
      resource: 'WindowsServer',
      osVersion: '2022',
      osRole: 'MS',
    });
    expect(resolvePowerStigBenchmark('MS_Windows_Server_2022_DNS_STIG')).toBeNull();
    expect(isPowerStigVersionSupported('MS_Windows_Server_2022_STIG', 'V2R8')).toBe(true);
    expect(isPowerStigVersionSupported('MS_Windows_Server_2022_STIG', 'V2R10')).toBe(false);
    expect(powerStigBenchmarkKey('MS_Windows_Server_2022_STIG')).toBe(
      powerStigBenchmarkKey('Windows_Server_2022_STIG'),
    );
    expect(resolvePowerStigBenchmark('Apache_Server_2-4_Windows_Server_STIG')).toBeNull();
  });

  it('generates a DSC reference audit without direct PowerShell class usage', () => {
    const script = buildAuditScript({
      machineId: 'machine-id',
      machineName: 'server-01',
      resourceGroupName: 'rg',
      subscriptionId: 'subscription-id',
      benchmarkId: 'MS_Windows_Server_2022_STIG',
      stigVersion: 'V2R8',
      osType: 'Windows',
      isArcConnected: false,
      targetRuleIds: ['V-254253'],
    });

    expect(script).toContain('configuration StigTrackerAudit');
    expect(script).toContain('Import-Module PowerSTIG -RequiredVersion 4.30.0');
    expect(script).toContain("$_.Version -eq '4.30.0'");
    expect(script).toContain("Import-DscResource -ModuleName @{ModuleName='PowerSTIG'; RequiredVersion='4.30.0'}");
    expect(script).toContain('Invoke-Expression $configurationSource');
    expect(script).toContain("$audit = Test-DscConfiguration -ReferenceConfiguration (Join-Path $auditPath 'localhost.mof') -Detailed");
    expect(script).toContain('DSC did not return a detailed result for the current reference audit');
    expect(script).not.toContain('Get-DscConfigurationStatus');
    expect(script).not.toContain('Start-DscConfiguration');
    expect(script).toContain("OsVersion = '2022'");
    expect(script).toContain("OsRole = 'MS'");
    expect(script).toContain("StigVersion = '2.8'");
    expect(script).toContain("$results = $results | Where-Object { $_.RuleId -in @('V-254253') }");
    expect(script).not.toContain('[STIG]::');
    expect(script).not.toContain('Get-DscResourceFromStig');
  });

  it('rejects malformed versions before generating PowerShell', () => {
    expect(() => buildAuditScript({
      machineId: 'machine-id',
      machineName: 'server-01',
      resourceGroupName: 'rg',
      subscriptionId: 'subscription-id',
      benchmarkId: 'MS_Windows_Server_2022_STIG',
      stigVersion: "2.8'@; Write-Host injected",
      osType: 'Windows',
      isArcConnected: false,
    })).toThrow('Invalid PowerSTIG version');
  });

  it('fails clearly instead of reaching the internet when module installation is disabled', () => {
    process.env.POWERSTIG_ALLOW_INSTALL = 'false';

    const script = buildAuditScript({
      machineId: 'machine-id',
      machineName: 'server-01',
      resourceGroupName: 'rg',
      subscriptionId: 'subscription-id',
      benchmarkId: 'MS_Windows_Server_2022_STIG',
      stigVersion: 'V2R8',
      osType: 'Windows',
      isArcConnected: false,
    });

    expect(script).toContain('automatic installation is disabled');
    expect(script).not.toContain('Install-PackageProvider');
    expect(script).not.toContain('Install-Module -Name PowerSTIG');
  });

  it('installs from the configured PowerShell repository', () => {
    process.env.POWERSTIG_REPOSITORY = 'ApprovedMirror';

    const script = buildAuditScript({
      machineId: 'machine-id',
      machineName: 'server-01',
      resourceGroupName: 'rg',
      subscriptionId: 'subscription-id',
      benchmarkId: 'MS_Windows_Server_2022_STIG',
      stigVersion: 'V2R8',
      osType: 'Windows',
      isArcConnected: false,
    });

    expect(script).toContain("-Repository 'ApprovedMirror'");
  });
});