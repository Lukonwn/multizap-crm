-- CreateEnum
CREATE TYPE "PaymentMethodKind" AS ENUM ('PIX');

-- CreateEnum
CREATE TYPE "PaymentAccountStatus" AS ENUM ('ACTIVE', 'DISABLED', 'INVALID');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('CREATING', 'PENDING', 'COMPLETED', 'FAILED', 'REFUNDED', 'CHARGED_BACK', 'EXPIRED', 'CANCELED');

-- CreateEnum
CREATE TYPE "PaymentSelectionMode" AS ENUM ('AUTOMATIC', 'MANUAL');

-- CreateEnum
CREATE TYPE "PaymentWebhookValidation" AS ENUM ('VALID', 'INVALID_TOKEN', 'INVALID_PAYLOAD', 'UNKNOWN_TRANSACTION');

-- CreateEnum
CREATE TYPE "PaymentWebhookProcessing" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED', 'DUPLICATE', 'FAILED');

-- CreateEnum
CREATE TYPE "PaymentRefundStatus" AS ENUM ('PENDING', 'COMPLETED', 'CANCELED', 'FAILED');

-- CreateEnum
CREATE TYPE "PaymentWaitStatus" AS ENUM ('WAITING', 'RESUMED', 'TIMED_OUT', 'CANCELED');

-- AlterTable
ALTER TABLE "ai_deliverables" ADD COLUMN     "gateway_payment" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "ai_payments" ADD COLUMN     "payment_transaction_id" UUID;

