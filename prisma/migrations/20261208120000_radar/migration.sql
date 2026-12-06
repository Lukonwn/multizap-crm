-- CreateEnum
CREATE TYPE "RadarDestinationKind" AS ENUM ('GROUP', 'CHANNEL');

-- CreateEnum
CREATE TYPE "RadarOfferStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'BLOCKED', 'NEEDS_LINK', 'EXPIRED');

-- CreateEnum
CREATE TYPE "RadarPostStatus" AS ENUM ('QUEUED', 'SENDING', 'SENT', 'FAILED', 'CANCELED', 'MANUAL');

-- CreateTable
CREATE TABLE "radar_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "min_interval_minutes" INTEGER NOT NULL DEFAULT 10,
    "max_per_hour" INTEGER NOT NULL DEFAULT 2,
    "max_per_day" INTEGER NOT NULL DEFAULT 30,
    "allowed_start_min" INTEGER NOT NULL DEFAULT 480,
    "allowed_end_min" INTEGER NOT NULL DEFAULT 1320,
    "timezone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "retry_delay_minutes" INTEGER NOT NULL DEFAULT 15,
    "max_data_age_minutes" INTEGER NOT NULL DEFAULT 180,
    "dedupe_days" INTEGER NOT NULL DEFAULT 7,
    "message_template" TEXT NOT NULL DEFAULT '✨ {{produto}}

💰 De: {{preco_anterior}}
🔥 Por: {{preco_atual}}
😱 {{desconto}}% OFF

🏷️ OFERTA DISPONÍVEL!

👇 ACESSE AQUI:
{{link}}

⚠️ Preço e disponibilidade podem mudar sem aviso.',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "radar_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_niches" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT '#22d3ee',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "keywords" TEXT[],
    "exclude_keywords" TEXT[],
    "require_keyword_match" BOOLEAN NOT NULL DEFAULT true,
    "categories" TEXT[],
    "allowed_conditions" TEXT[],
    "blocked_sellers" TEXT[],
    "min_discount_pct" DECIMAL(5,2) NOT NULL DEFAULT 20,
    "min_price_cents" INTEGER,
    "max_price_cents" INTEGER,
    "max_selected" INTEGER,
    "auto_approve" BOOLEAN NOT NULL DEFAULT false,
    "message_template" TEXT,
    "min_interval_minutes" INTEGER,
    "max_per_hour" INTEGER,
    "max_per_day" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "radar_niches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_destinations" (
    "id" UUID NOT NULL,
    "niche_id" UUID NOT NULL,
    "kind" "RadarDestinationKind" NOT NULL,
    "account_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "jid" TEXT,
    "invite_code" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "verified_at" TIMESTAMP(3),
    "last_error" TEXT,
    "min_interval_minutes" INTEGER,
    "max_per_hour" INTEGER,
    "max_per_day" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "radar_destinations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_known_groups" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "jid" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "participants" INTEGER NOT NULL DEFAULT 0,
    "synced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "radar_known_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_products" (
    "id" UUID NOT NULL,
    "niche_id" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "image_url" TEXT,
    "url" TEXT NOT NULL,
    "price_cents" INTEGER,
    "previous_price_cents" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'BRL',
    "category" TEXT,
    "seller_name" TEXT,
    "condition" TEXT,
    "fetched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "radar_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_affiliate_links" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "label" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "radar_affiliate_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_offers" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "niche_id" UUID NOT NULL,
    "status" "RadarOfferStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "discount_pct" DECIMAL(6,2),
    "price_cents" INTEGER,
    "previous_price_cents" INTEGER,
    "validation" JSONB NOT NULL DEFAULT '{}',
    "affiliate_link_id" UUID,
    "message_override" TEXT,
    "dedupe_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "radar_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_posts" (
    "id" UUID NOT NULL,
    "offer_id" UUID NOT NULL,
    "destination_id" UUID NOT NULL,
    "status" "RadarPostStatus" NOT NULL DEFAULT 'QUEUED',
    "scheduled_for" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "send_started_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "provider_message_id" TEXT,
    "message_text" TEXT NOT NULL,
    "error" TEXT,
    "waiting_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "radar_posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "radar_events" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "niche_id" UUID,
    "product_id" UUID,
    "offer_id" UUID,
    "post_id" UUID,
    "message" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "radar_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "radar_niches_slug_key" ON "radar_niches"("slug");

-- CreateIndex
CREATE INDEX "radar_destinations_niche_id_idx" ON "radar_destinations"("niche_id");

-- CreateIndex
CREATE UNIQUE INDEX "radar_destinations_account_id_jid_key" ON "radar_destinations"("account_id", "jid");

-- CreateIndex
CREATE UNIQUE INDEX "radar_known_groups_account_id_jid_key" ON "radar_known_groups"("account_id", "jid");

-- CreateIndex
CREATE INDEX "radar_products_niche_id_created_at_idx" ON "radar_products"("niche_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "radar_products_niche_id_source_external_id_key" ON "radar_products"("niche_id", "source", "external_id");

-- CreateIndex
CREATE INDEX "radar_affiliate_links_product_id_idx" ON "radar_affiliate_links"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "radar_offers_dedupe_key_key" ON "radar_offers"("dedupe_key");

-- CreateIndex
CREATE INDEX "radar_offers_niche_id_status_idx" ON "radar_offers"("niche_id", "status");

-- CreateIndex
CREATE INDEX "radar_posts_status_next_attempt_at_idx" ON "radar_posts"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "radar_posts_destination_id_send_started_at_idx" ON "radar_posts"("destination_id", "send_started_at");

-- CreateIndex
CREATE UNIQUE INDEX "radar_posts_offer_id_destination_id_key" ON "radar_posts"("offer_id", "destination_id");

-- CreateIndex
CREATE INDEX "radar_events_created_at_idx" ON "radar_events"("created_at");

-- CreateIndex
CREATE INDEX "radar_events_offer_id_idx" ON "radar_events"("offer_id");

-- CreateIndex
CREATE INDEX "radar_events_kind_created_at_idx" ON "radar_events"("kind", "created_at");

-- AddForeignKey
ALTER TABLE "radar_destinations" ADD CONSTRAINT "radar_destinations_niche_id_fkey" FOREIGN KEY ("niche_id") REFERENCES "radar_niches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_destinations" ADD CONSTRAINT "radar_destinations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_known_groups" ADD CONSTRAINT "radar_known_groups_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_products" ADD CONSTRAINT "radar_products_niche_id_fkey" FOREIGN KEY ("niche_id") REFERENCES "radar_niches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_affiliate_links" ADD CONSTRAINT "radar_affiliate_links_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "radar_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_offers" ADD CONSTRAINT "radar_offers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "radar_products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_offers" ADD CONSTRAINT "radar_offers_niche_id_fkey" FOREIGN KEY ("niche_id") REFERENCES "radar_niches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_posts" ADD CONSTRAINT "radar_posts_offer_id_fkey" FOREIGN KEY ("offer_id") REFERENCES "radar_offers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "radar_posts" ADD CONSTRAINT "radar_posts_destination_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "radar_destinations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

