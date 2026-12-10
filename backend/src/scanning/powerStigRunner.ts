/**
 * PowerSTIG Runner
 *
 * Executes STIG compliance checks on Azure VMs and Arc-connected machines using
 * PowerSTIG DSC configurations delivered via:
 *
 *   - Azure VMs:          Compute managed Run Commands ARM API
 *   - Arc-connected:      Hybrid Compute managed Run Commands ARM API
 *
 * Flow:
 *   1. Generate a PowerSTIG audit script for the target machine's OS/STIG
 *   2. Submit the script via the appropriate Run Command API
 *   3. Poll for completion (async job)
 *   4. Read the full, run-bound result from private Blob storage
 *
 * Browser audits require the pinned PowerSTIG module to be preinstalled.
 * OS audits retain the configured optional module-installation policy.
 *
 * Required Azure RBAC on calling identity:
 *   - Microsoft.Compute/virtualMachines/{read,runcommands/read,runcommands/write}
 *   - Microsoft.HybridCompute/machines/read and machines/runcommands/{read,write}
 */

import axios from 'axios';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { azureClientOptions, azureCredential } from '../connectors/azureClientOptions';
import { privateAuditStorage } from './privateAuditStorage';
import { extractJson, MAX_POWERSTIG_RESULT_BYTES } from './dscResultParser';
import {
  POWERSTIG_MODULE_VERSION,
  isPowerStigVersionSupported,
  powerStigBenchmarkKey,
  resolvePowerStigBenchmark,
  resolvePowerStigProductBenchmark,
  isPowerStigProductVersionSupported,
} from './powerStigSupport';

export interface PowerStigRunOptions {
  machineId: string;
  machineName: string;
  resourceGroupName: string;
  subscriptionId: string;
  benchmarkId: string;   // e.g. "Windows_10_STIG"
  stigVersion: string;   // e.g. "V2R8"
  osType: string;        // "Windows" | "Linux"
  isArcConnected: boolean;
  resourceId?: string;
  location?: string;
  /** Optional: only check these specific Vuln IDs */
  targetRuleIds?: string[];
}

export interface PowerStigRunResult {
  jobId: string;
  status: 'submitted' | 'running' | 'succeeded' | 'failed' | 'timeout';
  rawOutput?: string;
  error?: string;
  submittedAt: Date;
}

/** Maximum seconds to wait for a Run Command job to complete */
const POLL_TIMEOUT_SEC = 600;
const POLL_INTERVAL_SEC = 15;

/**
 * Submit a PowerSTIG audit run to a machine and wait for results.
 */
