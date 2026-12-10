import { DataSource, In } from 'typeorm';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { ProductEntity } from '../models/Product';
import { ComplianceBreakdown, isBetterFinding, summariseCompliance } from './complianceScore';
import { resolveRequiredStigs } from './stigApplicability';
import { EvidenceFreshness, withEvidenceFreshness } from './evidenceFreshness';

type ComplianceMachine = Pick<MachineEntity, 'id' | 'name' | 'osType' | 'osVersion' | 'isArcConnected'>;
type AssessedFinding = FindingEntity & { freshness: EvidenceFreshness; effectiveStatus: string };

export interface MachineComplianceDetails {
  breakdown: ComplianceBreakdown;
  findings: AssessedFinding[];
  historicalFindings: AssessedFinding[];
  storedFindings: number;
  missingControls: ControlEntity[];
  benchmarks: { id: string; title: string; version: string }[];
}

/** Batch reads keep overview, inventory and details on the same current baseline. */
export async function loadMachineCompliance(
  ds: Pick<DataSource, 'getRepository'>,
  machines: ComplianceMachine[],
  now = new Date(),
): Promise<Map<string, MachineComplianceDetails>> {
  const results = new Map<string, MachineComplianceDetails>();
  if (!machines.length) return results;
  const [benchmarks, findings, products] = await Promise.all([
    ds.getRepository(StigBenchmarkEntity).find({ relations: ['versions'] }),
    ds.getRepository(FindingEntity).find({ where: { machineId: In(machines.map((m) => m.id)) } }),
    ds.getRepository(ProductEntity).find({ where: { machineId: In(machines.map((m) => m.id)) } }),
  ]);
  const required = new Map(machines.map((machine) => [
    machine.id, resolveRequiredStigs(benchmarks, machine, products.filter((product) => product.machineId === machine.id)),
  ]));
  const versionIds = [...new Set([...required.values()].flatMap((items) => items.map((item) => item.version.id)))];
  const controlIds = [...new Set(findings.map((finding) => finding.controlId))];
  const conditions = [
    ...(versionIds.length ? [{ stigVersionId: In(versionIds) }] : []),
    ...(controlIds.length ? [{ id: In(controlIds) }] : []),
  ];
  const controls = conditions.length
    ? await ds.getRepository(ControlEntity).find({ where: conditions })
    : [];
  const controlsByVersion = new Map<string, ControlEntity[]>();
  const controlsById = new Map(controls.map((control) => [control.id, control]));
  for (const control of controls) {
    const rows = controlsByVersion.get(control.stigVersionId) ?? [];
    rows.push(control);
    controlsByVersion.set(control.stigVersionId, rows);
  }
  const findingsByMachine = new Map<string, FindingEntity[]>();
  for (const finding of findings) {
    const rows = findingsByMachine.get(finding.machineId) ?? [];
    rows.push(finding);
    findingsByMachine.set(finding.machineId, rows);
  }
  for (const machine of machines) {
    const selected = required.get(machine.id)!;
    const expectedControls = selected.flatMap((item) => controlsByVersion.get(item.version.id) ?? []);
    for (const item of selected) {
      if (!controlsByVersion.get(item.version.id)?.length) {
        throw new Error(`Required STIG ${item.benchmark.title} ${item.version.version} has no imported controls`);
      }
    }
    const expectedKeys = selected.length ? new Set(expectedControls.map((control) => control.id)) : null;
    const best = new Map<string, FindingEntity>();
    for (const finding of findingsByMachine.get(machine.id) ?? []) {
      const previous = best.get(finding.controlId);
      if (!previous || isBetterFinding(finding, previous, now)) {
        best.set(finding.controlId, {
          ...finding,
          severity: controlsById.get(finding.controlId)?.severity ?? finding.severity,
        });
      }
    }
    const stored = [...best.values()].map((finding) => withEvidenceFreshness(finding, now));
    // Control IDs are release-specific. An older result must never satisfy a new release.
    const breakdown = summariseCompliance(stored.map((finding) => ({
      ...finding,
      scopeKey: finding.controlId,
    })), expectedKeys, now);
    const assessed = new Set(stored.map((finding) => finding.controlId));
    results.set(machine.id, {
      breakdown,
      findings: expectedKeys ? stored.filter((finding) => expectedKeys.has(finding.controlId)) : stored,
      historicalFindings: expectedKeys ? stored.filter((finding) => !expectedKeys.has(finding.controlId)) : [],
      storedFindings: findingsByMachine.get(machine.id)?.length ?? 0,
      missingControls: expectedControls.filter((control) => !assessed.has(control.id)),
      benchmarks: selected.map((item) => ({
        id: item.benchmark.benchmarkId, title: item.benchmark.title, version: item.version.version,
      })),
    });
  }
  return results;
}

export async function computeMachineCompliance(
  ds: Pick<DataSource, 'getRepository'>,
  machine: ComplianceMachine,
): Promise<ComplianceBreakdown> {
  return (await loadMachineCompliance(ds, [machine])).get(machine.id)!.breakdown;
}

export async function recomputeMachineCompliance(
  ds: Pick<DataSource, 'getRepository'>,
  machine: MachineEntity,
): Promise<ComplianceBreakdown> {
  const breakdown = await computeMachineCompliance(ds, machine);
  machine.complianceScore = breakdown.score;
  await ds.getRepository(MachineEntity).save(machine);
  return breakdown;
}
