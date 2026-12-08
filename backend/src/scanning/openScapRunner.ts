/**
 * Linux OpenSCAP Scanner
 *
 * Runs an SCAP/XCCDF evaluation on Linux Arc-connected machines using
 * Azure Arc RunExtension with the following shell command sequence:
 *
 *   1. Install oscap-scanner if missing  (dnf/apt)
 *   2. Download the XCCDF content from DISA
 *   3. Run: oscap xccdf eval --profile stig --results-arf /tmp/arf.xml <content>
 *   4. Upload /tmp/arf.xml to Azure Blob Storage
 *   5. Attach the blob URL to version-scoped rule evidence
 *
 * Called from scan orchestrator when machine.osType === 'Linux'.
 */

import { HybridComputeManagementClient } from '@azure/arm-hybridcompute';
import { BlobServiceClient } from '@azure/storage-blob';
import { azureClientOptions, azureCredential } from '../connectors/azureClientOptions';
import { DataSource } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { ScanEntity } from '../models/Scan';
import { logger } from '../utils/logger';

export interface OpenScapScanOptions {
  benchmarkXccdfUrl: string;
  profileName: string;
  stigVersionId: string;
  dataStream?: string;
}

export async function runOpenScapScan(
  machine: MachineEntity,
  scan: ScanEntity,
  opts: OpenScapScanOptions,
  dataSource: DataSource,
): Promise<void> {
  logger.info(`[OpenSCAP] Starting scan on ${machine.name}`);

  const script = buildScapScript(opts);
  const runOutput = await executeOnArcLinux(machine, script);

  // Parse embedded ARF XML from the output (base64 encoded block between markers)
  const arfXml = extractArfFromOutput(runOutput);
  if (!arfXml) {
    throw new Error(`OpenSCAP returned no ARF results for ${machine.name}`);
  }

  // Persist result XML to blob storage and record in DB
  const blobUrl = await uploadResultBlob(machine.name, scan.id, arfXml);

  // Now parse findings
  const { parseScapResults } = await import('./scapResultParser');
  await parseScapResults(arfXml, machine, scan, dataSource, {
    stigVersionId: opts.stigVersionId, arfBlobUrl: blobUrl,
  });

  logger.info(`[OpenSCAP] Scan complete for ${machine.name}`);
}

// ─── Script builder ───────────────────────────────────────────────────────────

