import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import { mockStore } from '../database/dataSource';
import { checklistHash } from './cklb';

/** The same ingestion implementation runs in mock mode, with an atomic in-memory unit of work. */
export function mockAssessmentDatabase(): DataSource {
  const store = mockStore as unknown as Record<string, any[]>;
  const names: Record<string, string> = {
    MachineEntity: 'machines', FindingEntity: 'findings', ControlEntity: 'controls',
    ProductEntity: 'products', AssetPoolEntity: 'assetPools', AssetPoolMemberEntity: 'assetPoolMembers',
    ManualAnswerEntity: 'manualAnswers', AuditLogEntity: 'auditLogs',
    ExternalAssessmentImportEntity: 'externalAssessmentImports',
  };
  const benchmarks = () => (store.stigBenchmarks ?? []).map((b) => ({
    ...b, id: b.id ?? b.benchmarkId,
    versions: versions().filter((v) => v.benchmarkId === (b.id ?? b.benchmarkId)),
  }));
  const versions = () => (store.stigVersions ?? []).map((v) => ({
    ...v, importedAt: v.importedAt ?? new Date(0),
    sourceHash: v.sourceHash ?? checklistHash(JSON.stringify(store.controls.filter((c) => c.stigVersionId === v.id))),
    benchmark: (store.stigBenchmarks ?? []).find((b) => b.id === v.benchmarkId || b.benchmarkId === v.benchmarkId),
  }));
  const matches = (row: any, where: any): boolean => !where
    || (Array.isArray(where) ? where.some((condition) => matches(row, condition)) : Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object' && '_type' in value && value._type === 'in') return (value as any)._value.includes(row[key]);
      return row[key] === value;
    }));
  const db: any = {
    query: async () => [{ acquired: true }],
    getRepository(entity: { name: string }) {
      const read = () => entity.name === 'StigBenchmarkEntity' ? benchmarks()
        : entity.name === 'StigVersionEntity' ? versions() : (store[names[entity.name]] ??= []);
      return {
        find: async (options?: any) => read().filter((r) => matches(r, options?.where)),
        findOne: async (options: any) => read().find((r) => matches(r, options.where)) ?? null,
        findOneBy: async (where: any) => read().find((r) => matches(r, where)) ?? null,
        create: (input: any) => ({ ...input }),
        save: async (input: any) => {
          const row = { ...input, id: input.id ?? randomUUID() };
          if (entity.name === 'ExternalAssessmentImportEntity' || entity.name === 'FindingEntity') row.createdAt ??= new Date();
          if (entity.name === 'FindingEntity' || entity.name === 'MachineEntity') row.updatedAt = new Date();
          const rows = read();
          const at = rows.findIndex((r) => r.id === row.id);
          if (at < 0) rows.push(row); else rows[at] = row;
          return Object.assign(input, row);
        },
      };
    },
    async transaction(work: (manager: any) => Promise<unknown>) {
      const snapshot = structuredClone(store);
      try { return await work(db); }
      catch (error) {
        for (const key of Object.keys(store)) delete store[key];
        Object.assign(store, snapshot);
        throw error;
      }
    },
  };
  return db as DataSource;
}
