import { buildScapScript, executeOnAzureLinux, linuxTargetProblem, runOpenScapScan } from '../scanning/openScapRunner';
import { validateScapContent, approvedScapContent, sha256 } from '../scanning/scapContent';
import { MachineEntity } from '../models/Machine';
import { ScapContentEntity } from '../models/ScapContent';
import { StigVersionEntity } from '../models/StigVersion';
import { ControlEntity } from '../models/Control';
import { ScanEntity } from '../models/Scan';
import { DataSource } from 'typeorm';
import { contentInput, contentPack, controls, report, source, version } from './fixtures/scap';
import { BlobServiceClient } from '@azure/storage-blob';
import { parseScapResults } from '../scanning/scapResultParser';
import { ComputeManagementClient } from '@azure/arm-compute';
import { HybridComputeManagementClient } from '@azure/arm-hybridcompute';

const arcExecute = jest.fn(), vmExecute = jest.fn();
const arcGet = jest.fn(), vmGet = jest.fn(), mockStorageService = jest.fn();
jest.mock('@azure/arm-hybridcompute', () => ({
  HybridComputeManagementClient: jest.fn().mockImplementation(() => ({ machineExtensions: { get: arcGet, beginCreateOrUpdateAndWait: arcExecute } })),
}));
jest.mock('@azure/arm-compute', () => ({
  ComputeManagementClient: jest.fn().mockImplementation(() => ({ virtualMachineExtensions: { get: vmGet, beginCreateOrUpdateAndWait: vmExecute } })),
}));
jest.mock('../connectors/azureClientOptions', () => ({ azureCredential: jest.fn(), azureClientOptions: jest.fn() }));
jest.mock('../scanning/scapResultParser', () => ({ parseScapResults: jest.fn() }));
jest.mock('@azure/storage-blob', () => ({
  ...jest.requireActual('@azure/storage-blob'),
  BlobServiceClient: class {
    static fromConnectionString = jest.fn();
    constructor(url: string, credential: unknown) { return mockStorageService(url, credential); }
  },
}));
const options = {
  contentUrl: 'https://account.blob.core.windows.net/private/content.xml?sig=content-secret',
  resultUrl: 'https://account.blob.core.windows.net/private/result.xml?sig=write-secret',
  manifestUrl: 'https://account.blob.core.windows.net/private/manifest.json?sig=manifest-secret',
  expectedHash: 'a'.repeat(64), dataStreamId: 'stream', benchmarkId: 'benchmark', profileId: 'profile',
  machineId: 'machine', scanId: 'scan',
};
const linuxMachine = (arc: boolean) => Object.assign(new MachineEntity(), {
  name: 'host', osType: 'Linux', isArcConnected: arc, subscriptionId: 'sub',
  resourceGroupName: 'rg', location: 'eastus',
  resourceId: `/subscriptions/sub/resourceGroups/rg/providers/${arc ? 'Microsoft.HybridCompute/machines' : 'Microsoft.Compute/virtualMachines'}/host`,
});

beforeEach(() => {
  arcGet.mockRejectedValue({ statusCode: 404 });
  vmGet.mockRejectedValue({ statusCode: 404 });
});

