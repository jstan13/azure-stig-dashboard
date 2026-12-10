import { Entity, PrimaryColumn, Column, CreateDateColumn } from 'typeorm';

export interface PublisherProvenance {
  state: 'verified';
  publisher: string;
  kid: string;
  alg: 'EdDSA' | 'RS256' | 'ES256';
  manifestSha256: string;
  issuedAt: string;
  expiresAt: string;
  verifiedAt: string;
  sourceUrl: string;
  artifactSha256: string;
  benchmarkId: string;
  version: string;
  kind: 'stig-archive' | 'scap-content' | 'powerstig-package';
}

@Entity('publisher_manifests')
export class PublisherManifestEntity {
  @PrimaryColumn({ length: 64 }) id!: string;
  @Column({ type: 'text', select: false }) envelope!: string;
  @Column() publisher!: string;
  @Column() kid!: string;
  @Column() alg!: string;
  @Column('timestamptz') issuedAt!: Date;
  @Column('timestamptz') expiresAt!: Date;
  @CreateDateColumn({ type: 'timestamptz' }) recordedAt!: Date;
}
