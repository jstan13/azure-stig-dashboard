import { DataSource } from 'typeorm';
import { MachineEntity } from '../models/Machine';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { ProductEntity } from '../models/Product';
import { machineProducts, resolveProductStigs } from './productCoverage';
import {
  compareStigVersions,
  isPowerStigVersionSupported,
  powerStigBenchmarkKey,
  resolvePowerStigBenchmark,
} from '../scanning/powerStigSupport';

export interface ApplicableStig {
  benchmark: StigBenchmarkEntity;
  version: StigVersionEntity;
}

function descriptor(value: string | undefined): string {
  return (value ?? '').toLowerCase().replace(/[_-]+/g, ' ');
}

function hasAny(value: string, candidates: string[]): boolean {
  return candidates.some((candidate) => value.includes(candidate));
}

export function isOperatingSystemBenchmark(benchmark: Pick<StigBenchmarkEntity, 'benchmarkId' | 'title' | 'category'>): boolean {
  const category = descriptor(benchmark.category);
  const identity = descriptor(`${benchmark.benchmarkId} ${benchmark.title}`);
  if (/\b(apache|dns|domain name system|iis|sql|edge|chrome|firefox)\b/.test(identity)) return false;
  return category === 'operating system' || category === 'os' || hasAny(identity, [
    'windows 10', 'windows 11', 'windows server', 'ubuntu', 'red hat enterprise linux',
    'rhel', 'centos', 'suse linux',
  ]);
}

export function benchmarkAppliesToMachine(
  machine: Pick<MachineEntity, 'osType' | 'osVersion' | 'isArcConnected'> & Partial<Pick<MachineEntity, 'resourceId'>>,
  benchmark: Pick<StigBenchmarkEntity, 'benchmarkId' | 'title' | 'category' | 'platform'>,
  requireScanner = true,
): boolean {
  if (!isOperatingSystemBenchmark(benchmark)) return false;

  const machineOs = descriptor(`${machine.osType} ${machine.osVersion ?? ''}`);
  const benchmarkOs = descriptor(`${benchmark.benchmarkId} ${benchmark.title} ${benchmark.platform ?? ''}`);
  const machineIsWindows = machineOs.includes('windows');
  const benchmarkIsWindows = benchmarkOs.includes('windows');
  const machineIsLinux = hasAny(machineOs, ['linux', 'ubuntu', 'rhel', 'red hat', 'centos', 'suse']);
  const benchmarkIsLinux = hasAny(benchmarkOs, ['linux', 'ubuntu', 'rhel', 'red hat', 'centos', 'suse']);

  if (benchmarkIsWindows !== machineIsWindows || benchmarkIsLinux !== machineIsLinux) return false;
  if (!machineIsWindows && !machineIsLinux) return false;

  if (machineIsWindows) {
    const machineIsServer = machineOs.includes('server') || /(?:^|\s)20(?:12|16|19|22|25)(?:\s|$)/.test(machineOs);
    const benchmarkIsServer = benchmarkOs.includes('server');
    if (machineIsServer !== benchmarkIsServer) return false;
  }

  if (machineIsWindows) {
    const releases = ['10', '11', '2012', '2016', '2019', '2022', '2025'];
    const benchmarkRelease = releases.find((release) =>
      new RegExp(`(?:^|\\s)${release}(?:\\s|$)`).test(benchmarkOs),
    );
    if (benchmarkRelease && !new RegExp(`(?:^|\\s)${benchmarkRelease}(?:\\s|$)`).test(machineOs)) {
      return false;
    }

    if (requireScanner && !resolvePowerStigBenchmark(benchmark.benchmarkId)) return false;
  }

  const distros = [
    ['ubuntu', ['ubuntu']],
    ['rhel', ['rhel', 'red hat']],
    ['centos', ['centos']],
    ['suse', ['suse']],
  ] as const;
  const benchmarkDistro = distros.find(([, aliases]) => hasAny(benchmarkOs, [...aliases]));
  if (benchmarkDistro && !hasAny(machineOs, [...benchmarkDistro[1]])) return false;
  if (benchmarkDistro) {
    const distroPattern = benchmarkDistro[1].map((alias) => alias.replace(' ', '\\s+')).join('|');
    const benchmarkRelease = benchmarkOs.match(new RegExp(`(?:${distroPattern})\\s+(\\d{1,2})`))?.[1];
    const machineRelease = machineOs.match(new RegExp(`(?:${distroPattern})\\s+(\\d{1,2})`))?.[1];
    if (benchmarkRelease && machineRelease !== benchmarkRelease) return false;
  }

  if (requireScanner && machineIsLinux && !machine.isArcConnected
    && !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i.test(machine.resourceId ?? '')) return false;
  return true;
}

