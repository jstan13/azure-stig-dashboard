import { Entity, PrimaryGeneratedColumn, Column, Index } from 'typeorm';

export interface FindingSnapshot {
  id: string;
  machineId: string;
  controlId: string;
  status: string;
  sourceType: string;
  severity: string;
  reviewedAt: string | null;
  comments: string | null;
  findingDetails: string | null;
  manualAnswerScope: string | null;
  manualAnswerScopeId: string | null;
  evidence: Record<string, unknown> | null;
  mappingChain: Record<string, unknown> | null;
}

export interface HistoricalControl {
  id: string;
  vulnId: string;
  ruleId: string | null;
  stigId: string;
  title: string | null;
  stigVersionId: string | null;
  benchmarkId: string | null;
  version: string | null;
  sourceHash: string | null;
}

@Entity('finding_history')
@Index('idx_finding_history_lookup', ['machineId', 'findingId', 'id'])
@Index('idx_finding_history_rule', ['machineId', 'controlId', 'id'])
export class FindingHistoryEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' }) id!: string;
  @Column('uuid') findingId!: string;
  @Column('varchar') machineId!: string;
  @Column('varchar') controlId!: string;
  @Column('varchar') operation!: 'baseline' | 'insert' | 'update' | 'delete';
  @Column({ type: 'timestamptz', default: () => 'clock_timestamp()' }) recordedAt!: Date;
  @Column({ type: 'jsonb', nullable: true }) before!: FindingSnapshot | null;
  @Column({ type: 'jsonb', nullable: true }) after!: FindingSnapshot | null;
  @Column({ type: 'jsonb', nullable: true }) control!: HistoricalControl | null;
}
