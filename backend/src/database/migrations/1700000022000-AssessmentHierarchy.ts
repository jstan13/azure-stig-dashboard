import { MigrationInterface, QueryRunner, TableColumn, TableForeignKey, TableIndex } from 'typeorm';

export class AssessmentHierarchy1700000022000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    if (!await runner.hasColumn('asset_pools', 'parentId')) {
      await runner.addColumn('asset_pools', new TableColumn({
        name: 'parentId', type: 'uuid', isNullable: true,
      }));
    }
    const table = await runner.getTable('asset_pools');
    if (!table) throw new Error('Assessment hierarchy migration requires asset_pools');
    if (!table.indices.some((index) => index.name === 'idx_asset_pool_parent')) {
      await runner.createIndex('asset_pools', new TableIndex({
        name: 'idx_asset_pool_parent', columnNames: ['parentId'],
      }));
    }
    if (!table.foreignKeys.some((key) => key.name === 'fk_asset_pool_parent')) {
      await runner.createForeignKey('asset_pools', new TableForeignKey({
        name: 'fk_asset_pool_parent', columnNames: ['parentId'],
        referencedTableName: 'asset_pools', referencedColumnNames: ['id'], onDelete: 'RESTRICT',
      }));
    }
    if (!await runner.hasColumn('findings', 'inheritedAnswerBaseline')) {
      await runner.addColumn('findings', new TableColumn({
        name: 'inheritedAnswerBaseline', type: 'jsonb', isNullable: true,
      }));
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.dropColumn('findings', 'inheritedAnswerBaseline');
    await runner.dropForeignKey('asset_pools', 'fk_asset_pool_parent');
    await runner.dropIndex('asset_pools', 'idx_asset_pool_parent');
    await runner.dropColumn('asset_pools', 'parentId');
  }
}