/** Required content is independent of which scanner can currently execute it. */
export function resolveRequiredStigs(
  benchmarks: StigBenchmarkEntity[],
  machine: Pick<MachineEntity, 'osType' | 'osVersion' | 'isArcConnected'>,
  products: ProductEntity[] = [],
): ApplicableStig[] {
  const selections = new Map<string, ApplicableStig>();
  for (const benchmark of benchmarks) {
    if (!benchmark.active || !benchmarkAppliesToMachine(machine, benchmark, false)) continue;
    const version = benchmark.versions
      .filter((candidate) => candidate.status === 'active')
      .sort((left, right) => compareStigVersions(right.version, left.version)
        || right.importedAt.getTime() - left.importedAt.getTime())[0];
    if (!version) continue;
    const family = powerStigBenchmarkKey(benchmark.benchmarkId) ?? benchmark.id;
    const current = selections.get(family);
    if (!current || compareStigVersions(version.version, current.version.version) > 0) {
      selections.set(family, { benchmark, version });
    }
  }
  return [...selections.values(), ...resolveProductStigs(benchmarks, products)]
    .filter((item, index, all) => all.findIndex((s) => s.version.id === item.version.id) === index);
}

export async function resolveApplicableStigs(
  dataSource: DataSource,
  machine: MachineEntity,
  benchmarkId?: string,
  versionName?: string,
): Promise<ApplicableStig[]> {
  const benchmarks = await dataSource.getRepository(StigBenchmarkEntity).find({ relations: ['versions'] });
  const products = await machineProducts(dataSource, machine.id);
  const productStigs = resolveProductStigs(benchmarks, products)
    .filter((s) => (!benchmarkId || s.benchmark.benchmarkId === benchmarkId)
      && (!versionName || s.version.version === versionName));
  if (!benchmarkId && !versionName) return resolveRequiredStigs(benchmarks, machine, products);
  const activeBenchmarks = benchmarks.filter((benchmark) => benchmark.active);
  const selectedPowerStigFamilies = new Set<string>();

  const osStigs = activeBenchmarks.flatMap((benchmark) => {
    if (benchmarkId && benchmark.benchmarkId !== benchmarkId) return [];
    if (!benchmarkAppliesToMachine(machine, benchmark)) return [];
    const powerStigBenchmark = resolvePowerStigBenchmark(benchmark.benchmarkId);
    const familyKey = powerStigBenchmarkKey(benchmark.benchmarkId);
    if (!benchmarkId && familyKey && selectedPowerStigFamilies.has(familyKey)) return [];

    const candidates = powerStigBenchmark && !benchmarkId && !versionName
      ? benchmarks.filter((candidate) =>
          powerStigBenchmarkKey(candidate.benchmarkId) === familyKey
          && benchmarkAppliesToMachine(machine, candidate),
        )
      : [benchmark];
    const selection = candidates
      .flatMap((candidateBenchmark) => candidateBenchmark.versions.map((version) => ({
        benchmark: candidateBenchmark,
        version,
      })))
      .filter(({ benchmark: candidateBenchmark, version }) => {
        if (versionName) return version.version === versionName;
        if (powerStigBenchmark) {
          return isPowerStigVersionSupported(candidateBenchmark.benchmarkId, version.version);
        }
        return version.status === 'active';
      })
      .sort((left, right) =>
        compareStigVersions(right.version.version, left.version.version)
        || right.version.importedAt.getTime() - left.version.importedAt.getTime(),
      )[0];

    if (selection && familyKey) selectedPowerStigFamilies.add(familyKey);
    return selection ? [selection] : [];
  });
  return [...osStigs, ...productStigs];
}
