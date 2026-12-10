import { MigrationInterface, QueryRunner } from 'typeorm';

export class ProductInventory1700000027000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "products" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "machineId" uuid REFERENCES "machines"("id") ON DELETE RESTRICT,
      "resourceId" varchar NOT NULL, "subscriptionId" varchar NOT NULL,
      "resourceGroupName" varchar NOT NULL, "source" varchar NOT NULL,
      "kind" varchar NOT NULL, "instanceKey" varchar NOT NULL, "name" varchar NOT NULL,
      "version" varchar, "publisher" varchar, "state" varchar NOT NULL
        CHECK ("state" IN ('observed', 'not-observed', 'removal-reported', 'error', 'incomplete')),
      "observedAt" timestamptz, "queriedAt" timestamptz NOT NULL,
      "message" varchar, "raw" jsonb NOT NULL DEFAULT '{}', "binding" jsonb,
      "createdAt" timestamp NOT NULL DEFAULT now(), "updatedAt" timestamp NOT NULL DEFAULT now(),
      UNIQUE ("source", "resourceId", "instanceKey")
    )`);
    await runner.query('CREATE INDEX "idx_products_machine" ON "products" ("machineId")');
    await runner.query('CREATE INDEX "idx_products_subscription" ON "products" ("subscriptionId")');
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "products"');
  }
}