describe('OpenSCAP audit execution safeguards', () => {
  beforeEach(() => { jest.clearAllMocks(); });
  it('checks pinned content and uploads bounded full ARF directly to private storage, never stdout', () => {
    const script = buildScapScript(options);
    expect(script).toContain('sha256sum --check --status');
    expect(script).toContain('oscap ds sds-validate');
    expect(script).toContain('if [ "$EXIT" -ne 0 ] && [ "$EXIT" -ne 2 ]; then');
    expect(script).toContain('--datastream-id \'stream\' --benchmark-id \'benchmark\' --profile \'profile\'');
    expect(script).toContain('--upload-file arf.xml');
    expect(script).toContain('33554432');
    expect(script).not.toMatch(/base64|ARF_BEGIN|apt-get|dnf install|--remediate|--fetch-remote/);
    expect(script).not.toContain('curl --location');
  });
  it('rejects unsafe identifiers, hashes and non-Azure transport endpoints', () => {
    expect(() => buildScapScript({ ...options, profileId: 'profile;danger' })).toThrow();
    expect(() => buildScapScript({ ...options, expectedHash: 'not-a-hash' })).toThrow();
    expect(() => buildScapScript({ ...options, contentUrl: 'https://example.org/content.xml' })).toThrow();
  });
  it.each([true, false])('uses installed typed SDK extension operations (Arc=%s)', async (arc) => {
    const machine = linuxMachine(arc);
    arcExecute.mockResolvedValue({ properties: { provisioningState: 'Succeeded' } });
    vmExecute.mockResolvedValue({ provisioningState: 'Succeeded' });
    await executeOnAzureLinux(machine, 'audit-script');
    const execute = arc ? arcExecute : vmExecute;
    expect(execute).toHaveBeenCalledWith('rg', 'host', 'StigTrackerLinuxAudit', expect.objectContaining({ location: 'eastus' }), expect.objectContaining({ abortSignal: expect.anything() }));
    const json: string = JSON.stringify(execute.mock.calls);
    expect(json).toContain(Buffer.from('audit-script').toString('base64'));
    expect(json).toContain('protectedSettings');
    expect(linuxTargetProblem(Object.assign(new MachineEntity(), machine, { resourceId: 'external-host' }))).toContain('Azure-native');
    execute.mockRejectedValue(new Error('https://account.blob.core.windows.net/?sig=secret'));
    await expect(executeOnAzureLinux(machine, 'audit-script')).rejects.not.toThrow('secret');
  });
  it.each([true, false])('preserves unrelated extensions and requires workflow ownership before updating (Arc=%s)', async (arc) => {
    const get = arc ? arcGet : vmGet, execute = arc ? arcExecute : vmExecute;
    get.mockResolvedValue({ tags: { costCenter: 'synthetic' } });
    await expect(executeOnAzureLinux(linuxMachine(arc), 'audit-script')).rejects.toThrow('not owned');
    expect(execute).not.toHaveBeenCalled();
    get.mockRejectedValue({ statusCode: 403, message: 'secret' });
    await expect(executeOnAzureLinux(linuxMachine(arc), 'audit-script')).rejects.toThrow('read permissions');
    expect(execute).not.toHaveBeenCalled();
    get.mockResolvedValue({
      tags: { costCenter: 'synthetic', 'stig-tracker-purpose': 'linux-scap-audit' },
      ...(arc ? { properties: { publisher: 'Microsoft.Azure.Extensions', type: 'CustomScript' } }
        : { publisher: 'Microsoft.Azure.Extensions', typePropertiesType: 'CustomScript' }),
    });
    execute.mockResolvedValue(arc ? { properties: { provisioningState: 'Succeeded' } } : { provisioningState: 'Succeeded' });
    await executeOnAzureLinux(linuxMachine(arc), 'audit-script');
    expect(execute.mock.calls[0][3].tags).toEqual({ costCenter: 'synthetic', 'stig-tracker-purpose': 'linux-scap-audit' });
  });
  it.each([true, false])('serializes the handler correctly through the installed Azure SDK, not a mocked request model (Arc=%s)', async (arc) => {
    const actualCompute = jest.requireActual<typeof import('@azure/arm-compute')>('@azure/arm-compute');
    const actualArc = jest.requireActual<typeof import('@azure/arm-hybridcompute')>('@azure/arm-hybridcompute');
    let body: Record<string, unknown> | undefined;
    const clientOptions: NonNullable<ConstructorParameters<typeof actualCompute.ComputeManagementClient>[2]> = {
      httpClient: {
        async sendRequest(req) {
          if (req.method === 'PUT') {
            if (typeof req.body !== 'string') throw new Error('Expected serialized SDK JSON body');
            body = JSON.parse(req.body);
          }
          return {
            request: req, headers: req.headers, status: req.method === 'GET' ? 404 : 200,
            bodyAsText: JSON.stringify(req.method === 'GET'
              ? { error: { code: 'ResourceNotFound', message: 'Synthetic absent extension' } }
              : { location: 'eastus', properties: { provisioningState: 'Succeeded' } }),
          };
        },
      },
    };
    const credential = { getToken: async () => ({ token: 'synthetic-token', expiresOnTimestamp: Date.now() + 60000 }) };
    if (arc) jest.mocked(HybridComputeManagementClient).mockImplementationOnce((_credential, sub) =>
      new actualArc.HybridComputeManagementClient(credential, sub, clientOptions));
    else jest.mocked(ComputeManagementClient).mockImplementationOnce((_credential, sub) =>
      new actualCompute.ComputeManagementClient(credential, sub, clientOptions));
    await executeOnAzureLinux(linuxMachine(arc), 'audit-script');
    expect(body).toMatchObject({
      tags: { 'stig-tracker-purpose': 'linux-scap-audit' },
      properties: {
        publisher: 'Microsoft.Azure.Extensions', type: 'CustomScript', typeHandlerVersion: '2.1',
        protectedSettings: { script: Buffer.from('audit-script').toString('base64') },
      },
    });
  });
});

