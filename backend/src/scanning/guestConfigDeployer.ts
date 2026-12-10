/**
 * Azure Guest Configuration Deployer
 *
 * Manages Azure Policy Guest Configuration assignments for fleet-wide
 * continuous STIG compliance monitoring — an alternative to per-machine
 * Run Commands that scales to thousands of VMs and Arc machines.
 *
 * Architecture:
 *   1. Guest Configuration packages are authored from XCCDF STIG content
 *      and stored in an Azure Blob Storage container.
 *   2. Azure Policy initiatives assign GC packages to scopes (subscriptions,
 *      management groups) with DeployIfNotExists + AuditIfNotExists effects.
 *   3. Compliance results flow back through Azure Policy compliance API.
 *   4. This module reads those compliance results and syncs them to our DB.
 *
 * Required Azure RBAC:
 *   - Guest Configuration Resource Contributor
 *   - Policy Contributor  (for initiative assignments)
 *   - Reader on all resources in scope
 *
 * Required env vars:
 *   AZURE_SUBSCRIPTION_ID
 *   GC_STORAGE_ACCOUNT        (storage account for GC packages)
 *   GC_STORAGE_CONTAINER      (blob container, default: stig-gc-packages)
 *   GC_RESOURCE_GROUP         (RG where GC assignments live)
 */

import { GuestConfigurationClient, GuestConfigurationAssignmentReport } from '@azure/arm-guestconfiguration';
import { PolicyClient } from '@azure/arm-policy';
import { DataSource } from 'typeorm';
import { createHash } from 'crypto';
import { FindingEntity } from '../models/Finding';
import { ControlEntity } from '../models/Control';
import { shouldReplaceFinding } from './sourceFidelity';
import { logger } from '../utils/logger';
import { azureClientOptions, azureCredential } from '../connectors/azureClientOptions';
import { StigVersionEntity } from '../models/StigVersion';
import { answerTransaction } from '../services/assessmentHierarchy';
import { ccisToNistControls } from '../data/cciNistMapping';

const GC_STORAGE_CONTAINER = process.env.GC_STORAGE_CONTAINER ?? 'stig-gc-packages';
const GC_RESOURCE_GROUP    = process.env.GC_RESOURCE_GROUP ?? 'stig-tracker-rg';

export interface GcDeployOptions {
  subscriptionId: string;
  resourceGroupName?: string;
  /** Scope for policy assignment — defaults to subscription scope */
  assignmentScope?: string;
  benchmarkId: string;
  stigVersion: string;
  /** Storage Account URL where GC package is uploaded */
  packageStorageUri: string;
}

export interface GcComplianceSummary {
  assignmentName: string;
  compliant: number;
  nonCompliant: number;
  unknown: number;
  total: number;
}

const gcClients  = new Map<string, GuestConfigurationClient>();
const polClients = new Map<string, PolicyClient>();

function getGcClient(subId: string): GuestConfigurationClient {
  if (!gcClients.has(subId)) {
    gcClients.set(subId, new GuestConfigurationClient(azureCredential(), subId, azureClientOptions()));
  }
  return gcClients.get(subId)!;
}

function getPolicyClient(subId: string): PolicyClient {
  if (!polClients.has(subId)) {
    polClients.set(subId, new PolicyClient(azureCredential(), subId));
  }
  return polClients.get(subId)!;
}

/**
 * List all Guest Configuration assignments under a subscription.
 * Returns assignments whose name starts with "stig-" to filter ours.
 */
export async function listStigGcAssignments(subscriptionId: string): Promise<string[]> {
  const client = getGcClient(subscriptionId);
  const assignments: string[] = [];

  try {
    const pages = client.guestConfigurationAssignments.listSubscriptionList();
    for await (const page of pages) {
      if (page.name?.startsWith('stig-')) {
        assignments.push(page.name);
      }
    }
  } catch (error) {
    logger.warn('[GcDeployer] Could not list GC assignments', { error });
    throw error;
  }

  return assignments;
}

