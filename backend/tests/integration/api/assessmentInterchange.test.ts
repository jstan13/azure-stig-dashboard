import request from 'supertest';
import express from 'express';
import { unzipSync, strFromU8 } from 'fflate';
import { randomUUID } from 'crypto';
import { generateXccdf } from '../../../src/exporters/xccdfExporter';
import { buildAssessment } from '../../../src/exporters/assessment';
import { parseCklb } from '../../../src/checklists/cklb';
import { ControlEntity } from '../../../src/models/Control';
import { FindingEntity } from '../../../src/models/Finding';
import { StigVersionEntity } from '../../../src/models/StigVersion';
import * as emass from '../../../src/connectors/emassConnector';
import exportRouter from '../../../src/routes/export';
import emassRouter from '../../../src/routes/emass';
import { authenticate } from '../../../src/middleware/authn';
import { errorHandler } from '../../../src/middleware/errorHandler';
import { Auditor, auditMiddleware } from '../../../src/auth';
import { mockAuditWriter } from '../../../src/auth/writers';
import { mockStore as exportedMockStore } from '../../../src/database/dataSource';
import { seedMock } from '../../../src/database/mockSeed';

process.env.MOCK_MODE = 'true';
const mockStore = exportedMockStore as typeof exportedMockStore & Record<string, any>;
const app = express();
app.use('/api/export/checklist', express.json({ limit: '1mb' }));
app.use('/api/emass', express.json({ limit: '1mb' }));
app.use('/api', authenticate);
app.use('/api', auditMiddleware({ auditor: new Auditor(mockAuditWriter) }));
app.use('/api/export', exportRouter);
app.use('/api/emass', emassRouter);
app.use(errorHandler);
const observedAt = new Date(Date.now() - 10 * 86_400_000);
let machineId: string;
let release: StigVersionEntity;
let controls: ControlEntity[];

beforeEach(() => {
  process.env.MOCK_ROLE = 'admin';
  process.env.STRICT_TRACEABILITY = 'false';
  seedMock(mockStore);
  const machine = mockStore.machines[0];
  machineId = machine.id;
  release = {
    id: randomUUID(), benchmarkId: 'test-benchmark', version: 'V1R2', status: 'active',
    sourceHash: 'a'.repeat(64), releaseInfo: 'Release: 2 Benchmark Date: 01 Jan 2026',
    importedAt: new Date('2026-01-01T00:00:00Z'),
    benchmark: {
      id: 'test-benchmark', benchmarkId: 'Windows_10_STIG', title: 'Windows 10 STIG',
      platform: 'Windows 10', category: 'OS', active: true,
    },
  } as StigVersionEntity;
  machine.osType = 'Windows'; machine.osVersion = 'Windows 10';
  controls = [1, 2, 3].map((n) => ({
    id: `${release.id}|V-${n}`, stigVersionId: release.id, vulnId: `V-${n}`,
    ruleId: `SV-${n}r123_rule`, stigId: `TEST-00000${n}`, title: `Rule ${n}`,
    severity: 'medium', ccis: [],
  })) as unknown as ControlEntity[];
  mockStore.stigBenchmarks = [release.benchmark];
  mockStore.stigVersions = [release];
  mockStore.controls = controls;
  mockStore.findings = [];
  mockStore.products = [];
  mockStore.assetPools = [];
  mockStore.assetPoolMembers = [];
  mockStore.manualAnswers = [];
  mockStore.externalAssessmentImports = [];
  mockStore.auditLogs = [];
  mockStore.checklists = [];
});
afterEach(() => { delete process.env.MOCK_ROLE; delete process.env.STRICT_TRACEABILITY; });

function payload() {
  const data = buildAssessment(mockStore.machines[0], [release], controls, controls.map((c) => ({
    id: `incoming-${c.id}`, machineId, controlId: c.id, status: 'not_a_finding',
    sourceType: 'openscap', reviewedAt: observedAt,
  })) as FindingEntity[], new Date());
  return {
    machineId, stigVersionId: release.id, format: 'xccdf',
    content: generateXccdf(data, 0), rationale: 'Explicitly approved external scan evidence',
  };
}

