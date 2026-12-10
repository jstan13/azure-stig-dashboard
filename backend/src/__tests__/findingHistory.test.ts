import { FindingHistoryEntity, FindingSnapshot } from '../models/FindingHistory';
import { describeFindingHistory, findingChangeKind } from '../services/findingHistory';

const start = new Date('2026-01-01T00:00:00Z');
const expiry = new Date('2026-04-01T00:00:00Z');
const snapshot = (extra: Partial<FindingSnapshot> = {}): FindingSnapshot => ({
  id: 'finding', machineId: 'machine', controlId: 'rule', status: 'not_a_finding',
  sourceType: 'openscap', severity: 'medium', reviewedAt: start.toISOString(),
  comments: null, findingDetails: null, evidence: { scan: 'original' }, mappingChain: null,
  manualAnswerScope: null, manualAnswerScopeId: null, ...extra,
});
const event = (extra: Partial<FindingHistoryEntity> = {}): FindingHistoryEntity => Object.assign(
  new FindingHistoryEntity(), {
    id: '1', findingId: 'finding', machineId: 'machine', controlId: 'rule',
    operation: 'insert', recordedAt: start, before: null, after: snapshot(), control: null, ...extra,
  },
);

describe('finding history interpretation', () => {
  it('distinguishes different observed verdicts, source changes and human overrides', () => {
    const change = event({ operation: 'update', before: snapshot(), after: snapshot({ status: 'open' }) });
    expect(findingChangeKind(change)).toBe('automated_verdict_changed');
    expect(findingChangeKind({ ...change, after: snapshot({ sourceType: 'azure-policy', status: 'open' }) })).toBe('source_changed');
    expect(findingChangeKind({ ...change, after: snapshot({ sourceType: 'manual', status: 'open' }) })).toBe('human_review');
    expect(findingChangeKind({ ...change, before: snapshot({ sourceType: 'manual' }) })).toBe('human_review');
    expect(findingChangeKind(event({ operation: 'baseline' }))).toBe('history_started');
  });

  it('does not describe preserved human decisions as new human reviews when only evidence changes', () => {
    expect(findingChangeKind(event({
      operation: 'update', before: snapshot({ sourceType: 'manual' }),
      after: snapshot({ sourceType: 'manual', evidence: { scan: 'newer' } }),
    }))).toBe('observation');
  });

  it('derives expiry at the exact 90-day boundary without changing the saved verdict or evidence', () => {
    const revision = event();
    expect(describeFindingHistory(revision, null, new Date(expiry.getTime() - 1)).expiry).toBeNull();
    expect(describeFindingHistory(revision, null, expiry).expiry).toEqual({
      kind: 'evidence_expired', at: expiry.toISOString(),
      fromStatus: 'not_a_finding', toStatus: 'not_reviewed',
    });
    expect(revision.after?.status).toBe('not_a_finding');
    expect(revision.after?.evidence).toEqual({ scan: 'original' });
  });

  it('does not invent expiry after replacement, deletion, human review or for already-stale baselines', () => {
    expect(describeFindingHistory(event(), new Date('2026-03-01'), expiry).expiry).toBeNull();
    expect(describeFindingHistory(event(), expiry, expiry).expiry).toBeNull();
    expect(describeFindingHistory(event({ after: snapshot({ sourceType: 'manual' }) }), null, expiry).expiry).toBeNull();
    expect(describeFindingHistory(event({ operation: 'delete', after: null }), null, expiry).expiry).toBeNull();
    expect(describeFindingHistory(event({ operation: 'baseline', recordedAt: expiry }), null, expiry).expiry).toBeNull();
  });

  it('preserves failures at expiry and does not invent an observation date for undated evidence', () => {
    expect(describeFindingHistory(event({ after: snapshot({ status: 'open' }) }), null, expiry).expiry?.toStatus).toBe('open');
    const undated = describeFindingHistory(event({ after: snapshot({ reviewedAt: null }) }), null, expiry);
    expect(undated.expiry).toBeNull();
    expect(undated.after?.effectiveStatus).toBe('not_reviewed');
  });
});
