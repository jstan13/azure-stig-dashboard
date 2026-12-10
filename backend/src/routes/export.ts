import { Router, json } from 'express';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { strToU8, zipSync } from 'fflate';
import { generateCKL, CKLFinding } from '../exporters/cklExporter';
import { generateAssessmentCklb } from '../exporters/cklbExporter';
import { generateXccdf } from '../exporters/xccdfExporter';
import { generateOscal, isAssessmentPlanUri } from '../exporters/oscalExporter';
import { findingAnnotation, INTERCHANGE_NS } from '../exporters/assessment';
import { loadAssessment, loadMockAssessment } from '../exporters/loadAssessment';
import { enforceMappingChain, MappingChainViolationError } from '../exporters';
import { AppDataSource, mockStore } from '../database/dataSource';
import { ChecklistEntity } from '../models/Checklist';
import { createError } from '../middleware/errorHandler';
import { requirePermission, resolveRoles, scopeByMachineBody, scopeByMachineParam } from '../middleware/authz';
import { ExternalAssessmentImportEntity } from '../models/ExternalAssessmentImport';
import { recordAudit } from '../auth';
import { primaryGlobalRole } from '../auth/can';
import { loadRiskAcceptances, withRiskAcceptance } from '../services/poamRiskAcceptance';
import { externalAssessmentSchema, externalAssessmentCommitSchema } from '../checklists/assessmentInterchange';
import { applyExternalAssessment, externalAssessmentTransaction, previewExternalAssessment } from '../checklists/externalAssessmentIngestion';
import { mockAssessmentDatabase } from '../checklists/externalAssessmentMock';
import { ChecklistActor } from '../checklists/workspace';
import type { Request, RequestHandler } from 'express';

const router = Router();
const MOCK_MODE = () => process.env.MOCK_MODE === 'true';
const exportSchema = z.object({
  machineId: z.string().min(1).max(200),
  format: z.enum(['ckl', 'cklb', 'json', 'csv', 'xccdf', 'oscal']).default('ckl'),
  stigVersionIds: z.array(z.string().min(1).max(200)).min(1).max(100).optional(),
  assessmentPlanHref: z.string().trim().max(2000).refine(isAssessmentPlanUri, 'Use an assessment plan HTTPS URI or URN without credentials').optional(),
}).strict().refine((input) => input.format !== 'oscal' || !!input.assessmentPlanHref, 'OSCAL export requires the URI of an actual assessment plan defining the selected STIG-native objectives');

export function csvSafe(value: string | undefined | null): string {
  const s = String(value ?? '');
  const escaped = s.replace(/"/g, '""');
  return /^[=+\-@\t\r]/.test(escaped) ? `"'${escaped}"` : `"${escaped}"`;
}

export function safeFilename(value: string | undefined | null): string {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 100) || 'export';
}

function renderCsv(findings: (CKLFinding & Record<string, any>)[]): string {
  return 'VulnID,StigRef,Title,Severity,Status,Comments,FindingDetails,OriginalStatus,ObservedAt,EvidenceState,BenchmarkID,BenchmarkVersion,SourceHash,RuleID,Provenance,PublisherProvenance\n'
    + findings.map((f) => [
      f.vulnId, f.stigRef, f.title, f.severity, f.status, f.comments, f.findingDetails,
      f.originalStatus, f.freshness?.observedAt, f.freshness?.state,
      f.benchmarkId, f.benchmarkVersion, f.sourceHash, f.ruleId,
      JSON.stringify({ ...f.provenance, sourceType: f.sourceType, missing: f.missing, cciRefs: f.ccis ?? [] }),
      JSON.stringify(f.publisherProvenance),
    ].map(csvSafe).join(',')).join('\n');
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw createError(result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), 400, 'VALIDATION_ERROR');
  return result.data;
}
async function actorOf(req: Request): Promise<ChecklistActor> {
  if (!req.principal) throw createError('Authentication required', 401, 'UNAUTHORIZED');
  const roles = await resolveRoles(req.principal);
  return { id: req.principal.objectId, role: primaryGlobalRole(roles), roles,
    correlationId: req.correlationId ?? randomUUID(), ip: req.ip ?? 'unknown' };
}
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
const validateImportScope: RequestHandler = (req, _res, next) => {
  try {
    const identifiers = z.object({
      machineId: MOCK_MODE() ? z.string().min(1).max(200) : z.string().uuid(),
      stigVersionId: MOCK_MODE() ? z.string().min(1).max(200) : z.string().uuid(),
    });
    parse(identifiers, req.body);
    next();
  } catch (error) { next(error); }
};
const importGuards = [
  requirePermission('findings:write'), json({ limit: '21mb' }), validateImportScope,
  requirePermission('findings:write', scopeByMachineBody('machineId')),
];

