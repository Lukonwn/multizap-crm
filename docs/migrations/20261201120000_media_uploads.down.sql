-- Reversão de 20261201120000_media_uploads (envio de imagens e mensagens de voz).
-- Remove só o que a migração criou. Mensagens e campanhas existentes continuam intactas;
-- os arquivos já gravados no bucket não são apagados.
-- Depois de executar, apague a linha correspondente em "_prisma_migrations".
BEGIN;
ALTER TABLE "campaigns" DROP CONSTRAINT IF EXISTS "campaigns_voice_id_fkey";
ALTER TABLE "campaigns" DROP COLUMN IF EXISTS "voice_id";
DROP TABLE IF EXISTS "media_uploads";
ALTER TABLE "messages"
  DROP COLUMN IF EXISTS "media_mime",
  DROP COLUMN IF EXISTS "media_name",
  DROP COLUMN IF EXISTS "media_seconds",
  DROP COLUMN IF EXISTS "media_size";
DROP TYPE IF EXISTS "MediaKind";
COMMIT;
