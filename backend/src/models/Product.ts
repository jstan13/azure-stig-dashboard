import { Entity, PrimaryGeneratedColumn, Column, Index, Check, ManyToOne, JoinColumn, CreateDateColumn, UpdateDateColumn } from 'typeorm';
import { MachineEntity } from './Machine';

export interface ProductBinding {
  benchmarkId: string;
  stigVersionId: string;
  inventorySignature: string;
  reviewedBy: string;
  reviewedAt: string;
  notes: string;
  scope: 'host' | 'instance';
  scapConfigurationHash: string | null;
  powerStigModuleVersion?: string | null;
}

@Entity('products')
@Index(['source', 'resourceId', 'instanceKey'], { unique: true })
@Index('idx_products_machine', ['machineId'])
@Index('idx_products_subscription', ['subscriptionId'])
@Check('products_state_check', `"state" IN ('observed', 'not-observed', 'removal-reported', 'error', 'incomplete')`)
export class ProductEntity {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ nullable: true, type: 'uuid' }) machineId!: string | null;
  @ManyToOne(() => MachineEntity, { onDelete: 'RESTRICT', nullable: true })
  @JoinColumn({ name: 'machineId', foreignKeyConstraintName: 'products_machineId_fkey' })
  machine!: MachineEntity | null;
  @Column() resourceId!: string;
  @Column() subscriptionId!: string;
  @Column() resourceGroupName!: string;
  @Column() source!: string;
  @Column() kind!: string;
  @Column() instanceKey!: string;
  @Column() name!: string;
  @Column({ nullable: true, type: 'varchar' }) version!: string | null;
  @Column({ nullable: true, type: 'varchar' }) publisher!: string | null;
  @Column() state!: 'observed' | 'not-observed' | 'removal-reported' | 'error' | 'incomplete';
  @Column({ nullable: true, type: 'timestamptz' }) observedAt!: Date | null;
  @Column({ type: 'timestamptz' }) queriedAt!: Date;
  @Column({ nullable: true, type: 'varchar' }) message!: string | null;
  @Column({ type: 'jsonb', default: {} }) raw!: Record<string, unknown>;
  @Column({ type: 'jsonb', nullable: true }) binding!: ProductBinding | null;
  @CreateDateColumn() createdAt!: Date;
  @UpdateDateColumn() updatedAt!: Date;
}
