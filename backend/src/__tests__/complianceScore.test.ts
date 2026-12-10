import {
  floorAverage, percentFloor, summariseCompliance, truncateScore, ScoredFinding,
} from '../services/complianceScore';
import { evidenceFreshnessOf } from '../services/evidenceFreshness';

const finding = (
  scopeKey: string,
  status: string,
  sourceType = 'powerstig',
  extra: Partial<ScoredFinding> = {},
): ScoredFinding => ({ scopeKey, status, sourceType, reviewedAt: new Date(), ...extra });

const keys = (...ids: string[]) => new Set(ids);

describe('percentFloor', () => {
  it('never rounds up to 100', () => {
    expect(percentFloor(999, 1000)).toBe(99.9);
    expect(percentFloor(9999, 10000)).toBe(99.9);
    expect(percentFloor(1999, 2000)).toBe(99.9);
    expect(percentFloor(299, 300)).toBe(99.6);
  });

  it('returns 100 only when every scored rule passes', () => {
    expect(percentFloor(300, 300)).toBe(100);
    expect(percentFloor(1, 1)).toBe(100);
  });

  it('handles empty and zero cases', () => {
    expect(percentFloor(0, 0)).toBe(0);
    expect(percentFloor(0, 10)).toBe(0);
    expect(percentFloor(5, 0)).toBe(0);
  });

  it('is exact for values that divide evenly', () => {
    expect(percentFloor(3, 10)).toBe(30);
    expect(percentFloor(1, 8)).toBe(12.5);
  });
});

describe('truncateScore / floorAverage', () => {
  it('truncates instead of rounding', () => {
    expect(truncateScore(99.96)).toBe(99.9);
    expect(truncateScore(99.999999)).toBe(99.9);
    expect(truncateScore(100)).toBe(100);
    expect(truncateScore(-1)).toBe(0);
  });

  it('averages to 100 only when every score is 100', () => {
    expect(floorAverage([100, 100])).toBe(100);
    expect(floorAverage([100, 99.9])).toBe(99.9);
    expect(floorAverage([100, 100, 99.9, 100, 100, 100, 100, 100, 100, 100])).toBe(99.9);
    expect(floorAverage([])).toBe(0);
  });
});

