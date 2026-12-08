import { Entity, PrimaryGeneratedColumn, Column, Index, ManyToOne, JoinColumn } from 'typeorm';
import { ImportedChecklistEntity } from './ImportedChecklist';
import type { ChecklistStatus } from '../checklists/cklb';

@Entity('checklist_rules')
@Index('uq_checklist_rule_location', ['checklistId', 'benchmarkIndex', 'ruleIndex'], { unique: true })
@Index('idx_checklist_rule_benchmark', ['benchmarkKey'])
@Index('idx_checklist_rule_identity', ['ruleKey'])
export class ChecklistRuleEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid', update: false }) checklistId!: string;
  @ManyToOne(() => ImportedChecklistEntity, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'checklistId' }) checklist!: ImportedChecklistEntity;
  @Column({ type: 'integer', update: false }) benchmarkIndex!: number;
  @Column({ type: 'integer', update: false }) ruleIndex!: number;
  @Column({ update: false }) sourceUuid!: string;
  @Column({ update: false }) benchmarkKey!: string;
  @Column({ update: false }) benchmarkId!: string;
  @Column({ type: 'text', update: false }) benchmarkTitle!: string;
  @Column({ update: false }) version!: string;
  @Column({ type: 'text', update: false }) releaseInfo!: string;
  @Column({ update: false }) ruleKey!: string;
  @Column({ update: false }) ruleId!: string;
  @Column({ update: false }) vulnId!: string;
  @Column({ update: false }) ruleVersion!: string;
  @Column({ type: 'text', update: false }) title!: string;
  @Column({ type: 'text', update: false }) checkContent!: string;
  @Column({ type: 'text', update: false }) fixText!: string;
  @Column() status!: ChecklistStatus;
  @Column({ type: 'text', nullable: true }) comments!: string | null;
  @Column({ type: 'text', nullable: true }) findingDetails!: string | null;
  @Column({ type: 'uuid', nullable: true }) lastBatchId!: string | null;
  @Column({ type: 'varchar', nullable: true }) assessedBy!: string | null;
  @Column({ type: 'timestamptz', nullable: true }) assessedAt!: Date | null;
}
