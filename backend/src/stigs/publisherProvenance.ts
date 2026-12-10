import { createHash, createPublicKey, verify } from 'crypto';
import axios from 'axios';
import { z } from 'zod';
import { EntityManager } from 'typeorm';
import { PublisherManifestEntity, PublisherProvenance } from '../models/PublisherManifest';

const algorithm = z.enum(['EdDSA', 'RS256', 'ES256']);
const artifactSchema = z.object({
  sourceUrl: z.string().url().max(2048),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  benchmarkId: z.string().min(1).max(512),
  version: z.string().regex(/^V[1-9]\d{0,6}R[1-9]\d{0,6}$/),
  kind: z.enum(['stig-archive', 'scap-content', 'powerstig-package']),
}).strict();
const trustSchema = z.object({
  publishers: z.array(z.object({
    kid: z.string().min(1).max(256), publisher: z.string().min(1).max(256),
    alg: algorithm, publicKey: z.string().min(1).max(16384),
    origins: z.array(z.string().url()).min(1).max(20),
  }).strict()).max(100),
}).strict();
const manifestSchema = z.object({
  schemaVersion: z.literal(1), publisher: z.string().min(1).max(256),
  issuedAt: z.string().datetime({ offset: true }), expiresAt: z.string().datetime({ offset: true }),
  artifacts: z.array(artifactSchema).min(1).max(5000),
}).strict();
export type PublisherTrustStore = z.infer<typeof trustSchema>;
export type PublisherArtifact = Omit<z.infer<typeof artifactSchema>, 'benchmarkId' | 'version'> & {
  benchmarkId?: string; version?: string;
};
export interface VerifiedPublisherArtifact extends PublisherProvenance { envelope: string }

export class PublisherProvenanceError extends Error {
  readonly code = 'PUBLISHER_PROVENANCE_INVALID';
  readonly statusCode = 409;
}

function reject(message: string): never { throw new PublisherProvenanceError(message); }

function readJson(value: string, label: string): unknown {
  try { return JSON.parse(value); }
  catch (error) {
    if (error instanceof SyntaxError) return reject(`Malformed ${label} JSON`);
    throw error;
  }
}

function parseManifest(value: string) {
  const parsed = manifestSchema.safeParse(readJson(value, 'publisher manifest'));
  if (!parsed.success) return reject('Publisher manifest does not match the supported signed contract');
  return parsed.data;
}

function parseTrust(value: unknown): PublisherTrustStore {
  const parsed = trustSchema.safeParse(value);
  if (!parsed.success) return reject('Publisher trust configuration is invalid');
  return parsed.data;
}

function publicUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || (url.port && url.port !== '443')) reject('Publisher provenance requires a public HTTPS URL without credentials, query or fragment');
  return url;
}

function decode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return reject('Malformed publisher signature encoding');
  const decoded = Buffer.from(segment, 'base64url');
  if (decoded.toString('base64url') !== segment) return reject('Non-canonical publisher signature encoding');
  return decoded;
}

export function verifyPublisherArtifact(
  envelope: string, inputTrust: PublisherTrustStore, artifact: PublisherArtifact, now = new Date(),
): VerifiedPublisherArtifact {
  if (envelope.length > 2 * 1024 * 1024 || !Number.isFinite(now.getTime())) reject('Invalid publisher manifest input');
  const segments = envelope.split('.');
  if (segments.length !== 3 || segments[0].length > 8192) reject('A compact JWS publisher-signed manifest is required');
  const parsedHeader = z.object({ alg: algorithm, kid: z.string().min(1).max(256) }).strict()
    .safeParse(readJson(decode(segments[0]).toString('utf8'), 'publisher signature header'));
  if (!parsedHeader.success) reject('Unsupported publisher signature header');
  const header = parsedHeader.data;
  const trust = parseTrust(inputTrust);
  const keys = trust.publishers.filter((key) => key.kid === header.kid && key.alg === header.alg);
  if (keys.length !== 1) reject('Exactly one trusted publisher key must match the signature');
  const anchor = keys[0];
  if (/PRIVATE KEY/.test(anchor.publicKey)) reject('Only public verification material is permitted in publisher trust configuration');
  const key = createPublicKey(anchor.publicKey);
  const validKey = header.alg === 'EdDSA' ? key.asymmetricKeyType === 'ed25519'
    : header.alg === 'RS256' ? key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
      : key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  if (!validKey) reject('Publisher signature algorithm and trusted public key are incompatible');
  const valid = verify(header.alg === 'EdDSA' ? null : 'sha256',
    Buffer.from(`${segments[0]}.${segments[1]}`),
    header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, decode(segments[2]));
  if (!valid) reject('Publisher manifest signature verification failed');
  const manifest = parseManifest(decode(segments[1]).toString('utf8'));
  if (manifest.publisher !== anchor.publisher) reject('Signed publisher does not match the trusted authority');
  const issued = Date.parse(manifest.issuedAt), expires = Date.parse(manifest.expiresAt);
  if (issued > now.getTime()) reject('Publisher manifest was issued in the future');
  if (expires <= now.getTime() || expires <= issued) reject('Publisher manifest is expired or has an invalid validity interval');
  const origin = publicUrl(artifact.sourceUrl).origin;
  const allowedOrigins = anchor.origins.map((value) => {
    const url = publicUrl(value);
    if (url.pathname !== '/') reject('Publisher trust origins cannot contain a path');
    return url.origin;
  });
  if (!allowedOrigins.includes(origin)) reject('Artifact origin is outside the trusted publisher authority');
  const matches = manifest.artifacts.filter((item) =>
    publicUrl(item.sourceUrl).href === publicUrl(artifact.sourceUrl).href
    && item.sha256 === artifact.sha256 && item.kind === artifact.kind
    && (!artifact.benchmarkId || item.benchmarkId === artifact.benchmarkId)
    && (!artifact.version || item.version === artifact.version));
  if (!matches.length) reject('The signed manifest does not authorize this exact artifact, benchmark and release');
  if (matches.length !== 1) reject('Ambiguous signed artifact declaration');
  const subject = matches[0];
  return {
    state: 'verified', publisher: anchor.publisher, kid: anchor.kid, alg: header.alg,
    manifestSha256: createHash('sha256').update(envelope).digest('hex'),
    issuedAt: manifest.issuedAt, expiresAt: manifest.expiresAt, verifiedAt: now.toISOString(),
    sourceUrl: subject.sourceUrl, artifactSha256: subject.sha256,
    benchmarkId: subject.benchmarkId, version: subject.version, kind: subject.kind, envelope,
  };
}

