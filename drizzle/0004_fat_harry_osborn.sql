ALTER TABLE "provider_model" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "context_length" integer;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "input_modalities" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "output_modalities" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "supported_parameters" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "pricing" jsonb;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "raw_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "available" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_model" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "provider_model_connection_available_idx" ON "provider_model" USING btree ("provider_connection_id","available");--> statement-breakpoint
ALTER TABLE "provider_model" ADD CONSTRAINT "provider_model_available_check" CHECK ("provider_model"."available" in (0,1));--> statement-breakpoint
-- 手写数据回填（Gate 0 D1 / 任务书 §2.1）：v0.1 旧库已存在 provider_model 行，
-- last_seen_at 新列默认 NULL，用 fetched_at（该行上次成功抓取时间）初始化，
-- 保证旧库升级后按连接列出的"最后观测时间"可用。空库执行时无行，为 no-op。
UPDATE "provider_model" SET "last_seen_at" = "fetched_at" WHERE "last_seen_at" IS NULL;