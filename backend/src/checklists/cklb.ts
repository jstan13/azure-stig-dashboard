import { createHash } from 'crypto';
import { createError } from '../middleware/errorHandler';

export const CHECKLIST_LIMITS = { files: 100, fileBytes: 10 * 1024 * 1024, totalBytes: 100 * 1024 * 1024, targets: 1000 };
export const CHECKLIST_STATUSES = ['open', 'not_a_finding', 'not_applicable', 'not_reviewed'] as const;
export type ChecklistStatus = typeof CHECKLIST_STATUSES[number];
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }
export interface AssessmentState {
  status: ChecklistStatus;
  comments: string | null;
  findingDetails: string | null;
}
export interface ParsedRule extends AssessmentState {
  benchmarkIndex: number;
  ruleIndex: number;
  sourceUuid: string;
  benchmarkKey: string;
  benchmarkId: string;
  benchmarkTitle: string;
  version: string;
  releaseInfo: string;
  ruleKey: string;
  ruleId: string;
  vulnId: string;
  ruleVersion: string;
  title: string;
  checkContent: string;
  fixText: string;
}
export interface ParsedChecklist {
  sourceId: string;
  hostName: string;
  fqdn: string;
  technologyArea: string;
  title: string;
  formatVersion: '1.0' | 'unversioned';
  benchmarks: { key: string; id: string; title: string; version: string; releaseInfo: string; rules: number }[];
  rules: ParsedRule[];
}

export const checklistHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export function isLosslessChecklistText(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function invalid(message: string): never {
  throw createError(message, 400, 'CKLB_INVALID');
}

function object(value: unknown, path: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${path} must be an object`);
  return value as JsonObject;
}

function text(value: JsonValue | undefined, path: string, required = false): string {
  if (value === undefined || value === null) {
    if (required) invalid(`${path} is required`);
    return '';
  }
  if (typeof value !== 'string' || (required && !value.trim())) invalid(`${path} must be ${required ? 'a nonempty' : 'a'} string`);
  return value;
}

function uuid(value: JsonValue | undefined, path: string): string {
  const result = text(value, path, true);
  if (!uuidPattern.test(result)) invalid(`${path} must be a UUID`);
  return result;
}

function assessmentText(value: JsonValue | undefined, path: string): string | null {
  if (value === null || value === undefined) return null;
  return text(value, path);
}

function jsonDocument(source: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ''), (key: string, value: unknown) => {
      if (!isLosslessChecklistText(key) || (typeof value === 'string' && !isLosslessChecklistText(value))) {
        invalid('NUL characters and unpaired Unicode surrogates cannot be stored losslessly in PostgreSQL');
      }
      if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        invalid('Numbers outside the lossless JavaScript JSON range are unsupported');
      }
      return value;
    });
  } catch (error) {
    invalid(`Invalid CKLB JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  // JSON.parse otherwise silently discards duplicate object keys on an edited export.
  const stack: { keys: Set<string>; object: boolean; expectsKey: boolean }[] = [];
  for (const match of source.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:,]/g)) {
    const token = match[0];
    const frame = stack[stack.length - 1];
    if (token === '{' || token === '[') {
      stack.push({ keys: new Set(), object: token === '{', expectsKey: token === '{' });
      if (stack.length > 100) invalid('CKLB nesting exceeds 100 levels');
    } else if (token === '}' || token === ']') stack.pop();
    else if (frame && token === ':') frame.expectsKey = false;
    else if (frame && token === ',') frame.expectsKey = frame.object;
    else if (frame?.object && frame.expectsKey && token.startsWith('"')) {
      const key: string = JSON.parse(token);
      if (frame.keys.has(key)) invalid(`Duplicate JSON property ${JSON.stringify(key)}`);
      frame.keys.add(key);
    }
  }
  return object(parsed, 'checklist');
}