/**
 * Assign a Guest Configuration package to a VM.
 * Creates or updates the GuestConfigurationAssignment.
 *
 * @param subscriptionId  Azure subscription
 * @param resourceGroup   VM resource group
 * @param vmName          VM name
 * @param assignmentName  e.g. "stig-windows10-v2r8"
 * @param packageUri      Blob Storage URI of the compiled GC package (.zip)
 * @param packageHash     SHA-256 of the package for integrity verification
 */
export async function assignGcToVm(
  subscriptionId: string,
  resourceGroup: string,
  vmName: string,
  assignmentName: string,
  packageUri: string,
  packageHash: string,
): Promise<void> {
  const client = getGcClient(subscriptionId);

  logger.info(`[GcDeployer] Assigning GC "${assignmentName}" to VM ${vmName}`);

  await client.guestConfigurationAssignments.createOrUpdate(
    assignmentName,
    resourceGroup,
    vmName,
    {
      name: assignmentName,
      properties: {
        guestConfiguration: {
          name:         assignmentName,
          contentUri:   packageUri,
          contentHash:  packageHash,
          assignmentType: 'Audit',
        },
      },
    },
  );
}

/**
 * Assign a Guest Configuration package to an Arc-connected machine.
 */
export async function assignGcToArcMachine(
  subscriptionId: string,
  resourceGroup: string,
  machineName: string,
  assignmentName: string,
  packageUri: string,
  packageHash: string,
): Promise<void> {
  const client = getGcClient(subscriptionId);

  logger.info(`[GcDeployer] Assigning GC "${assignmentName}" to Arc machine ${machineName}`);

  // Arc machines use the same assignment API but routed differently
  await client.guestConfigurationHcrpAssignments.createOrUpdate(
    assignmentName,
    resourceGroup,
    machineName,
    {
      name: assignmentName,
      properties: {
        guestConfiguration: {
          name:         assignmentName,
          contentUri:   packageUri,
          contentHash:  packageHash,
          assignmentType: 'Audit',
        },
      },
    },
  );
}

/**
 * Retrieve Guest Configuration assignment compliance reports for a VM.
 * Returns the latest report for the given assignment.
 */
export async function getVmGcComplianceReport(
  subscriptionId: string,
  resourceGroup: string,
  vmName: string,
  assignmentName: string,
): Promise<GcAssignmentReport | null> {
  return getMachineGcComplianceReport(subscriptionId, resourceGroup, vmName, assignmentName, 'vm');
}

type ReportClient = Pick<GuestConfigurationClient, 'guestConfigurationAssignmentReports' | 'guestConfigurationHcrpAssignmentReports'>;

