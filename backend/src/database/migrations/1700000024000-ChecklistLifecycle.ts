import { MigrationInterface, QueryRunner } from 'typeorm';

export class ChecklistLifecycle1700000024000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE imported_checklists
        ADD COLUMN "machineId" uuid REFERENCES machines(id) ON DELETE SET NULL,
        ADD COLUMN "linkedBy" varchar,
        ADD COLUMN "linkedAt" timestamptz,
        ADD COLUMN "lastActivityAt" timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN "archivedAt" timestamptz,
        ADD COLUMN "legalHold" boolean NOT NULL DEFAULT false,
        ADD COLUMN "holdReason" text;
      UPDATE imported_checklists checklist SET "lastActivityAt" = GREATEST(
        checklist."importedAt" AT TIME ZONE 'UTC',
        (SELECT MAX(rule."assessedAt") FROM checklist_rules rule WHERE rule."checklistId" = checklist.id),
        (SELECT MAX(GREATEST(batch."createdAt" AT TIME ZONE 'UTC', batch."undoneAt"))
         FROM checklist_batches batch
         WHERE batch.changes @> jsonb_build_array(jsonb_build_object('checklistId', checklist.id::text)))
      );
      CREATE INDEX idx_checklist_machine ON imported_checklists ("machineId");
      CREATE INDEX idx_checklist_retention ON imported_checklists ("archivedAt", "lastActivityAt") WHERE NOT "legalHold";
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DROP INDEX idx_checklist_retention;
      DROP INDEX idx_checklist_machine;
      ALTER TABLE imported_checklists
        DROP COLUMN "holdReason", DROP COLUMN "legalHold", DROP COLUMN "archivedAt",
        DROP COLUMN "lastActivityAt", DROP COLUMN "linkedAt", DROP COLUMN "linkedBy", DROP COLUMN "machineId";
    `);
  }
}
