import { randomUUID } from 'crypto';
import { HybridComputeManagementClient } from '@azure/arm-hybridcompute';
import { ComputeManagementClient } from '@azure/arm-compute';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { azureClientOptions, azureCredential } from '../connectors/azureClientOptions';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { ScapContentEntity } from '../models/ScapContent';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { isPublisherVerifiedScapContent, scapContentInput, sha256, validateScapContent } from './scapContent';
import { parseScapResults } from './scapResultParser';
import { privateAuditStorage } from './privateAuditStorage';

const MAX_RESULT_BYTES = 32 * 1024 * 1024;
const EXTENSION_NAME = 'StigTrackerLinuxAudit';
const EXTENSION_OWNER_TAG = 'stig-tracker-purpose';
const EXTENSION_OWNER = 'linux-scap-audit';

export function linuxTargetProblem(machine: MachineEntity): string | null {
  if (machine.osType.toLowerCase() !== 'linux') return 'OpenSCAP requires a Linux host';
  const provider = machine.isArcConnected ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines';
  const expected = `/subscriptions/${machine.subscriptionId}/resourceGroups/${machine.resourceGroupName}/providers/${provider}/${machine.name}`;
  if (machine.resourceId?.toLowerCase() !== expected.toLowerCase() || !machine.location) {
    return 'OpenSCAP requires an Azure-native VM or Azure Arc-connected machine with complete resource identity/location';
  }
  return null;
}

interface ScriptOptions {
  contentUrl: string;
  resultUrl: string;
  manifestUrl: string;
  expectedHash: string;
  dataStreamId: string;
  benchmarkId: string;
  profileId: string;
  machineId: string;
  scanId: string;
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildScapScript(opts: ScriptOptions): string {
  for (const id of [opts.dataStreamId, opts.benchmarkId, opts.profileId]) {
    if (!/^[A-Za-z0-9_.:-]+$/.test(id)) throw new Error('Invalid SCAP execution identifier');
  }
  if (!/^[a-f0-9]{64}$/.test(opts.expectedHash)) throw new Error('Invalid expected content hash');
  for (const value of [opts.contentUrl, opts.resultUrl, opts.manifestUrl]) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash
      || (url.port && url.port !== '443')
      || !/^[a-z0-9]+\.blob\.(core\.windows\.net|core\.usgovcloudapi\.net|core\.chinacloudapi\.cn)$/.test(url.hostname)) {
      throw new Error('SCAP transport requires an HTTPS Azure Blob endpoint');
    }
  }
  // Keep the entire script in extension protected settings; never echo SAS URLs or tool output.
  return `#!/bin/bash
set -euo pipefail
umask 077
export TZ=UTC
for TOOL in oscap curl sha256sum python3 timeout; do
  command -v "$TOOL" >/dev/null || { echo "Required audit tool unavailable: $TOOL"; exit 1; }
done
WORK_DIR="/var/lib/stig-tracker/audit-${randomUUID()}"
mkdir -p "$WORK_DIR"
trap 'rm -rf -- "$WORK_DIR"' EXIT
cd "$WORK_DIR"
curl --silent --fail --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 120 --max-filesize 16777216 ${quote(opts.contentUrl)} -o content.xml 2>/dev/null || { echo "Content retrieval failed"; exit 1; }
echo "${opts.expectedHash}  content.xml" | sha256sum --check --status || { echo "Content hash mismatch"; exit 1; }
timeout 60 oscap ds sds-validate content.xml >validation.log 2>&1 || { echo "Executable data stream validation failed"; exit 1; }
EXIT=0
timeout 1200 oscap xccdf eval --datastream-id ${quote(opts.dataStreamId)} --benchmark-id ${quote(opts.benchmarkId)} --profile ${quote(opts.profileId)} --results-arf arf.xml content.xml >evaluation.log 2>&1 || EXIT=$?
if [ "$EXIT" -ne 0 ] && [ "$EXIT" -ne 2 ]; then
  echo "OpenSCAP audit failed or timed out"; exit 1
fi
test -s arf.xml || { echo "OpenSCAP produced no report"; exit 1; }
python3 - ${quote(opts.machineId)} ${quote(opts.scanId)} ${quote(opts.expectedHash)} <<'PY'
import hashlib, json, os, socket, sys
if os.path.getsize('arf.xml') > ${MAX_RESULT_BYTES}:
    raise SystemExit('ARF exceeds bounded result transport limit')
with open('arf.xml', 'rb') as f:
    digest = hashlib.sha256(f.read()).hexdigest()
with open('manifest.json', 'w') as f:
    json.dump(dict(machineId=sys.argv[1], scanId=sys.argv[2], contentSha256=sys.argv[3],
        reportSha256=digest, hostnames=[socket.gethostname(), socket.getfqdn()]), f)
PY
curl --silent --fail --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 120 -X PUT -H 'x-ms-blob-type: BlockBlob' --upload-file arf.xml ${quote(opts.resultUrl)} >/dev/null 2>&1 || { echo "Private result upload failed"; exit 1; }
curl --silent --fail --proto '=https' --tlsv1.2 --connect-timeout 20 --max-time 30 -X PUT -H 'x-ms-blob-type: BlockBlob' --upload-file manifest.json ${quote(opts.manifestUrl)} >/dev/null 2>&1 || { echo "Private manifest upload failed"; exit 1; }
echo "STIG_TRACKER_AUDIT_UPLOADED"
`;
}

