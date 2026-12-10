import { createHash, generateKeyPairSync, sign } from 'crypto';
import axios from 'axios';
import { verifyPublisherArtifact, PublisherTrustStore, resolveConfiguredPublisherArtifact } from '../stigs/publisherProvenance';

jest.mock('axios');

const now = new Date('2026-12-09T12:00:00Z');
const sourceUrl = 'https://publisher.example.invalid/releases/example.zip';
const artifact = { sourceUrl, sha256: 'a'.repeat(64), benchmarkId: 'Example_STIG', version: 'V1R2', kind: 'stig-archive' as const };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const trust: PublisherTrustStore = {
  publishers: [{
    kid: 'publisher-key', publisher: 'Synthetic publisher', alg: 'EdDSA',
    publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    origins: ['https://publisher.example.invalid'],
  }],
};
function envelope(payload = {}, header = {}) {
  const protectedHeader = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid: 'publisher-key', ...header })).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    schemaVersion: 1, publisher: 'Synthetic publisher',
    issuedAt: '2026-12-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z',
    artifacts: [artifact], ...payload,
  })).toString('base64url');
  const signed = `${protectedHeader}.${body}`;
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
}

describe('publisher-signed content provenance', () => {
  const originalTrust = process.env.STIG_PUBLISHER_TRUST_JSON;
  const originalManifest = process.env.STIG_PUBLISHER_MANIFEST_URL;
  afterEach(() => {
    if (originalTrust === undefined) delete process.env.STIG_PUBLISHER_TRUST_JSON;
    else process.env.STIG_PUBLISHER_TRUST_JSON = originalTrust;
    if (originalManifest === undefined) delete process.env.STIG_PUBLISHER_MANIFEST_URL;
    else process.env.STIG_PUBLISHER_MANIFEST_URL = originalManifest;
    jest.clearAllMocks();
  });
  it('verifies a publisher-pinned signed manifest and exact artifact identity, without treating a self-hash as trust', () => {
    const token = envelope();
    const result = verifyPublisherArtifact(token, trust, artifact, now);
    expect(result).toMatchObject({
      state: 'verified', publisher: 'Synthetic publisher', kid: 'publisher-key', alg: 'EdDSA',
      sourceUrl, artifactSha256: artifact.sha256, benchmarkId: artifact.benchmarkId, version: artifact.version,
      manifestSha256: createHash('sha256').update(token).digest('hex'),
    });
    expect(() => verifyPublisherArtifact(token, { publishers: [] }, artifact, now)).toThrow(/trusted publisher/i);
    expect(() => verifyPublisherArtifact(token, trust, { ...artifact, sha256: 'b'.repeat(64) }, now)).toThrow(/artifact/i);
  });

  it('rejects tampering, unsigned algorithms, unknown keys and authority substitution', () => {
    const token = envelope();
    const parts = token.split('.');
    parts[1] = Buffer.from(JSON.stringify({ publisher: 'Attacker' })).toString('base64url');
    expect(() => verifyPublisherArtifact(parts.join('.'), trust, artifact, now)).toThrow();
    expect(() => verifyPublisherArtifact(envelope({}, { alg: 'none' }), trust, artifact, now)).toThrow();
    expect(() => verifyPublisherArtifact(envelope({}, { kid: 'untrusted' }), trust, artifact, now)).toThrow(/trusted publisher/i);
    expect(() => verifyPublisherArtifact(envelope({ publisher: 'Different publisher' }), trust, artifact, now)).toThrow(/publisher/i);
    expect(() => verifyPublisherArtifact(envelope({}, { jku: 'https://attacker.invalid/keys' }), trust, artifact, now)).toThrow();
  });

  it('rejects expired/future manifests and a valid signature applied to a different release, source or artifact kind', () => {
    expect(() => verifyPublisherArtifact(envelope({ expiresAt: now.toISOString() }), trust, artifact, now)).toThrow(/expired/i);
    expect(() => verifyPublisherArtifact(envelope({ issuedAt: '2026-12-10T00:00:00Z' }), trust, artifact, now)).toThrow(/future/i);
    for (const mismatch of [{ version: 'V1R3' }, { benchmarkId: 'Other_STIG' }, { kind: 'scap-content' as const }]) {
      expect(() => verifyPublisherArtifact(envelope(), trust, { ...artifact, ...mismatch }, now)).toThrow(/artifact/i);
    }
    expect(() => verifyPublisherArtifact(envelope(), trust, { ...artifact, sourceUrl: 'https://attacker.invalid/a.zip' }, now)).toThrow();
  });

  it('rejects ambiguous declarations, malformed encodings and private signing material in public trust configuration', () => {
    expect(() => verifyPublisherArtifact(envelope({ artifacts: [artifact, artifact] }), trust, artifact, now)).toThrow(/ambiguous/i);
    expect(() => verifyPublisherArtifact('invalid', trust, artifact, now)).toThrow();
    expect(() => verifyPublisherArtifact(envelope(), {
      publishers: [{ ...trust.publishers[0], publicKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() }],
    }, artifact, now)).toThrow(/public/i);
  });

  it('fails before any artifact request when trust is missing, the manifest origin is untrusted, or its signature is invalid', async () => {
    delete process.env.STIG_PUBLISHER_TRUST_JSON;
    await expect(resolveConfiguredPublisherArtifact(sourceUrl, 'stig-archive')).rejects.toThrow(/activation is blocked/i);
    expect(axios.get).not.toHaveBeenCalled();
    process.env.STIG_PUBLISHER_TRUST_JSON = JSON.stringify(trust);
    process.env.STIG_PUBLISHER_MANIFEST_URL = 'https://attacker.invalid/manifest.jws';
    await expect(resolveConfiguredPublisherArtifact(sourceUrl, 'stig-archive')).rejects.toThrow(/outside/i);
    expect(axios.get).not.toHaveBeenCalled();
    process.env.STIG_PUBLISHER_MANIFEST_URL = 'https://publisher.example.invalid/manifest.jws';
    jest.mocked(axios.get).mockResolvedValue({ data: envelope() });
    expect(await resolveConfiguredPublisherArtifact(sourceUrl, 'stig-archive')).toMatchObject({ state: 'verified' });
    expect(axios.get).toHaveBeenCalledWith(process.env.STIG_PUBLISHER_MANIFEST_URL, expect.objectContaining({
      maxRedirects: 0, maxContentLength: 2 * 1024 * 1024,
    }));
    jest.mocked(axios.get).mockResolvedValue({ data: envelope({}, { kid: 'untrusted' }) });
    await expect(resolveConfiguredPublisherArtifact(sourceUrl, 'stig-archive')).rejects.toThrow(/trusted publisher/i);
  });

  it.each(['RS256', 'ES256'] as const)('verifies %s with the specified key type and JOSE signature representation', (alg) => {
    const pair = alg === 'RS256' ? generateKeyPairSync('rsa', { modulusLength: 2048 })
      : generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const [_, payload] = envelope().split('.');
    const header = Buffer.from(JSON.stringify({ alg, kid: 'publisher-key' })).toString('base64url');
    const data = `${header}.${payload}`;
    const signature = sign('sha256', Buffer.from(data),
      alg === 'ES256' ? { key: pair.privateKey, dsaEncoding: 'ieee-p1363' } : pair.privateKey);
    expect(verifyPublisherArtifact(`${data}.${signature.toString('base64url')}`, {
      publishers: [{ ...trust.publishers[0], alg, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }],
    }, artifact, now)).toMatchObject({ state: 'verified', alg });
  });
});