describe('reviewed executable SCAP content', () => {
  it('validates exact rule revisions and reports uncovered controls without changing the release', () => {
    const result = validateScapContent(contentInput(), version, controls);
    expect(result).toMatchObject({ coveredRules: 1, totalRules: 2, executableRules: 1 });
    expect(result.mappings[0]).toMatchObject({ controlId: controls[0].id, ruleId: 'SV-123r2_rule', stigId: 'RHEL-09-000001' });
    expect(result.uncoveredControls).toEqual([expect.objectContaining({ controlId: controls[1].id })]);
  });

  describe('bounded private result transport', () => {
    const oldConnection = process.env.AZURE_STORAGE_CONNECTION_STRING;
    const oldAccount = process.env.AZURE_STORAGE_ACCOUNT_NAME;
    const oldCloud = process.env.AZURE_CLOUD;
    afterEach(() => {
      if (oldConnection === undefined) delete process.env.AZURE_STORAGE_CONNECTION_STRING;
      else process.env.AZURE_STORAGE_CONNECTION_STRING = oldConnection;
      if (oldAccount === undefined) delete process.env.AZURE_STORAGE_ACCOUNT_NAME;
      else process.env.AZURE_STORAGE_ACCOUNT_NAME = oldAccount;
      if (oldCloud === undefined) delete process.env.AZURE_CLOUD;
      else process.env.AZURE_CLOUD = oldCloud;
    });
    function fixture() {
      jest.clearAllMocks();
      process.env.AZURE_STORAGE_CONNECTION_STRING = 'test-connection';
      const ds = new DataSource({ type: 'postgres' });
      const pack = contentPack();
      jest.spyOn(ds.getRepository(ScapContentEntity), 'findOne').mockResolvedValue(pack);
      jest.spyOn(ds.getRepository(StigVersionEntity), 'findOneByOrFail').mockResolvedValue(version);
      jest.spyOn(ds.getRepository(ControlEntity), 'find').mockResolvedValue(controls);
      const machine = Object.assign(new MachineEntity(), {
        id: 'machine', name: 'host', osType: 'Linux', isArcConnected: false, subscriptionId: 'sub',
        resourceGroupName: 'rg', location: 'eastus',
        resourceId: '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/host',
      });
      const scan = Object.assign(new ScanEntity(), { id: 'scan' });
      const xml = report().replace('Audit failure detail', 'full-report-data-'.repeat(2000));
      const manifest = JSON.stringify({
        machineId: machine.id, scanId: scan.id, contentSha256: pack.sha256,
        reportSha256: sha256(xml), hostnames: ['host'],
      });
      const getProperties = jest.fn(async () => ({ contentLength: Buffer.byteLength(xml), etag: '"report-etag"' }));
      const download = jest.fn(async () => Buffer.from(xml));
      const makeBlob = (name: string) => ({
        name, url: `${service.url}/stig-scan-results/${name}`,
        upload: jest.fn(), generateSasUrl: jest.fn(async () => `${service.url}/stig-scan-results/${name}?sig=secret`),
        getProperties: name.endsWith('manifest.json') ? jest.fn(async () => ({ contentLength: Buffer.byteLength(manifest) })) : getProperties,
        downloadToBuffer: name.endsWith('manifest.json') ? jest.fn(async () => Buffer.from(manifest)) : download,
      });
      const getAccessPolicy = jest.fn().mockResolvedValue({});
      const service = Object.assign(Object.create(BlobServiceClient.prototype), {
          url: 'https://account.blob.core.windows.net', getContainerClient: () => ({
            containerName: 'stig-scan-results', createIfNotExists: jest.fn(), getProperties: getAccessPolicy,
            getBlockBlobClient: makeBlob,
          }),
          accountName: 'account',
          getUserDelegationKey: jest.fn(async (starts: Date, expires: Date) => ({
            signedObjectId: 'synthetic', signedTenantId: 'synthetic', signedStartsOn: starts,
            signedExpiresOn: expires, signedService: 'b', signedVersion: '2020-12-06',
            value: Buffer.from('synthetic-key').toString('base64'),
          })),
        });
      jest.mocked(BlobServiceClient.fromConnectionString).mockReturnValue(service);
      mockStorageService.mockImplementation((url: string) => { service.url = url; return service; });
      vmExecute.mockResolvedValue({ provisioningState: 'Succeeded', instanceView: { output: 'truncated after 4096 bytes' } });
      return { ds, pack, machine, scan, xml, getProperties, download, getAccessPolicy };
    }
    it('ingests the full large report from its generated blob, independent of truncated extension output', async () => {
      const { ds, pack, machine, scan, xml, download } = fixture();
      await runOpenScapScan(machine, scan, pack, ds);
      expect(Buffer.byteLength(xml)).toBeGreaterThan(4096);
      expect(download).toHaveBeenCalledWith(0, Buffer.byteLength(xml), { conditions: { ifMatch: '"report-etag"' } });
      expect(parseScapResults).toHaveBeenCalledWith(xml, machine, scan, ds, expect.objectContaining({
        arfBlobUrl: expect.not.stringContaining('sig='), content: pack,
      }));
    });
    it('never executes legacy checksum-only approvals without publisher verification', async () => {
      const { ds, pack, machine, scan } = fixture();
      pack.publisherProvenance = null;
      await expect(runOpenScapScan(machine, scan, pack, ds)).rejects.toThrow('publisher verification');
      expect(vmExecute).not.toHaveBeenCalled();
      expect(BlobServiceClient.fromConnectionString).not.toHaveBeenCalled();
    });
    it('uses the Government Blob endpoint and managed-identity delegation without account keys', async () => {
      const { ds, pack, machine, scan } = fixture();
      delete process.env.AZURE_STORAGE_CONNECTION_STRING;
      process.env.AZURE_STORAGE_ACCOUNT_NAME = 'account';
      process.env.AZURE_CLOUD = 'AzureUSGovernment';
      await runOpenScapScan(machine, scan, pack, ds);
      expect(mockStorageService).toHaveBeenCalledWith('https://account.blob.core.usgovcloudapi.net', undefined);
      expect(BlobServiceClient.fromConnectionString).not.toHaveBeenCalled();
      expect(parseScapResults).toHaveBeenCalledWith(expect.any(String), machine, scan, ds, expect.objectContaining({
        arfBlobUrl: expect.stringContaining('account.blob.core.usgovcloudapi.net'),
      }));
    });
    it('fails before host execution without configured storage or with a public container', async () => {
      const { ds, pack, machine, scan, getAccessPolicy } = fixture();
      delete process.env.AZURE_STORAGE_CONNECTION_STRING;
      delete process.env.AZURE_STORAGE_ACCOUNT_NAME;
      await expect(runOpenScapScan(machine, scan, pack, ds)).rejects.toThrow('requires private Azure Blob');
      expect(vmExecute).not.toHaveBeenCalled();
      process.env.AZURE_STORAGE_CONNECTION_STRING = 'test-connection';
      getAccessPolicy.mockResolvedValue({ blobPublicAccess: 'blob' });
      await expect(runOpenScapScan(machine, scan, pack, ds)).rejects.toThrow('must be private');
      expect(vmExecute).not.toHaveBeenCalled();
    });
    it('rejects oversized artifacts without downloading/ingesting them', async () => {
      const { ds, pack, machine, scan, getProperties, download } = fixture();
      getProperties.mockResolvedValue({ contentLength: 33 * 1024 * 1024, etag: '"large"' });
      await expect(runOpenScapScan(machine, scan, pack, ds)).rejects.toThrow('oversized');
      expect(download).not.toHaveBeenCalled();
      expect(parseScapResults).not.toHaveBeenCalled();
    });
  });
  it.each([
    ['manual-only', '<Benchmark/>'],
    ['malformed XML', source.replace('</Rule>', '')],
    ['DTD', '<!DOCTYPE test SYSTEM "https://example.org/evil.dtd">' + source],
    ['external content', source.replace('href="oval.xml"', 'href="https://example.org/evil.xml"')],
    ['external component', source.replace('xlink:href="#oval"', 'xlink:href="https://example.org/oval.xml"')],
    ['manual checks', source.replace('http://oval.mitre.org/XMLSchema/oval-definitions-5', 'http://scap.nist.gov/schema/ocil/2')],
    ['wrong release', source.replace('Release: 2', 'Release: 1')],
    ['wrong rule revision', source.replace(/SV-123r2_rule/g, 'SV-123r1_rule')],
    ['wrong STIG ID', source.replace('RHEL-09-000001', 'RHEL-09-999999')],
    ['missing OVAL definition', source.replace('definition id="oval:example:def:1"', 'definition id="oval:example:def:2"')],
    ['wrong XML namespace', source.replace('http://scap.nist.gov/schema/scap/source/1.2', 'https://example.org/not-scap')],
    ['duplicate identifiers', source.replace('Group id="group"', 'Group id="stream"')],
    ['abstract profile', source.replace('Profile id="profile"', 'Profile id="profile" abstract="true"')],
  ])('rejects %s', (_label, xml) => {
    expect(() => validateScapContent(contentInput({ xml }), version, controls)).toThrow();
  });
  it('rejects missing profiles and wrong imported release hashes', () => {
    expect(() => validateScapContent(contentInput({ profileId: 'absent' }), version, controls)).toThrow('profile');
    expect(() => validateScapContent(contentInput({ releaseSourceHash: 'b'.repeat(64) }), version, controls)).toThrow('source hash');
  });
  it('requires explicit exact identities for alternatives and rejects duplicate/wrong-release mappings', () => {
    const input = contentInput({ kind: 'alternative', sourceUrl: 'https://example.org/scap.xml' });
    expect(() => validateScapContent(input, version, controls)).toThrow('Explicit exact-release');
    input.mappings = contentPack().mappings;
    expect(validateScapContent(input, version, controls).coveredRules).toBe(1);
    expect(() => validateScapContent({ ...input, mappings: [{ ...input.mappings[0], ruleId: 'SV-123r1_rule' }] }, version, controls)).toThrow('wrong-release');
    expect(() => validateScapContent({ ...input, mappings: [...input.mappings, ...input.mappings] }, version, controls)).toThrow('duplicate');
  });
  it('allows bundled OCIL alongside executable content without claiming manual rules are automated coverage', () => {
    const mixed = source
      .replace('<uri name="oval.xml" uri="#ref-oval"/>', '<uri name="oval.xml" uri="#ref-oval"/><uri name="ocil.xml" uri="#ref-ocil"/>')
      .replace('</ds:checks>', '<ds:component-ref id="ref-ocil" xlink:href="#ocil"/></ds:checks>')
      .replace('</Group>', `<Rule id="manual-rule"><version>RHEL-09-000002</version><check system="http://scap.nist.gov/schema/ocil/2.0"><check-content-ref href="ocil.xml" name="questionnaire-1"/></check></Rule></Group>`)
      .replace('</ds:data-stream-collection>', '<ds:component id="ocil"><ocil xmlns="http://scap.nist.gov/schema/ocil/2.0"><questionnaires><questionnaire id="questionnaire-1"/></questionnaires></ocil></ds:component></ds:data-stream-collection>');
    const result = validateScapContent(contentInput({ xml: mixed }), version, controls);
    expect(result).toMatchObject({ selectedRules: 2, executableRules: 1, coveredRules: 1, totalRules: 2 });
    expect(result.uncoveredControls).toEqual([expect.objectContaining({ controlId: controls[1].id })]);
  });
  it('prefers approved official content over a newer alternative', async () => {
    const ds = new DataSource({ type: 'postgres' });
    const official = contentPack({ id: 'official' }), alternative = contentPack({ id: 'alternative', kind: 'alternative' });
    jest.spyOn(ds.getRepository(ScapContentEntity), 'find').mockResolvedValue([alternative, official]);
    expect((await approvedScapContent(ds, version.id))?.id).toBe('official');
  });
});
