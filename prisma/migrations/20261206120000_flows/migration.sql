-- CreateEnum
CREATE TYPE "FlowStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "FlowTriggerType" AS ENUM ('KEYWORD', 'MANUAL');

-- CreateEnum
CREATE TYPE "FlowRunStatus" AS ENUM ('RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELED');

-- CreateTable
CREATE TABLE "flows" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "FlowStatus" NOT NULL DEFAULT 'DRAFT',
    "trigger_type" "FlowTriggerType" NOT NULL DEFAULT 'KEYWORD',
    "keywords" TEXT[],
    "account_id" UUID,
    "definition" JSONB NOT NULL DEFAULT '{"steps":[]}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "flows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "flow_runs" (
    "id" UUID NOT NULL,
    "flow_id" UUID NOT NULL,
    "flow_version" INTEGER NOT NULL,
    "program" JSONB NOT NULL,
    "conversation_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "status" "FlowRunStatus" NOT NULL DEFAULT 'RUNNING',
    "pc" INTEGER NOT NULL DEFAULT 0,
    "context" JSONB NOT NULL DEFAULT '{}',
    "wait_kind" TEXT,
    "wait_until" TIMESTAMP(3),
    "locked_until" TIMESTAMP(3),
    "error" TEXT,
    "started_by" TEXT NOT NULL DEFAULT 'keyword',
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "flow_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "flow_run_steps" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "pc" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "flow_run_steps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "flows_status_trigger_type_idx" ON "flows"("status", "trigger_type");

-- CreateIndex
CREATE INDEX "flow_runs_conversation_id_status_idx" ON "flow_runs"("conversation_id", "status");

-- CreateIndex
CREATE INDEX "flow_runs_status_wait_until_idx" ON "flow_runs"("status", "wait_until");

-- CreateIndex
CREATE INDEX "flow_runs_flow_id_started_at_idx" ON "flow_runs"("flow_id", "started_at");

-- CreateIndex
CREATE INDEX "flow_run_steps_run_id_created_at_idx" ON "flow_run_steps"("run_id", "created_at");

-- AddForeignKey
ALTER TABLE "flow_runs" ADD CONSTRAINT "flow_runs_flow_id_fkey" FOREIGN KEY ("flow_id") REFERENCES "flows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "flow_run_steps" ADD CONSTRAINT "flow_run_steps_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "flow_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

