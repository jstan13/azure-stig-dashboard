/**
 * Compliance scoring - the single definition of "percent compliant".
 *
 *   score = Not a Finding / (Open + Not a Finding + Not Reviewed + Not Evaluated)
 *
 * - Not Applicable rules are excluded from the denominator (STIG convention).
 * - "Not Evaluated" are rules the applicable benchmark expects but that have no
 *   result for the machine. They count against the score: a missing result is
 *   not a pass.
 * - The percentage is truncated (never rounded up) to one decimal, so 100 is
 *   only ever returned when every scored rule is Not a Finding.
 */

import { fidelityOf } from '../scanning/sourceFidelity';
import {
  AUTOMATED_EVIDENCE_MAX_AGE_DAYS, currentFindingStatus, EvidenceFinding, evidenceFreshnessOf,
} from './evidenceFreshness';

export interface ScoredFinding extends EvidenceFinding {
  /** Stable identity of the rule within a benchmark (same across versions). */
  scopeKey: string;
  status: string;
  sourceType?: string | null;
  /** True when the finding belongs to the version that is actually assessed. */
  preferred?: boolean;
  updatedAt?: Date | string | null;
}

export type EvidenceGroup = 'inGuestScan' | 'manual' | 'azureControlPlane' | 'other';

export interface ComplianceBreakdown {
  /** 0-100, truncated to 0.1. Exactly 100 only when every scored rule passes. */
  score: number;
  /**
   * 'benchmark' - the denominator is every rule in the applicable benchmark
   * version(s), so unevaluated rules lower the score.
   * 'findings' - no applicable benchmark could be resolved, so only stored
   * findings can be counted and coverage is unknown.
   */
  basis: 'benchmark' | 'findings';
  /** Rules in the applicable benchmark version(s); null when basis = 'findings'. */
  expectedRules: number | null;
  open: number;
  notAFinding: number;
  notApplicable: number;
  /** A result exists but no verdict: scanner error/skipped/unknown or never reviewed. */
  notReviewed: number;
  /** Expected rules with no stored result at all. */
  notEvaluated: number;
  /** Automated results past their lifetime or without a trustworthy observation date. */
  staleEvidence: number;
  /** Subset of staleEvidence with missing, invalid or future observation dates. */
  undatedEvidence: number;
  evidenceMaxAgeDays: number;
  asOf: string;
  /** Stored results for rules outside the applicable benchmark; not scored. */
  outOfScope: number;
  /** Denominator of the score. */
  scoredRules: number;
  /** In-scope results by Finding.sourceType. */
  bySource: Record<string, number>;
  /** In-scope results grouped by how trustworthy the evidence is. */
  evidence: Record<EvidenceGroup, number>;
}

const IN_GUEST_SOURCES = new Set(['powerstig', 'scc', 'scap', 'openscap', 'guest-configuration']);
const MANUAL_SOURCES = new Set(['manual', 'stig-manager']);
const AZURE_SOURCES = new Set(['defender', 'azure-policy', 'resource-graph']);

export function evidenceGroupOf(sourceType?: string | null): EvidenceGroup {
  if (!sourceType) return 'other';
  if (IN_GUEST_SOURCES.has(sourceType)) return 'inGuestScan';
  if (MANUAL_SOURCES.has(sourceType)) return 'manual';
  if (AZURE_SOURCES.has(sourceType)) return 'azureControlPlane';
  return 'other';
}

/**
 * Percentage of `numerator` in `denominator`, truncated to one decimal.
 * Returns 100 only when numerator >= denominator (never via rounding up).
 */
export function percentFloor(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  if (numerator >= denominator) return 100;
  return Math.floor((numerator * 1000) / denominator) / 10;
}

/** Truncates a 0-100 score to 0.1 so it can reach 100 only when it is 100. */
export function truncateScore(score: number): number {
  if (!(score > 0)) return 0;
  if (score >= 100) return 100;
  return Math.min(99.9, Math.floor(score * 10) / 10);
}

