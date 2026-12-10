import { In, DataSource } from 'typeorm';
import { mockStore } from '../database/dataSource';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { MachineEntity } from '../models/Machine';
import { ProductEntity } from '../models/Product';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { resolveRequiredStigs } from '../services/stigApplicability';
import { createError } from '../middleware/errorHandler';
import { checklistHash } from '../checklists/cklb';
import { buildAssessment } from './assessment';

type ExportDatabase = Pick<DataSource, 'getRepository'>;
export async function loadAssessment(db: ExportDatabase, machineId: string, versionIds: string[] | undefined, asOf: Date) {
  const machine = await db.getRepository(MachineEntity).findOneBy({ id: machineId });
  if (!machine) throw createError('Machine not found', 404, 'NOT_FOUND');
  const [benchmarks, rawFindings, products] = await Promise.all([
    db.getRepository(StigBenchmarkEntity).find({ relations: ['versions'] }),
    db.getRepository(FindingEntity).find({ where: { machineId } }),
    db.getRepository(ProductEntity).find({ where: { machineId } }),
  ]);
  const allVersions = benchmarks.flatMap((benchmark) => benchmark.versions.map((version) => ({ ...version, benchmark })));
  const required = resolveRequiredStigs(benchmarks, machine, products).map((s) => s.version.id);
  const selectedIds = versionIds ?? required;
  const versions = selectedIds.length ? allVersions.filter((v) => selectedIds.includes(v.id)) : [];
  if (new Set(selectedIds).size !== versions.length) throw createError('Unknown exact release selection', 400, 'VALIDATION_ERROR');
  // When no current baseline is known, only real release-qualified historical findings are exportable.
  const conditions = [
    ...(versions.length ? [{ stigVersionId: In(versions.map((v) => v.id)) }] : []),
    ...(!selectedIds.length && rawFindings.length ? [{ id: In(rawFindings.map((f) => f.controlId)) }] : []),
  ];
  const controls = conditions.length ? await db.getRepository(ControlEntity).find({ where: conditions }) : [];
  const selected = versions.length ? versions : allVersions.filter((v) => controls.some((c) => c.stigVersionId === v.id));
  // Historical findings select a release, not a partial rule set.
  const completeControls = !versions.length && selected.length
    ? await db.getRepository(ControlEntity).find({ where: { stigVersionId: In(selected.map((v) => v.id)) } })
    : controls;
  return { data: buildAssessment(machine, selected, completeControls, rawFindings, asOf), rawFindings };
}

/** Reuse the committed mock inventory; its hashes identify fixture content, not a publisher artifact. */
export function loadMockAssessment(machineId: string, versionIds: string[] | undefined, asOf: Date) {
  const machine = mockStore.machines.find((m) => m.id === machineId);
  if (!machine) throw createError('Machine not found', 404, 'NOT_FOUND');
  const store = mockStore as typeof mockStore & { stigBenchmarks?: StigBenchmarkEntity[]; stigVersions?: StigVersionEntity[]; products?: ProductEntity[] };
  const benchmarks = (store.stigBenchmarks ?? []).map((b) => ({
    ...b, id: b.id ?? b.benchmarkId,
    versions: (store.stigVersions ?? []).filter((v) => v.benchmarkId === b.id || v.benchmarkId === b.benchmarkId)
      .map((v) => ({ ...v, importedAt: v.importedAt ?? new Date(0) })),
  }));
  const rawFindings = mockStore.findings.filter((f) => f.machineId === machineId);
  const required = resolveRequiredStigs(benchmarks, machine, (store.products ?? []).filter((p) => p.machineId === machineId));
  const ids = versionIds ?? (required.length ? required.map((s) => s.version.id)
    : mockStore.controls.filter((c) => rawFindings.some((f) => f.controlId === c.id)).map((c) => c.stigVersionId));
  const versions = benchmarks.flatMap((benchmark) => benchmark.versions
    .filter((v) => ids.includes(v.id)).map((v) => ({
      ...v, benchmark,
      sourceHash: v.sourceHash ?? checklistHash(JSON.stringify(mockStore.controls.filter((c) => c.stigVersionId === v.id))),
      releaseInfo: `${v.releaseInfo ?? ''} [MOCK fixture content; not a DISA artifact]`,
    })));
  if (versionIds && new Set(versionIds).size !== versions.length) throw createError('Unknown exact release selection', 400, 'VALIDATION_ERROR');
  return { data: buildAssessment(machine, versions, mockStore.controls, rawFindings, asOf), rawFindings };
}