export async function getMachineGcComplianceReport(
  subscriptionId: string, resourceGroup: string, machineName: string, assignmentName: string,
  target: 'vm' | 'arc', client: ReportClient = getGcClient(subscriptionId),
): Promise<GcAssignmentReport | null> {
  const reports = target === 'arc' ? client.guestConfigurationHcrpAssignmentReports : client.guestConfigurationAssignmentReports;
  try {
    const listed = await reports.list(resourceGroup, assignmentName, machineName);
    const completed = (listed.value ?? []).filter((report) => {
      const properties = report.properties;
      const end = properties?.endTime ?? properties?.details?.endTime;
      return end instanceof Date && Number.isFinite(end.getTime())
        && ['Compliant', 'NonCompliant'].includes(properties?.complianceStatus ?? properties?.details?.complianceStatus ?? '');
    }).sort((a, b) =>
      (b.properties?.endTime ?? b.properties?.details?.endTime)!.getTime()
      - (a.properties?.endTime ?? a.properties?.details?.endTime)!.getTime());
    if (!completed.length) {
      logger.info(`[GcDeployer] No completed GC report for ${machineName}/${assignmentName}`);
      return null;
    }
    const reportId = completed[0].name ?? completed[0].properties?.reportId;
    if (!reportId) throw new Error(`GC report for ${machineName}/${assignmentName} has no report identifier`);
    // List responses can omit resource-level details; fetch the selected report.
    const report = await reports.get(resourceGroup, assignmentName, reportId, machineName);
    const vm = report.properties?.vm;
    const assignment = report.properties?.assignment;
    const expectedId = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/${
      target === 'arc' ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines'
    }/${machineName}`;
    if (vm?.id && vm.id.replace(/\/$/, '').toLowerCase() !== expectedId.toLowerCase()) {
      throw new Error(`GC report ${reportId} belongs to a different machine`);
    }
    if (assignment?.name && assignment.name.toLowerCase() !== assignmentName.toLowerCase()) {
      throw new Error(`GC report ${reportId} belongs to a different assignment`);
    }
    return mapReportToInternal(report);
  } catch (error) {
    if (error instanceof Error && 'statusCode' in error && error.statusCode === 404) {
      logger.info(`[GcDeployer] GC assignment/report not found for ${machineName}/${assignmentName}`);
      return null;
    }
    throw error;
  }
}

export interface GcAssignmentReport {
  reportId: string;
  complianceStatus: 'Compliant' | 'NonCompliant' | 'Pending' | 'Unknown';
  startTime: Date;
  endTime?: Date;
  resources: GcResourceCompliance[];
}

export interface GcResourceCompliance {
  resourceId: string;
  complianceStatus: 'Compliant' | 'NonCompliant' | 'Pending' | 'Unknown';
  reasons: string[];
  properties?: Record<string, unknown>;
  reasonDetails?: { phrase?: string; code?: string }[];
}

function mapReportToInternal(raw: GuestConfigurationAssignmentReport): GcAssignmentReport {
  const properties = raw.properties;
  const startTime = properties?.startTime ?? properties?.details?.startTime;
  const endTime = properties?.endTime ?? properties?.details?.endTime;
  const resources = properties?.details?.resources;
  const reportId = raw.id ?? raw.name ?? properties?.reportId;
  if (!reportId || !['Compliant', 'NonCompliant'].includes(properties?.complianceStatus ?? properties?.details?.complianceStatus ?? '')) {
    throw new Error('GC detailed report is missing its identity or is not complete');
  }
  if (!startTime || !endTime || !Number.isFinite(startTime.getTime()) || !Number.isFinite(endTime.getTime())
    || endTime < startTime || !resources?.length) {
    throw new Error(`GC report ${raw.id ?? raw.name} has incomplete dates or resource-level details`);
  }
  return {
    reportId,
    complianceStatus: complianceStatus(properties?.complianceStatus ?? properties?.details?.complianceStatus),
    startTime, endTime,
    resources: resources.map((resource) => ({
      resourceId: resource.resourceId ?? '',
      complianceStatus: complianceStatus(resource.complianceStatus),
      reasons: (resource.reasons ?? []).flatMap((reason) => reason.phrase ? [reason.phrase] : []),
      properties: resource.properties,
      reasonDetails: resource.reasons,
    })),
  };
}

function complianceStatus(value: string | undefined): GcResourceCompliance['complianceStatus'] {
  if (value === 'Compliant' || value === 'NonCompliant' || value === 'Pending' || value === 'Unknown') return value;
  logger.warn(`[GcDeployer] Unrecognized GC compliance status: ${value}; treating as unreviewed`);
  return 'Unknown';
}

/**
 * Sync compliance results from a GC report into the database.
 * Maps each GC resource (DSC resource instance) back to a Finding.
 *
 * GC resource IDs follow the pattern:
 *   "[<ModuleName>]<ResourceName>/<VulnId>"
 * e.g.: "[RegistryPolicyFile]RegistryPolicyFile/V-220700"
 */
export async function syncGcReportToDb(
  report: GcAssignmentReport,
  machineId: string,
  stigVersionId: string,
  dataSource: DataSource,
): Promise<{ updated: number; skipped: number }> {
  if (!report.endTime || !Number.isFinite(report.endTime.getTime()) || !Number.isFinite(report.startTime.getTime())
    || report.endTime < report.startTime || !report.resources.length
    || !['Compliant', 'NonCompliant'].includes(report.complianceStatus)) throw new Error('Cannot ingest an unfinished or invalid GC report');
  const completedAt = report.endTime;
  return answerTransaction(dataSource, async (db) => {
    const version = await db.getRepository(StigVersionEntity).findOne({ where: { id: stigVersionId }, relations: ['benchmark'] });
    if (!version) throw new Error(`GC target STIG version ${stigVersionId} was not found`);
    const findingRepo = db.getRepository(FindingEntity);
    const grouped = new Map<string, GcResourceCompliance[]>();
    const ambiguous = new Map<string, GcResourceCompliance[]>();
    let updated = 0;
    let skipped = 0;
    for (const resource of report.resources) {
      const ids = [...new Set(resource.resourceId.match(/\bV-\d+\b/g) ?? [])];
      if (ids.length !== 1) {
        logger.warn(`[GcDeployer] Unmapped or ambiguous GC resource: ${resource.resourceId}`);
        for (const id of ids) ambiguous.set(id, [...(ambiguous.get(id) ?? []), resource]);
        skipped++;
        continue;
      }
      grouped.set(ids[0], [...(grouped.get(ids[0]) ?? []), resource]);
    }
    for (const [vulnId, resources] of grouped) {
      const control = await db.getRepository(ControlEntity).findOneBy({ stigVersionId, vulnId });
      if (!control) { skipped += resources.length; continue; }
      const existing = await findingRepo.findOneBy({ machineId, controlId: control.id });
      if (existing && (!shouldReplaceFinding(existing.sourceType, 'guest-configuration')
        || (existing.reviewedAt && existing.reviewedAt >= completedAt))) {
        skipped += resources.length;
        continue;
      }
      const uncertain = ambiguous.get(vulnId) ?? [];
      const status = resources.some((resource) => resource.complianceStatus === 'NonCompliant') ? 'open'
        : !uncertain.length && resources.every((resource) => resource.complianceStatus === 'Compliant') ? 'not_a_finding' : 'not_reviewed';
      const ccis = control.ccis ?? [];
      const nistControls = ccisToNistControls(ccis);
      const mappingChain = control.ruleId && ccis.length && nistControls.length && version.sourceHash ? {
        source: 'guest-configuration', sourceRef: report.reportId, vulnNum: control.vulnId,
        ruleId: control.ruleId, cciRefs: ccis, nistControls, stigBenchmarkId: version.benchmark.benchmarkId,
        stigBenchmarkVersion: version.version, benchmarkSha256: version.sourceHash,
        mappedAt: completedAt.toISOString(), mappedBy: 'guest-configuration@1',
      } : null;
      if (!mappingChain) logger.warn(`[GcDeployer] Incomplete STIG traceability for ${control.id}; strict exports will reject it`);
      await findingRepo.save(findingRepo.create({
        ...(existing ?? {}), machineId, controlId: control.id, severity: control.severity,
        status, sourceType: 'guest-configuration', reviewedAt: completedAt,
        comments: resources.flatMap((resource) => resource.reasons).join('; '),
        findingDetails: [
          ...resources.map((resource) => `${resource.resourceId}: ${resource.complianceStatus}`),
          ...(uncertain.length ? ['Ambiguous report resources mention this V-number; rule completeness cannot be established.'] : []),
        ].join('\n'),
        evidence: {
          reportId: report.reportId, stigVersionId, startedAt: report.startTime.toISOString(),
          completedAt: completedAt.toISOString(), resources, ambiguousResources: uncertain,
        },
        mappingChain,
      }));
      updated++;
    }
    logger.info(`[GcDeployer] Synced GC report: ${updated} updated, ${skipped} skipped`);
    return { updated, skipped };
  });
}

/**
 * Build the GC assignment name from benchmark + version.
 * Must be lowercase, max 64 chars.
 */
export function buildAssignmentName(benchmarkId: string, version: string): string {
  const name = `stig-${benchmarkId.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${version.toLowerCase()}`;
  return name.length <= 64 ? name : `${name.slice(0, 51)}-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
}
