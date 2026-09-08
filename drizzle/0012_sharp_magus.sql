ALTER TABLE "user_account" ADD COLUMN "avatar_asset_id" text;--> statement-breakpoint
ALTER TABLE "user_account" ADD COLUMN "avatar_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_account" ADD CONSTRAINT "user_account_avatar_asset_id_avatar_asset_id_fk" FOREIGN KEY ("avatar_asset_id") REFERENCES "public"."avatar_asset"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_account_avatar_asset_id_idx" ON "user_account" USING btree ("avatar_asset_id");