export function buildScapScript(opts: OpenScapScanOptions): string {
  const { benchmarkXccdfUrl, profileName } = opts;
  const contentPath = '${WORK_DIR}/stig_content.zip';
  const arfPath     = '${WORK_DIR}/stig_arf.xml';

  // ── Audit #10: validate inputs before composing the bash script ───────────
  // benchmarkXccdfUrl must be HTTPS, on a known DISA / NIST / mil host, and
  // contain no shell metacharacters.
  const allowedHostPattern = /^https:\/\/(public\.cyber\.mil|www\.cyber\.mil|ncp\.nist\.gov|csrc\.nist\.gov|dl\.dod\.cyber\.mil)\//;
  if (!allowedHostPattern.test(benchmarkXccdfUrl)) {
    throw new Error(`OpenSCAP: refusing benchmarkXccdfUrl "${benchmarkXccdfUrl}" \u2014 must match ${allowedHostPattern}`);
  }
  if (/[\s"'`$\\;|&<>(){}]/.test(benchmarkXccdfUrl)) {
    throw new Error('OpenSCAP: benchmarkXccdfUrl contains forbidden shell metacharacters');
  }
  // profileName: alphanumeric + - _ . : / only (matches XCCDF profile id syntax)
  if (!/^[A-Za-z0-9_\-:./]+$/.test(profileName)) {
    throw new Error(`OpenSCAP: refusing profileName "${profileName}" \u2014 must match /^[A-Za-z0-9_\\-:./]+$/`);
  }

  return `#!/bin/bash
set -euo pipefail
WORK_DIR=$(mktemp -d /tmp/stig-tracker-oscap.XXXXXXXX)
trap 'rm -rf -- "$WORK_DIR"' EXIT

# ── Install oscap if needed ──────────────────────────────────────────────────
if ! command -v oscap &>/dev/null; then
  if command -v dnf &>/dev/null; then
    dnf install -y openscap-scanner 2>&1
  elif command -v apt-get &>/dev/null; then
    apt-get install -y libopenscap8 2>&1
  else
    echo "ERROR: Cannot determine package manager"; exit 1
  fi
fi

# ── Download STIG content ────────────────────────────────────────────────────
curl -fsSL "${benchmarkXccdfUrl}" -o "${contentPath}"
if file "${contentPath}" | grep -q "Zip"; then
  cd "$WORK_DIR" && unzip -o stig_content.zip -d stig_content/
  mapfile -t CANDIDATES < <(find "$WORK_DIR/stig_content" -name "*xccdf.xml")
  if [ "\${#CANDIDATES[@]}" -ne 1 ]; then
    echo "ERROR: SCAP archive must contain exactly one XCCDF document"
    exit 1
  fi
  XCCDF="\${CANDIDATES[0]}"
else
  XCCDF="${contentPath}"
fi

# ── Run SCAP evaluation ──────────────────────────────────────────────────────
rm -f "${arfPath}"
oscap info "$XCCDF" | grep -F -- "${profileName}" >/dev/null || {
  echo "ERROR: Requested profile is not present in the downloaded SCAP content"
  exit 1
}
EXIT=0
oscap xccdf eval \\
  --profile "${profileName}" \\
  --results-arf "${arfPath}" \\
  --report "$WORK_DIR/stig_report.html" \\
  "$XCCDF" || EXIT=$?
if [ "$EXIT" -ne 0 ] && [ "$EXIT" -ne 2 ]; then
  echo "ERROR: OpenSCAP evaluation failed with exit code $EXIT"
  exit "$EXIT"
fi

# ── Encode ARF XML for extraction ───────────────────────────────────────────
if [ -f "${arfPath}" ]; then
  echo "===ARF_BEGIN==="
  base64 -w 0 "${arfPath}"
  echo ""
  echo "===ARF_END==="
  echo "OSCAP_EXIT=\${EXIT:-0}"
else
  echo "ERROR: ${arfPath} not found"
  exit 1
fi`;
}

// ─── Azure Arc execution ─────────────────────────────────────────────────────

async function executeOnArcLinux(machine: MachineEntity, script: string): Promise<string> {
  const client = new HybridComputeManagementClient(azureCredential(), machine.subscriptionId, azureClientOptions());

  const result = await (client.machines as any).beginRunCommandAndWait(
    machine.resourceGroupName,
    machine.name,
    {
      source:     { script },
      parameters: [],
    } as any,
  );
  return result?.value?.[0]?.message ?? '';
}

// ─── ARF extraction ───────────────────────────────────────────────────────────

function extractArfFromOutput(output: string): string | null {
  const match = output.match(/===ARF_BEGIN===\r?\n([\s\S]+?)\r?\n===ARF_END===/);
  if (!match) return null;
  try {
    return Buffer.from(match[1].trim(), 'base64').toString('utf-8');
  } catch {
    return null;
  }
}

// ─── Blob upload ──────────────────────────────────────────────────────────────

async function uploadResultBlob(machineName: string, scanId: string, xml: string): Promise<string> {
  const connStr = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!connStr) {
    logger.warn('[OpenSCAP] AZURE_STORAGE_CONNECTION_STRING not set — skipping blob upload');
    return '';
  }

  const blobServiceClient = BlobServiceClient.fromConnectionString(connStr);
  const containerClient   = blobServiceClient.getContainerClient('stig-scan-results');
  // Private container (no `access` option) — scan results contain sensitive
  // compliance/vulnerability data and must never be anonymously readable.
  await containerClient.createIfNotExists();

  const blobName   = `oscap/${machineName}/${scanId}/arf.xml`;
  const blockBlob  = containerClient.getBlockBlobClient(blobName);
  await blockBlob.upload(xml, Buffer.byteLength(xml, 'utf-8'), {
    blobHTTPHeaders: { blobContentType: 'application/xml' },
  });

  return blockBlob.url;
}

// ─── Mock helper ──────────────────────────────────────────────────────────────

export function isMockMode(): boolean {
  return process.env.MOCK_MODE === 'true';
}
