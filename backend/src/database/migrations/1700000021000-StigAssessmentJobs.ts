import { MigrationInterface, QueryRunner } from 'typeorm';

export class StigAssessmentJobs1700000021000 implements MigrationInterface {
  name = 'StigAssessmentJobs1700000021000';

  public async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE "stig_release_candidates" ADD COLUMN "validatedBenchmarkId" varchar`);
    await runner.query(`
      CREATE TABLE "stig_assessment_jobs" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "machineId" uuid NOT NULL,
        "stigVersionId" uuid NOT NULL,
        "status" varchar NOT NULL DEFAULT 'pending',
        "attempts" integer NOT NULL DEFAULT 0,
        "nextAttemptAt" timestamptz NOT NULL DEFAULT now(),
        "startedAt" timestamptz,
        "completedAt" timestamptz,
        "errorMessage" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_stig_assessment_jobs" PRIMARY KEY ("id"),
        CONSTRAINT "uq_stig_assessment_machine_version" UNIQUE ("machineId", "stigVersionId"),
        CONSTRAINT "FK_stig_assessment_machine" FOREIGN KEY ("machineId") REFERENCES "machines"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_stig_assessment_version" FOREIGN KEY ("stigVersionId") REFERENCES "stig_versions"("id") ON DELETE CASCADE
      )
    `);
    await runner.query(`CREATE INDEX "idx_stig_assessment_due" ON "stig_assessment_jobs" ("status", "nextAttemptAt")`);
  }

  public async down(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE "stig_release_candidates" DROP COLUMN "validatedBenchmarkId"`);
    await runner.query(`DROP TABLE "stig_assessment_jobs"`);
  }
}
