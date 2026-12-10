import { createHash } from 'crypto';
import { ControlEntity } from '../models/Control';
import { FindingEntity } from '../models/Finding';
import { StigVersionEntity } from '../models/StigVersion';
import { CKLFinding } from './cklExporter';
import { freshnessComment, withEvidenceFreshness } from '../services/evidenceFreshness';
import { isBetterFinding } from '../services/complianceScore';
import { createError } from '../middleware/errorHandler';

export const INTERCHANGE_NS = 'urn:stig-tracker:assessment-interchange:1';
export interface AssessmentFinding extends CKLFinding {
  controlId: string;
  ruleId: string;
  missing: boolean;
  sourceType: string | null;
  provenance: {
    findingId: string | null; evidence: unknown; mappingChain: unknown;
    manualAnswerScope: string | null; manualAnswerScopeId: string | null;
  };
}
export interface AssessmentRelease {
  id: string;
  benchmarkId: string;
  title: string;
  version: string;
  releaseInfo: string;
  benchmarkDate: string | null;
  sourceHash: string | null;
  publisherProvenance: StigVersionEntity['publisherProvenance'] | null;
  findings: AssessmentFinding[];
}
export interface AssessmentExport {
  machine: { id: string; name: string; resourceId?: string; osType?: string };
  exportDate: string;
  releases: AssessmentRelease[];
}

export function stableUuid(value: string): string {
  // UUIDv5 identity only; artifact integrity and publisher trust never use this SHA-1.
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const hash = createHash('sha1').update(namespace).update(value).digest('hex');
  const variant = ((parseInt(hash[16], 16) & 3) | 8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function buildAssessment(
  machine: AssessmentExport['machine'], versions: StigVersionEntity[], controls: ControlEntity[],
  findings: FindingEntity[], asOf: Date,
): AssessmentExport {
  const best = new Map<string, FindingEntity>();
  for (const finding of [...findings].sort((a, b) => a.id.localeCompare(b.id))) {
    const previous = best.get(finding.controlId);
    if (!previous || isBetterFinding(finding, previous, asOf)) best.set(finding.controlId, finding);
  }
  return {
    machine, exportDate: asOf.toISOString(),
    releases: [...versions].sort((a, b) => a.id.localeCompare(b.id)).map((version) => {
      if (!version.benchmark || !/^V\d+R\d+(?:\.\d+)?$/i.test(version.version)) {
        throw createError('Export requires an exact installed benchmark release', 422, 'EXACT_RELEASE_REQUIRED');
      }
      const releaseControls = controls.filter((c) => c.stigVersionId === version.id)
        .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
      if (!releaseControls.length || releaseControls.some((c) => !c.ruleId || !c.vulnId)
        || new Set(releaseControls.map((c) => c.ruleId)).size !== releaseControls.length) {
        throw createError('Exact-release rule identities are incomplete or ambiguous', 422, 'EXACT_RELEASE_REQUIRED');
      }
      return {
        id: version.id, benchmarkId: version.benchmark.benchmarkId, title: version.benchmark.title,
        version: version.version, releaseInfo: version.releaseInfo || '',
        benchmarkDate: version.benchmarkDate || null, sourceHash: version.sourceHash || null,
        publisherProvenance: version.publisherProvenance ?? null,
        findings: releaseControls.map((control): AssessmentFinding => {
          const stored = best.get(control.id);
          const current = withEvidenceFreshness(stored ?? { status: 'not_reviewed' }, asOf);
          return {
            controlId: control.id, vulnId: control.vulnId, ruleId: control.ruleId,
            stigRef: control.stigId, title: control.title, severity: control.severity,
            status: current.effectiveStatus, originalStatus: stored?.status ?? 'not_reviewed',
            freshness: current.freshness, missing: !stored, sourceType: stored?.sourceType ?? null,
            findingDetails: stored?.findingDetails || '',
            comments: stored ? freshnessComment(stored, asOf) : 'No assessment exists for this exact-release rule.',
            checkContent: control.checkContent, fixText: control.fixText, ccis: control.ccis ?? [],
            provenance: {
              findingId: stored?.id ?? null, evidence: stored?.evidence ?? null,
              mappingChain: stored?.mappingChain ?? null,
              manualAnswerScope: stored?.manualAnswerScope ?? null,
              manualAnswerScopeId: stored?.manualAnswerScopeId ?? null,
            },
          };
        }),
      };
    }),
  };
}

export function requireQualifiedAssessment(data: AssessmentExport): void {
  if (!data.releases.length || data.releases.some((r) => !r.sourceHash || !/^[a-f0-9]{64}$/i.test(r.sourceHash))) {
    throw createError('A source SHA-256 and exact installed release are required for this export', 422, 'EXACT_RELEASE_REQUIRED');
  }
}

export function findingAnnotation(f: AssessmentFinding): string {
  return JSON.stringify({
    originalStatus: f.originalStatus, effectiveStatus: f.status, freshness: f.freshness,
    missing: f.missing, sourceType: f.sourceType, provenance: f.provenance,
  });
}
