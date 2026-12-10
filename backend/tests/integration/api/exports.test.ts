/**
 * Contract test for POST /api/export/checklist mappingChain enforcement
 * (constitution Principle IV / FR-009, T108).
 *
 * Verifies that when STRICT_TRACEABILITY=true, exports are rejected with 422
 * if any finding lacks a complete mappingChain. When STRICT_TRACEABILITY is
 * unset/false (legacy mode), exports succeed even when mappingChain is
 * absent so existing fixture-based tests keep passing.
 */
import request from 'supertest';

// Force MOCK_MODE before importing the app so middleware injects a mock admin
process.env.MOCK_MODE = 'true';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { mockStore } = require('../../../src/database/dataSource');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { seedMock } = require('../../../src/database/mockSeed');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const app = require('../../../src/index').default;

const completeChain = () => ({
  source: 'azure-policy',
  sourceRef: 'pa-001',
  vulnNum: 'V-220706',
  ruleId: 'SV-220706r569186_rule',
  cciRefs: ['CCI-000196'],
  nistControls: ['IA-5'],
  stigBenchmarkId: 'Microsoft_Windows_Server_2022_STIG',
  stigBenchmarkVersion: 'V1R3',
  benchmarkSha256: 'abc123',
  mappedAt: '2026-05-07T12:00:00.000Z',
  mappedBy: 'mc@1.0.0',
});

