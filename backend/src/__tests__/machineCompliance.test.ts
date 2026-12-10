import { DataSource } from 'typeorm';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ProductEntity } from '../models/Product';
import { computeMachineCompliance, recomputeMachineCompliance, loadMachineCompliance } from '../services/machineCompliance';

const anyOf = (operator: any): string[] => operator?.value ?? [];

function fakeDataSource(data: {
  benchmarks: any[];
  controls: any[];
  versions: any[];
  findings: any[];
}) {
  const saved: any[] = [];
  const repos = new Map<unknown, any>([
    [StigBenchmarkEntity, { find: async () => data.benchmarks }],
    [ProductEntity, { find: async () => [] }],
    [StigVersionEntity, {
      find: async ({ where }: any) => data.versions.filter((v) => anyOf(where.id).includes(v.id)),
    }],
    [ControlEntity, {
      find: async ({ where }: any) => data.controls.filter((c) =>
        (Array.isArray(where) ? where : [where]).some((condition: any) =>
          condition.stigVersionId ? anyOf(condition.stigVersionId).includes(c.stigVersionId) : anyOf(condition.id).includes(c.id))),
    }],
    [FindingEntity, { find: async ({ where }: any) => data.findings.filter((f) => anyOf(where.machineId).includes(f.machineId)) }],
    [MachineEntity, { save: async (m: any) => { saved.push(m); return m; } }],
  ]);
  return {
    ds: { getRepository: (entity: unknown) => repos.get(entity) } as unknown as DataSource,
    saved,
  };
}

const importedAt = new Date('2026-01-01T00:00:00Z');
const benchmark = {
  id: 'bm1',
  benchmarkId: 'Windows_Server_2022_STIG',
  title: 'Microsoft Windows Server 2022 Security Technical Implementation Guide',
  category: 'Operating System',
  platform: 'Windows',
  active: true,
  versions: [
    { id: 'v8', benchmarkId: 'bm1', version: 'V2R8', status: 'active', importedAt },
    // Imported but not auditable by the pinned PowerSTIG release.
    { id: 'v10', benchmarkId: 'bm1', version: 'V2R10', status: 'active', importedAt: new Date('2026-06-01T00:00:00Z') },
  ],
};
const versions = benchmark.versions;
const control = (id: string, vulnId: string, stigVersionId: string) => ({ id, vulnId, stigVersionId });
const controls = [
  control('c8-1', 'V-1', 'v8'), control('c8-2', 'V-2', 'v8'),
  control('c8-3', 'V-3', 'v8'), control('c8-4', 'V-4', 'v8'),
  control('c10-1', 'V-1', 'v10'), control('c10-5', 'V-5', 'v10'),
];
const finding = (controlId: string, status: string, sourceType: string, machineId = 'm1') => ({
  machineId, controlId, status, sourceType, updatedAt: new Date('2026-02-01T00:00:00Z'), reviewedAt: new Date(),
});

const windowsMachine = {
  id: 'm1', name: 'stigtest-stig', osType: 'Windows', osVersion: 'Windows Server 2022 Datacenter', isArcConnected: false,
} as MachineEntity;