export async function runPowerStigAudit(opts: PowerStigRunOptions): Promise<PowerStigRunResult> {
  const submittedAt = new Date();
  const jobId = `stig-audit-${randomUUID()}`;
  try {
    const provider = opts.isArcConnected ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines';
    const expected = `/subscriptions/${opts.subscriptionId}/resourceGroups/${opts.resourceGroupName}/providers/${provider}/${opts.machineName}`;
    if (!/^[A-Za-z0-9_.-]+$/.test(opts.machineName) || ['.', '..'].includes(opts.machineName)
      || opts.osType.toLowerCase() !== 'windows' || opts.resourceId?.toLowerCase() !== expected.toLowerCase()
      || !opts.location) {
      throw new Error('PowerSTIG audit requires a Windows machine with complete matching Azure/Arc resource identity and location');
    }
    const endpoint = new URL(azureClientOptions().endpoint ?? 'https://management.azure.com');
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || endpoint.pathname !== '/' || endpoint.port
      || !['management.azure.com', 'management.usgovcloudapi.net', 'management.chinacloudapi.cn'].includes(endpoint.hostname)) {
      throw new Error('PowerSTIG audit requires a supported HTTPS Azure Resource Manager endpoint');
    }
    const script = buildAuditScript(opts);
    const storage = await privateAuditStorage();
    const artifact = storage.container.getBlockBlobClient(`powerstig/${jobId}/audit.json`);
    const resultUrl = await storage.sign(artifact.name, 'cw');
    logger.info(`[PowerSTIGRunner] Submitting audit to ${opts.machineName} (${opts.isArcConnected ? 'Arc' : 'VM'})`);
    const execution = await runManagedCommand(opts, script, submittedAt, jobId, endpoint, resultUrl);
    if (execution.status !== 'succeeded') return execution;
    const properties = await artifact.getProperties();
    if (!properties.contentLength || properties.contentLength > MAX_POWERSTIG_RESULT_BYTES || !properties.etag) {
      throw new Error('PowerSTIG private result is missing, oversized or lacks an ETag');
    }
    const bytes = await artifact.downloadToBuffer(0, properties.contentLength, { conditions: { ifMatch: properties.etag } });
    if (bytes.length !== properties.contentLength) throw new Error('PowerSTIG private result length changed during retrieval');
    const rawOutput = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const audit = extractJson(rawOutput);
    if (!audit || audit.MachineId !== opts.machineId || audit.RunId !== jobId
      || audit.StigId !== opts.benchmarkId || audit.Version !== opts.stigVersion || !audit.Results.length) {
      throw new Error('PowerSTIG private result is malformed, empty or does not match the requested machine, run and exact release');
    }
    const checkedAt = Date.parse(audit.CheckedAt);
    if (checkedAt < submittedAt.getTime() - 300000 || checkedAt > Date.now() + 300000) {
      throw new Error('PowerSTIG private result observation time is outside the current audit window; check guest clock synchronization');
    }
    return { jobId, status: 'succeeded', rawOutput, submittedAt };
  } catch (error) {
    const message = error instanceof Error && !axios.isAxiosError(error)
      && !('request' in error) && !('response' in error)
      && !/https?:|sig=|AccountKey|SharedAccessSignature/i.test(error.message)
      ? error.message : 'PowerSTIG assessment request failed; verify Azure permissions, private storage and connectivity';
    logger.error(`[PowerSTIGRunner] Failed for ${opts.machineName}: ${message}`);
    return {
      jobId,
      status: 'failed',
      error: message,
      submittedAt,
    };
  }
}

