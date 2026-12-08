import { ParsedBenchmark } from './xccdfParser';
import { compareStigVersions as compareVersions, powerStigBenchmarkKey } from '../scanning/powerStigSupport';

export function compareStigVersions(left: string, right: string): number {
  return compareVersions(left, right, true);
}

export function stigProductKey(value: string): string {
  return value.toLowerCase()
    .replace(/\bsecurity technical implementation guide\b/g, 'stig')
    .replace(/\bver(?:sion)?\.?\s*\d+.*$/i, '')
    .replace(/\bv\d+r\d+\b/gi, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isCompatibleBenchmarkIdentity(
  original: { benchmarkId: string; title: string },
  available: { benchmarkId: string; title: string },
): boolean {
  if (original.benchmarkId === available.benchmarkId) return true;
  const family = powerStigBenchmarkKey(original.benchmarkId);
  return family !== null && family === powerStigBenchmarkKey(available.benchmarkId) &&
    stigProductKey(original.title) === stigProductKey(available.title);
}

export function validateRelease(
  parsed: ParsedBenchmark,
  expected: { benchmarkId?: string; version?: string } = {},
): void {
  if (!parsed.benchmarkId || !parsed.title) throw new Error('STIG package is missing its benchmark identity');
  compareStigVersions(parsed.version, parsed.version);
  if (expected.benchmarkId && parsed.benchmarkId !== expected.benchmarkId) {
    throw new Error(`Benchmark mismatch: expected ${expected.benchmarkId}, received ${parsed.benchmarkId}`);
  }
  if (expected.version && parsed.version !== expected.version) {
    throw new Error(`Release mismatch: expected ${expected.version}, received ${parsed.version}`);
  }
  if (!parsed.controls.length) throw new Error('STIG package contains no rules');
  const vulnerabilities = new Set<string>();
  const rules = new Set<string>();
  for (const control of parsed.controls) {
    if (!/^V-\d+$/.test(control.vulnId) || !control.ruleId || !control.title) {
      throw new Error(`STIG package contains an incomplete rule: ${control.vulnId || '(missing ID)'}`);
    }
    if (vulnerabilities.has(control.vulnId) || rules.has(control.ruleId)) {
      throw new Error(`STIG package contains a duplicate rule: ${control.vulnId}`);
    }
    vulnerabilities.add(control.vulnId);
    rules.add(control.ruleId);
  }
}