/** Mean of scores, truncated to 0.1; 100 only when every score is 100. */
export function floorAverage(scores: number[]): number {
  if (!scores.length) return 0;
  const mean = scores.reduce((sum, score) => sum + (score || 0), 0) / scores.length;
  return truncateScore(scores.every((score) => score >= 100) ? 100 : mean);
}

function observedAtMs(finding: Omit<ScoredFinding, 'scopeKey'>, now: Date): number {
  const freshness = evidenceFreshnessOf(finding, now);
  if (freshness.observedAt) return Date.parse(freshness.observedAt);
  return freshness.state === 'manual' && finding.updatedAt ? new Date(finding.updatedAt).getTime() || 0 : 0;
}

/** Which of two results for the same rule should represent it. */
export function isBetterFinding(
  candidate: Omit<ScoredFinding, 'scopeKey'>, current: Omit<ScoredFinding, 'scopeKey'>, now: Date,
): boolean {
  if (!!candidate.preferred !== !!current.preferred) return !!candidate.preferred;
  const fidelityDelta = fidelityOf(candidate.sourceType) - fidelityOf(current.sourceType);
  if (fidelityDelta !== 0) return fidelityDelta > 0;
  return observedAtMs(candidate, now) > observedAtMs(current, now);
}

/**
 * Summarise one machine's results.
 *
 * @param expectedKeys scope keys of every rule in the applicable benchmark
 *   version(s), or null when no applicable benchmark could be resolved.
 */
export function summariseCompliance(
  findings: ScoredFinding[],
  expectedKeys: ReadonlySet<string> | null,
  now = new Date(),
): ComplianceBreakdown {
  const best = new Map<string, ScoredFinding>();
  for (const finding of findings) {
    const current = best.get(finding.scopeKey);
    if (!current || isBetterFinding(finding, current, now)) best.set(finding.scopeKey, finding);
  }

  const breakdown: ComplianceBreakdown = {
    score: 0,
    basis: expectedKeys ? 'benchmark' : 'findings',
    expectedRules: expectedKeys ? expectedKeys.size : null,
    open: 0,
    notAFinding: 0,
    notApplicable: 0,
    notReviewed: 0,
    notEvaluated: 0,
    staleEvidence: 0,
    undatedEvidence: 0,
    evidenceMaxAgeDays: AUTOMATED_EVIDENCE_MAX_AGE_DAYS,
    asOf: now.toISOString(),
    outOfScope: 0,
    scoredRules: 0,
    bySource: {},
    evidence: { inGuestScan: 0, manual: 0, azureControlPlane: 0, other: 0 },
  };

  for (const [key, finding] of best) {
    if (expectedKeys && !expectedKeys.has(key)) {
      breakdown.outOfScope++;
      continue;
    }
    const freshness = evidenceFreshnessOf(finding, now);
    if (freshness.state === 'stale' || freshness.state === 'unknown') breakdown.staleEvidence++;
    if (freshness.state === 'unknown') breakdown.undatedEvidence++;
    switch (currentFindingStatus(finding, freshness)) {
      case 'open': breakdown.open++; break;
      case 'not_a_finding': breakdown.notAFinding++; break;
      case 'not_applicable': breakdown.notApplicable++; break;
      default: breakdown.notReviewed++;
    }
    const source = finding.sourceType || 'unknown';
    breakdown.bySource[source] = (breakdown.bySource[source] ?? 0) + 1;
    breakdown.evidence[evidenceGroupOf(finding.sourceType)]++;
  }

  if (expectedKeys) {
    for (const key of expectedKeys) {
      if (!best.has(key)) breakdown.notEvaluated++;
    }
  }

  breakdown.scoredRules = breakdown.open + breakdown.notAFinding
    + breakdown.notReviewed + breakdown.notEvaluated;
  breakdown.score = percentFloor(breakdown.notAFinding, breakdown.scoredRules);
  // Without a resolved benchmark the full rule set is unknown, so a perfect
  // result on the few stored findings cannot be presented as 100%.
  if (!expectedKeys) breakdown.score = Math.min(breakdown.score, 99.9);
  return breakdown;
}
