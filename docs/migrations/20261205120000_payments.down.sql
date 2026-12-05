-- Reversão de 20261205120000_payments (módulo de pagamentos multi-gateway).
-- Remove só o que a migração criou. Entregáveis, pagamentos simples (ai_payments) e mensagens existentes
-- continuam intactos. ATENÇÃO: apaga as contas de gateway cadastradas (credenciais cifradas), as transações
-- e o histórico de webhooks; faça um backup antes se já houver cobranças reais.
-- Depois de executar, apague a linha correspondente em "_prisma_migrations".
BEGIN;
ALTER TABLE "ai_payments" DROP COLUMN IF EXISTS "payment_transaction_id";
ALTER TABLE "ai_deliverables" DROP COLUMN IF EXISTS "gateway_payment";
DROP TABLE IF EXISTS "payment_releases";
DROP TABLE IF EXISTS "payment_waits";
DROP TABLE IF EXISTS "payment_flow_settings";
DROP TABLE IF EXISTS "payment_refunds";
DROP TABLE IF EXISTS "payment_webhook_events";
DROP TABLE IF EXISTS "payment_transaction_events";
DROP TABLE IF EXISTS "payment_transactions";
DROP TABLE IF EXISTS "payment_gateway_capabilities";
DROP TABLE IF EXISTS "payment_gateway_accounts";
DROP TABLE IF EXISTS "payment_gateways";
DROP TYPE IF EXISTS "PaymentWaitStatus";
DROP TYPE IF EXISTS "PaymentRefundStatus";
DROP TYPE IF EXISTS "PaymentWebhookProcessing";
DROP TYPE IF EXISTS "PaymentWebhookValidation";
DROP TYPE IF EXISTS "PaymentSelectionMode";
DROP TYPE IF EXISTS "PaymentStatus";
DROP TYPE IF EXISTS "PaymentAccountStatus";
DROP TYPE IF EXISTS "PaymentMethodKind";
COMMIT;
