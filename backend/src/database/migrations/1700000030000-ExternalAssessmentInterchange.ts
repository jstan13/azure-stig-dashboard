import { MigrationInterface, QueryRunner } from 'typeorm';

export class ExternalAssessmentInterchange1700000030000 implements MigrationInterface {
  name = 'ExternalAssessmentInterchange1700000030000';

  static async installReceiptGuards(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE OR REPLACE FUNCTION protect_external_assessment_receipt()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'External assessment receipts are append-only'; END; $$`);
    await queryRunner.query(`CREATE TRIGGER external_assessment_no_mutation
    BEFORE UPDATE OR DELETE ON external_assessment_imports
    FOR EACH ROW EXECUTE FUNCTION protect_external_assessment_receipt()`);
    await queryRunner.query(`CREATE TRIGGER external_assessment_no_truncate
    BEFORE TRUNCATE ON external_assessment_imports
    FOR EACH STATEMENT EXECUTE FUNCTION protect_external_assessment_receipt()`);
  }
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE external_assessment_imports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "machineId" uuid NOT NULL REFERENCES machines(id),
      "stigVersionId" uuid NOT NULL REFERENCES stig_versions(id),
      format varchar NOT NULL, "sourceHash" varchar NOT NULL, "sourceText" text NOT NULL,
      "importedBy" varchar NOT NULL, rationale text NOT NULL, "previewHash" varchar NOT NULL,
      outcomes jsonb NOT NULL, provenance jsonb NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query('CREATE INDEX idx_external_assessment_machine ON external_assessment_imports ("machineId", "stigVersionId")');
    await ExternalAssessmentInterchange1700000030000.installReceiptGuards(queryRunner);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE external_assessment_imports');
    await queryRunner.query('DROP FUNCTION protect_external_assessment_receipt()');
  }
}