async function runManagedCommand(
  opts: PowerStigRunOptions,
  script: string,
  submittedAt: Date,
  jobId: string,
  endpoint: URL,
  resultUrl: string,
): Promise<PowerStigRunResult> {
  const provider = opts.isArcConnected ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines';
  const version = opts.isArcConnected ? '2025-01-13' : '2025-04-01';
  const path = `/subscriptions/${encodeURIComponent(opts.subscriptionId)}/resourceGroups/${encodeURIComponent(opts.resourceGroupName)}/providers/${provider}/${encodeURIComponent(opts.machineName)}/runCommands/${jobId}`;
  const url = `${endpoint.origin}${path}?api-version=${version}`;
  const readUrl = opts.isArcConnected ? url : `${url}&$expand=instanceView`;
  const deadline = Date.now() + POLL_TIMEOUT_SEC * 1000;
  const options = async () => {
    const token = await azureCredential().getToken(`${endpoint.origin}/.default`);
    if (!token) throw new Error('Unable to obtain PowerSTIG Run Command authorization');
    return {
      headers: { Authorization: `Bearer ${token.token}` }, maxRedirects: 0,
      timeout: Math.max(1, Math.min(30000, deadline - Date.now())), maxContentLength: 2 * 1024 * 1024,
    };
  };
  const responseSchema = z.object({
    properties: z.object({
      provisioningState: z.string().optional(),
      instanceView: z.object({
        executionState: z.string().optional(), exitCode: z.number().int().optional(),
        output: z.string().optional(),
      }).optional(),
    }),
  });
  try {
    await axios.put(url, {
      location: opts.location, tags: { 'stig-tracker-purpose': 'powerstig-audit' },
      properties: {
        source: { script }, asyncExecution: false, timeoutInSeconds: POLL_TIMEOUT_SEC,
        parameters: [{ name: 'AuditRunId', value: jobId }],
        protectedParameters: [{ name: 'ResultUploadUri', value: resultUrl }],
      },
    }, await options());
    while (Date.now() < deadline) {
      const { data } = await axios.get<unknown>(readUrl, await options());
      const { properties } = responseSchema.parse(data);
      const view = properties.instanceView;
      if (['failed', 'canceled'].includes(properties.provisioningState?.toLowerCase() ?? '')
        || ['failed', 'canceled', 'timedout'].includes(view?.executionState?.toLowerCase() ?? '')) {
        return { jobId, status: view?.executionState?.toLowerCase() === 'timedout' ? 'timeout' : 'failed',
          error: 'PowerSTIG Run Command did not complete successfully; inspect the retained run command instance view', submittedAt };
      }
      if (view?.executionState?.toLowerCase() === 'succeeded') {
        if (view.exitCode !== 0) {
          return { jobId, status: 'failed', error: 'PowerSTIG Run Command did not return an explicit zero exit code', submittedAt };
        }
        return { jobId, status: 'succeeded', submittedAt };
      }
      await sleep(Math.min(POLL_INTERVAL_SEC * 1000, Math.max(0, deadline - Date.now())));
    }
    return { jobId, status: 'timeout', error: 'PowerSTIG Run Command timed out; inspect the retained run command before retrying', submittedAt };
  } catch (error) {
    if (axios.isAxiosError(error)) {
      // Axios causes retain authenticated request headers and must not reach logs.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`PowerSTIG Run Command ARM request failed${error.response ? ` (HTTP ${error.response.status})` : ''}; check permissions, agent support and connectivity`);
    }
    throw error;
  }
}

/**
 * Build the PowerShell reference audit and protected-parameter result upload.
 *
 * The script:
 *   1. Requires pinned PowerSTIG; only OS audits may use optional installation.
 *   2. Builds a DSC configuration for the specified STIG.
 *   3. Runs Test-DscConfiguration in audit mode.
 *   4. Uploads full JSON to the server-generated private Blob destination.
 */
/** Quote a string as a PowerShell single-quoted literal (escapes embedded quotes). */
function psSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Build the `Where-Object` rule filter. Rule IDs are validated against a strict
 * STIG identifier pattern and quoted as PowerShell literals so a hostile rule ID
 * cannot inject arbitrary commands into the Run Command payload (runs as SYSTEM).
 */
function buildRuleFilter(targetRuleIds?: string[]): string {
  if (!targetRuleIds?.length) return '';
  const valid = targetRuleIds.filter(
    (id) => typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id),
  );
  if (!valid.length) return '';
  const list = valid.map(psSingleQuote).join(',');
  return `$results = @($results | Where-Object { $_.RuleId -in @(${list}) })`;
}

export { resolvePowerStigBenchmark, isPowerStigVersionSupported, powerStigBenchmarkKey };

function normalizePowerStigVersion(version: string): string {
  const disaVersion = version.match(/^V(\d+)R(\d+)$/i);
  const normalized = disaVersion ? `${disaVersion[1]}.${disaVersion[2]}` : version;
  if (!/^\d+\.\d+$/.test(normalized)) {
    throw new Error(`Invalid PowerSTIG version ${version}`);
  }
  return normalized;
}