router.post('/checklist', requirePermission('export:generate', scopeByMachineBody('machineId')), async (req, res, next) => {
  try {
    const { machineId, format, stigVersionIds, assessmentPlanHref } = parse(exportSchema, req.body);
    const asOf = new Date();
    const loaded = MOCK_MODE() ? loadMockAssessment(machineId, stigVersionIds, asOf)
      : await AppDataSource.transaction('REPEATABLE READ', (db) => loadAssessment(db, machineId, stigVersionIds, asOf));
    const { data } = loaded;
    if (!data.releases.length) throw createError('No exact-release controls are installed for this machine', 422, 'EXACT_RELEASE_REQUIRED');
    const keys = new Set(data.releases.flatMap((r) => r.findings.map((f) => f.controlId)));
    if (process.env.STRICT_TRACEABILITY === 'true') {
      try { enforceMappingChain(loaded.rawFindings.filter((f) => keys.has(f.controlId))); }
      catch (error) {
        if (!(error instanceof MappingChainViolationError)) throw error;
        await recordAudit(req, {
          action: 'checklist.export_rejected', entityType: 'machine', entityId: machineId,
          after: { format, violations: error.violations, reason: 'mapping_chain_incomplete' }, result: 'Denied',
        });
        return res.status(422).json({ error: error.message, code: error.errorCode, violations: error.violations });
      }
    }
    const accepted = await loadRiskAcceptances(loaded.rawFindings.map((f) => f.id));
    for (const release of data.releases) for (const finding of release.findings) {
      finding.comments = withRiskAcceptance(finding.comments ?? '', accepted.get(finding.provenance.findingId ?? ''));
    }
    const findings = data.releases.flatMap((r) => r.findings.map((f) => ({
      ...f, benchmarkId: r.benchmarkId, benchmarkVersion: r.version, sourceHash: r.sourceHash,
      publisherProvenance: r.publisherProvenance,
    })));
    let body: string | Buffer;
    let mime = 'application/json';
    let extension: string = format === 'oscal' ? 'oscal.json' : format;
    if (format === 'ckl') {
      mime = 'application/xml';
      body = generateCKL({
        machineId, machineName: data.machine.name, findings,
        benchmarks: data.releases.map((r) => ({
          ...r, id: r.benchmarkId,
          findings: r.findings.map((f) => ({
            ...f, comments: [f.comments, `${INTERCHANGE_NS} ${findingAnnotation(f)}`].filter(Boolean).join('\n'),
          })),
        })),
      });
    } else if (format === 'cklb') body = JSON.stringify(generateAssessmentCklb(data), null, 2);
    else if (format === 'json') body = JSON.stringify({
      machine: { id: machineId, name: data.machine.name, osType: data.machine.osType },
      exportDate: data.exportDate, findings, releases: data.releases,
    });
    else if (format === 'csv') { mime = 'text/csv'; body = renderCsv(findings); }
    else if (format === 'oscal') body = JSON.stringify(generateOscal(data, assessmentPlanHref!), null, 2);
    else if (data.releases.length === 1) {
      mime = 'application/xml'; extension = 'xccdf.xml'; body = generateXccdf(data, 0);
    } else {
      const files = Object.fromEntries(data.releases.map((r, i) => [
        `${i + 1}_${safeFilename(r.benchmarkId)}_${safeFilename(r.version)}.xccdf.xml`, strToU8(generateXccdf(data, i)),
      ]));
      mime = 'application/zip'; extension = 'xccdf.zip';
      body = Buffer.from(zipSync(files, { mtime: new Date(data.exportDate) }));
    }
    const actor = req.principal?.objectId ?? 'api';
    const metadata = { machineName: data.machine.name, findingCount: findings.length,
      releases: data.releases.map(({ findings: _findings, ...release }) => release), asOf: data.exportDate };
    if (MOCK_MODE()) mockStore.checklists.push({
      id: randomUUID(), machineId, exportedBy: actor, format, archived: false, metadata, createdAt: data.exportDate,
    });
    else await AppDataSource.getRepository(ChecklistEntity).save({ machineId, exportedBy: actor, format, archived: false, metadata });
    await recordAudit(req, { action: 'checklist.exported', entityType: 'machine', entityId: machineId,
      after: { format, ...metadata }, result: 'Success' });
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(data.machine.name)}_${data.exportDate.slice(0, 10)}.${extension}"`);
    return res.send(body);
  } catch (error) { return next(error); }
});

router.post('/assessments/import-preview', ...importGuards, async (req, res, next) => {
  try {
    const input = parse(externalAssessmentSchema, req.body);
    const actor = await actorOf(req);
    const db = MOCK_MODE() ? mockAssessmentDatabase() : AppDataSource;
    const { _internal: _ignored, ...preview } = await externalAssessmentTransaction(db, (manager) => previewExternalAssessment(manager, actor, input));
    return res.json(preview);
  } catch (error) { return next(error); }
});
router.post('/assessments/import', ...importGuards, async (req, res, next) => {
  try {
    const { confirmed: _confirmed, previewHash, ...input } = parse(externalAssessmentCommitSchema, req.body);
    return res.json(await applyExternalAssessment(MOCK_MODE() ? mockAssessmentDatabase() : AppDataSource, await actorOf(req), input, previewHash));
  } catch (error) { return next(error); }
});

router.get('/assessments/:machineId/imports/:receiptId', requirePermission('dashboard:read', scopeByMachineParam('machineId')), async (req, res, next) => {
  try {
    const { machineId, receiptId } = parse(z.object({
      machineId: z.string().min(1).max(200), receiptId: z.string().uuid(),
    }), req.params);
    if (!MOCK_MODE() && !z.string().uuid().safeParse(machineId).success) throw createError('machineId must be a UUID', 400, 'VALIDATION_ERROR');
    const db = MOCK_MODE() ? mockAssessmentDatabase() : AppDataSource;
    const receipt = await db.getRepository(ExternalAssessmentImportEntity).findOneBy({ id: receiptId, machineId });
    if (!receipt) throw createError('Assessment import not found within this machine boundary', 404, 'NOT_FOUND');
    return res.json(receipt);
  } catch (error) { return next(error); }
});

export default router;
