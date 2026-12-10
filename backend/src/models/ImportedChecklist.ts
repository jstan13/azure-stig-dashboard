import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index, ManyToOne, JoinColumn } from 'typeorm';
import { CollectionEntity } from './Collection';
import { MachineEntity } from './Machine';
import type { ParsedChecklist } from '../checklists/cklb';

@Entity('imported_checklists')
@Index('uq_imported_checklist_source_scope', ['sourceHash', 'scopeKey'], { unique: true })
@Index('idx_checklist_machine', ['machineId'])
@Index('idx_checklist_retention', ['archivedAt', 'lastActivityAt'], { where: 'NOT "legalHold"' })
export class ImportedChecklistEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid', nullable: true, update: false }) collectionId!: string | null;
  @ManyToOne(() => CollectionEntity, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'collectionId' }) collection!: CollectionEntity | null;
  @Column({ update: false }) scopeKey!: string;
  @Column({ update: false }) sourceFilename!: string;
  @Column({ update: false }) sourceHash!: string;
  @Column({ type: 'text', select: false, update: false }) originalText!: string;
  @Column({ update: false }) sourceId!: string;
  @Column({ update: false }) hostName!: string;
  @Column({ update: false }) fqdn!: string;
  @Column({ update: false }) technologyArea!: string;
  @Column({ update: false }) title!: string;
  @Column({ update: false }) formatVersion!: string;
  @Column({ type: 'jsonb', update: false }) benchmarks!: ParsedChecklist['benchmarks'];
  @Column({ type: 'integer', update: false }) ruleCount!: number;
  @Column({ type: 'integer', default: 0 }) revision!: number;
  @Column({ update: false }) importedBy!: string;
  @CreateDateColumn() importedAt!: Date;
  @Column({ type: 'uuid', nullable: true }) machineId!: string | null;
  @ManyToOne(() => MachineEntity, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'machineId' }) machine!: MachineEntity | null;
  @Column({ type: 'varchar', nullable: true }) linkedBy!: string | null;
  @Column({ type: 'timestamptz', nullable: true }) linkedAt!: Date | null;
  @Column({ type: 'timestamptz', default: () => 'now()' }) lastActivityAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) archivedAt!: Date | null;
  @Column({ default: false }) legalHold!: boolean;
  @Column({ type: 'text', nullable: true }) holdReason!: string | null;
}