describe('assessment interchange API', () => {
  it('uses the identical complete rule set in CKL, CKLB, JSON, CSV, XCCDF and OSCAL', async () => {
    for (const format of ['ckl', 'cklb', 'json', 'csv', 'xccdf', 'oscal']) {
      const response = await request(app).post('/api/export/checklist').send({
        machineId, format, ...(format === 'oscal' ? { assessmentPlanHref: 'urn:example:assessment-plan:fixture' } : {}),
      });
      expect(response.status).toBe(200);
      if (format === 'json') {
        expect(response.body.findings).toHaveLength(3);
        expect(response.body.findings.every((f: any) => f.status === 'not_reviewed' && f.missing)).toBe(true);
      } else if (format === 'cklb') expect(parseCklb(response.text).rules.map((r) => r.ruleId)).toEqual(controls.map((c) => c.ruleId));
      else if (format === 'oscal') expect(response.body['assessment-results'].results[0].findings).toHaveLength(3);
      else {
        for (const control of controls) expect(response.text).toContain(control.ruleId);
        if (format === 'csv') expect(response.text).toContain('""sourceType"":null');
      }
    }
    expect(mockStore.checklists).toHaveLength(6);
    expect(mockStore.auditLogs.filter((a: any) => a.action === 'checklist.exported')).toHaveLength(6);
    expect(mockStore.findings).toHaveLength(0);
  });

  it('rejects invalid formats before producing export or audit side effects', async () => {
    const response = await request(app).post('/api/export/checklist').send({ machineId, format: 'invented' });
    expect(response.status).toBe(400);
    expect(mockStore.checklists).toHaveLength(0);
    expect(mockStore.auditLogs.filter((a: any) => a.action === 'checklist.exported')).toHaveLength(0);
    const noPlan = await request(app).post('/api/export/checklist').send({ machineId, format: 'oscal' });
    expect(noPlan.status).toBe(400);
    const unsafePlan = await request(app).post('/api/export/checklist').send({
      machineId, format: 'oscal', assessmentPlanHref: 'file:///private/plan.json',
    });
    expect(unsafePlan.status).toBe(400);
  });

  it('accepts a bounded assessment larger than the default JSON parser limit using its authorized upload parser', async () => {
    const source = payload();
    source.content = source.content.replace('<message severity="info">', '<message severity="info">' + 'x'.repeat(1_100_000));
    const preview = await request(app).post('/api/export/assessments/import-preview').send(source);
    expect(preview.status).toBe(200);
    expect(preview.body.changes).toBe(3);
    expect(mockStore.findings).toHaveLength(0);
    expect(mockStore.externalAssessmentImports).toHaveLength(0);
  });

  it('uses the same complete exact-release CKLB projection for eMASS without making a live connection', async () => {
    const upload = jest.spyOn(emass, 'uploadCklb').mockResolvedValue({ uploaded: true, cklbId: 1 });
    const configured = jest.spyOn(emass, 'isConfigured').mockResolvedValue(true);
    try {
      const response = await request(app).post('/api/emass/systems/1/upload-cklb').send({ machineId });
      expect(response.status).toBe(200);
      const source = upload.mock.calls[0][1].toString('utf8');
      expect(parseCklb(source).rules.map((r) => r.ruleId)).toEqual(controls.map((c) => c.ruleId));
    } finally { upload.mockRestore(); configured.mockRestore(); }
  });

  it('packages multiple exact releases as independent NIST XCCDF documents, never a fake merged benchmark', async () => {
    const second = { ...release, id: randomUUID(), version: 'V1R1', status: 'superseded' };
    mockStore.stigVersions.push(second);
    mockStore.controls.push({ ...controls[0], id: `${second.id}|V-1`, stigVersionId: second.id });
    const response = await request(app).post('/api/export/checklist').buffer(true).parse((stream, callback) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => callback(null, Buffer.concat(chunks)));
    }).send({
      machineId, format: 'xccdf', stigVersionIds: [release.id, second.id],
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain('.xccdf.zip');
    const entries = Object.values(unzipSync(response.body as Buffer)).map((bytes) => strFromU8(bytes));
    expect(entries).toHaveLength(2);
    expect(entries.some((xml) => xml.includes('version="V1R1"'))).toBe(true);
    expect(entries.some((xml) => xml.includes('version="V1R2"'))).toBe(true);
  });

  it('previews without changes; confirmation preserves human/newer evidence and commits a source receipt with audited exact mappings', async () => {
    const input = payload();
    const machineCount = mockStore.machines.length;
    mockStore.findings = [
      { id: randomUUID(), machineId, controlId: controls[0].id, status: 'not_applicable', sourceType: 'manual', comments: 'Human authoritative', reviewedAt: observedAt },
      { id: randomUUID(), machineId, controlId: controls[1].id, status: 'open', sourceType: 'scap', reviewedAt: new Date(observedAt.getTime() + 1000) },
    ];
    const before = JSON.stringify(mockStore.findings);
    const preview = await request(app).post('/api/export/assessments/import-preview').send(input);
    expect(preview.status).toBe(200);
    expect(preview.body.changes).toBe(1);
    expect(preview.body._internal).toBeUndefined();
    expect(preview.body.outcomes.map((p: any) => p.outcome)).toEqual(['preserved_human', 'preserved_newer', 'apply']);
    expect(JSON.stringify(mockStore.findings)).toBe(before);
    expect(mockStore.auditLogs).toHaveLength(0);
    const unconfirmed = await request(app).post('/api/export/assessments/import').send({ ...input, previewHash: preview.body.previewHash, confirmed: false });
    expect(unconfirmed.status).toBe(400);
    const applied = await request(app).post('/api/export/assessments/import').send({ ...input, previewHash: preview.body.previewHash, confirmed: true });
    expect(applied.status).toBe(200);
    expect(applied.body.applied).toBe(1);
    const finding = mockStore.findings.find((f: any) => f.controlId === controls[2].id);
    expect(finding).toMatchObject({
      sourceType: 'scap', status: 'not_a_finding',
      evidence: { publisherVerified: false, observedAt: observedAt.toISOString() },
      mappingChain: { ruleId: controls[2].ruleId, stigBenchmarkVersion: 'V1R2', benchmarkSha256: release.sourceHash },
    });
    expect(new Date(finding.reviewedAt).toISOString()).toBe(observedAt.toISOString());
    expect(mockStore.externalAssessmentImports[0].sourceText).toBe(input.content);
    const receipt = await request(app).get(`/api/export/assessments/${machineId}/imports/${applied.body.receiptId}`);
    expect(receipt.status).toBe(200);
    expect(receipt.body.sourceText).toBe(input.content);
    const wrongMachine = await request(app).get(`/api/export/assessments/another-machine/imports/${applied.body.receiptId}`);
    expect(wrongMachine.status).toBe(404);
    expect(mockStore.auditLogs.filter((a: any) => a.action === 'finding.external_assessment_imported')).toHaveLength(1);
    expect(mockStore.auditLogs.filter((a: any) => a.action === 'assessment.external_imported')).toHaveLength(1);
    expect(mockStore.machines).toHaveLength(machineCount);
  });

  it('invalidates preview on concurrent human decisions and never auto-links by hostname', async () => {
    const input = payload();
    const preview = await request(app).post('/api/export/assessments/import-preview').send(input);
    expect(preview.status).toBe(200);
    mockStore.findings.push({
      id: randomUUID(), machineId, controlId: controls[0].id, status: 'open', sourceType: 'manual',
    });
    const response = await request(app).post('/api/export/assessments/import')
      .send({ ...input, previewHash: preview.body.previewHash, confirmed: true });
    expect(response.status).toBe(409);
    expect(mockStore.findings[0].sourceType).toBe('manual');
    expect(mockStore.externalAssessmentImports).toHaveLength(0);
    mockStore.machines[0].resourceId = 'imported-host';
    const unlinked = await request(app).post('/api/export/assessments/import-preview').send(input);
    expect(unlinked.status).toBe(400);
    expect(unlinked.body.error).toBe('AZURE_LINK_REQUIRED');
  });

  it('denies auditor ingestion even when the file is valid', async () => {
    process.env.MOCK_ROLE = 'auditor';
    const response = await request(app).post('/api/export/assessments/import-preview').send(payload());
    expect(response.status).toBe(403);
    expect(mockStore.externalAssessmentImports).toHaveLength(0);
  });
});