describe('computeMachineCompliance', () => {
  it('uses the newest active required release even when PowerSTIG cannot execute it', async () => {
    const { ds } = fakeDataSource({
      benchmarks: [benchmark],
      versions,
      controls,
      findings: [
        finding('c8-1', 'open', 'powerstig'),
        // Only evidence for the required release is scored.
        finding('c10-1', 'not_a_finding', 'azure-policy'),
        finding('c8-2', 'not_a_finding', 'powerstig'),
        finding('c8-3', 'not_applicable', 'powerstig'),
        // V-5 exists only in the non-assessed version.
        finding('c10-5', 'not_a_finding', 'azure-policy'),
      ],
    });

    const result = await computeMachineCompliance(ds, windowsMachine);

    expect(result.basis).toBe('benchmark');
    expect(result.expectedRules).toBe(2);
    expect(result).toMatchObject({
      open: 0, notAFinding: 2, notApplicable: 0, notReviewed: 0, notEvaluated: 0, outOfScope: 3,
      scoredRules: 2,
    });
    expect(result.score).toBe(100);
    expect(result.evidence.inGuestScan).toBe(0);
  });

  it('is not 100% when rules the benchmark expects have no result', async () => {
    const { ds } = fakeDataSource({
      benchmarks: [benchmark],
      versions,
      controls,
      findings: [
        finding('c8-1', 'not_a_finding', 'powerstig'),
        finding('c8-2', 'not_a_finding', 'powerstig'),
        finding('c8-3', 'not_a_finding', 'powerstig'),
      ],
    });
    const result = await computeMachineCompliance(ds, windowsMachine);
    expect(result.notEvaluated).toBe(2);
    expect(result.score).toBe(0);
  });

  it('flags unknown coverage when no applicable benchmark can be resolved', async () => {
    const linuxNotArc = {
      id: 'm1', name: 'lin', osType: 'Linux', osVersion: 'Ubuntu 22.04 LTS', isArcConnected: false,
    } as MachineEntity;
    const { ds } = fakeDataSource({
      benchmarks: [benchmark],
      versions,
      controls,
      findings: [finding('c8-1', 'not_a_finding', 'azure-policy')],
    });
    const result = await computeMachineCompliance(ds, linuxNotArc);
    expect(result.basis).toBe('findings');
    expect(result.expectedRules).toBeNull();
    expect(result.score).toBe(99.9);
  });

  it('persists the computed score on the machine', async () => {
    const { ds, saved } = fakeDataSource({
      benchmarks: [benchmark],
      versions,
      controls,
      findings: [finding('c8-1', 'not_a_finding', 'powerstig')],
    });
    const machine = { ...windowsMachine, complianceScore: 0 } as MachineEntity;
    const result = await recomputeMachineCompliance(ds, machine);
    expect(machine.complianceScore).toBe(result.score);
    expect(saved).toEqual([machine]);
    expect(result.score).toBe(0);
  });

  it('keeps Linux requirements in the denominator without Arc or an executable scanner', async () => {
    const linux = { ...windowsMachine, osType: 'Linux', osVersion: 'Ubuntu 22.04 LTS' };
    const ubuntu = {
      ...benchmark, benchmarkId: 'Ubuntu_22_STIG', title: 'Ubuntu 22 STIG', platform: 'Linux',
      versions: [versions[1]],
    };
    const { ds } = fakeDataSource({ benchmarks: [ubuntu], versions, controls, findings: [] });
    const result = await computeMachineCompliance(ds, linux);
    expect(result).toMatchObject({ expectedRules: 2, notEvaluated: 2, score: 0, basis: 'benchmark' });
  });

  it('returns missing rule identities and separates historical evidence in a batch', async () => {
    const { ds } = fakeDataSource({
      benchmarks: [benchmark], versions, controls,
      findings: [
        finding('c8-1', 'not_a_finding', 'powerstig'),
        finding('c10-1', 'open', 'powerstig'),
        finding('c10-5', 'not_a_finding', 'powerstig', 'm2'),
      ],
    });
    const results = await loadMachineCompliance(ds, [windowsMachine, { ...windowsMachine, id: 'm2' }]);
    expect(results.get('m1')?.missingControls.map((c) => c.id)).toEqual(['c10-5']);
    expect(results.get('m1')?.historicalFindings.map((f) => f.controlId)).toEqual(['c8-1']);
    expect(results.get('m2')?.breakdown.score).toBe(50);
  });

  it('does not disguise database or missing-content errors as unknown coverage', async () => {
    const { ds } = fakeDataSource({ benchmarks: [benchmark], versions, controls: [], findings: [] });
    await expect(computeMachineCompliance(ds, windowsMachine)).rejects.toThrow('has no imported controls');
    jest.spyOn(ds.getRepository(StigBenchmarkEntity), 'find').mockRejectedValueOnce(new Error('database unavailable'));
    await expect(computeMachineCompliance(ds, windowsMachine)).rejects.toThrow('database unavailable');
  });

  it('uses STIG rule severity rather than the upstream cloud recommendation severity', async () => {
    const { ds } = fakeDataSource({
      benchmarks: [benchmark], versions,
      controls: controls.map((c) => ({ ...c, severity: 'high' })),
      findings: [{ ...finding('c10-1', 'open', 'defender'), severity: 'low' }],
    });
    const details = (await loadMachineCompliance(ds, [windowsMachine])).get('m1')!;
    expect(details.findings[0].severity).toBe('high');
  });

  it('exposes stale evidence without losing raw verdicts or refreshing restored scanner evidence', async () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const { ds } = fakeDataSource({
      benchmarks: [benchmark], versions, controls,
      findings: [
        { ...finding('c10-1', 'not_a_finding', 'powerstig'),
          reviewedAt: new Date('2026-01-01T00:00:00Z'), updatedAt: now },
        { ...finding('c10-5', 'not_applicable', 'manual'),
          reviewedAt: new Date('2024-01-01T00:00:00Z'), manualAnswerScope: 'pool' },
        { ...finding('c8-1', 'not_a_finding', 'powerstig'), reviewedAt: null },
      ],
    });
    const detail = (await loadMachineCompliance(ds, [windowsMachine], now)).get('m1')!;
    expect(detail.breakdown).toMatchObject({
      score: 0, staleEvidence: 1, undatedEvidence: 0,
      notApplicable: 1, notReviewed: 1, notEvaluated: 0, outOfScope: 1,
    });
    expect(detail.findings[0]).toMatchObject({
      status: 'not_a_finding', effectiveStatus: 'not_reviewed', freshness: { state: 'stale' },
    });
    expect(detail.findings[1]).toMatchObject({
      status: 'not_applicable', effectiveStatus: 'not_applicable', freshness: { state: 'manual' },
    });
    expect(detail.historicalFindings[0].controlId).toBe('c8-1');
  });
});
