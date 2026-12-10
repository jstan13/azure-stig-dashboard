import { DataSource } from 'typeorm';
import { assessApplicableStigs, AssessmentBusyError, benchmarkAppliesToMachine, getBenchmarkAssessmentSupport, isOperatingSystemBenchmark } from '../services/stigAssessmentService';
import {
  buildAuditScript,
  isPowerStigVersionSupported,
  powerStigBenchmarkKey,
  resolvePowerStigBenchmark,
  runPowerStigAudit,
} from '../scanning/powerStigRunner';
import axios from 'axios';
import * as azureClients from '../connectors/azureClientOptions';
import * as auditStorage from '../scanning/privateAuditStorage';
import { MAX_POWERSTIG_RESULT_BYTES, RawAuditOutput } from '../scanning/dscResultParser';
import { BlockBlobClient, ContainerClient } from '@azure/storage-blob';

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
    expect(benchmarkAppliesToMachine({
      ...machine('Ubuntu 22.04 LTS', false),
      resourceId: '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/native-linux',
    }, ubuntu22)).toBe(true);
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

  describe.each([false, true])('PowerSTIG managed Run Command ARM contract (Arc=%s)', (isArcConnected) => {
    const originalEndpoint = process.env.AZURE_ARM_ENDPOINT;
    const opts = {
      machineId: 'host', machineName: 'host', resourceGroupName: 'rg', subscriptionId: 'sub',
      benchmarkId: 'MS_Edge_STIG', stigVersion: 'V2R4', osType: 'Windows', isArcConnected,
      resourceId: `/subscriptions/sub/resourceGroups/rg/providers/${isArcConnected ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines'}/host`,
      location: 'usgovvirginia',
    };
    const getProperties = jest.fn(), downloadToBuffer = jest.fn();
    let reportOverrides: Partial<RawAuditOutput>;
    function report() {
      const calls = jest.mocked(axios.put).mock.calls;
      const request = calls[calls.length - 1]?.[1] as {
        properties: { parameters: { value: string }[] };
      } | undefined;
      return JSON.stringify({
        MachineId: opts.machineId, RunId: request?.properties.parameters[0].value ?? 'stig-audit-00000000-0000-4000-8000-000000000000',
        Machine: 'guest-hostname', StigId: opts.benchmarkId, Version: opts.stigVersion,
        CheckedAt: new Date().toISOString(),
        Results: [{ RuleId: 'V-100001', CheckType: 'Registry', Result: 'Pass', Reason: 'Matches', Properties: {} }],
        ...reportOverrides,
      });
    }
    beforeEach(() => {
      process.env.AZURE_ARM_ENDPOINT = 'https://management.usgovcloudapi.net';
      jest.spyOn(azureClients, 'azureCredential').mockReturnValue({
        getToken: jest.fn().mockResolvedValue({ token: 'synthetic-only-token', expiresOnTimestamp: Date.now() + 3600000 }),
      });
      jest.spyOn(axios, 'put').mockResolvedValue({ status: 201, data: { properties: { provisioningState: 'Creating' } } });
      jest.spyOn(axios, 'get').mockRejectedValue(new Error('Unexpected mocked ARM read'));
      reportOverrides = {};
      getProperties.mockReset().mockImplementation(async () => ({ contentLength: Buffer.byteLength(report()), etag: '"result-v1"' }));
      downloadToBuffer.mockReset().mockImplementation(async () => Buffer.from(report()));
      const container = new ContainerClient('https://account.blob.core.usgovcloudapi.net/stig-scan-results');
      jest.spyOn(container, 'getBlockBlobClient').mockImplementation((name: string) => {
        const blob = new BlockBlobClient(`${container.url}/${name}`);
        jest.spyOn(blob, 'getProperties').mockImplementation(getProperties);
        jest.spyOn(blob, 'downloadToBuffer').mockImplementation(downloadToBuffer);
        return blob;
      });
      jest.spyOn(auditStorage, 'privateAuditStorage').mockResolvedValue({
        container,
        sign: jest.fn(async () => 'https://account.blob.core.usgovcloudapi.net/stig-scan-results/synthetic?sig=synthetic-upload-secret'),
      });
    });
    afterEach(() => {
      jest.restoreAllMocks(); jest.useRealTimers();
      if (originalEndpoint === undefined) delete process.env.AZURE_ARM_ENDPOINT;
      else process.env.AZURE_ARM_ENDPOINT = originalEndpoint;
    });
    it('uses the real resource contract and retrieves full private output only after successful execution', async () => {
      jest.useFakeTimers();
      const get = jest.spyOn(axios, 'get')
        .mockResolvedValueOnce({ data: { properties: { provisioningState: 'Succeeded', instanceView: { executionState: 'Running' } } } })
        .mockResolvedValueOnce({ data: { properties: { provisioningState: 'Succeeded', instanceView: {
          executionState: 'Succeeded', exitCode: 0, output: 'Truncated console output is not assessment evidence',
        } } } });
      const pending = runPowerStigAudit(opts);
      await jest.advanceTimersByTimeAsync(15000);
      const result = await pending;
      expect(result).toMatchObject({ status: 'succeeded' });
      expect(JSON.parse(result.rawOutput!)).toMatchObject({ MachineId: opts.machineId, RunId: result.jobId, Version: opts.stigVersion });
      const provider = isArcConnected ? 'Microsoft\\.HybridCompute/machines' : 'Microsoft\\.Compute/virtualMachines';
      const version = isArcConnected ? '2025-01-13' : '2025-04-01';
      expect(axios.put).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`^https://management\\.usgovcloudapi\\.net/subscriptions/sub/resourceGroups/rg/providers/${provider}/host/runCommands/stig-audit-[\\da-f-]+\\?api-version=${version}$`)),
        expect.objectContaining({ location: 'usgovvirginia', properties: {
          source: { script: expect.stringContaining('Edge Baseline') }, asyncExecution: false, timeoutInSeconds: 600,
          parameters: [{ name: 'AuditRunId', value: result.jobId }],
          protectedParameters: [{ name: 'ResultUploadUri', value: expect.stringContaining('sig=synthetic-upload-secret') }],
        } }),
        expect.objectContaining({ maxRedirects: 0, headers: { Authorization: 'Bearer synthetic-only-token' } }),
      );
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[0][0]).toBe(`${jest.mocked(axios.put).mock.calls[0][0]}${isArcConnected ? '' : '&$expand=instanceView'}`);
      const body = jest.mocked(axios.put).mock.calls[0][1] as { properties: { source: { script: string } } };
      expect(body.properties.source.script).not.toContain('synthetic-upload-secret');
      expect(downloadToBuffer).toHaveBeenCalledWith(0, expect.any(Number), { conditions: { ifMatch: '"result-v1"' } });
      const storage = await jest.mocked(auditStorage.privateAuditStorage).mock.results[0].value;
      expect(storage.sign).toHaveBeenCalledWith(`powerstig/${result.jobId}/audit.json`, 'cw');
    });
    it.each([
      { executionState: 'Failed', exitCode: 1, output: 'partial' },
      { executionState: 'Succeeded', exitCode: 1, output: 'partial' },
      { executionState: 'Succeeded', output: 'unproven exit status' },
    ])('does not accept failed or unproven execution: %j', async (instanceView) => {
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { properties: { provisioningState: 'Succeeded', instanceView } } });
      expect((await runPowerStigAudit(opts)).status).toBe('failed');
      expect(downloadToBuffer).not.toHaveBeenCalled();
    });
    it('does not mistake empty stdout or stderr for an exit code, and preserves results larger than console limits', async () => {
      reportOverrides.Results = Array.from({ length: 300 }, (_, index) => ({
        RuleId: `V-${100000 + index}`, CheckType: 'Registry', Result: index === 299 ? 'Fail' : 'Pass',
        Reason: `Distinct resource ${index} ${'finding-details-'.repeat(12)}`, Properties: {},
      }));
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { properties: { instanceView: {
        executionState: 'Succeeded', exitCode: 0, output: '', error: 'Non-exit-code diagnostic text',
      } } } });
      const result = await runPowerStigAudit(opts);
      expect(result.status).toBe('succeeded');
      expect(Buffer.byteLength(result.rawOutput!)).toBeGreaterThan(4096);
      expect(JSON.parse(result.rawOutput!).Results).toHaveLength(300);
      expect(JSON.parse(result.rawOutput!).Results[299]).toMatchObject({ RuleId: 'V-100299', Result: 'Fail' });
    });
    it('accepts exactly 16 MiB and rejects one additional byte before download', async () => {
      reportOverrides.Results = [{ RuleId: 'V-100001', CheckType: 'Registry', Result: 'Pass', Reason: '', Properties: {} }];
      reportOverrides.Results[0].Reason = 'x'.repeat(MAX_POWERSTIG_RESULT_BYTES - Buffer.byteLength(report()));
      expect(Buffer.byteLength(report())).toBe(MAX_POWERSTIG_RESULT_BYTES);
      jest.mocked(axios.get).mockResolvedValue({ data: { properties: { instanceView: { executionState: 'Succeeded', exitCode: 0 } } } });
      expect((await runPowerStigAudit(opts)).status).toBe('succeeded');
      reportOverrides.Results[0].Reason += 'x';
      downloadToBuffer.mockClear();
      expect((await runPowerStigAudit(opts)).status).toBe('failed');
      expect(downloadToBuffer).not.toHaveBeenCalled();
    });
    it.each([
      { MachineId: 'another-machine' }, { RunId: 'older-run' },
      { StigId: 'Different_STIG' }, { Version: 'V2R3' }, { Results: [] },
      { CheckedAt: '2020-01-01T00:00:00Z' }, { CheckedAt: '2099-01-01T00:00:00Z' },
    ])('rejects mismatched, replayed or empty private evidence: %j', async (overrides) => {
      reportOverrides = overrides;
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { properties: { instanceView: { executionState: 'Succeeded', exitCode: 0 } } } });
      expect((await runPowerStigAudit(opts)).status).toBe('failed');
    });
    it.each([-300001, -300000, 300000, 300001])('enforces the exact five-minute guest clock allowance (%s ms)', async (offset) => {
      jest.useFakeTimers();
      reportOverrides.CheckedAt = new Date(Date.now() + offset).toISOString();
      jest.mocked(axios.get).mockResolvedValue({ data: { properties: { instanceView: { executionState: 'Succeeded', exitCode: 0 } } } });
      expect((await runPowerStigAudit(opts)).status).toBe(Math.abs(offset) <= 300000 ? 'succeeded' : 'failed');
    });
    it.each([
      { contentLength: MAX_POWERSTIG_RESULT_BYTES + 1, etag: '"large"' },
      { contentLength: 0, etag: '"empty"' }, { contentLength: 100 },
    ])('rejects missing or oversized result metadata before downloading: %j', async (properties) => {
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { properties: { instanceView: { executionState: 'Succeeded', exitCode: 0 } } } });
      getProperties.mockResolvedValue(properties);
      expect((await runPowerStigAudit(opts)).status).toBe('failed');
      expect(downloadToBuffer).not.toHaveBeenCalled();
    });
    it('fails instead of falling back to console evidence if the private result changes or cannot be read', async () => {
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { properties: { instanceView: {
        executionState: 'Succeeded', exitCode: 0, output: 'valid-looking but untrusted console evidence',
      } } } });
      downloadToBuffer.mockResolvedValueOnce(Buffer.from('short'));
      expect(await runPowerStigAudit(opts)).toMatchObject({ status: 'failed', error: expect.stringContaining('length changed') });
      downloadToBuffer.mockRejectedValueOnce(new Error('https://account.blob.core.windows.net/?sig=synthetic-upload-secret'));
      const failed = await runPowerStigAudit(opts);
      expect(failed.status).toBe('failed');
      expect(failed.error).not.toContain('synthetic-upload-secret');
      expect(failed.rawOutput).toBeUndefined();
    });
    it('times out a pending execution without claiming successful empty evidence', async () => {
      jest.useFakeTimers();
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { properties: { provisioningState: 'Succeeded' } } });
      const pending = runPowerStigAudit(opts);
      await jest.advanceTimersByTimeAsync(600000);
      expect(await pending).toMatchObject({ status: 'timeout', error: expect.stringContaining('before retrying') });
    });
    it('rejects mismatched targets and untrusted endpoints before acquiring a token or submitting a script', async () => {
      expect((await runPowerStigAudit({ ...opts, resourceId: `${opts.resourceId}-other` })).status).toBe('failed');
      expect((await runPowerStigAudit({ ...opts, isArcConnected: !isArcConnected })).status).toBe('failed');
      expect((await runPowerStigAudit({ ...opts, location: undefined })).status).toBe('failed');
      process.env.AZURE_ARM_ENDPOINT = 'https://not-azure.example.invalid';
      expect((await runPowerStigAudit(opts)).status).toBe('failed');
      expect(axios.put).not.toHaveBeenCalled();
      expect(azureClients.azureCredential).not.toHaveBeenCalled();
      expect(auditStorage.privateAuditStorage).not.toHaveBeenCalled();
    });
    it('does not expose authenticated ARM request details when requests fail', async () => {
      const failure = new axios.AxiosError('synthetic-only-token must not be persisted');
      jest.mocked(axios.put).mockRejectedValue(failure);
      const result = await runPowerStigAudit(opts);
      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/ARM request failed/);
      expect(result.error).not.toContain('synthetic-only-token');
    });
    it('does not submit any remote action when private storage cannot be established', async () => {
      jest.mocked(auditStorage.privateAuditStorage).mockRejectedValue(new Error('Private assessment container must be private'));
      const result = await runPowerStigAudit(opts);
      expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('must be private') });
      expect(axios.put).not.toHaveBeenCalled();
    });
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

  it.each([
    ['Google_Chrome_Current_Windows', 'V2R11', 'Chrome', '2.11'],
    ['MS_Edge_STIG', 'V2R4', 'Edge', '2.4'],
    ['MOZ_Firefox_STIG', 'V6R6', 'FireFox', '6.6'],
    ['MOZ_Firefox_STIG', 'V6R7', 'FireFox', '6.7'],
  ])('builds a preinstalled-only, audit-only exact %s browser configuration', (benchmarkId, stigVersion, resource, dscVersion) => {
    process.env.POWERSTIG_ALLOW_INSTALL = 'true';
    const script = buildAuditScript({
      machineId: 'host', machineName: 'host', resourceGroupName: 'rg', subscriptionId: 'subscription',
      benchmarkId, stigVersion, osType: 'Windows', isArcConnected: false,
    });
    expect(script).toContain(`${resource} Baseline {`);
    expect(script).toContain(`StigVersion = '${dscVersion}'`);
    expect(script).toContain('Test-DscConfiguration -ReferenceConfiguration');
    expect(script).toContain('automatic installation is disabled');
    expect(script).not.toContain('Install-Module');
    expect(script).not.toContain('OsVersion =');
    expect(script).toContain("$resource.ResourceId -match '^\\[Script\\]'");
    expect(script).toContain("{ 'Skipped' } else { 'Pass' }");
    expect(script).toContain('Browser script placeholder requires external or manual evidence');
    expect(script).not.toContain('Start-DscConfiguration');
    expect(script).not.toContain('Set-DscLocalConfigurationManager');
    if (resource === 'FireFox') {
      expect(script).toContain("[Environment]::Is64BitProcess");
      expect(script).toContain("Test-Path -LiteralPath (Join-Path $firefoxDirectory 'firefox.exe') -PathType Leaf");
      expect(script).toContain("GeneralConfigFileName', 'DoNotObscureFile', 'BeginFileWithComment");
      expect(script).toContain('$passing.Count -ne 1 -or $failing.Count -ne 0');
      expect(script).toContain('Multiple Firefox installation locations require reconciliation');
      expect(script.indexOf('Firefox audit requires')).toBeLessThan(script.indexOf('configuration StigTrackerAudit'));
      expect(script.indexOf('Firefox autoconfiguration prerequisites failed')).toBeLessThan(script.indexOf('$results = @()'));
    }
    expect(() => buildAuditScript({
      machineId: 'host', machineName: 'host', resourceGroupName: 'rg', subscriptionId: 'subscription',
      benchmarkId, stigVersion: 'V99R99', osType: 'Windows', isArcConnected: true,
    })).toThrow(/exactly supported/);
    expect(() => buildAuditScript({
      machineId: 'host', machineName: 'host', resourceGroupName: 'rg', subscriptionId: 'subscription',
      benchmarkId, stigVersion, osType: 'Linux', isArcConnected: true,
    })).toThrow(/requires Windows/);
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
    expect(script).toContain("$results = @($results | Where-Object { $_.RuleId -in @('V-254253') })");
    expect(script).toContain('[Parameter(Mandatory=$true)][string]$ResultUploadUri');
    expect(script).toContain("MachineId  = 'machine-id'");
    expect(script).toContain('RunId      = $AuditRunId');
    expect(script).toContain('-MaximumRedirection 0 -TimeoutSec 60');
    expect(script).toContain(`$jsonBytes.Length -gt ${MAX_POWERSTIG_RESULT_BYTES}`);
    expect(script).toContain('STIG_TRACKER_AUDIT_UPLOADED');
    expect(script).not.toContain('STIG_GZIP_BASE64:');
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