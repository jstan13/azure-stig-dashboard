/** Shared TypeScript types for the frontend */

export interface Machine {
  id: string;
  name: string;
  resourceId: string;
  subscriptionId: string;
  subscriptionName?: string;
  resourceGroupName: string;
  location: string;
  osType: string;
  osVersion?: string;
  tags?: Record<string, string>;
  complianceScore: number;
  lastScanDate?: string;
  status: 'online' | 'offline' | 'unknown';
  complianceSummary?: {
    notEvaluated: number;
    expectedRules: number | null;
    basis: 'benchmark' | 'findings';
    staleEvidence: number;
  };
}

export interface Control {
  id: string;
  vulnId?: string;
  stigId: string;
  title: string;
  severity: 'high' | 'medium' | 'low' | 'informational';
  description?: string;
  checkContent?: string;
  fixText?: string;
  azurePolicyId?: string;
  defenderRuleId?: string;
}

export interface Finding {
  id: string;
  machineId: string;
  controlId: string;
  status: 'open' | 'not_a_finding' | 'not_applicable' | 'not_reviewed';
  severity: 'high' | 'medium' | 'low' | 'informational';
  comments?: string;
  findingDetails?: string;
  sourceType: string;
  effectiveStatus?: Finding['status'];
  freshness?: {
    state: 'current' | 'stale' | 'unknown' | 'manual';
    observedAt: string | null;
    ageDays: number | null;
    expiresAt: string | null;
  };
  /** Provenance of a manual answer: machine | pool | platform | null. */
  manualAnswerScope?: 'machine' | 'pool' | 'platform' | null;
  manualAnswerScopeId?: string | null;
  lastUpdated?: string;
  control?: Control;
}

export interface AssetPoolRef {
  id: string;
  name: string;
  role?: string | null;
}

export interface FindingRevision {
  status: string;
  effectiveStatus: Finding['status'];
  sourceType: string;
  reviewedAt: string | null;
  comments: string | null;
  findingDetails: string | null;
  evidence: Record<string, unknown> | null;
  mappingChain: Record<string, unknown> | null;
  manualAnswerScope: string | null;
}

export interface FindingHistoryEvent {
  id: string;
  findingId: string;
  recordedAt: string;
  kind: 'history_started' | 'finding_removed' | 'human_review' | 'initial_observation'
    | 'source_changed' | 'automated_verdict_changed' | 'observation';
  before: FindingRevision | null;
  after: FindingRevision | null;
  control: { vulnId: string; title: string | null; benchmarkId: string | null; version: string | null } | null;
  expiry: { kind: 'evidence_expired'; at: string; fromStatus: string; toStatus: string } | null;
}

export interface FindingHistoryPage {
  data: FindingHistoryEvent[];
  nextCursor: string | null;
  asOf: string;
  coverage: { startedAt: string; startsWithBaseline: boolean } | null;
}

export interface PlatformInfo {
  key: string;
  label: string;
}

export interface MachineDetail extends Machine {
  platform?: PlatformInfo;
  pools?: AssetPoolRef[];
  findings: Finding[];
  benchmarks?: { id: string; title: string; version: string }[];
  missingControls?: Control[];
  historicalFindings?: Finding[];
  summary: {
    /** Stored findings (before de-duplication and scoping). */
    total: number;
    open: number;
    notAFinding: number;
    notApplicable: number;
    /** A result exists but no verdict (scanner error/skipped, or never reviewed). */
    notReviewed: number;
    /** Rules the applicable benchmark expects that have no result at all. */
    notEvaluated: number;
    staleEvidence: number;
    undatedEvidence: number;
    evidenceMaxAgeDays: number;
    asOf: string;
    /** Stored results for rules outside the applicable benchmark; not scored. */
    outOfScope: number;
    /** Rules in the applicable benchmark; null when none could be resolved. */
    expectedRules: number | null;
    /** Denominator of the score. */
    scoredRules: number;
    /** 'benchmark' = whole benchmark is the denominator; 'findings' = coverage unknown. */
    scoreBasis: 'benchmark' | 'findings';
    evidence: { inGuestScan: number; manual: number; azureControlPlane: number; other: number };
    bySource: Record<string, number>;
    complianceScore: number;
  };
}

export interface Scan {
  id: string;
  machineId: string;
  machineName?: string;
  subscriptionId?: string;
  scanType: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt?: string;
  completedAt?: string;
  errorMessage?: string;
  totalControls: number;
  openFindings: number;
  compliantControls: number;
}

export interface GroupCompliance {
  resourceGroupName: string;
  machineCount: number;
  avgComplianceScore: number;
  machines?: Pick<Machine, 'id' | 'name' | 'complianceScore' | 'lastScanDate'>[];
  controls?: ControlRollup[];
}

export interface ControlRollup {
  controlId: string;
  stigId?: string;
  title?: string;
  severity?: string;
  open: number;
  not_a_finding: number;
  not_applicable: number;
  not_reviewed: number;
  total: number;
}

export interface AuditLog {
  id: string;
  action: string;
  actor: string;
  targetId?: string;
  targetType?: string;
  details?: Record<string, any>;
  timestamp: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}
