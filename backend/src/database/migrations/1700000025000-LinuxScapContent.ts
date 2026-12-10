import { MigrationInterface, QueryRunner } from 'typeorm';

export class LinuxScapContent1700000025000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "scap_content" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "stigVersionId" uuid NOT NULL REFERENCES "stig_versions"("id") ON DELETE RESTRICT,
      "kind" varchar NOT NULL CHECK ("kind" IN ('official-disa', 'alternative')),
      "sourceUrl" varchar NOT NULL, "sha256" varchar NOT NULL,
      "configurationHash" varchar NOT NULL, "releaseSourceHash" varchar NOT NULL,
      "dataStreamId" varchar NOT NULL, "benchmarkId" varchar NOT NULL, "profileId" varchar NOT NULL,
      "xml" text NOT NULL, "mappings" jsonb NOT NULL,
      "status" varchar NOT NULL CHECK ("status" IN ('approved', 'revoked')),
      "approvedBy" varchar NOT NULL, "approvedAt" timestamp NOT NULL,
      "reviewNotes" text NOT NULL, "revocationReason" text, "revokedAt" timestamp,
      "createdAt" timestamp NOT NULL DEFAULT now()
    )`);
    await queryRunner.query('CREATE INDEX "idx_scap_content_release_status" ON "scap_content" ("stigVersionId", "status")');
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "scap_content"');
  }
}