async function ensureAuditExtensionOwnership(read: () => Promise<{
  tags?: Record<string, string>; publisher?: string; handlerType?: string;
}>): Promise<Record<string, string>> {
  let existing: Awaited<ReturnType<typeof read>>;
  try { existing = await read(); }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 404) {
      return { [EXTENSION_OWNER_TAG]: EXTENSION_OWNER };
    }
    // Azure SDK causes may contain authenticated request details.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('Unable to verify Linux audit extension ownership; check Azure extension read permissions and connectivity');
  }
  if (existing.tags?.[EXTENSION_OWNER_TAG] !== EXTENSION_OWNER
    || existing.publisher !== 'Microsoft.Azure.Extensions' || existing.handlerType !== 'CustomScript') {
    throw new Error('The StigTrackerLinuxAudit extension is not owned by this audit workflow; no extension was changed');
  }
  return { ...existing.tags, [EXTENSION_OWNER_TAG]: EXTENSION_OWNER };
}

/** SDK 4.x exposes Arc machineExtensions, not machines.beginRunCommandAndWait. */
export async function executeOnAzureLinux(machine: MachineEntity, script: string): Promise<void> {
  const problem = linuxTargetProblem(machine);
  if (problem) throw new Error(problem);
  const common = {
    publisher: 'Microsoft.Azure.Extensions', typeHandlerVersion: '2.1',
    autoUpgradeMinorVersion: false, enableAutomaticUpgrade: false,
    forceUpdateTag: randomUUID(), protectedSettings: { script: Buffer.from(script).toString('base64') },
  };
  let execute: () => Promise<string | undefined>;
  if (machine.isArcConnected) {
    const client = new HybridComputeManagementClient(azureCredential(), machine.subscriptionId, azureClientOptions());
    const tags = await ensureAuditExtensionOwnership(async () => {
      const existing = await client.machineExtensions.get(machine.resourceGroupName, machine.name, EXTENSION_NAME);
      return { tags: existing.tags, publisher: existing.properties?.publisher, handlerType: existing.properties?.type };
    });
    execute = async () => {
      const result = await client.machineExtensions.beginCreateOrUpdateAndWait(
        machine.resourceGroupName, machine.name, EXTENSION_NAME,
        { location: machine.location, tags, properties: { ...common, type: 'CustomScript' } },
        { abortSignal: AbortSignal.timeout(30 * 60000) },
      );
      return result.properties?.provisioningState;
    };
  } else {
    const client = new ComputeManagementClient(azureCredential(), machine.subscriptionId, azureClientOptions());
    const tags = await ensureAuditExtensionOwnership(async () => {
      const existing = await client.virtualMachineExtensions.get(machine.resourceGroupName, machine.name, EXTENSION_NAME);
      return { tags: existing.tags, publisher: existing.publisher, handlerType: existing.typePropertiesType };
    });
    execute = async () => {
      const result = await client.virtualMachineExtensions.beginCreateOrUpdateAndWait(
        machine.resourceGroupName, machine.name, EXTENSION_NAME,
        { location: machine.location, tags, typePropertiesType: 'CustomScript', ...common },
        { abortSignal: AbortSignal.timeout(30 * 60000) },
      );
      return result.provisioningState;
    };
  }
  try {
    if ((await execute())?.toLowerCase() !== 'succeeded') throw new Error('Linux audit extension did not succeed');
  } catch {
    // Azure errors can include the protected request or signed URL. Do not persist/log them.
    throw new Error('Azure Linux audit execution failed: verify extension permissions, connectivity, installed tooling, and CustomScript handler availability');
  }
}

