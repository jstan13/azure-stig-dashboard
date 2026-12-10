/**
 * PowerSTIG support matrix.
 *
 * Single source of truth for which operating-system STIGs the pinned PowerSTIG
 * module can audit. Nothing here is discovered at runtime: PowerSTIG releases
 * are NOT rolled in automatically. Production assessments run a pinned,
 * reviewed module (supply-chain control, and restricted networks mirror it), so
 * adopting a new PowerSTIG release is a deliberate change to this file.
 *
 * To adopt a new PowerSTIG release:
 *   1. Set POWERSTIG_MODULE_VERSION.
 *   2. Re-list `StigData/Archive/<OS>/*_Manual-xccdf.xml` in that package and
 *      update POWERSTIG_SUPPORTED_STIGS to match.
 *   3. Update the infra defaults (main.bicep, main.parameters.json,
 *      azuredeploy.json) - powerStigSupport.test.ts fails if they drift.
 *   4. Update the "Supported operating systems" table in the README.
 */

export const POWERSTIG_MODULE_VERSION = '4.30.0';

export type PowerStigProductBenchmark = { resource: 'Chrome' | 'Edge' | 'FireFox' };

// Identities and archives verified against microsoft/PowerStig tag 4.30.0.
const POWERSTIG_PRODUCT_RELEASES: Readonly<Record<string, readonly string[]>> = {
  Chrome: ['V2R10', 'V2R11'],
  Edge: ['V2R3', 'V2R4'],
  FireFox: ['V6R6', 'V6R7'],
};

export function resolvePowerStigProductBenchmark(benchmarkId: string): PowerStigProductBenchmark | null {
  if (benchmarkId === 'Google_Chrome_Current_Windows') return { resource: 'Chrome' };
  if (benchmarkId === 'MS_Edge_STIG') return { resource: 'Edge' };
  if (benchmarkId === 'MOZ_Firefox_STIG') return { resource: 'FireFox' };
  return null;
}

export function isPowerStigProductVersionSupported(benchmarkId: string, version: string): boolean {
  const benchmark = resolvePowerStigProductBenchmark(benchmarkId);
  return !!benchmark && (POWERSTIG_PRODUCT_RELEASES[benchmark.resource]?.includes(version) ?? false);
}

export type PowerStigBenchmark =
  | { resource: 'WindowsServer'; osVersion: string; osRole: 'MS' | 'DC' }
  | { resource: 'WindowsClient'; osVersion: '10' | '11' };

/**
 * DISA STIG versions shipped by PowerSTIG POWERSTIG_MODULE_VERSION, keyed by
 * `<resource>:<osVersion>`. Windows Server 2012 / 2012 R2 are absent because
 * the 4.30.0 package carries no data for them.
 */
export const POWERSTIG_SUPPORTED_STIGS: Readonly<Record<string, readonly string[]>> = {
  'WindowsClient:10': ['V3R5', 'V3R6'],
  'WindowsClient:11': ['V2R6', 'V2R7'],
  'WindowsServer:2016': ['V2R9', 'V2R10'],
  'WindowsServer:2019': ['V3R7', 'V3R8'],
  'WindowsServer:2022': ['V2R7', 'V2R8'],
  'WindowsServer:2025': ['V1R1'],
};

export function resolvePowerStigBenchmark(benchmarkId: string): PowerStigBenchmark | null {
  const normalized = benchmarkId.toLowerCase().replace(/[_-]+/g, ' ');
  const serverVersion = normalized.match(/windows server (2012 r2|2012|2016|2019|2022|2025)/)?.[1];
  if (!serverVersion || normalized.includes('dns') || normalized.includes('domain name system')) {
    const clientVersion = normalized.match(/windows (10|11)(?:\s|$)/)?.[1] as '10' | '11' | undefined;
    return clientVersion ? { resource: 'WindowsClient', osVersion: clientVersion } : null;
  }

  return {
    resource: 'WindowsServer',
    osVersion: serverVersion.replace(/\s+/g, ''),
    osRole: normalized.includes('domain controller') || /(?:^|\s)dc(?:\s|$)/.test(normalized) ? 'DC' : 'MS',
  };
}

export function isPowerStigVersionSupported(benchmarkId: string, stigVersion: string): boolean {
  const benchmark = resolvePowerStigBenchmark(benchmarkId);
  const normalizedVersion = stigVersion.trim().toUpperCase();
  if (!benchmark || !/^V\d+R\d+$/.test(normalizedVersion)) return false;

  const supported = POWERSTIG_SUPPORTED_STIGS[`${benchmark.resource}:${benchmark.osVersion}`];
  return supported?.includes(normalizedVersion) ?? false;
}

export function powerStigBenchmarkKey(benchmarkId: string): string | null {
  const benchmark = resolvePowerStigBenchmark(benchmarkId);
  return benchmark ? JSON.stringify(benchmark) : null;
}

/** Orders DISA versions ("V2R10" > "V2R8"); unparseable values sort lowest. */
export function compareStigVersions(left: string, right: string, strict = false): number {
  const parse = (value: string): [number, number] => {
    const match = value.match(/^V(\d+)R(\d+)$/i);
    if (strict && (!match || Number(match[1]) < 1 || Number(match[2]) < 1 ||
        !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])))) {
      throw new Error(`Invalid STIG release version: ${value}`);
    }
    return match ? [Number(match[1]), Number(match[2])] : [-1, -1];
  };
  const [leftVersion, leftRelease] = parse(left);
  const [rightVersion, rightRelease] = parse(right);
  return leftVersion - rightVersion || leftRelease - rightRelease;
}
