import fs from 'fs';
import path from 'path';
import {
  POWERSTIG_MODULE_VERSION,
  POWERSTIG_SUPPORTED_STIGS,
  compareStigVersions,
  isPowerStigVersionSupported,
  resolvePowerStigBenchmark,
} from '../scanning/powerStigSupport';

const repoFile = (...parts: string[]) => path.resolve(__dirname, '../../../', ...parts);

describe('PowerSTIG support matrix', () => {
  it('only supports versions the pinned module ships', () => {
    expect(isPowerStigVersionSupported('Windows_Server_2022_STIG', 'V2R8')).toBe(true);
    expect(isPowerStigVersionSupported('Windows_Server_2022_STIG', 'V2R7')).toBe(true);
    expect(isPowerStigVersionSupported('Windows_Server_2022_STIG', 'V2R9')).toBe(false);
    expect(isPowerStigVersionSupported('Windows_Server_2019_STIG', 'V3R8')).toBe(true);
    expect(isPowerStigVersionSupported('Windows_Server_2016_STIG', 'V2R10')).toBe(true);
    expect(isPowerStigVersionSupported('Windows_Server_2025_STIG', 'V1R1')).toBe(true);
    expect(isPowerStigVersionSupported('Windows_10_STIG', 'V3R6')).toBe(true);
    expect(isPowerStigVersionSupported('Windows_11_STIG', 'V2R7')).toBe(true);
  });

  it('rejects newer DISA releases until the module is updated', () => {
    expect(isPowerStigVersionSupported('Windows_10_STIG', 'V3R7')).toBe(false);
    expect(isPowerStigVersionSupported('Windows_11_STIG', 'V2R99')).toBe(false);
    expect(isPowerStigVersionSupported('Windows_Server_2019_STIG', 'V3R9')).toBe(false);
  });

  it('does not claim Windows Server 2012 / 2012 R2, which the module does not ship', () => {
    expect(resolvePowerStigBenchmark('Windows_Server_2012_R2_MS_STIG')).toEqual(
      expect.objectContaining({ resource: 'WindowsServer', osVersion: '2012r2' }),
    );
    expect(isPowerStigVersionSupported('Windows_Server_2012_R2_MS_STIG', 'V3R5')).toBe(false);
    expect(Object.keys(POWERSTIG_SUPPORTED_STIGS).some((key) => key.includes('2012'))).toBe(false);
  });

  it('recognises Windows Server 2025', () => {
    expect(resolvePowerStigBenchmark('MS_Windows_Server_2025_STIG')).toEqual({
      resource: 'WindowsServer', osVersion: '2025', osRole: 'MS',
    });
  });

  it('orders DISA versions numerically', () => {
    expect(compareStigVersions('V2R10', 'V2R8')).toBeGreaterThan(0);
    expect(compareStigVersions('V3R1', 'V2R99')).toBeGreaterThan(0);
    expect(compareStigVersions('V2R8', 'V2R8')).toBe(0);
    expect(compareStigVersions('garbage', 'V1R1')).toBeLessThan(0);
  });
});

describe('PowerSTIG pin stays consistent across the repo', () => {
  const pinned = POWERSTIG_MODULE_VERSION;

  it.each([
    ['infra/main.bicep'],
    ['infra/main.parameters.json'],
    ['infra/azuredeploy.json'],
  ])('%s defaults to the pinned PowerSTIG package version', (relativePath) => {
    const content = fs.readFileSync(repoFile(relativePath), 'utf8');
    const urls = content.match(/PowerSTIG\/(\d+\.\d+\.\d+)/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toBe(`PowerSTIG/${pinned}`);
  });

  it('is documented in the README support table', () => {
    const readme = fs.readFileSync(repoFile('README.md'), 'utf8');
    expect(readme).toContain(`PowerSTIG ${pinned}`);
  });
});
