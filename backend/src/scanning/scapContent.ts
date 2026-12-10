import { createHash } from 'crypto';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { ControlEntity } from '../models/Control';
import { ScapContentEntity, ScapRuleMapping } from '../models/ScapContent';
import { StigVersionEntity } from '../models/StigVersion';
import { PublisherProvenanceError } from '../stigs/publisherProvenance';
import { child, descendants, parseScapXml, XmlNode } from './scapXml';

const identifier = z.string().regex(/^[A-Za-z0-9_.:-]+$/).max(512);
export const scapContentInput = z.object({
  xml: z.string().min(1).max(16 * 1024 * 1024),
  sourceUrl: z.string().url().max(2048),
  kind: z.enum(['official-disa', 'alternative']),
  dataStreamId: identifier,
  benchmarkId: identifier,
  profileId: identifier,
  releaseSourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  reviewNotes: z.string().trim().min(20).max(4000),
  mappings: z.array(z.object({
    sourceRuleId: identifier, controlId: z.string().min(1).max(1024),
    ruleId: identifier, stigId: identifier, vulnId: identifier,
  }).strict()).max(10000).default([]),
}).strict();
export type ScapContentInput = z.infer<typeof scapContentInput>;
export const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const OVAL = 'http://oval.mitre.org/XMLSchema/oval-definitions-5';
const OCIL = new Set(['http://scap.nist.gov/schema/ocil/2', 'http://scap.nist.gov/schema/ocil/2.0']);

function uniqueIds(root: XmlNode): Map<string, XmlNode> {
  const all = [root, ...descendantsAll(root)];
  const ids = new Map<string, XmlNode>();
  for (const node of all) {
    if (!node.attrs.id) continue;
    if (ids.has(node.attrs.id)) throw new Error(`Duplicate SCAP identifier: ${node.attrs.id}`);
    ids.set(node.attrs.id, node);
  }
  return ids;
}

function descendantsAll(node: XmlNode): XmlNode[] {
  return node.children.flatMap((n) => [n, ...descendantsAll(n)]);
}

