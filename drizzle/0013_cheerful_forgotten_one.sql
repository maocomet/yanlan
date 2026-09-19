ALTER TABLE "attachment_asset" DROP CONSTRAINT "attachment_asset_status_check";--> statement-breakpoint
ALTER TABLE "attachment_asset" ADD COLUMN "owner_user_id" text;--> statement-breakpoint
-- 单用户部署的历史附件绑定到唯一账号；尚未初始化账号的旧库保持 NULL，正式读取 fail-closed。
UPDATE "attachment_asset"
SET "owner_user_id" = (SELECT "id" FROM "user_account" ORDER BY "created_at" LIMIT 1)
WHERE "owner_user_id" IS NULL
  AND (SELECT count(*) FROM "user_account") = 1;--> statement-breakpoint
ALTER TABLE "attachment_asset" ADD CONSTRAINT "attachment_asset_owner_user_id_user_account_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user_account"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_asset_owner_user_id_idx" ON "attachment_asset" USING btree ("owner_user_id");--> statement-breakpoint
ALTER TABLE "attachment_asset" ADD CONSTRAINT "attachment_asset_status_check" CHECK ("attachment_asset"."status" in ('uploaded','processing','pending_publish','ready','delete_pending','failed','deleted'));
