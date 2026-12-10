import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index, JoinColumn, ManyToOne } from 'typeorm';
import { MachineEntity } from './Machine';
import { StigVersionEntity } from './StigVersion';

/** Immutable receipt; raw external files are never promoted to trusted benchmark content. */
@Entity('external_assessment_imports')
@Index('idx_external_assessment_machine', ['machineId', 'stigVersionId'])
export class ExternalAssessmentImportEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('uuid') machineId!: string;
  @ManyToOne(() => MachineEntity, { nullable: false })
  @JoinColumn({ name: 'machineId' })
  machine!: MachineEntity;
  @Column('uuid') stigVersionId!: string;
  @ManyToOne(() => StigVersionEntity, { nullable: false })
  @JoinColumn({ name: 'stigVersionId' })
  stigVersion!: StigVersionEntity;
  @Column('varchar') format!: string;
  @Column('varchar') sourceHash!: string;
  @Column('text') sourceText!: string;
  @Column('varchar') importedBy!: string;
  @Column('text') rationale!: string;
  @Column('varchar') previewHash!: string;
  @Column('jsonb') outcomes!: Record<string, unknown>[];
  @Column('jsonb') provenance!: Record<string, unknown>;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}