-- CreateTable
CREATE TABLE "payment_gateways" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_gateways_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_gateway_accounts" (
    "id" UUID NOT NULL,
    "gateway_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "status" "PaymentAccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "credentials_enc" BYTEA NOT NULL,
    "key_version" INTEGER NOT NULL DEFAULT 1,
    "public_key_hint" TEXT NOT NULL,
    "secret_key_hint" TEXT NOT NULL,
    "enabledMethods" "PaymentMethodKind"[],
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "account_webhook_token_enc" BYTEA,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "last_validated_at" TIMESTAMP(3),
    "last_validation_ok" BOOLEAN,
    "last_error" TEXT,
    "last_activity_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_gateway_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_gateway_capabilities" (
    "id" UUID NOT NULL,
    "gateway_id" UUID NOT NULL,
    "method" "PaymentMethodKind" NOT NULL,
    "operations" TEXT[],

    CONSTRAINT "payment_gateway_capabilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_transactions" (
    "id" UUID NOT NULL,
    "gateway_id" UUID NOT NULL,
    "gateway_account_id" UUID NOT NULL,
    "source_type" TEXT NOT NULL DEFAULT 'manual',
    "source_id" TEXT,
    "flow_id" TEXT,
    "flow_execution_id" TEXT,
    "conversation_id" UUID,
    "external_transaction_id" TEXT,
    "external_identifier" TEXT NOT NULL,
    "idempotency_key" TEXT,
    "amount_cents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BRL',
    "method" "PaymentMethodKind" NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'CREATING',
    "product_name" TEXT,
    "description" TEXT,
    "customer_data" JSONB NOT NULL DEFAULT '{}',
    "payment_data" JSONB NOT NULL DEFAULT '{}',
    "selection" JSONB NOT NULL DEFAULT '{}',
    "webhook_token_enc" BYTEA,
    "fee_cents" INTEGER,
    "error" TEXT,
    "paid_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "last_checked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_transaction_events" (
    "id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_transaction_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_webhook_events" (
    "id" UUID NOT NULL,
    "gateway_account_id" UUID NOT NULL,
    "transaction_id" UUID,
    "event_type" TEXT NOT NULL,
    "external_id" TEXT,
    "dedupe_key" TEXT NOT NULL,
    "validation" "PaymentWebhookValidation" NOT NULL,
    "processing" "PaymentWebhookProcessing" NOT NULL DEFAULT 'RECEIVED',
    "error" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "payment_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_refunds" (
    "id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "external_refund_id" TEXT,
    "status" "PaymentRefundStatus" NOT NULL DEFAULT 'PENDING',
    "amount_cents" INTEGER,
    "reason" TEXT NOT NULL,
    "description" TEXT,
    "requested_by" TEXT,
    "error" TEXT,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_flow_settings" (
    "id" UUID NOT NULL,
    "scope_type" TEXT NOT NULL,
    "scope_id" TEXT NOT NULL,
    "mode" "PaymentSelectionMode" NOT NULL DEFAULT 'AUTOMATIC',
    "gateway_account_id" UUID,
    "method" "PaymentMethodKind" NOT NULL DEFAULT 'PIX',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_flow_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_waits" (
    "id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "resume_key" TEXT NOT NULL,
    "status" "PaymentWaitStatus" NOT NULL DEFAULT 'WAITING',
    "timeout_at" TIMESTAMP(3),
    "outcome" TEXT,
    "context" JSONB NOT NULL DEFAULT '{}',
    "resumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_waits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_releases" (
    "id" UUID NOT NULL,
    "transaction_id" UUID NOT NULL,
    "content_key" TEXT NOT NULL,
    "released_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_releases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_gateways_code_key" ON "payment_gateways"("code");

-- CreateIndex
CREATE INDEX "payment_gateway_accounts_gateway_id_status_idx" ON "payment_gateway_accounts"("gateway_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payment_gateway_accounts_gateway_id_name_key" ON "payment_gateway_accounts"("gateway_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "payment_gateway_capabilities_gateway_id_method_key" ON "payment_gateway_capabilities"("gateway_id", "method");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_idempotency_key_key" ON "payment_transactions"("idempotency_key");

-- CreateIndex
CREATE INDEX "payment_transactions_status_created_at_idx" ON "payment_transactions"("status", "created_at");

-- CreateIndex
CREATE INDEX "payment_transactions_created_at_idx" ON "payment_transactions"("created_at");

-- CreateIndex
CREATE INDEX "payment_transactions_source_type_source_id_idx" ON "payment_transactions"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "payment_transactions_conversation_id_idx" ON "payment_transactions"("conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_gateway_account_id_external_identifier_key" ON "payment_transactions"("gateway_account_id", "external_identifier");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_gateway_account_id_external_transactio_key" ON "payment_transactions"("gateway_account_id", "external_transaction_id");

-- CreateIndex
CREATE INDEX "payment_transaction_events_transaction_id_created_at_idx" ON "payment_transaction_events"("transaction_id", "created_at");

-- CreateIndex
CREATE INDEX "payment_webhook_events_received_at_idx" ON "payment_webhook_events"("received_at");

-- CreateIndex
CREATE INDEX "payment_webhook_events_transaction_id_idx" ON "payment_webhook_events"("transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_webhook_events_gateway_account_id_dedupe_key_key" ON "payment_webhook_events"("gateway_account_id", "dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "payment_refunds_transaction_id_key" ON "payment_refunds"("transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_flow_settings_scope_type_scope_id_key" ON "payment_flow_settings"("scope_type", "scope_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_waits_resume_key_key" ON "payment_waits"("resume_key");

-- CreateIndex
CREATE INDEX "payment_waits_status_timeout_at_idx" ON "payment_waits"("status", "timeout_at");

-- CreateIndex
CREATE INDEX "payment_waits_transaction_id_idx" ON "payment_waits"("transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_releases_transaction_id_content_key_key" ON "payment_releases"("transaction_id", "content_key");

-- CreateIndex
CREATE UNIQUE INDEX "ai_payments_payment_transaction_id_key" ON "ai_payments"("payment_transaction_id");

-- AddForeignKey
ALTER TABLE "payment_gateway_accounts" ADD CONSTRAINT "payment_gateway_accounts_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "payment_gateways"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_gateway_capabilities" ADD CONSTRAINT "payment_gateway_capabilities_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "payment_gateways"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "payment_gateways"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_gateway_account_id_fkey" FOREIGN KEY ("gateway_account_id") REFERENCES "payment_gateway_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transaction_events" ADD CONSTRAINT "payment_transaction_events_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "payment_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_gateway_account_id_fkey" FOREIGN KEY ("gateway_account_id") REFERENCES "payment_gateway_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "payment_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "payment_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_waits" ADD CONSTRAINT "payment_waits_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "payment_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_releases" ADD CONSTRAINT "payment_releases_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "payment_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