describe('POST /api/export/checklist mappingChain enforcement', () => {
  const originalStrict = process.env.STRICT_TRACEABILITY;
  // The mock store is seeded asynchronously during data source init, so seed it
  // explicitly here and resolve the fixture id afterwards rather than at
  // describe-definition time (when machines[] is still empty).
  let machineId: string;

  beforeAll(() => {
    seedMock(mockStore);
    machineId = mockStore.machines[0]?.id;
  });

  describe('current compliance and export evidence freshness', () => {
    const originalStrict = process.env.STRICT_TRACEABILITY;
    let machineId: string;

    beforeEach(() => {
      process.env.STRICT_TRACEABILITY = 'false';
      seedMock(mockStore);
      machineId = mockStore.machines[0].id;
      mockStore.findings = mockStore.findings.filter((f: { machineId: string }) => f.machineId === machineId).slice(0, 3);
      const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
      mockStore.findings.forEach((f: Record<string, unknown>, index: number) => {
        Object.assign(f, {
          status: index === 1 ? 'not_applicable' : 'not_a_finding',
          sourceType: index === 2 ? 'manual' : 'powerstig',
          reviewedAt: old,
          updatedAt: new Date().toISOString(),
          comments: 'Original assessment evidence',
        });
      });
    });

    afterEach(() => { process.env.STRICT_TRACEABILITY = originalStrict; });

    it('uses the same current verdict in inventory, machine, hierarchy, group and JSON exports', async () => {
      const stored = JSON.stringify(mockStore.findings);
      const detail = await request(app).get(`/api/machines/${machineId}`);
      expect(detail.status).toBe(200);
      expect(detail.body.summary).toMatchObject({
        complianceScore: 33.3, notAFinding: 1, notApplicable: 0, notReviewed: 2, staleEvidence: 2,
      });
      expect(detail.body.findings[0]).toMatchObject({
        status: 'not_a_finding', effectiveStatus: 'not_reviewed', freshness: { state: 'stale' },
      });
      const inventory = await request(app).get('/api/machines?findingStatus=stale');
      expect(inventory.status).toBe(200);
      expect(inventory.body.data.map((m: { id: string }) => m.id)).toEqual([machineId]);
      expect(inventory.body.data[0].complianceScore).toBe(33.3);
      const hierarchy = await request(app).get('/api/hierarchy/kpis');
      expect(hierarchy.body).toMatchObject({
        machinesStaleEvidence: 1, rollup: { notAFinding: 1, notApplicable: 0, notReviewed: 2, staleEvidence: 2 },
      });
      const group = await request(app).get(`/api/groups/${mockStore.machines[0].resourceGroupName}/compliance`);
      expect(group.status).toBe(200);
      expect(group.body.controls.reduce((total: number, row: { not_reviewed: number }) => total + row.not_reviewed, 0)).toBe(2);
      const exported = await request(app).post('/api/export/checklist').send({ machineId, format: 'json' });
      expect(exported.status).toBe(200);
      expect(exported.body.findings[0]).toMatchObject({
        status: 'not_reviewed', originalStatus: 'not_a_finding', freshness: { state: 'stale' },
      });
      expect(exported.body.findings[0].comments).toContain('Original assessment evidence');
      expect(exported.body.findings[0].comments).toContain('maximum age: 90 days');
      expect(exported.body.findings[2]).toMatchObject({
        status: 'not_a_finding', freshness: { state: 'manual' },
      });
      expect(JSON.stringify(mockStore.findings)).toBe(stored);
    });

    it('exports stale passes and exclusions as Not Reviewed in CKL and CSV while retaining the last verdict', async () => {
      const ckl = await request(app).post('/api/export/checklist').send({ machineId, format: 'ckl' });
      expect(ckl.status).toBe(200);
      // Four missing exact-release rules are exported too, never silently dropped.
      expect(ckl.text.match(/<STATUS>Not_Reviewed<\/STATUS>/g)).toHaveLength(6);
      expect(ckl.text.match(/<STATUS>NotAFinding<\/STATUS>/g)).toHaveLength(1);
      expect(ckl.text).toContain('Stored verdict: not_applicable');
      const csv = await request(app).post('/api/export/checklist').send({ machineId, format: 'csv' });
      expect(csv.status).toBe(200);
      expect(csv.text).toContain('OriginalStatus,ObservedAt,EvidenceState');
      expect(csv.text.match(/"V-[^"]+","[^"]*","(?:[^"]|"")*","[^"]*","not_reviewed"/g)).toHaveLength(6);
      expect(csv.text).toContain('"stale"');
    });

    it('keeps an explicit human reassessment authoritative rather than expiring it as old scanner evidence', async () => {
      const finding = mockStore.findings[0];
      const changed = await request(app).patch(`/api/machines/${machineId}/findings/${finding.id}`)
        .send({ status: 'not_a_finding', comments: 'Human reverified this rule' });
      expect(changed.status).toBe(200);
      const detail = await request(app).get(`/api/machines/${machineId}`);
      expect(detail.body.findings[0]).toMatchObject({
        status: 'not_a_finding', effectiveStatus: 'not_a_finding',
        sourceType: 'manual', freshness: { state: 'manual', ageDays: 0, expiresAt: null },
      });
      expect(detail.body.summary.staleEvidence).toBe(1);
    });
  });

  afterEach(() => {
    process.env.STRICT_TRACEABILITY = originalStrict;
    // Restore findings to their original mappingChain state
    for (const f of mockStore.findings) {
      delete (f as any).mappingChain;
    }
  });

  it('returns 200 when STRICT_TRACEABILITY is unset (legacy fixtures)', async () => {
    delete process.env.STRICT_TRACEABILITY;
    const res = await request(app)
      .post('/api/export/checklist')
      .send({ machineId, format: 'json' });
    expect(res.status).toBe(200);
  });

  it('returns 422 with violations when STRICT_TRACEABILITY=true and findings lack mappingChain', async () => {
    process.env.STRICT_TRACEABILITY = 'true';
    const res = await request(app)
      .post('/api/export/checklist')
      .send({ machineId, format: 'ckl' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('MAPPING_CHAIN_INCOMPLETE');
    expect(Array.isArray(res.body.violations)).toBe(true);
    expect(res.body.violations.length).toBeGreaterThan(0);
    expect(res.body.violations[0]).toHaveProperty('findingId');
    expect(res.body.violations[0]).toHaveProperty('reason');
    expect(res.body.violations[0]).toHaveProperty('missingFields');
  });

  it('returns 200 when STRICT_TRACEABILITY=true and every finding has a complete mappingChain', async () => {
    process.env.STRICT_TRACEABILITY = 'true';
    for (const f of mockStore.findings) {
      if (f.machineId === machineId) {
        (f as any).mappingChain = completeChain();
      }
    }
    const res = await request(app)
      .post('/api/export/checklist')
      .send({ machineId, format: 'json' });
    expect(res.status).toBe(200);
    expect(res.body.findings).toBeDefined();
  });
});
