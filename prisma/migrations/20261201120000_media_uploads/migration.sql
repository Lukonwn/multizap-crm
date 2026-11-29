-- CreateEnum
CREATE TYPE "MediaKind" AS ENUM ('IMAGE', 'VOICE');

-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN     "voice_id" UUID;

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "media_mime" TEXT,
ADD COLUMN     "media_name" TEXT,
ADD COLUMN     "media_seconds" INTEGER,
ADD COLUMN     "media_size" INTEGER;

-- CreateTable
CREATE TABLE "media_uploads" (
    "id" UUID NOT NULL,
    "kind" "MediaKind" NOT NULL,
    "storage_key" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "seconds" INTEGER,
    "waveform" JSONB,
    "sha256" TEXT NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "media_uploads_sha256_idx" ON "media_uploads"("sha256");

-- CreateIndex
CREATE INDEX "media_uploads_consumed_at_created_at_idx" ON "media_uploads"("consumed_at", "created_at");

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_voice_id_fkey" FOREIGN KEY ("voice_id") REFERENCES "media_uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

