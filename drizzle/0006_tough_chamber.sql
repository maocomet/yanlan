CREATE TABLE "attachment_asset" (
	"id" text PRIMARY KEY NOT NULL,
	"storage_key" text NOT NULL,
	"original_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'uploaded' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attachment_asset_size_bytes_check" CHECK ("attachment_asset"."size_bytes" > 0),
	CONSTRAINT "attachment_asset_kind_check" CHECK ("attachment_asset"."kind" in ('image','audio','pdf','document','other')),
	CONSTRAINT "attachment_asset_status_check" CHECK ("attachment_asset"."status" in ('uploaded','processing','ready','failed','deleted'))
);
--> statement-breakpoint
CREATE TABLE "attachment_derivative" (
	"id" text PRIMARY KEY NOT NULL,
	"attachment_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"text_content" text,
	"storage_key" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attachment_derivative_kind_check" CHECK ("attachment_derivative"."kind" in ('pdf_text','thumbnail','audio_transcript','audio_meta','image_meta')),
	CONSTRAINT "attachment_derivative_status_check" CHECK ("attachment_derivative"."status" in ('pending','processing','ready','failed'))
);
--> statement-breakpoint
CREATE TABLE "generation_attachment_link" (
	"id" text PRIMARY KEY NOT NULL,
	"generation_id" text NOT NULL,
	"attachment_id" text NOT NULL,
	"direction" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "generation_attachment_link_direction_check" CHECK ("generation_attachment_link"."direction" in ('input','output'))
);
--> statement-breakpoint
CREATE TABLE "message_attachment" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"attachment_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "message_attachment_role_check" CHECK ("message_attachment"."role" in ('user','assistant'))
);
--> statement-breakpoint
ALTER TABLE "attachment_derivative" ADD CONSTRAINT "attachment_derivative_attachment_id_attachment_asset_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachment_asset"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_attachment_link" ADD CONSTRAINT "generation_attachment_link_generation_id_generation_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_attachment_link" ADD CONSTRAINT "generation_attachment_link_attachment_id_attachment_asset_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachment_asset"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_attachment" ADD CONSTRAINT "message_attachment_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_attachment" ADD CONSTRAINT "message_attachment_attachment_id_attachment_asset_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachment_asset"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attachment_asset_storage_key_uq" ON "attachment_asset" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "attachment_asset_status_idx" ON "attachment_asset" USING btree ("status");--> statement-breakpoint
CREATE INDEX "attachment_asset_sha256_idx" ON "attachment_asset" USING btree ("sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "attachment_derivative_uq" ON "attachment_derivative" USING btree ("attachment_id","kind");--> statement-breakpoint
CREATE INDEX "attachment_derivative_status_idx" ON "attachment_derivative" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "generation_attachment_link_uq" ON "generation_attachment_link" USING btree ("generation_id","attachment_id","direction");--> statement-breakpoint
CREATE INDEX "generation_attachment_link_attachment_id_idx" ON "generation_attachment_link" USING btree ("attachment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_attachment_message_attachment_uq" ON "message_attachment" USING btree ("message_id","attachment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_attachment_message_ordinal_uq" ON "message_attachment" USING btree ("message_id","ordinal");--> statement-breakpoint
CREATE INDEX "message_attachment_attachment_id_idx" ON "message_attachment" USING btree ("attachment_id");