export function validateScapContent(
  input: ScapContentInput, version: StigVersionEntity, controls: ControlEntity[],
) {
  const url = new URL(input.sourceUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Content provenance must be an HTTPS source URL without credentials, query, or fragment');
  }
  if (input.kind === 'official-disa'
    && !['public.cyber.mil', 'www.cyber.mil', 'dl.dod.cyber.mil'].includes(url.hostname)) {
    throw new Error('Official DISA content must identify an official DISA source');
  }
  if (!version.sourceHash || input.releaseSourceHash !== version.sourceHash) {
    throw new Error('Content review must bind the exact imported release source hash');
  }
  if (!controls.length || controls.some((c) => c.stigVersionId !== version.id)) {
    throw new Error('No complete imported control set for selected release');
  }
  const root = parseScapXml(input.xml);
  if (root.name !== 'data-stream-collection') throw new Error('Executable SCAP data stream required; manual XCCDF is not executable content');
  if (!['http://scap.nist.gov/schema/scap/source/1.2', 'http://scap.nist.gov/schema/scap/source/1.3'].includes(root.namespace)) {
    throw new Error('Unsupported SCAP source data stream namespace');
  }
  if (descendants(root, 'TestResult').length) throw new Error('Source content must not contain embedded assessment results');
  const ids = uniqueIds(root);
  const stream = root.children.find((n) => n.name === 'data-stream' && n.attrs.id === input.dataStreamId);
  if (!stream) throw new Error('Selected data stream is absent');
  const refs = descendants(stream, 'component-ref');
  const components = new Set<XmlNode>();
  for (const ref of refs) {
    const href = ref.attrs.href;
    const component = href?.startsWith('#') ? ids.get(href.slice(1)) : undefined;
    if (!component || component.name !== 'component') throw new Error('Data stream has an external or missing component');
    components.add(component);
  }
  // OCIL questionnaires may travel alongside OVAL, but are never mapped as automated coverage.
  for (const node of descendantsAll(root)) {
    if (node.attrs.base) throw new Error('XML base redirects are not supported');
    if (node.name === 'component-ref'
      && (!node.attrs.href?.startsWith('#') || ids.get(node.attrs.href.slice(1))?.name !== 'component')) {
      throw new Error('External or missing data stream component');
    }
    if (node.name === 'uri'
      && (!node.attrs.uri?.startsWith('#') || ids.get(node.attrs.uri.slice(1))?.name !== 'component-ref')) {
      throw new Error('External or missing catalog component');
    }
    if (node.name === 'extended-component' || node.name === 'check-import'
      || (node.name === 'check' && node.attrs.system !== OVAL && !OCIL.has(node.attrs.system))) {
      throw new Error('Only bundled OVAL and non-executable OCIL checks are supported; script/unknown checks are not allowed');
    }
    if (node.attrs.href && !['reference', 'check', 'check-content-ref', 'component-ref'].includes(node.name)
      && !node.attrs.href.startsWith('#')) throw new Error('External XML dependency is not allowed');
  }
  const checklists = child(stream, 'checklists');
  const checklistRefs = checklists ? descendants(checklists, 'component-ref') : [];
  const benchmarks = checklistRefs.flatMap((ref) => {
    const component = ids.get(ref.attrs.href?.slice(1));
    return component ? component.children.filter((n) => n.name === 'Benchmark' && n.attrs.id === input.benchmarkId) : [];
  });
  if (benchmarks.length !== 1) throw new Error('Selected executable benchmark must occur exactly once in the data stream checklists');
  const benchmark = benchmarks[0];
  if (!['http://checklists.nist.gov/xccdf/1.2', 'http://checklists.nist.gov/xccdf/1.1'].includes(benchmark.namespace)
    || descendantsAll(benchmark).some((n) => ['Rule', 'Group', 'Profile', 'check', 'check-content-ref', 'select'].includes(n.name) && n.namespace !== benchmark.namespace)) {
    throw new Error('Invalid executable XCCDF namespace');
  }
  if (input.kind === 'official-disa') {
    const rawVersion = child(benchmark, 'version')?.text;
    const release = benchmark.children.find((n) => n.name === 'plain-text' && n.attrs.id === 'release-info')?.text;
    const releaseNumber = release?.match(/Release:\s*(\d+)/i)?.[1];
    const contentVersion = /^V\d+R\d+$/.test(rawVersion ?? '') ? rawVersion : `V${rawVersion}R${releaseNumber}`;
    if (contentVersion !== version.version) throw new Error('Official SCAP benchmark release does not match the imported STIG release');
  }
  const profile = benchmark.children.find((n) => n.name === 'Profile' && n.attrs.id === input.profileId);
  if (!profile) throw new Error('Selected profile is absent from the executable benchmark');
  if ([benchmark.attrs.abstract, profile.attrs.abstract].some((value) => value === 'true' || value === '1')) {
    throw new Error('An abstract benchmark/profile is not an executable assessment selection');
  }
  const benchmarkNodes = new Set(descendantsAll(benchmark));
  const selected = new Map<string, boolean>();
  const applying = new Set<string>();
  function applyProfile(p: XmlNode): void {
    if (applying.has(p.attrs.id)) throw new Error('Cyclic profile inheritance');
    applying.add(p.attrs.id);
    if (p.attrs.extends) {
      const parent = benchmark.children.find((n) => n.name === 'Profile' && n.attrs.id === p.attrs.extends);
      if (!parent) throw new Error('Missing inherited profile');
      applyProfile(parent);
    }
    for (const select of p.children.filter((n) => n.name === 'select')) {
      const target = ids.get(select.attrs.idref);
      if (!target || !['Rule', 'Group'].includes(target.name)
        || !benchmarkNodes.has(target)
        || !['true', 'false', '1', '0'].includes(select.attrs.selected)) throw new Error('Invalid profile rule/group selection');
      selected.set(select.attrs.idref, ['true', '1'].includes(select.attrs.selected));
    }
    if (p.children.some((n) => n.name === 'refine-rule' && n.attrs.selector)) {
      throw new Error('Check-selector profile refinements are not supported');
    }
    applying.delete(p.attrs.id);
  }
  applyProfile(profile);
  const rules: XmlNode[] = [];
  function selectRules(node: XmlNode, parentSelected: boolean): void {
    for (const n of node.children) {
      if (!['Group', 'Rule'].includes(n.name)) continue;
      const active = parentSelected && (selected.get(n.attrs.id) ?? (n.attrs.selected !== 'false' && n.attrs.selected !== '0'));
      if (n.name === 'Rule' && active) rules.push(n);
      else if (n.name === 'Group') selectRules(n, active);
    }
  }
  selectRules(benchmark, true);
  if (!rules.length) throw new Error('Selected profile contains no selected rules');
  const catalog = new Map<string, XmlNode>();
  for (const uri of refs.flatMap((r) => descendants(r, 'uri'))) {
    const targetRef = uri.attrs.uri?.startsWith('#') ? ids.get(uri.attrs.uri.slice(1)) : undefined;
    const component = targetRef?.name === 'component-ref' ? ids.get(targetRef.attrs.href?.slice(1)) : undefined;
    if (!component || !components.has(component)
      || (catalog.has(uri.attrs.name) && catalog.get(uri.attrs.name) !== component)) throw new Error('Invalid or ambiguous bundled catalog dependency');
    catalog.set(uri.attrs.name, component);
  }
  for (const check of descendants(root, 'check')) {
      const checkRefs = check.attrs.href
        ? [{ ...check, attrs: { href: check.attrs.href, name: check.text } }]
        : check.children.filter((n) => n.name === 'check-content-ref');
      if (!checkRefs.length) throw new Error('Executable check has no bundled definition reference');
      for (const ref of checkRefs) {
        const component = catalog.get(ref.attrs.href);
        const oval = check.attrs.system === OVAL;
        const definitions = component ? descendants(component, oval ? 'definition' : 'questionnaire') : [];
        if (!component || !descendants(component, oval ? 'oval_definitions' : 'ocil').length
          || !definitions.some((n) => n.attrs.id === ref.attrs.name)) throw new Error('Missing bundled check definition; external dependencies are prohibited');
      }
  }
  const executable = rules.filter((rule) => {
    const checks = descendants(rule, 'check');
    return checks.length > 0 && checks.every((check) => check.attrs.system === OVAL);
  });
  if (!executable.length) throw new Error('Profile has no executable OVAL rules');
  const mapping = input.kind === 'official-disa' && !input.mappings.length
    ? executable.flatMap((rule): ScapRuleMapping[] => {
      const matches = controls.filter((c) => c.ruleId
        && (rule.attrs.id === c.ruleId || rule.attrs.id.endsWith(`_rule_${c.ruleId}`))
        && child(rule, 'version')?.text === c.stigId);
      if (matches.length !== 1) return [];
      const c = matches[0];
      return [{ sourceRuleId: rule.attrs.id, controlId: c.id, ruleId: c.ruleId, stigId: c.stigId, vulnId: c.vulnId }];
    })
    : input.mappings;
  if (!mapping.length) throw new Error('Explicit exact-release control mappings are required');
  const mappedRules = new Set<string>(), mappedControls = new Set<string>();
  for (const m of mapping) {
    const c = controls.find((control) => control.id === m.controlId);
    if (!c || c.ruleId !== m.ruleId || c.stigId !== m.stigId || c.vulnId !== m.vulnId
      || !executable.some((rule) => rule.attrs.id === m.sourceRuleId)
      || mappedRules.has(m.sourceRuleId) || mappedControls.has(m.controlId)) {
      throw new Error('Invalid, duplicate, non-executable, or wrong-release exact rule mapping');
    }
    if (input.kind === 'official-disa') {
      const rule = executable.find((r) => r.attrs.id === m.sourceRuleId)!;
      if (!(rule.attrs.id === c.ruleId || rule.attrs.id.endsWith(`_rule_${c.ruleId}`))
        || child(rule, 'version')?.text !== c.stigId) throw new Error('Official rule identity differs from imported control');
    }
    mappedRules.add(m.sourceRuleId);
    mappedControls.add(m.controlId);
  }
  const hash = sha256(input.xml);
  const mappings = [...mapping].sort((a, b) => a.sourceRuleId.localeCompare(b.sourceRuleId));
  const configurationHash = sha256(JSON.stringify({
    ...input, xml: hash, mappings, stigVersionId: version.id,
  }));
  return {
    sha256: hash, configurationHash, mappings,
    selectedRuleIds: rules.map((r) => r.attrs.id),
    knownRuleIds: descendants(benchmark, 'Rule').map((r) => r.attrs.id),
    selectedRules: rules.length, executableRules: executable.length,
    coveredRules: mappings.length, totalRules: controls.length,
    uncoveredControls: controls.filter((c) => !mappedControls.has(c.id)).map((c) => ({
      controlId: c.id, ruleId: c.ruleId, stigId: c.stigId, vulnId: c.vulnId,
    })),
  };
}

export async function approvedScapContent(ds: DataSource, stigVersionId: string): Promise<ScapContentEntity | null> {
  const packs = await ds.getRepository(ScapContentEntity).find({
    where: { stigVersionId, status: 'approved' }, order: { approvedAt: 'DESC' },
  });
  const verified = packs.filter(isPublisherVerifiedScapContent);
  if (packs.length && !verified.length) throw new PublisherProvenanceError('Executable SCAP publisher verification is missing; reapprove publisher-signed content before execution');
  return verified.find((p) => p.kind === 'official-disa') ?? verified[0] ?? null;
}

export function isPublisherVerifiedScapContent(pack: ScapContentEntity): boolean {
  return pack.publisherProvenance?.state === 'verified'
    && pack.publisherProvenance.kind === 'scap-content'
    && pack.publisherProvenance.artifactSha256 === pack.sha256
    && pack.publisherProvenance.sourceUrl === pack.sourceUrl;
}