describe('summariseCompliance', () => {
  it('counts expected rules with no result against the score', () => {
    const expected = keys('a', 'b', 'c', 'd');
    const result = summariseCompliance([
      finding('a', 'not_a_finding'),
      finding('b', 'not_a_finding'),
    ], expected);

    expect(result.basis).toBe('benchmark');
    expect(result.expectedRules).toBe(4);
    expect(result.notEvaluated).toBe(2);
    expect(result.scoredRules).toBe(4);
    expect(result.score).toBe(50);
  });

  it('cannot reach 100 while any expected rule has no result', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `r${i}`);
    const result = summariseCompliance(
      ids.slice(0, 299).map((id) => finding(id, 'not_a_finding')),
      new Set(ids),
    );
    expect(result.notEvaluated).toBe(1);
    expect(result.score).toBe(99.6);
  });

  it('reaches exactly 100 only when everything scored passes', () => {
    const result = summariseCompliance([
      finding('a', 'not_a_finding'),
      finding('b', 'not_a_finding'),
      finding('c', 'not_applicable'),
    ], keys('a', 'b', 'c'));
    expect(result.scoredRules).toBe(2);
    expect(result.score).toBe(100);
  });

  it('excludes Not Applicable from the denominator but still reports it', () => {
    const result = summariseCompliance([
      finding('a', 'not_a_finding'),
      finding('b', 'not_applicable'),
      finding('c', 'open'),
    ], keys('a', 'b', 'c'));
    expect(result.notApplicable).toBe(1);
    expect(result.scoredRules).toBe(2);
    expect(result.score).toBe(50);
  });

  it('separates not reviewed (has a result) from not evaluated (no result)', () => {
    const result = summariseCompliance([
      finding('a', 'not_reviewed'),
      finding('b', 'bogus-status'),
    ], keys('a', 'b', 'c'));
    expect(result.notReviewed).toBe(2);
    expect(result.notEvaluated).toBe(1);
    expect(result.score).toBe(0);
  });

  it('does not score results for rules outside the applicable benchmark', () => {
    const result = summariseCompliance([
      finding('a', 'not_a_finding'),
      finding('stale', 'not_a_finding'),
    ], keys('a', 'b'));
    expect(result.outOfScope).toBe(1);
    expect(result.notAFinding).toBe(1);
    expect(result.score).toBe(50);
  });

  it('counts a rule once, preferring the assessed version then stronger evidence', () => {
    const result = summariseCompliance([
      finding('a', 'open', 'azure-policy', { preferred: true }),
      finding('a', 'not_a_finding', 'powerstig', { preferred: false }),
      finding('b', 'open', 'azure-policy'),
      finding('b', 'not_a_finding', 'powerstig'),
    ], keys('a', 'b'));
    expect(result.open).toBe(1);
    expect(result.notAFinding).toBe(1);
    expect(result.bySource).toEqual({ 'azure-policy': 1, powerstig: 1 });
  });

  it('prefers the newer observation when version and source tie, not a recently modified old result', () => {
    const now = new Date();
    const result = summariseCompliance([
      finding('a', 'open', 'powerstig', { reviewedAt: now, updatedAt: new Date(0) }),
      finding('a', 'not_a_finding', 'powerstig', {
        reviewedAt: new Date(now.getTime() - 1000), updatedAt: now,
      }),
    ], keys('a'));
    expect(result.notAFinding).toBe(0);
    expect(result.open).toBe(1);
  });

  it('groups evidence by how trustworthy the source is', () => {
    const result = summariseCompliance([
      finding('a', 'not_a_finding', 'powerstig'),
      finding('b', 'not_a_finding', 'openscap'),
      finding('c', 'not_a_finding', 'manual'),
      finding('d', 'not_a_finding', 'azure-policy'),
      finding('e', 'not_a_finding', 'defender'),
      finding('f', 'not_a_finding', 'something-else'),
    ], null);
    expect(result.evidence).toEqual({
      inGuestScan: 2, manual: 1, azureControlPlane: 2, other: 1,
    });
  });

  it('falls back to stored findings, flagged as unknown coverage, with no benchmark', () => {
    const result = summariseCompliance([
      finding('a', 'not_a_finding'),
      finding('b', 'open'),
    ], null);
    expect(result.basis).toBe('findings');
    expect(result.expectedRules).toBeNull();
    expect(result.notEvaluated).toBe(0);
    expect(result.score).toBe(50);
  });

  it('caps the score below 100 when coverage is unknown', () => {
    const result = summariseCompliance([
      finding('a', 'not_a_finding'),
      finding('b', 'not_a_finding'),
    ], null);
    expect(result.basis).toBe('findings');
    expect(result.score).toBe(99.9);
  });

  it('never rounds a near-perfect machine up to 100', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `r${i}`);
    const findings = ids.map((id, i) => finding(id, i === 0 ? 'open' : 'not_a_finding'));
    const result = summariseCompliance(findings, new Set(ids));
    expect(result.score).toBe(99.9);
  });

  it('expires automated passes exactly at 90 days without modifying their stored verdict', () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const cutoff = now.getTime() - 90 * 86_400_000;
    const pass = finding('a', 'not_a_finding', 'powerstig', { reviewedAt: new Date(cutoff) });
    expect(summariseCompliance([
      { ...pass, reviewedAt: new Date(cutoff + 1) },
    ], keys('a'), now)).toMatchObject({ score: 100, staleEvidence: 0 });
    expect(summariseCompliance([pass], keys('a'), now)).toMatchObject({
      score: 0, notReviewed: 1, staleEvidence: 1, undatedEvidence: 0, evidenceMaxAgeDays: 90,
    });
    expect(pass.status).toBe('not_a_finding');
  });

  it('does not let stale N/A exclusions inflate the denominator and retains stale failures', () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const reviewedAt = new Date(now.getTime() - 91 * 86_400_000);
    const result = summariseCompliance([
      finding('a', 'not_a_finding', 'powerstig', { reviewedAt: now }),
      finding('b', 'not_applicable', 'openscap', { reviewedAt }),
      finding('c', 'open', 'guest-configuration', { reviewedAt }),
    ], keys('a', 'b', 'c'), now);
    expect(result).toMatchObject({
      score: 33.3, scoredRules: 3, notApplicable: 0, notReviewed: 1,
      open: 1, notAFinding: 1, staleEvidence: 2, notEvaluated: 0,
    });
  });

  it('fails closed for missing, invalid and future dates even if database metadata was just updated', () => {
    const now = new Date('2026-07-01T00:00:00Z');
    for (const reviewedAt of [null, 'not-a-date', '2027-01-01T00:00:00Z', '2026-06-31T00:00:00Z', '07/01/2026']) {
      expect(summariseCompliance([
        finding('a', 'not_a_finding', 'defender', { reviewedAt, updatedAt: now }),
      ], keys('a'), now)).toMatchObject({
        score: 0, notReviewed: 1, staleEvidence: 1, undatedEvidence: 1,
      });
    }
  });

  it('uses the original Azure Policy evaluation time for legacy evidence, not collection or mapping time', () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const policy = finding('a', 'not_a_finding', 'azure-policy', {
      reviewedAt: null, updatedAt: now,
      evidence: { evaluatedAt: '2026-01-01T00:00:00Z', mappedAt: now.toISOString() },
    });
    expect(summariseCompliance([policy], keys('a'), now)).toMatchObject({ score: 0, staleEvidence: 1 });
    expect(summariseCompliance([{
      ...policy, evidence: { evaluatedAt: now.toISOString() },
    }], keys('a'), now)).toMatchObject({ score: 100, staleEvidence: 0 });
  });

  it('shows human decision age without expiring manual or STIG Manager decisions', () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const manual = finding('a', 'not_a_finding', 'manual', { reviewedAt: '2024-01-01T00:00:00Z' });
    const imported = finding('b', 'not_applicable', 'stig-manager', { reviewedAt: null });
    expect(summariseCompliance([manual, imported], keys('a', 'b'), now)).toMatchObject({
      score: 100, notApplicable: 1, staleEvidence: 0, undatedEvidence: 0,
    });
    expect(evidenceFreshnessOf(manual, now)).toMatchObject({
      state: 'manual', ageDays: 912, expiresAt: null,
    });
  });

  it('does not replace stale authoritative evidence with a fresh but weaker signal', () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const result = summariseCompliance([
      finding('a', 'not_a_finding', 'powerstig', { reviewedAt: '2024-01-01T00:00:00Z' }),
      finding('a', 'not_a_finding', 'azure-policy', { reviewedAt: now }),
    ], keys('a'), now);
    expect(result).toMatchObject({ score: 0, staleEvidence: 1, notReviewed: 1 });
    expect(result.bySource).toEqual({ powerstig: 1 });
  });
});
