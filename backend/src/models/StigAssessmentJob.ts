import {
  Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn,
  Index, ManyToOne, JoinColumn,
} from 'typeorm';
import { MachineEntity } from './Machine';
import { StigVersionEntity } from './StigVersion';

export type StigAssessmentJobStatus = 'pending' | 'running' | 'completed' | 'blocked' | 'failed' | 'superseded';

@Entity('stig_assessment_jobs')
@Index('uq_stig_assessment_machine_version', ['machineId', 'stigVersionId'], { unique: true })
@Index('idx_stig_assessment_due', ['status', 'nextAttemptAt'])
export class StigAssessmentJobEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ type: 'uuid' }) machineId!: string;
  @Column({ type: 'uuid' }) stigVersionId!: string;
  @ManyToOne(() => MachineEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'machineId' }) machine!: MachineEntity;
  @ManyToOne(() => StigVersionEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'stigVersionId' }) version!: StigVersionEntity;
  @Column({ type: 'varchar', default: 'pending' }) status!: StigAssessmentJobStatus;
  @Column({ default: 0 }) attempts!: number;
  @Column({ type: 'timestamptz', default: () => 'now()' }) nextAttemptAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) startedAt!: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) completedAt!: Date | null;
  @Column({ type: 'text', nullable: true }) errorMessage!: string | null;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}
