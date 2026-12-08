import { parseCklb, serializeCklb, CHECKLIST_LIMITS, CHECKLIST_STATUSES } from '../checklists/cklb';
import { assessmentSchema, checklistScopeAllowed, importSchema } from '../checklists/workspace';
import type { ChecklistActor } from '../checklists/workspace';
import type { Role } from '../auth/permissions';
import { syntheticCklb } from '../../tests/fixtures/syntheticCklb';

describe('loss-preserving imported CKLB format', () => {
  it.each([false, true])('preserves an unchanged multi-STIG document exactly (legacy=%s)', (legacy) => {
    const source = '\uFEFF' + JSON.stringify(syntheticCklb({ multiStig: true, legacy }), null, 2) + '\n';
    const parsed = parseCklb(source);
    expect(parsed.rules).toHaveLength(4);
    expect(parsed.formatVersion).toBe(legacy ? 'unversioned' : '1.0');
    expect(serializeCklb(source, parsed.rules)).toBe(source);
  });

  it.each(CHECKLIST_STATUSES)('edits only approved assessment fields for %s', (status) => {
    const doc = syntheticCklb({ multiStig: true });
    const source = JSON.stringify(doc);
    const parsed = parseCklb(source);
    const overlay = parsed.rules.map((rule, i) => i === 0 ? {
      ...rule, status, comments: '', findingDetails: 'Verified \u03a9 evidence\nSecond line',
    } : rule);
    const expected = structuredClone(doc);
    expected.stigs[0].rules[0].status = status;
    expected.stigs[0].rules[0].comments = '';
    expected.stigs[0].rules[0].finding_details = 'Verified \u03a9 evidence\nSecond line';
    expect(JSON.parse(serializeCklb(source, overlay))).toEqual(expected);
  });

  it('preserves null and absent evidence fields until explicit replacement', () => {
    const doc = syntheticCklb();
    doc.stigs[0].rules[0].comments = null;
    Object.assign(doc.stigs[0].rules[1], { comments: undefined, finding_details: undefined });
    const source = JSON.stringify(doc);
    const parsed = parseCklb(source);
    expect(serializeCklb(source, parsed.rules)).toBe(source);
    parsed.rules[1].comments = '';
    expect(JSON.parse(serializeCklb(source, parsed.rules)).stigs[0].rules[1])
      .toMatchObject({ comments: '' });
    expect(JSON.parse(serializeCklb(source, parsed.rules)).stigs[0].rules[1]).not.toHaveProperty('finding_details');
  });

  it('does not group the same V-number across different benchmarks or releases', () => {
    const fixtures = [
      syntheticCklb(), syntheticCklb({ version: 2 }), syntheticCklb({ release: '2' }),
      syntheticCklb({ benchmarkId: 'Synthetic_Linux' }),
    ].map((doc) => parseCklb(JSON.stringify(doc)));
    expect(new Set(fixtures.map((fixture) => fixture.rules[0].ruleKey)).size).toBe(4);
    expect(fixtures.every((fixture) => fixture.rules[0].vulnId === 'V-1')).toBe(true);
    expect(parseCklb(JSON.stringify(syntheticCklb({ version: '1' }))).rules[0].ruleKey).toBe(fixtures[0].rules[0].ruleKey);
  });

  it.each([
    ['missing target', (doc: ReturnType<typeof syntheticCklb>) => { doc.target_data.host_name = ''; }],
    ['unsupported version', (doc: ReturnType<typeof syntheticCklb>) => { doc.cklb_version = '99'; }],
    ['invalid status', (doc: ReturnType<typeof syntheticCklb>) => { Object.assign(doc.stigs[0].rules[0], { status: 'pass' }); }],
    ['missing release', (doc: ReturnType<typeof syntheticCklb>) => { doc.stigs[0].release_info = ''; }],
    ['bad UUID', (doc: ReturnType<typeof syntheticCklb>) => { doc.id = 'not-a-uuid'; }],
    ['duplicate rule UUID', (doc: ReturnType<typeof syntheticCklb>) => { doc.stigs[0].rules[1].uuid = doc.stigs[0].rules[0].uuid; }],
    ['incorrect size', (doc: ReturnType<typeof syntheticCklb>) => { doc.stigs[0].size = 100; }],
  ])('rejects malformed CKLB: %s', (_label, mutate) => {
    const doc = syntheticCklb();
    mutate(doc);
    expect(() => parseCklb(JSON.stringify(doc))).toThrow();
  });

  it('rejects duplicate JSON properties, unsafe numbers, oversized files and excessive nesting', () => {
    const source = JSON.stringify(syntheticCklb());
    expect(() => parseCklb(source.replace('"active":true', '"active":true,"active":false'))).toThrow('Duplicate JSON property');
    expect(() => parseCklb(source.replace('"active":true', '"active":true,"unsafe":9007199254740993'))).toThrow('lossless');
    expect(() => parseCklb(' '.repeat(CHECKLIST_LIMITS.fileBytes + 1))).toThrow('10 MiB');
    expect(() => parseCklb(source.replace('"active":true', `"active":true,"deep":${'['.repeat(101)}0${']'.repeat(101)}`))).toThrow('100 levels');
  });

  it('refuses incomplete or mislocated projections rather than exporting a partial checklist', () => {
    const source = JSON.stringify(syntheticCklb());
    const parsed = parseCklb(source);
    expect(() => serializeCklb(source, parsed.rules.slice(0, 1))).toThrow('incomplete');
    expect(() => serializeCklb(source, parsed.rules.map((rule) => ({ ...rule, sourceUuid: 'incorrect' })))).toThrow('location');
  });

  it('rejects Unicode that PostgreSQL would reject or silently replace, while preserving valid supplementary characters', () => {
    const source = JSON.stringify(syntheticCklb());
    for (const escape of ['\\u0000', '\\ud800', '\\udfff']) {
      expect(() => parseCklb(source.replace('"active":true', `"active":true,"bad":"${escape}"`))).toThrow('cannot be stored losslessly');
      expect(assessmentSchema.safeParse({
        ruleIds: ['a38f39ea-c16b-4599-a72a-095ea97ab291'], status: 'open', rationale: 'Synthetic rationale',
        comments: { mode: 'keep' }, findingDetails: { mode: 'replace', value: JSON.parse(`"${escape}"`) },
      }).success).toBe(false);
    }
    const good = source.replace('"active":true', '"active":true,"good":"\\ud83d\\ude00"');
    expect(serializeCklb(good, parseCklb(good).rules)).toBe(good);
  });

  it('requires explicit field replacement intent and the agreed upload count', () => {
    const input = { ruleIds: ['a38f39ea-c16b-4599-a72a-095ea97ab291'], status: 'open', rationale: 'Synthetic rationale' };
    expect(assessmentSchema.safeParse(input).success).toBe(false);
    expect(assessmentSchema.safeParse({ ...input, comments: { mode: 'keep' }, findingDetails: { mode: 'replace', value: '' } }).success).toBe(true);
    expect(importSchema.safeParse({ collectionId: null, files: Array.from({ length: 101 }, () => ({ filename: 'test.cklb', content: '{}' })) }).success).toBe(false);
  });
});

describe('checklist authorization boundaries', () => {
  const actor: ChecklistActor = {
    id: 'test-operator', role: 'operator', ip: '127.0.0.1', correlationId: 'test',
    roles: { global: new Set(), byCollection: new Map<string, Set<Role>>([['a', new Set(['operator'])], ['b', new Set(['auditor'])]]) },
  };
  it('does not broaden collection grants to unlinked or other-boundary checklists', () => {
    expect(checklistScopeAllowed(actor, 'a', 'findings:write')).toBe(true);
    expect(checklistScopeAllowed(actor, 'b', 'findings:write')).toBe(false);
    expect(checklistScopeAllowed(actor, 'b', 'export:generate')).toBe(true);
    expect(checklistScopeAllowed(actor, null, 'findings:write')).toBe(false);
    expect(checklistScopeAllowed(actor, 'ungranted', 'dashboard:read')).toBe(false);
  });
});
