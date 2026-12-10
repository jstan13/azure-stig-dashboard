export const AUTOMATED_EVIDENCE_MAX_AGE_DAYS = 90;
const MAX_AGE_MS = AUTOMATED_EVIDENCE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface EvidenceFinding {
  status: string;
  sourceType?: string | null;
  reviewedAt?: Date | string | null;
  evidence?: unknown;
}

export interface EvidenceFreshness {
  state: 'current' | 'stale' | 'unknown' | 'manual';
  observedAt: string | null;
  ageDays: number | null;
  expiresAt: string | null;
}

function observationTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value)) return NaN;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
  return Date.parse(value);
}

/** Database modification times are not assessment times, especially after inheritance changes. */
export function evidenceFreshnessOf(finding: EvidenceFinding, now = new Date()): EvidenceFreshness {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid evidence freshness reference time');
  const manual = finding.sourceType === 'manual' || finding.sourceType === 'stig-manager';
  const legacyPolicyTime = finding.sourceType === 'azure-policy'
    && typeof finding.evidence === 'object' && finding.evidence !== null
    && 'evaluatedAt' in finding.evidence ? finding.evidence.evaluatedAt : null;
  const value = finding.reviewedAt ?? legacyPolicyTime;
  const milliseconds = observationTime(value);
  const dated = Number.isFinite(milliseconds) && milliseconds <= now.getTime();
  return {
    state: manual ? 'manual' : !dated ? 'unknown'
      : now.getTime() - milliseconds >= MAX_AGE_MS ? 'stale' : 'current',
    observedAt: dated ? new Date(milliseconds).toISOString() : null,
    ageDays: dated ? Math.floor((now.getTime() - milliseconds) / 86_400_000) : null,
    expiresAt: dated && !manual ? new Date(milliseconds + MAX_AGE_MS).toISOString() : null,
  };
}

export function currentFindingStatus(
  finding: EvidenceFinding,
  freshness = evidenceFreshnessOf(finding),
): 'open' | 'not_a_finding' | 'not_applicable' | 'not_reviewed' {
  if ((freshness.state === 'stale' || freshness.state === 'unknown')
    && (finding.status === 'not_a_finding' || finding.status === 'not_applicable')) {
    return 'not_reviewed';
  }
  switch (finding.status) {
    case 'open':
    case 'not_a_finding':
    case 'not_applicable':
      return finding.status;
    default:
      return 'not_reviewed';
  }
}

export function withEvidenceFreshness<T extends EvidenceFinding>(finding: T, now = new Date()) {
  const freshness = evidenceFreshnessOf(finding, now);
  return { ...finding, freshness, effectiveStatus: currentFindingStatus(finding, freshness) };
}

/** Export annotations preserve the last verdict without presenting it as a current pass or exclusion. */
export function freshnessComment(
  finding: EvidenceFinding & { comments?: string | null }, now = new Date(),
): string {
  const freshness = evidenceFreshnessOf(finding, now);
  if (freshness.state === 'current' || freshness.state === 'manual') return finding.comments ?? '';
  const note = `Automated evidence ${freshness.state === 'stale' ? 'is stale' : 'has no trustworthy observation date'}. `
    + `Last observation: ${freshness.observedAt ?? 'unknown'}; maximum age: ${AUTOMATED_EVIDENCE_MAX_AGE_DAYS} days. `
    + `Stored verdict: ${finding.status}. Reassessment is required for current compliance.`;
  return [finding.comments, note].filter(Boolean).join('\n\n');
}
