import { DataSource } from 'typeorm';
import { FindingHistoryEntity, FindingSnapshot } from '../models/FindingHistory';
import { currentFindingStatus, evidenceFreshnessOf } from './evidenceFreshness';

function isHuman(snapshot: FindingSnapshot | null): boolean {
  return snapshot?.sourceType === 'manual' || snapshot?.sourceType === 'stig-manager';
}

function decodedSnapshot(snapshot: FindingSnapshot | null): FindingSnapshot | null {
  const timestamp = snapshot?.reviewedAt;
  if (!snapshot || !timestamp || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(timestamp)) return snapshot;
  // Match the driver's local-time decoding of existing timestamp-without-time-zone columns.
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? { ...snapshot, reviewedAt: date.toISOString() } : snapshot;
}

export function findingChangeKind(event: FindingHistoryEntity) {
  const { before, after } = event;
  if (event.operation === 'baseline') return 'history_started';
  if (!after) return 'finding_removed';
  if (!before) return isHuman(after) ? 'human_review' : 'initial_observation';
  if (isHuman(before) || isHuman(after)) {
    const changed = (['status', 'sourceType', 'reviewedAt', 'comments', 'findingDetails',
      'manualAnswerScope', 'manualAnswerScopeId'] as const).some((key) => before[key] !== after[key]);
    return changed ? 'human_review' : 'observation';
  }
  if (before.sourceType !== after.sourceType) return 'source_changed';
  if (before.status !== after.status) return 'automated_verdict_changed';
  return 'observation';
}

export function describeFindingHistory(event: FindingHistoryEntity, nextRecordedAt: Date | null, asOf: Date) {
  const previous = decodedSnapshot(event.before);
  const current = decodedSnapshot(event.after);
  const before = previous && {
    ...previous, effectiveStatus: currentFindingStatus(previous, evidenceFreshnessOf(previous, event.recordedAt)),
  };
  const after = current && {
    ...current, effectiveStatus: currentFindingStatus(current, evidenceFreshnessOf(current, event.recordedAt)),
  };
  const freshness = current && evidenceFreshnessOf(current, event.recordedAt);
  const expiryTime = freshness?.expiresAt ? new Date(freshness.expiresAt).getTime() : NaN;
  const expiry = current && freshness?.state === 'current' && freshness.expiresAt
    && expiryTime <= asOf.getTime() && (!nextRecordedAt || expiryTime < nextRecordedAt.getTime())
    ? {
      kind: 'evidence_expired' as const,
      at: freshness.expiresAt,
      fromStatus: currentFindingStatus(current, freshness),
      toStatus: currentFindingStatus(current, evidenceFreshnessOf(current, new Date(expiryTime))),
    } : null;
  return {
    ...event, kind: findingChangeKind(event), before, after,
    expiry,
  };
}

export interface HistoryQuery {
  pageSize: number;
  beforeId?: string;
  asOf: Date;
}

export async function loadFindingHistory(
  db: DataSource, machineId: string, findingId: string, query: HistoryQuery,
) {
  const repo = db.getRepository(FindingHistoryEntity);
  const anchor = await repo.findOne({
    where: { machineId, findingId }, order: { id: 'DESC' }, select: { controlId: true },
  });
  if (!anchor) return null;
  const controlId = anchor.controlId;
  const builder = repo.createQueryBuilder('h')
    .where('h.machineId = :machineId AND h.controlId = :controlId', { machineId, controlId })
    .andWhere('h.recordedAt <= :asOf', { asOf: query.asOf })
    .addSelect((subquery) => subquery.select('n.recordedAt')
      .from(FindingHistoryEntity, 'n')
      .where('n.machineId = h.machineId AND n.findingId = h.findingId AND n.id > h.id')
      .orderBy('n.id', 'ASC').limit(1), 'nextRecordedAt')
    .orderBy('h.id', 'DESC')
    .take(query.pageSize + 1);
  if (query.beforeId) builder.andWhere('h.id < :beforeId', { beforeId: query.beforeId });
  const [{ entities, raw }, first] = await Promise.all([
    builder.getRawAndEntities(),
    repo.findOne({
      where: { machineId, controlId }, order: { id: 'ASC' },
      select: { recordedAt: true, operation: true },
    }),
  ]);
  const data = entities.slice(0, query.pageSize).map((event, index) => {
    const nextRecordedAt: unknown = raw[index].nextRecordedAt;
    if (nextRecordedAt !== null && !(nextRecordedAt instanceof Date)) {
      throw new Error('Invalid finding history revision boundary');
    }
    return describeFindingHistory(event, nextRecordedAt, query.asOf);
  });
  return {
    data, pageSize: query.pageSize, asOf: query.asOf.toISOString(), scope: { machineId, controlId },
    nextCursor: entities.length > query.pageSize ? data[data.length - 1].id : null,
    coverage: first ? {
      startedAt: first.recordedAt.toISOString(), startsWithBaseline: first.operation === 'baseline',
    } : null,
  };
}
