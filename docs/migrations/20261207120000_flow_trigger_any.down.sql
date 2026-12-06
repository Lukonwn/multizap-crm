-- Rollback: PostgreSQL não remove valor de enum; recria o tipo (fluxos "ANY" viram "MANUAL").
UPDATE "flows" SET "trigger_type" = 'KEYWORD' WHERE "trigger_type" = 'ANY';
ALTER TABLE "flows" ALTER COLUMN "trigger_type" DROP DEFAULT;
ALTER TYPE "FlowTriggerType" RENAME TO "FlowTriggerType_old";
CREATE TYPE "FlowTriggerType" AS ENUM ('KEYWORD', 'MANUAL');
ALTER TABLE "flows" ALTER COLUMN "trigger_type" TYPE "FlowTriggerType" USING "trigger_type"::text::"FlowTriggerType";
ALTER TABLE "flows" ALTER COLUMN "trigger_type" SET DEFAULT 'KEYWORD';
DROP TYPE "FlowTriggerType_old";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261207120000_flow_trigger_any';
