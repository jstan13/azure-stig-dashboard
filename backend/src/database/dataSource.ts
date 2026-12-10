import { DataSource } from 'typeorm';
import { SubscriptionEntity } from '../models/Subscription';
import { ResourceGroupEntity } from '../models/ResourceGroup';
import { ResourceEntity } from '../models/Resource';
import { MachineEntity } from '../models/Machine';
import { ControlEntity } from '../models/Control';
import { ControlMappingEntity } from '../models/ControlMapping';
import { ScanEntity } from '../models/Scan';
import { FindingEntity } from '../models/Finding';
import { FindingHistoryEntity } from '../models/FindingHistory';
import { PublisherManifestEntity } from '../models/PublisherManifest';
import { ProductEntity } from '../models/Product';
import { ExternalAssessmentImportEntity } from '../models/ExternalAssessmentImport';
import { ExternalAssessmentInterchange1700000030000 } from './migrations/1700000030000-ExternalAssessmentInterchange';
import { FindingHistory1700000026000 } from './migrations/1700000026000-FindingHistory';
import { ChecklistEntity } from '../models/Checklist';
import { ImportedChecklistEntity } from '../models/ImportedChecklist';
import { ChecklistRuleEntity } from '../models/ChecklistRule';
import { ChecklistBatchEntity } from '../models/ChecklistBatch';
import { UserEntity } from '../models/User';
import { RoleEntity } from '../models/Role';
import { ExceptionEntity } from '../models/Exception';
import { AuditLogEntity } from '../models/AuditLog';
import { StigBenchmarkEntity } from '../models/StigBenchmark';
import { StigVersionEntity } from '../models/StigVersion';
import { PowerStigResultEntity } from '../models/PowerStigResult';
import { PoamEntity, PoamMilestoneEntity } from '../models/Poam';
import { ComplianceHistoryEntity } from '../models/ComplianceHistory';
import { NotificationConfigEntity } from '../models/NotificationConfig';
import { RemediationJobEntity } from '../models/RemediationJob';
import { VulnerabilityEntity } from '../models/Vulnerability';
import { CollectionEntity } from '../models/Collection';
import { CollectionAssetEntity } from '../models/CollectionAsset';
import { RoleBindingEntity } from '../models/RoleBinding';
import { GroupRoleMappingEntity } from '../models/GroupRoleMapping';
import { AssetPoolEntity } from '../models/AssetPool';
import { AssetPoolMemberEntity } from '../models/AssetPoolMember';
import { ManualAnswerEntity } from '../models/ManualAnswer';
import { UpdatePolicyEntity } from '../models/UpdatePolicy';
import { ScanPolicyEntity } from '../models/ScanPolicy';
import { PowerScheduleEntity } from '../models/PowerSchedule';
import { EmassConfigEntity } from '../models/EmassConfig';
import { StigReleaseCandidateEntity } from '../models/StigReleaseCandidate';
import { StigAssessmentJobEntity } from '../models/StigAssessmentJob';
import { ScapContentEntity } from '../models/ScapContent';
import {
  GpoReleaseEntity, GpoJobEntity, GpoAgentEntity,
} from '../models/GpoRelease';
import { GpoExceptionEntity } from '../models/GpoException';
import { GpoSettingsEntity } from '../models/GpoSettings';

const isMockMode = process.env.MOCK_MODE === 'true';

export const AppDataSource = new DataSource({
  type: 'postgres',
  // A blank DATABASE_URL is treated as unset so the discrete DB_* settings are
  // used instead (the deployment template supplies host/user/password
  // separately and never materialises a connection string containing secrets).
  url: process.env.DATABASE_URL || undefined,
  host: !isMockMode ? (process.env.DB_HOST || 'localhost') : undefined,
  port: !isMockMode ? parseInt(process.env.DB_PORT || '5432') : undefined,
  username: !isMockMode ? process.env.DB_USER : undefined,
  password: !isMockMode ? process.env.DB_PASSWORD : undefined,
  database: !isMockMode ? (process.env.DB_NAME || 'stigdashboard') : undefined,
  synchronize: process.env.NODE_ENV === 'development',
  logging: process.env.DB_LOGGING === 'true',
  entities: [
    SubscriptionEntity,
    ResourceGroupEntity,
    ResourceEntity,
    MachineEntity,
    ControlEntity,
    ControlMappingEntity,
    ScanEntity,
    FindingEntity,
    FindingHistoryEntity,
    PublisherManifestEntity,
    ProductEntity,
    ExternalAssessmentImportEntity,
    ChecklistEntity,
    ImportedChecklistEntity,
    ChecklistRuleEntity,
    ChecklistBatchEntity,
    UserEntity,
    RoleEntity,
    ExceptionEntity,
    AuditLogEntity,
    StigBenchmarkEntity,
    StigVersionEntity,
    PowerStigResultEntity,
    PoamEntity,
    PoamMilestoneEntity,
    ComplianceHistoryEntity,
    NotificationConfigEntity,
    RemediationJobEntity,
    VulnerabilityEntity,
    CollectionEntity,
    CollectionAssetEntity,
    RoleBindingEntity,
    GroupRoleMappingEntity,
    AssetPoolEntity,
    AssetPoolMemberEntity,
    ManualAnswerEntity,
    UpdatePolicyEntity,
    ScanPolicyEntity,
    PowerScheduleEntity,
    EmassConfigEntity,
    StigReleaseCandidateEntity,
    StigAssessmentJobEntity,
    ScapContentEntity,
    GpoReleaseEntity,
    GpoJobEntity,
    GpoAgentEntity,
    GpoExceptionEntity,
    GpoSettingsEntity,
  ],
  migrations: ['dist/database/migrations/*.js'],
  migrationsTableName: 'migrations',
  // Emit gen_random_uuid() rather than uuid_generate_v4() for generated uuid
  // primary keys. gen_random_uuid() is built into PostgreSQL 13+, whereas
  // uuid_generate_v4() needs the uuid-ossp extension, which Azure Database for
  // PostgreSQL refuses to install unless it has been allow-listed on the
  // server. The hand-written migrations already use gen_random_uuid().
  uuidExtension: 'pgcrypto',
  ssl: buildDbSsl(),
});

