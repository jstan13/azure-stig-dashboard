import { ComplianceBreakdown } from './complianceScore';

export interface MachineFilters {
  belowScore?: number;
  findingStatus?: 'open' | 'not_evaluated' | 'stale';
  severity?: 'high' | 'medium' | 'low';
  attention?: 'unknown' | 'offline';
}

export function matchesMachineFilters(
  machine: { status: string },
  summary: ComplianceBreakdown,
  findings: { status: string; severity: string }[],
  filters: MachineFilters,
): boolean {
  if (filters.belowScore !== undefined && summary.score >= filters.belowScore) return false;
  if (filters.attention === 'unknown' && summary.basis !== 'findings') return false;
  if (filters.attention === 'offline' && machine.status === 'online') return false;
  if (filters.findingStatus === 'not_evaluated' && summary.notEvaluated === 0) return false;
  if (filters.findingStatus === 'stale' && summary.staleEvidence === 0) return false;
  if (filters.findingStatus === 'open' || filters.severity) {
    return findings.some((finding) => finding.status === 'open'
      && (!filters.severity || finding.severity === filters.severity));
  }
  return true;
}