export function buildAuditScript(opts: PowerStigRunOptions): string {
  const moduleVersion = POWERSTIG_MODULE_VERSION;
  const moduleRepository = process.env.POWERSTIG_REPOSITORY || 'PSGallery';
  const product = resolvePowerStigProductBenchmark(opts.benchmarkId);
  const allowModuleInstall = !product && process.env.POWERSTIG_ALLOW_INSTALL !== 'false';
  const benchmark = resolvePowerStigBenchmark(opts.benchmarkId) ?? product;
  if (!benchmark) {
    throw new Error(`PowerSTIG does not support benchmark ${opts.benchmarkId}`);
  }
  if (product && (opts.osType.toLowerCase() !== 'windows'
    || !isPowerStigProductVersionSupported(opts.benchmarkId, opts.stigVersion))) {
    throw new Error('PowerSTIG browser assessment requires Windows and an exactly supported pinned release');
  }

  const stigVersion = normalizePowerStigVersion(opts.stigVersion);
  const resourceParameters = benchmark.resource === 'WindowsServer'
    ? `            OsVersion = ${psSingleQuote(benchmark.osVersion)}\n            OsRole = ${psSingleQuote(benchmark.osRole)}`
    : benchmark.resource === 'WindowsClient' ? `            OsVersion = ${psSingleQuote(benchmark.osVersion)}` : '';
  const ruleFilter = buildRuleFilter(opts.targetRuleIds);
  const skippedBrowserRule = product ? "$resource.ResourceId -match '^\\[Script\\]'" : '$false';
  const firefoxPreflight = product?.resource === 'FireFox' ? `
$firefoxDirectory = Join-Path $env:ProgramFiles 'Mozilla Firefox'
if (-not [Environment]::Is64BitProcess -or -not (Test-Path -LiteralPath (Join-Path $firefoxDirectory 'firefox.exe') -PathType Leaf)) {
  throw 'Firefox audit requires the standard 64-bit Program Files installation; custom and per-user installations require external evidence.'
}
if (\${env:ProgramFiles(x86)} -and (Test-Path -LiteralPath (Join-Path \${env:ProgramFiles(x86)} 'Mozilla Firefox\\firefox.exe'))) {
  throw 'Multiple Firefox installation locations require reconciliation before a host-wide audit.'
}
` : '';
  const firefoxPrerequisites = product?.resource === 'FireFox' ? `
foreach ($prerequisite in @('GeneralConfigFileName', 'DoNotObscureFile', 'BeginFileWithComment')) {
  $pattern = '^\\[ReplaceText\\]' + $prerequisite + '(?:$|::)'
  $passing = @($audit.ResourcesInDesiredState | Where-Object { $_.ResourceId -match $pattern })
  $failing = @($audit.ResourcesNotInDesiredState | Where-Object { $_.ResourceId -match $pattern })
  if ($passing.Count -ne 1 -or $failing.Count -ne 0) {
    throw 'Firefox autoconfiguration prerequisites failed or are missing; preference-file matches cannot establish effective browser policy.'
  }
}
` : '';
  const installModule = allowModuleInstall
    ? `    Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope CurrentUser | Out-Null
    Install-Module -Name PowerSTIG -RequiredVersion ${moduleVersion} -Repository ${psSingleQuote(moduleRepository)} -Force -SkipPublisherCheck -Scope AllUsers`
    : `    throw 'PowerSTIG ${moduleVersion} is not installed and automatic installation is disabled. Preinstall the module from an approved offline source.'`;

  return `
#Requires -RunAsAdministrator
param(
  [Parameter(Mandatory=$true)][string]$ResultUploadUri,
  [Parameter(Mandatory=$true)][string]$AuditRunId
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope Process -Force

# ── 1. Ensure PowerSTIG is installed ─────────────────────────────────────────
if (-not (Get-Module -ListAvailable -Name PowerSTIG | Where-Object { $_.Version -eq '${moduleVersion}' })) {
    Write-Host "Installing PowerSTIG ${moduleVersion}..."
${installModule}
}
Import-Module PowerSTIG -RequiredVersion ${moduleVersion} -Force
${firefoxPreflight}

# ── 2. Compile an audit-only DSC reference configuration ──────────────────────
$configurationSource = @'
configuration StigTrackerAudit {
  Import-DscResource -ModuleName @{ModuleName='PowerSTIG'; RequiredVersion='${moduleVersion}'}
  Node localhost {
    ${benchmark.resource} Baseline {
${resourceParameters}
      StigVersion = ${psSingleQuote(stigVersion)}
    }
  }
}
'@
Invoke-Expression $configurationSource

$auditPath = Join-Path $env:TEMP ('stig-tracker-' + [guid]::NewGuid().ToString('N'))
StigTrackerAudit -OutputPath $auditPath | Out-Null
$audit = Test-DscConfiguration -ReferenceConfiguration (Join-Path $auditPath 'localhost.mof') -Detailed
if ($null -eq $audit -or -not $audit.PSObject.Properties['InDesiredState']) {
  throw 'DSC did not return a detailed result for the current reference audit'
}
${firefoxPrerequisites}

# ── 3. Translate DSC resource state into rule results ─────────────────────────
$results = @()
foreach ($resource in @($audit.ResourcesInDesiredState)) {
  $ruleId = [regex]::Match($resource.ResourceId, 'V-\\d+').Value
  if (-not $ruleId) { continue }
  $results += [pscustomobject]@{
    RuleId = $ruleId
    CheckType = [regex]::Match($resource.ResourceId, '^\\[([^]]+)\\]').Groups[1].Value
    Result = $(if (${skippedBrowserRule}) { 'Skipped' } else { 'Pass' })
    Reason = $(if (${skippedBrowserRule}) { 'Browser script placeholder requires external or manual evidence' } else { 'Configuration matches STIG requirement' })
    Properties = @{ ResourceId = $resource.ResourceId }
    }
}
foreach ($resource in @($audit.ResourcesNotInDesiredState)) {
  $ruleId = [regex]::Match($resource.ResourceId, 'V-\\d+').Value
  if (-not $ruleId) { continue }
  $results += [pscustomobject]@{
    RuleId = $ruleId
    CheckType = [regex]::Match($resource.ResourceId, '^\\[([^]]+)\\]').Groups[1].Value
    Result = $(if (${skippedBrowserRule}) { 'Skipped' } else { 'Fail' })
    Reason = $(if (${skippedBrowserRule}) { 'Browser script placeholder requires external or manual evidence' } else { 'Configuration does not match STIG requirement' })
    Properties = @{ ResourceId = $resource.ResourceId }
    }
}
${ruleFilter}

# ── 4. Output JSON ────────────────────────────────────────────────────────────
$output = [pscustomobject]@{
    MachineId  = ${psSingleQuote(opts.machineId)}
    RunId      = $AuditRunId
    Machine    = $env:COMPUTERNAME
  StigId     = ${psSingleQuote(opts.benchmarkId)}
  Version    = ${psSingleQuote(opts.stigVersion)}
    CheckedAt  = (Get-Date -Format 'o')
    Results    = $results
}

$null = Remove-Item -Path $auditPath -Recurse -Force -ErrorAction SilentlyContinue
$json = $output | ConvertTo-Json -Depth 10 -Compress
$jsonBytes = [Text.Encoding]::UTF8.GetBytes($json)
if ($jsonBytes.Length -gt ${MAX_POWERSTIG_RESULT_BYTES}) {
  throw 'PowerSTIG audit result exceeds the bounded private transport limit'
}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $response = Invoke-WebRequest -UseBasicParsing -Uri $ResultUploadUri -Method Put -Body $jsonBytes -ContentType 'application/json' -Headers @{'x-ms-blob-type'='BlockBlob'} -MaximumRedirection 0 -TimeoutSec 60
  if ($response.StatusCode -ne 201) { throw 'Unexpected result upload status' }
} catch {
  throw 'PowerSTIG private result upload failed; verify the approved Blob network path and short-lived upload authorization'
}
'STIG_TRACKER_AUDIT_UPLOADED'
`.trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
