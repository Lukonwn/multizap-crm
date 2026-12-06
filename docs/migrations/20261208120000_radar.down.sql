-- Rollback do Radar de Ofertas (apaga todos os dados do Radar).
DROP TABLE IF EXISTS "radar_events";
DROP TABLE IF EXISTS "radar_posts";
DROP TABLE IF EXISTS "radar_offers";
DROP TABLE IF EXISTS "radar_affiliate_links";
DROP TABLE IF EXISTS "radar_products";
DROP TABLE IF EXISTS "radar_known_groups";
DROP TABLE IF EXISTS "radar_destinations";
DROP TABLE IF EXISTS "radar_niches";
DROP TABLE IF EXISTS "radar_settings";
DROP TYPE IF EXISTS "RadarPostStatus";
DROP TYPE IF EXISTS "RadarOfferStatus";
DROP TYPE IF EXISTS "RadarDestinationKind";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261208120000_radar';
