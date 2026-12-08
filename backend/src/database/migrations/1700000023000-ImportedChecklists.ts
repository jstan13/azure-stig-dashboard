import { MigrationInterface, QueryRunner, Table, TableForeignKey, TableIndex } from 'typeorm';

export class ImportedChecklists1700000023000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.createTable(new Table({
      name: 'imported_checklists',
      columns: [
        { name: 'id', type: 'uuid', isPrimary: true, default: 'gen_random_uuid()' },
        { name: 'collectionId', type: 'uuid', isNullable: true },
        ...['scopeKey', 'sourceFilename', 'sourceHash', 'sourceId', 'hostName', 'fqdn', 'technologyArea', 'title', 'formatVersion', 'importedBy']
          .map((name) => ({ name, type: 'varchar' })),
        { name: 'originalText', type: 'text' },
        { name: 'benchmarks', type: 'jsonb' },
        { name: 'ruleCount', type: 'integer' },
        { name: 'revision', type: 'integer', default: '0' },
        { name: 'importedAt', type: 'timestamp', default: 'now()' },
      ],
      indices: [new TableIndex({ name: 'uq_imported_checklist_source_scope', columnNames: ['sourceHash', 'scopeKey'], isUnique: true })],
      foreignKeys: [new TableForeignKey({ columnNames: ['collectionId'], referencedTableName: 'collections', referencedColumnNames: ['id'], onDelete: 'RESTRICT' })],
    }), true);
    await runner.createTable(new Table({
      name: 'checklist_rules',
      columns: [
        { name: 'id', type: 'uuid', isPrimary: true, default: 'gen_random_uuid()' },
        { name: 'checklistId', type: 'uuid' },
        { name: 'benchmarkIndex', type: 'integer' },
        { name: 'ruleIndex', type: 'integer' },
        ...['sourceUuid', 'benchmarkKey', 'benchmarkId', 'version', 'ruleKey', 'ruleId', 'vulnId', 'ruleVersion', 'status']
          .map((name) => ({ name, type: 'varchar' })),
        ...['benchmarkTitle', 'releaseInfo', 'title', 'checkContent', 'fixText'].map((name) => ({ name, type: 'text' })),
        { name: 'comments', type: 'text', isNullable: true },
        { name: 'findingDetails', type: 'text', isNullable: true },
        { name: 'lastBatchId', type: 'uuid', isNullable: true },
        { name: 'assessedBy', type: 'varchar', isNullable: true },
        { name: 'assessedAt', type: 'timestamptz', isNullable: true },
      ],
      indices: [
        new TableIndex({ name: 'uq_checklist_rule_location', columnNames: ['checklistId', 'benchmarkIndex', 'ruleIndex'], isUnique: true }),
        new TableIndex({ name: 'idx_checklist_rule_benchmark', columnNames: ['benchmarkKey'] }),
        new TableIndex({ name: 'idx_checklist_rule_identity', columnNames: ['ruleKey'] }),
      ],
      foreignKeys: [new TableForeignKey({ columnNames: ['checklistId'], referencedTableName: 'imported_checklists', referencedColumnNames: ['id'], onDelete: 'RESTRICT' })],
    }), true);
    await runner.createTable(new Table({
      name: 'checklist_batches',
      columns: [
        { name: 'id', type: 'uuid', isPrimary: true, default: 'gen_random_uuid()' },
        { name: 'requestId', type: 'uuid' },
        { name: 'previewHash', type: 'varchar' },
        { name: 'inputHash', type: 'varchar' },
        { name: 'actor', type: 'varchar' },
        { name: 'rationale', type: 'text' },
        { name: 'changes', type: 'jsonb' },
        { name: 'createdAt', type: 'timestamp', default: 'now()' },
        { name: 'undoneAt', type: 'timestamptz', isNullable: true },
        { name: 'undoneBy', type: 'varchar', isNullable: true },
      ],
      indices: [new TableIndex({ name: 'uq_checklist_batch_request', columnNames: ['requestId'], isUnique: true })],
    }), true);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.dropTable('checklist_batches');
    await runner.dropTable('checklist_rules');
    await runner.dropTable('imported_checklists');
  }
}
