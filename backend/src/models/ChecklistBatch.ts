import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';
import type { AssessmentState } from '../checklists/cklb';

export interface ChecklistBatchChange {
  ruleId: string;
  checklistId: string;
  before: AssessmentState;
  after: AssessmentState;
  beforeProvenance: { lastBatchId: string | null; assessedBy: string | null; assessedAt: string | null };
}

@Entity('checklist_batches')
@Index('uq_checklist_batch_request', ['requestId'], { unique: true })
export class ChecklistBatchEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) requestId!: string;
  @Column() previewHash!: string;
  @Column() inputHash!: string;
  @Column() actor!: string;
  @Column({ type: 'text' }) rationale!: string;
  @Column({ type: 'jsonb' }) changes!: ChecklistBatchChange[];
  @CreateDateColumn() createdAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) undoneAt!: Date | null;
  @Column({ type: 'varchar', nullable: true }) undoneBy!: string | null;
}