async function privateTransport(scanId: string) {
  const { container, sign } = await privateAuditStorage();
  const prefix = `oscap/${scanId}/${randomUUID()}`;
  const content = container.getBlockBlobClient(`${prefix}/content.xml`);
  const result = container.getBlockBlobClient(`${prefix}/arf.xml`);
  const manifest = container.getBlockBlobClient(`${prefix}/manifest.json`);
  const [contentUrl, resultUrl, manifestUrl] = await Promise.all([
    sign(content.name, 'r'), sign(result.name, 'cw'), sign(manifest.name, 'cw'),
  ]);
  return { content, result, manifest, contentUrl, resultUrl, manifestUrl };
}

const manifestSchema = z.object({
  machineId: z.string(), scanId: z.string(), contentSha256: z.string(), reportSha256: z.string().regex(/^[a-f0-9]{64}$/),
  hostnames: z.array(z.string().min(1).max(255)).min(1).max(2),
}).strict();

export async function runOpenScapScan(
  machine: MachineEntity, scan: ScanEntity, content: ScapContentEntity, dataSource: DataSource,
): Promise<void> {
  if (!isPublisherVerifiedScapContent(content)) throw new Error('Executable SCAP publisher verification is required before remote execution');
  const problem = linuxTargetProblem(machine);
  if (problem) throw new Error(problem);
  const stored = await dataSource.getRepository(ScapContentEntity).findOne({
    where: { id: content.id, status: 'approved' }, select: { id: true, xml: true },
  });
  if (!stored?.xml || sha256(stored.xml) !== content.sha256) throw new Error('Approved SCAP content bytes are missing or hash mismatch');
  const version = await dataSource.getRepository(StigVersionEntity).findOneByOrFail({ id: content.stigVersionId });
  const controls = await dataSource.getRepository(ControlEntity).find({ where: { stigVersionId: version.id } });
  const validation = validateScapContent(scapContentInput.parse({
    xml: stored.xml, sourceUrl: content.sourceUrl, kind: content.kind,
    dataStreamId: content.dataStreamId, benchmarkId: content.benchmarkId, profileId: content.profileId,
    releaseSourceHash: content.releaseSourceHash, reviewNotes: content.reviewNotes, mappings: content.mappings,
  }), version, controls);
  if (validation.configurationHash !== content.configurationHash) throw new Error('SCAP approved configuration integrity mismatch');
  try {
    const transport = await privateTransport(scan.id);
    await transport.content.upload(stored.xml, Buffer.byteLength(stored.xml), {
      blobHTTPHeaders: { blobContentType: 'application/xml' },
    });
    await executeOnAzureLinux(machine, buildScapScript({
      contentUrl: transport.contentUrl, resultUrl: transport.resultUrl, manifestUrl: transport.manifestUrl,
      expectedHash: content.sha256, dataStreamId: content.dataStreamId, benchmarkId: content.benchmarkId,
      profileId: content.profileId, machineId: machine.id, scanId: scan.id,
    }));
    async function read(blob: typeof transport.result, maxBytes: number): Promise<string> {
      const props = await blob.getProperties();
      if (!props.contentLength || props.contentLength > maxBytes) throw new Error('Missing or oversized assessment artifact');
      return (await blob.downloadToBuffer(0, props.contentLength, { conditions: { ifMatch: props.etag } })).toString('utf8');
    }
    // Only read the exact generated blob clients; never a URL supplied by the host/report.
    const manifest = manifestSchema.parse(JSON.parse(await read(transport.manifest, 8192)));
    const xml = await read(transport.result, MAX_RESULT_BYTES);
    if (manifest.machineId !== machine.id || manifest.scanId !== scan.id || manifest.contentSha256 !== content.sha256
      || manifest.reportSha256 !== sha256(xml)) throw new Error('Assessment artifact identity/hash mismatch');
    await parseScapResults(xml, machine, scan, dataSource, {
      content, selectedRuleIds: validation.selectedRuleIds, knownRuleIds: validation.knownRuleIds, arfBlobUrl: transport.result.url,
      targetHostnames: manifest.hostnames, completedAt: new Date(),
    });
  } catch (error) {
    // Preserve safe validation errors, but never leak Azure SDK/SAS request details.
    if (error instanceof Error && !/https?:|sig=|AccountKey|SharedAccessSignature/i.test(error.message)
      && !('request' in error) && !('response' in error)) throw error;
    // Raw SDK causes may include signed URLs; do not attach them to a persisted scan error.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('Linux assessment private artifact transport failed; verify storage credentials, access and network connectivity');
  }
}

export function isMockMode(): boolean {
  return process.env.MOCK_MODE === 'true';
}
