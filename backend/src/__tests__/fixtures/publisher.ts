import { generateKeyPairSync, sign } from 'crypto';
import { PublisherArtifact, verifyPublisherArtifact } from '../../stigs/publisherProvenance';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');

export function publisherFixture(artifact: PublisherArtifact & { benchmarkId: string; version: string }) {
  const trust = { publishers: [{
    kid: 'synthetic-test-key', publisher: 'Synthetic test publisher', alg: 'EdDSA' as const,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    origins: [new URL(artifact.sourceUrl).origin],
  }] };
  process.env.STIG_PUBLISHER_TRUST_JSON = JSON.stringify(trust);
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: 'synthetic-test-key' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    schemaVersion: 1, publisher: 'Synthetic test publisher',
    issuedAt: new Date(Date.now() - 60000).toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(), artifacts: [artifact],
  })).toString('base64url');
  const input = `${header}.${payload}`;
  const envelope = `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
  return verifyPublisherArtifact(envelope, trust, artifact);
}
