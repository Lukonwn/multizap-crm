-- Reversão de 20261202120000_voice_lab (Laboratório de Vozes).
-- Remove só o que a migração criou. Mensagens, campanhas e mídias já enviadas não são tocadas;
-- arquivos no bucket (voices/…) não são apagados por este script.
-- Depois de executar, apague a linha correspondente em "_prisma_migrations".
BEGIN;
ALTER TABLE "ai_agents" DROP CONSTRAINT IF EXISTS "ai_agents_voice_profile_id_fkey";
ALTER TABLE "ai_agents"
  DROP COLUMN IF EXISTS "show_recording",
  DROP COLUMN IF EXISTS "voice_profile_id",
  DROP COLUMN IF EXISTS "voice_reply_mode";
DROP TABLE IF EXISTS "voice_generation_events";
DROP TABLE IF EXISTS "voice_generations";
DROP TABLE IF EXISTS "voice_references";
DROP TABLE IF EXISTS "voice_profiles";
DROP TABLE IF EXISTS "voice_model_settings";
DROP TYPE IF EXISTS "VoiceGenerationStatus";
DROP TYPE IF EXISTS "VoiceGenerationMode";
DROP TYPE IF EXISTS "VoiceProfileKind";
DROP TYPE IF EXISTS "AiVoiceReplyMode";
COMMIT;
