import { MigrationInterface, QueryRunner } from 'typeorm';

export class PublisherProvenance1700000028000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE IF NOT EXISTS publisher_manifests (
        id varchar(64) PRIMARY KEY, envelope text NOT NULL, publisher varchar NOT NULL,
        kid varchar NOT NULL, alg varchar NOT NULL, "issuedAt" timestamptz NOT NULL,
        "expiresAt" timestamptz NOT NULL, "recordedAt" timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE stig_versions ADD COLUMN IF NOT EXISTS "publisherProvenance" jsonb;
      ALTER TABLE stig_release_candidates ADD COLUMN IF NOT EXISTS "publisherProvenance" jsonb;
      ALTER TABLE scap_content ADD COLUMN IF NOT EXISTS "publisherProvenance" jsonb;
    `);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE scap_content DROP COLUMN "publisherProvenance";
      ALTER TABLE stig_release_candidates DROP COLUMN "publisherProvenance";
      ALTER TABLE stig_versions DROP COLUMN "publisherProvenance";
      DROP TABLE publisher_manifests;
    `);
  }
}
