import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index, ManyToOne, JoinColumn } from 'typeorm';
import { CollectionEntity } from './Collection';
import type { ParsedChecklist } from '../checklists/cklb';

@Entity('imported_checklists')
@Index('uq_imported_checklist_source_scope', ['sourceHash', 'scopeKey'], { unique: true })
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
}
