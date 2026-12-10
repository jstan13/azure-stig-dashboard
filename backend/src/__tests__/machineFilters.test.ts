import { matchesMachineFilters } from '../services/machineFilters';
import { summariseCompliance } from '../services/complianceScore';

const summary = summariseCompliance([
  { scopeKey: 'a', status: 'not_a_finding' },
  { scopeKey: 'b', status: 'open' },
], new Set(['a', 'b', 'c']));
const findings = [
  { status: 'open', severity: 'medium' },
  { status: 'not_a_finding', severity: 'high' },
];
const machine = { status: 'online' };

describe('inventory drilldown filters', () => {
  it('filters below the exact threshold rather than rounding or using a fixed cutoff', () => {
    expect(matchesMachineFilters(machine, summary, findings, { belowScore: 80 })).toBe(true);
    expect(matchesMachineFilters(machine, { ...summary, score: 80 }, findings, { belowScore: 80 })).toBe(false);
  });
  it('only includes machines with an open finding in the selected category', () => {
    expect(matchesMachineFilters(machine, summary, findings, { findingStatus: 'open', severity: 'medium' })).toBe(true);
    expect(matchesMachineFilters(machine, summary, findings, { findingStatus: 'open', severity: 'high' })).toBe(false);
  });
  it('separates missing results, unknown coverage and offline hosts', () => {
    expect(matchesMachineFilters(machine, summary, findings, { findingStatus: 'not_evaluated' })).toBe(true);
    expect(matchesMachineFilters(machine, summary, findings, { attention: 'unknown' })).toBe(false);
    expect(matchesMachineFilters(machine, { ...summary, basis: 'findings' }, findings, { attention: 'unknown' })).toBe(true);
    expect(matchesMachineFilters(machine, summary, findings, { attention: 'offline' })).toBe(false);
    expect(matchesMachineFilters({ status: 'unknown' }, summary, findings, { attention: 'offline' })).toBe(true);
  });
  it('supports stale evidence drilldowns independently of missing results', () => {
    expect(matchesMachineFilters(machine, { ...summary, staleEvidence: 1, notEvaluated: 0 },
      findings, { findingStatus: 'stale' })).toBe(true);
    expect(matchesMachineFilters(machine, { ...summary, staleEvidence: 0 },
      findings, { findingStatus: 'stale' })).toBe(false);
  });
});
