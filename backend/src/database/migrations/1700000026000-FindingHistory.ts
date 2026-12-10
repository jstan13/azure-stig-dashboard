import { MigrationInterface, QueryRunner } from 'typeorm';

const snapshot = (row: 'NEW' | 'OLD' | 'f') =>
  `(to_jsonb(${row}) - ARRAY['createdAt', 'updatedAt'])`;
const controlIdentity = `jsonb_build_object(
  'id', c.id, 'vulnId', c."vulnId", 'ruleId', c."ruleId", 'stigId', c."stigId",
  'title', c.title, 'stigVersionId', c."stigVersionId", 'benchmarkId', b."benchmarkId",
  'version', v.version, 'sourceHash', v."sourceHash")`;
const controlJoins = `LEFT JOIN stig_versions v ON v.id = c."stigVersionId"
  LEFT JOIN stig_benchmarks b ON b.id = v."benchmarkId"`;

export class FindingHistory1700000026000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE IF NOT EXISTS finding_history (
        id bigserial PRIMARY KEY,
        "findingId" uuid NOT NULL,
        "machineId" varchar NOT NULL,
        "controlId" varchar NOT NULL,
        operation varchar NOT NULL,
        "recordedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
        "before" jsonb,
        "after" jsonb,
        control jsonb
      );
      CREATE INDEX IF NOT EXISTS idx_finding_history_lookup
        ON finding_history ("machineId", "findingId", id);
      CREATE INDEX IF NOT EXISTS idx_finding_history_rule
        ON finding_history ("machineId", "controlId", id);
      LOCK TABLE findings IN SHARE ROW EXCLUSIVE MODE;
      INSERT INTO finding_history ("findingId", "machineId", "controlId", operation, "after", control)
        SELECT f.id, f."machineId", f."controlId", 'baseline', ${snapshot('f')}, ${controlIdentity}
        FROM findings f LEFT JOIN controls c ON c.id = f."controlId" ${controlJoins}
        WHERE NOT EXISTS (SELECT 1 FROM finding_history h
          WHERE h."machineId" = f."machineId"::text AND h."findingId" = f.id);
      CREATE OR REPLACE FUNCTION capture_finding_history() RETURNS trigger
        LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
        DECLARE
          previous_state jsonb;
          next_state jsonb;
          result_id uuid;
          machine_id varchar;
          control_id varchar;
          control_snapshot jsonb;
        BEGIN
          IF TG_OP = 'UPDATE' AND
            (to_jsonb(OLD) - ARRAY['createdAt', 'updatedAt']) IS NOT DISTINCT FROM
            (to_jsonb(NEW) - ARRAY['createdAt', 'updatedAt']) THEN
            RETURN NEW;
          END IF;
          IF TG_OP <> 'INSERT' THEN previous_state := ${snapshot('OLD')}; END IF;
          IF TG_OP = 'DELETE' THEN
            result_id := OLD.id; machine_id := OLD."machineId"; control_id := OLD."controlId";
          ELSE
            next_state := ${snapshot('NEW')};
            result_id := NEW.id; machine_id := NEW."machineId"; control_id := NEW."controlId";
          END IF;
          SELECT ${controlIdentity} INTO control_snapshot
            FROM controls c ${controlJoins} WHERE c.id = control_id;
          INSERT INTO finding_history ("findingId", "machineId", "controlId", operation, "before", "after", control)
            VALUES (result_id, machine_id, control_id, lower(TG_OP), previous_state, next_state, control_snapshot);
          IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
          RETURN NEW;
        END; $$;
      DROP TRIGGER IF EXISTS capture_finding_history ON findings;
      CREATE TRIGGER capture_finding_history AFTER INSERT OR UPDATE OR DELETE ON findings
        FOR EACH ROW EXECUTE FUNCTION capture_finding_history();
      CREATE OR REPLACE FUNCTION protect_finding_history() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_TABLE_NAME = 'findings' THEN
            RAISE EXCEPTION 'Truncating findings bypasses evidence history; use DELETE instead';
          END IF;
          RAISE EXCEPTION 'Finding history is append-only';
        END; $$;
      DROP TRIGGER IF EXISTS protect_findings_truncate ON findings;
      CREATE TRIGGER protect_findings_truncate BEFORE TRUNCATE ON findings
        FOR EACH STATEMENT EXECUTE FUNCTION protect_finding_history();
      DROP TRIGGER IF EXISTS protect_finding_history ON finding_history;
      CREATE TRIGGER protect_finding_history BEFORE UPDATE OR DELETE ON finding_history
        FOR EACH ROW EXECUTE FUNCTION protect_finding_history();
      DROP TRIGGER IF EXISTS protect_finding_history_truncate ON finding_history;
      CREATE TRIGGER protect_finding_history_truncate BEFORE TRUNCATE ON finding_history
        FOR EACH STATEMENT EXECUTE FUNCTION protect_finding_history();
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DROP TRIGGER capture_finding_history ON findings;
      DROP TRIGGER protect_findings_truncate ON findings;
      DROP FUNCTION capture_finding_history();
      DROP TABLE finding_history;
      DROP FUNCTION protect_finding_history();
    `);
  }
}
