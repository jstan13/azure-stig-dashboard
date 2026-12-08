import {
  floorAverage, percentFloor, summariseCompliance, truncateScore, ScoredFinding,
} from '../services/complianceScore';

const finding = (
  scopeKey: string,
  status: string,
  sourceType = 'powerstig',
  extra: Partial<ScoredFinding> = {},
): ScoredFinding => ({ scopeKey, status, sourceType, ...extra });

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

  it('prefers the newer result when version and source tie', () => {
    const result = summariseCompliance([
      finding('a', 'open', 'powerstig', { updatedAt: '2026-01-01T00:00:00Z' }),
      finding('a', 'not_a_finding', 'powerstig', { updatedAt: '2026-02-01T00:00:00Z' }),
    ], keys('a'));
    expect(result.notAFinding).toBe(1);
    expect(result.open).toBe(0);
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
});