function configuredTrust(): PublisherTrustStore {
  const raw = process.env.STIG_PUBLISHER_TRUST_JSON;
  if (!raw) return reject('No trusted publisher keys are configured; content activation is blocked');
  if (raw.length > 1024 * 1024) return reject('Publisher trust configuration exceeds its size limit');
  const trust = parseTrust(readJson(raw, 'publisher trust configuration'));
  if (!trust.publishers.length) return reject('No trusted publisher keys are configured; content activation is blocked');
  return trust;
}

export function publisherTrustStatus() {
  if (!process.env.STIG_PUBLISHER_TRUST_JSON) return {
    required: true, configured: false, state: 'blocked', publishers: [],
    reason: 'Verified publisher signatures are required. No publisher trust anchors are configured.',
  };
  const trust = configuredTrust();
  return {
    required: true, configured: true, state: 'configured',
    publishers: trust.publishers.map(({ kid, publisher, alg }) => ({ kid, publisher, alg })),
    manifestConfigured: !!process.env.STIG_PUBLISHER_MANIFEST_URL,
  };
}

export async function verifyConfiguredPublisherArtifact(
  artifact: PublisherArtifact, signedEnvelope?: string,
): Promise<VerifiedPublisherArtifact> {
  const trust = configuredTrust();
  const envelope = signedEnvelope ?? await fetchManifest(trust);
  return verifyPublisherArtifact(envelope, trust, artifact);
}

async function fetchManifest(trust: PublisherTrustStore): Promise<string> {
  const source = process.env.STIG_PUBLISHER_MANIFEST_URL;
  if (!source) return reject('A publisher-signed manifest is required; content activation is blocked');
  const url = publicUrl(source);
  const origins = trust.publishers.flatMap((key) => key.origins.map((origin) => publicUrl(origin).origin));
  if (!origins.includes(url.origin)) reject('Publisher manifest URL is outside configured publisher origins');
  const response = await axios.get<string>(url.href, {
    responseType: 'text', timeout: 30000, maxContentLength: 2 * 1024 * 1024,
    maxBodyLength: 2 * 1024 * 1024, maxRedirects: 0,
    headers: { 'User-Agent': 'azure-stig-dashboard/1.0' },
  });
  if (typeof response.data !== 'string') reject('Publisher manifest must be a compact JWS');
  return response.data.trim();
}

export async function fetchConfiguredPublisherManifest(): Promise<string> {
  return fetchManifest(configuredTrust());
}

export async function resolveConfiguredPublisherArtifact(
  sourceUrl: string, kind: PublisherProvenance['kind'],
): Promise<VerifiedPublisherArtifact> {
  const envelope = await fetchConfiguredPublisherManifest();
  const segments = envelope.split('.');
  if (segments.length !== 3 || envelope.length > 2 * 1024 * 1024) reject('A compact JWS publisher-signed manifest is required');
  const manifest = parseManifest(decode(segments[1]).toString('utf8'));
  const matches = manifest.artifacts.filter((artifact) => artifact.sourceUrl === sourceUrl && artifact.kind === kind);
  if (matches.length !== 1) reject('A unique signed artifact declaration is required before downloading content');
  return verifyConfiguredPublisherArtifact(matches[0], envelope);
}

export async function loadVerifiedPublisherArtifact(
  db: Pick<EntityManager, 'getRepository'>, provenance: PublisherProvenance | null | undefined,
  artifact: PublisherArtifact,
): Promise<VerifiedPublisherArtifact> {
  if (!provenance || provenance.state !== 'verified') return reject('Publisher verification is missing; stage or approve this content again');
  const stored = await db.getRepository(PublisherManifestEntity).findOne({
    where: { id: provenance.manifestSha256 }, select: { id: true, envelope: true },
  });
  if (!stored) return reject('The signed publisher manifest proof is missing');
  const verified = await verifyConfiguredPublisherArtifact(artifact, stored.envelope);
  if (verified.manifestSha256 !== provenance.manifestSha256) reject('The stored publisher manifest proof has changed');
  return verified;
}

export function provenanceSummary({ envelope: _envelope, ...metadata }: VerifiedPublisherArtifact): PublisherProvenance {
  return metadata;
}

export async function persistPublisherManifest(
  db: Pick<EntityManager, 'getRepository'>, proof: VerifiedPublisherArtifact,
): Promise<void> {
  await db.getRepository(PublisherManifestEntity).createQueryBuilder().insert().values({
    id: proof.manifestSha256, envelope: proof.envelope, publisher: proof.publisher,
    kid: proof.kid, alg: proof.alg, issuedAt: new Date(proof.issuedAt), expiresAt: new Date(proof.expiresAt),
  }).orIgnore().execute();
}