export function parseCklb(source: string): ParsedChecklist {
  if (Buffer.byteLength(source, 'utf8') > CHECKLIST_LIMITS.fileBytes) invalid('CKLB exceeds the 10 MiB file limit');
  const root = jsonDocument(source);
  const version = root.cklb_version;
  if (version !== undefined && version !== '1.0') invalid(`Unsupported cklb_version ${JSON.stringify(version)}; supported: 1.0 or legacy unversioned`);
  const target = object(root.target_data, 'target_data');
  if (!Array.isArray(root.stigs) || !root.stigs.length) invalid('stigs must be a nonempty array');
  const rules: ParsedRule[] = [];
  const benchmarks: ParsedChecklist['benchmarks'] = [];
  const stigUuids = new Set<string>();
  root.stigs.forEach((value, benchmarkIndex) => {
    const path = `stigs[${benchmarkIndex}]`;
    const stig = object(value, path);
    const stigUuid = uuid(stig.uuid, `${path}.uuid`);
    if (stigUuids.has(stigUuid)) invalid(`${path}.uuid duplicates another benchmark instance`);
    stigUuids.add(stigUuid);
    const benchmarkId = text(stig.stig_id, `${path}.stig_id`, true);
    if (typeof stig.version !== 'string' && typeof stig.version !== 'number') invalid(`${path}.version must be a string or number`);
    const benchmarkVersion = String(stig.version);
    if (!benchmarkVersion.trim()) invalid(`${path}.version is required`);
    const releaseInfo = text(stig.release_info, `${path}.release_info`, true);
    const benchmarkTitle = text(stig.display_name ?? stig.stig_name, `${path}.stig_name`, true);
    const benchmarkKey = checklistHash(JSON.stringify([benchmarkId, benchmarkVersion, releaseInfo]));
    if (!Array.isArray(stig.rules) || !stig.rules.length) invalid(`${path}.rules must be a nonempty array`);
    if (stig.size !== undefined && stig.size !== stig.rules.length) invalid(`${path}.size does not match its rule count`);
    benchmarks.push({ key: benchmarkKey, id: benchmarkId, title: benchmarkTitle, version: benchmarkVersion, releaseInfo, rules: stig.rules.length });
    const ruleUuids = new Set<string>();
    stig.rules.forEach((value, ruleIndex) => {
      const rulePath = `${path}.rules[${ruleIndex}]`;
      const rule = object(value, rulePath);
      const sourceUuid = uuid(rule.uuid, `${rulePath}.uuid`);
      if (ruleUuids.has(sourceUuid)) invalid(`${rulePath}.uuid duplicates another rule instance`);
      ruleUuids.add(sourceUuid);
      const ruleId = text(rule.rule_id, `${rulePath}.rule_id`, true);
      const ruleVersion = text(rule.rule_version, `${rulePath}.rule_version`, true);
      const vulnId = text(rule.group_id, `${rulePath}.group_id`, true);
      const status = rule.status;
      if (!CHECKLIST_STATUSES.some((candidate) => candidate === status)) invalid(`${rulePath}.status must be one of ${CHECKLIST_STATUSES.join(', ')}`);
      rules.push({
        benchmarkIndex, ruleIndex, sourceUuid, benchmarkKey, benchmarkId, benchmarkTitle,
        version: benchmarkVersion, releaseInfo, ruleId, ruleVersion, vulnId,
        ruleKey: checklistHash(JSON.stringify([benchmarkKey, ruleId, text(rule.rule_id_src, `${rulePath}.rule_id_src`) || ruleId, ruleVersion, vulnId])),
        title: text(rule.rule_title, `${rulePath}.rule_title`),
        checkContent: text(rule.check_content, `${rulePath}.check_content`),
        fixText: text(rule.fix_text, `${rulePath}.fix_text`),
        status: status as ChecklistStatus,
        comments: assessmentText(rule.comments, `${rulePath}.comments`),
        findingDetails: assessmentText(rule.finding_details, `${rulePath}.finding_details`),
      });
    });
  });
  return {
    sourceId: uuid(root.id, 'id'), hostName: text(target.host_name, 'target_data.host_name', true),
    fqdn: text(target.fqdn, 'target_data.fqdn'), technologyArea: text(target.technology_area, 'target_data.technology_area'),
    title: text(root.title, 'title'), formatVersion: version === undefined ? 'unversioned' : '1.0', benchmarks, rules,
  };
}

export function serializeCklb(source: string, overlays: (AssessmentState & { benchmarkIndex: number; ruleIndex: number; sourceUuid: string })[]): string {
  const original = parseCklb(source);
  const root = jsonDocument(source);
  let changed = false;
  const locations = new Map(original.rules.map((rule) => [`${rule.benchmarkIndex}:${rule.ruleIndex}`, rule]));
  const seen = new Set<string>();
  for (const overlay of overlays) {
    const key = `${overlay.benchmarkIndex}:${overlay.ruleIndex}`;
    const baseline = locations.get(key);
    if (!baseline || baseline.sourceUuid !== overlay.sourceUuid || seen.has(key)) {
      throw createError(`Invalid stored checklist rule location ${key}`, 500, 'CKLB_PROJECTION_INVALID');
    }
    seen.add(key);
    const stig = object((root.stigs as JsonValue[])[overlay.benchmarkIndex], 'stored benchmark');
    const rule = object((stig.rules as JsonValue[])[overlay.ruleIndex], 'stored rule');
    for (const [property, value, before] of [
      ['status', overlay.status, baseline.status],
      ['comments', overlay.comments, baseline.comments],
      ['finding_details', overlay.findingDetails, baseline.findingDetails],
    ] as const) {
      if (value !== before) {
        rule[property] = value;
        changed = true;
      }
    }
  }
  if (seen.size !== original.rules.length) throw createError('Stored checklist projection is incomplete', 500, 'CKLB_PROJECTION_INVALID');
  const result = changed ? JSON.stringify(root, null, 2) : source;
  parseCklb(result);
  return result;
}
