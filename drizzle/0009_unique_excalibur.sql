CREATE TABLE "sync_tombstone" (
	"id" text PRIMARY KEY NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"deleted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "sync_tombstone_deleted_at_idx" ON "sync_tombstone" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "sync_tombstone_entity_idx" ON "sync_tombstone" USING btree ("entity_type","entity_id");