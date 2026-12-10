import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index, ManyToOne, JoinColumn } from 'typeorm';
import { StigVersionEntity } from './StigVersion';
import type { PublisherProvenance } from './PublisherManifest';

export interface ScapRuleMapping {
  sourceRuleId: string;
  controlId: string;
  ruleId: string;
  stigId: string;
  vulnId: string;
}

@Entity('scap_content')
@Index(['stigVersionId', 'status'])
export class ScapContentEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('uuid') stigVersionId!: string;
  @ManyToOne(() => StigVersionEntity, { onDelete: 'RESTRICT', nullable: false })
  @JoinColumn({ name: 'stigVersionId' })
  stigVersion!: StigVersionEntity;
  @Column() kind!: 'official-disa' | 'alternative';
  @Column() sourceUrl!: string;
  @Column() sha256!: string;
  @Column({ type: 'jsonb', nullable: true }) publisherProvenance!: PublisherProvenance | null;
  @Column() configurationHash!: string;
  @Column() releaseSourceHash!: string;
  @Column() dataStreamId!: string;
  @Column() benchmarkId!: string;
  @Column() profileId!: string;
  @Column({ type: 'text', select: false }) xml!: string;
  @Column('jsonb') mappings!: ScapRuleMapping[];
  @Column() status!: 'approved' | 'revoked';
  @Column() approvedBy!: string;
  @Column('timestamp') approvedAt!: Date;
  @Column('text') reviewNotes!: string;
  @Column({ type: 'text', nullable: true }) revocationReason!: string | null;
  @Column({ type: 'timestamp', nullable: true }) revokedAt!: Date | null;
  @CreateDateColumn() createdAt!: Date;
}
