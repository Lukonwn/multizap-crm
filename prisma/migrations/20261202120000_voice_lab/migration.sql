-- CreateEnum
CREATE TYPE "AiVoiceReplyMode" AS ENUM ('NEVER', 'ALWAYS', 'ON_CONTACT_AUDIO');

-- CreateEnum
CREATE TYPE "VoiceProfileKind" AS ENUM ('PRESET', 'CLONE');

-- CreateEnum
CREATE TYPE "VoiceGenerationMode" AS ENUM ('TEXT_TO_SPEECH', 'VOICE_CONVERSION');

-- CreateEnum
CREATE TYPE "VoiceGenerationStatus" AS ENUM ('QUEUED', 'PROCESSING', 'DONE', 'FAILED');

-- AlterTable
ALTER TABLE "ai_agents" ADD COLUMN     "show_recording" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "voice_profile_id" UUID,
ADD COLUMN     "voice_reply_mode" "AiVoiceReplyMode" NOT NULL DEFAULT 'NEVER';

-- CreateTable
CREATE TABLE "voice_profiles" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "kind" "VoiceProfileKind" NOT NULL,
    "model_id" TEXT NOT NULL,
    "preset_voice" TEXT,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "voice_owner" TEXT,
    "authorization_text" TEXT,
    "authorized_at" TIMESTAMP(3),
    "authorized_by_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "voice_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_references" (
    "id" UUID NOT NULL,
    "profile_id" UUID NOT NULL,
    "storage_key" TEXT NOT NULL,
    "original_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "seconds" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "transcript" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voice_references_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_generations" (
    "id" UUID NOT NULL,
    "profile_id" UUID,
    "mode" "VoiceGenerationMode" NOT NULL DEFAULT 'TEXT_TO_SPEECH',
    "status" "VoiceGenerationStatus" NOT NULL DEFAULT 'QUEUED',
    "name" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "text" TEXT,
    "instructions" TEXT,
    "options" JSONB NOT NULL DEFAULT '{}',
    "source" TEXT NOT NULL DEFAULT 'lab',
    "agent_id" UUID,
    "dedupe_key" TEXT,
    "storage_key" TEXT,
    "mime_type" TEXT,
    "format" TEXT,
    "seconds" INTEGER,
    "size" INTEGER,
    "media_upload_id" UUID,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "provider_generation_id" TEXT,
    "cost_usd" DECIMAL(14,8),
    "cost_confirmed" BOOLEAN NOT NULL DEFAULT false,
    "input_chars" INTEGER NOT NULL DEFAULT 0,
    "latency_ms" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "voice_generations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_generation_events" (
    "id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voice_generation_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "voice_model_settings" (
    "id" UUID NOT NULL,
    "model_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "max_reference_seconds" INTEGER,
    "default_voice" TEXT,
    "default_instructions" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "voice_model_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "voice_profiles_created_at_idx" ON "voice_profiles"("created_at");

-- CreateIndex
CREATE INDEX "voice_references_profile_id_position_idx" ON "voice_references"("profile_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "voice_references_profile_id_sha256_key" ON "voice_references"("profile_id", "sha256");

-- CreateIndex
CREATE UNIQUE INDEX "voice_generations_dedupe_key_key" ON "voice_generations"("dedupe_key");

-- CreateIndex
CREATE INDEX "voice_generations_created_at_idx" ON "voice_generations"("created_at");

-- CreateIndex
CREATE INDEX "voice_generations_profile_id_created_at_idx" ON "voice_generations"("profile_id", "created_at");

-- CreateIndex
CREATE INDEX "voice_generations_status_idx" ON "voice_generations"("status");

-- CreateIndex
CREATE INDEX "voice_generation_events_generation_id_created_at_idx" ON "voice_generation_events"("generation_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "voice_model_settings_model_id_key" ON "voice_model_settings"("model_id");

-- AddForeignKey
ALTER TABLE "ai_agents" ADD CONSTRAINT "ai_agents_voice_profile_id_fkey" FOREIGN KEY ("voice_profile_id") REFERENCES "voice_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_references" ADD CONSTRAINT "voice_references_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "voice_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_generations" ADD CONSTRAINT "voice_generations_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "voice_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_generation_events" ADD CONSTRAINT "voice_generation_events_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "voice_generations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