/**
 * TLS settings for the Postgres connection.
 *
 * When DB_SSL=true we ALWAYS verify the server certificate (defends against
 * man-in-the-middle). Azure Database for PostgreSQL Flexible Server presents a
 * certificate chained to the DigiCert Global Root, which Node trusts via its
 * built-in CA store, so no extra config is needed for Azure.
 *
 * If you terminate TLS with a private CA, set DB_SSL_CA to the PEM bundle.
 * The only way to skip verification is to explicitly set
 * DB_SSL_REJECT_UNAUTHORIZED=false — never do this in production.
 */
function buildDbSsl(): false | { rejectUnauthorized: boolean; ca?: string } {
  if (process.env.DB_SSL !== 'true') return false;
  const ca = process.env.DB_SSL_CA?.trim() || undefined;
  const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
  if (!rejectUnauthorized && process.env.NODE_ENV === 'production') {
    throw new Error('DB_SSL_REJECT_UNAUTHORIZED=false is forbidden when NODE_ENV=production');
  }
  return { rejectUnauthorized, ...(ca ? { ca } : {}) };
}

// In‑memory store used when MOCK_MODE=true (no real DB needed)
export const mockStore: {
  machines: any[];
  findings: any[];
  scans: any[];
  controls: any[];
  checklists: any[];
  auditLogs: any[];
  poams: any[];
  poamMilestones: any[];
  complianceHistory: any[];
  remediationJobs: any[];
  notificationConfigs: any[];
  vulnerabilities: any[];
} = {
  machines: [],
  findings: [],
  scans: [],
  controls: [],
  checklists: [],
  auditLogs: [],
  poams: [],
  poamMilestones: [],
  complianceHistory: [],
  remediationJobs: [],
  notificationConfigs: [],
  vulnerabilities: [],
};

/**
 * True when the database has no schema to migrate: the base `controls` table is
 * absent and no migration has ever been recorded as applied.
 *
 * Both conditions matter. `controls` is the oldest table the migration chain
 * assumes, so its absence means the chain cannot run. Requiring an empty
 * `migrations` table as well keeps every deployment that has ever migrated
 * successfully on the ordinary path, even if a table were dropped by hand.
 */
async function needsSchemaBootstrap(): Promise<boolean> {
  const [present]: Array<{ controls: boolean; migrations: boolean }> =
    await AppDataSource.query(
      `SELECT to_regclass('controls')   IS NOT NULL AS controls,
              to_regclass('migrations') IS NOT NULL AS migrations`,
    );
  if (present?.controls) return false;
  if (!present?.migrations) return true;
  const [{ count }]: Array<{ count: number }> =
    await AppDataSource.query('SELECT count(*)::int AS count FROM migrations');
  return Number(count) === 0;
}

/**
 * Create the schema on a brand-new database.
 *
 * The migration chain only ever layered changes on top of base tables
 * (controls, machines, findings, …) that `synchronize` created during early
 * development — no migration creates them. Replaying the chain against an
 * empty database therefore dies on the first `ALTER TABLE "controls"`.
 *
 * So for an empty database we build the schema from entity metadata, which is
 * the chain's end state, and then record every migration as applied. The
 * Finding-history triggers are installed explicitly because entity metadata
 * cannot describe them. Other data-carrying migrations are safe to skip:
 * SeedRoleBindings backfills legacy
 * `users.roles` rows that cannot exist yet, and the singleton policy rows are
 * created on demand by their services.
 */
async function bootstrapSchema(): Promise<void> {
  console.log('[db] no existing schema detected — creating it from entity metadata');
  await AppDataSource.synchronize();
  const runner = AppDataSource.createQueryRunner();
  try {
    await new FindingHistory1700000026000().up(runner);
    await ExternalAssessmentInterchange1700000030000.installReceiptGuards(runner);
  } finally { await runner.release(); }
  await AppDataSource.runMigrations({ transaction: 'each', fake: true });
  console.log(`[db] schema created; recorded ${AppDataSource.migrations.length} migration(s) as applied`);
}

export async function initializeDatabase(): Promise<void> {
  if (isMockMode) {
    await seedMockData();
    return;
  }
  await AppDataSource.initialize();
  // Apply any pending migrations on startup so deployments don't require a
  // manual `npm run migration:run` step. Safe to call repeatedly — TypeORM
  // tracks applied migrations in the `migrations` table.
  if (process.env.SKIP_AUTO_MIGRATIONS !== 'true') {
    if (await needsSchemaBootstrap()) {
      await bootstrapSchema();
      return;
    }
    const pending = await AppDataSource.runMigrations({ transaction: 'each' });
    if (pending.length) {
      // eslint-disable-next-line no-console
      console.log(`[db] applied ${pending.length} migration(s):`,
        pending.map((m) => m.name).join(', '));
    }
  }
}

async function seedMockData(): Promise<void> {
  const { seedMock } = await import('./mockSeed');
  seedMock(mockStore);
}
