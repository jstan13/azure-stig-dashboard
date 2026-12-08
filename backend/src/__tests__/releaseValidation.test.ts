import { compareStigVersions, isCompatibleBenchmarkIdentity, validateRelease } from '../stigs/releaseValidation';
import { ParsedBenchmark, parseXccdf } from '../stigs/xccdfParser';

function release(): ParsedBenchmark {
  return {
    benchmarkId: 'Example_STIG', title: 'Example STIG', version: 'V2R10',
    releaseInfo: '', benchmarkDate: '', description: '',
    controls: [{
      id: 'Example_STIG|V-1', vulnId: 'V-1', ruleId: 'SV-1r1_rule',
      stigId: 'EX-1', groupId: 'V-1', title: 'Example rule', severity: 'medium',
      description: '', checkContent: 'Check state', fixText: '', ccis: [],
      checkType: 'Manual', checkParameters: {}, stigName: 'Example STIG',
    }],
  };
}

describe('STIG activation validation', () => {
  it('compares versions numerically rather than lexically', () => {
    expect(compareStigVersions('V2R10', 'V2R9')).toBeGreaterThan(0);
    expect(compareStigVersions('V3R1', 'V2R20')).toBeGreaterThan(0);
    expect(compareStigVersions('V2R8', 'V2R9')).toBeLessThan(0);
  });

  it.each(['unknown', 'V0R1', 'V2R0', 'V2R', 'V999999999999999999R1'])(
    'rejects invalid release %s', (value) => {
      expect(() => compareStigVersions(value, 'V1R1')).toThrow('Invalid STIG release version');
    },
  );

  it('accepts only the staged benchmark and version', () => {
    expect(() => validateRelease(release(), { benchmarkId: 'Example_STIG', version: 'V2R10' })).not.toThrow();
    expect(() => validateRelease(release(), { benchmarkId: 'Another_STIG' })).toThrow('Benchmark mismatch');
    expect(() => validateRelease(release(), { version: 'V2R9' })).toThrow('Release mismatch');
  });

  it('rejects an empty or incomplete benchmark', () => {
    expect(() => validateRelease({ ...release(), controls: [] })).toThrow('contains no rules');
    expect(() => validateRelease({ ...release(), benchmarkId: '' })).toThrow('missing its benchmark identity');
    const parsed = release();
    parsed.controls[0].vulnId = '';
    expect(() => validateRelease(parsed)).toThrow('incomplete rule');
  });

  it('rejects duplicate vulnerability and rule identities', () => {
    const parsed = release();
    parsed.controls.push({ ...parsed.controls[0] });
    expect(() => validateRelease(parsed)).toThrow('duplicate rule');
    parsed.controls[1].vulnId = 'V-2';
    expect(() => validateRelease(parsed)).toThrow('duplicate rule');
  });

  it('recognizes the Windows Server 2022 member-server identity transition without conflating DCs or other OS versions', () => {
    const title = 'Microsoft Windows Server 2022 Security Technical Implementation Guide';
    const original = { benchmarkId: 'MS_Windows_Server_2022_MS_STIG', title };
    const current = { benchmarkId: 'MS_Windows_Server_2022_STIG', title };
    expect(isCompatibleBenchmarkIdentity(original, current)).toBe(true);
    expect(isCompatibleBenchmarkIdentity({ ...original, benchmarkId: 'MS_Windows_Server_2022_DC_STIG' }, current)).toBe(false);
    expect(isCompatibleBenchmarkIdentity({ ...original, benchmarkId: 'MS_Windows_Server_2019_MS_STIG' }, current)).toBe(false);
    expect(isCompatibleBenchmarkIdentity(original, { ...current, title: 'Windows Server 2022 DNS STIG' })).toBe(false);
    expect(isCompatibleBenchmarkIdentity({ benchmarkId: 'Old_Linux_STIG', title: 'Linux' }, { benchmarkId: 'New_Linux_STIG', title: 'Linux' })).toBe(false);
  });

  it('does not silently accept malformed XML or omit unsupported nested rules', () => {
    expect(() => parseXccdf('<Benchmark><title>Incomplete', { strict: true })).toThrow('Invalid XCCDF XML');
    expect(() => parseXccdf(
      '<Benchmark id="Example"><title>Example</title><version>V1R1</version><Group id="outer"><Group id="V-1"/></Group></Benchmark>',
      { strict: true },
    )).toThrow('refusing a partial import');
  });

  it('rejects missing severity rather than inventing a medium-severity rule', () => {
    const xml = '<Benchmark id="Example"><Group id="V-1"><Rule id="SV-1"><title>Rule</title></Rule></Group></Benchmark>';
    expect(() => parseXccdf(xml, { strict: true })).toThrow('missing severity');
    expect(parseXccdf(xml).controls[0].severity).toBe('medium');
  });
});
