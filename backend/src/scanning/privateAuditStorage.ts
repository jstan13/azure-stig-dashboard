import {
  BlobServiceClient, BlobSASPermissions, SASProtocol, generateBlobSASQueryParameters,
} from '@azure/storage-blob';
import { azureCredential } from '../connectors/azureClientOptions';

const STORAGE_SUFFIXES: Readonly<Record<string, string>> = {
  AzureCloud: 'core.windows.net',
  AzureUSGovernment: 'core.usgovcloudapi.net',
  AzureUSGovernmentDoD: 'core.usgovcloudapi.net',
  AzureChinaCloud: 'core.chinacloudapi.cn',
};

export async function privateAuditStorage() {
  const connection = process.env.AZURE_STORAGE_CONNECTION_STRING;
  const account = process.env.AZURE_STORAGE_ACCOUNT_NAME;
  if (!connection && !account) throw new Error('Assessment requires private Azure Blob storage configuration');
  if (account && !/^[a-z0-9]{3,24}$/.test(account)) throw new Error('Invalid Azure Storage account name');
  const suffix = STORAGE_SUFFIXES[process.env.AZURE_CLOUD ?? 'AzureCloud'];
  if (!connection && !suffix) throw new Error('Unsupported Azure cloud for assessment storage');
  const service = connection
    ? BlobServiceClient.fromConnectionString(connection)
    : new BlobServiceClient(`https://${account}.blob.${suffix}`, azureCredential());
  const endpoint = new URL(service.url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || (endpoint.port && endpoint.port !== '443')
    || !/^[a-z0-9]+\.blob\.(core\.windows\.net|core\.usgovcloudapi\.net|core\.chinacloudapi\.cn)$/.test(endpoint.hostname)) {
    throw new Error('Assessment requires a trusted HTTPS Azure Blob endpoint');
  }
  const container = service.getContainerClient('stig-scan-results');
  await container.createIfNotExists();
  const policy = await container.getProperties();
  if (policy.blobPublicAccess) throw new Error('Assessment storage container must be private');
  const startsOn = new Date(Date.now() - 300000), expiresOn = new Date(Date.now() + 40 * 60000);
  const delegation = connection ? undefined : await service.getUserDelegationKey(startsOn, expiresOn);
  async function sign(blobName: string, permissions: string): Promise<string> {
    const blob = container.getBlockBlobClient(blobName);
    const options = { permissions: BlobSASPermissions.parse(permissions), startsOn, expiresOn, protocol: SASProtocol.Https };
    if (!delegation) return blob.generateSasUrl(options);
    return `${blob.url}?${generateBlobSASQueryParameters({
      ...options, containerName: container.containerName, blobName,
    }, delegation, service.accountName).toString()}`;
  }
  return { container, sign };
}
