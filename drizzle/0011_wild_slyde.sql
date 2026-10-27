CREATE TABLE "cc_generation_run" (
	"generation_id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"session_mode" text NOT NULL,
	"requested_session_id" text,
	"captured_session_id" text,
	"forked_from_session_id" text,
	"process_id" text,
	"config_hash" text NOT NULL,
	"status" text DEFAULT 'planned' NOT NULL,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cc_generation_run_session_mode_check" CHECK ("cc_generation_run"."session_mode" in ('new','resume','fork')),
	CONSTRAINT "cc_generation_run_status_check" CHECK ("cc_generation_run"."status" in ('planned','running','completed','failed','aborted','interrupted'))
);
--> statement-breakpoint
CREATE TABLE "cc_session_binding" (
	"conversation_id" text PRIMARY KEY NOT NULL,
	"cc_session_id" text,
	"process_id" text,
	"config_hash" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"active_generation_id" text,
	"forked_from_conversation_id" text,
	"forked_from_session_id" text,
	"last_seen_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cc_session_binding_status_check" CHECK ("cc_session_binding"."status" in ('new','idle','running','rotating','interrupted','error'))
);
--> statement-breakpoint
ALTER TABLE "cc_generation_run" ADD CONSTRAINT "cc_generation_run_generation_id_generation_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cc_generation_run" ADD CONSTRAINT "cc_generation_run_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cc_session_binding" ADD CONSTRAINT "cc_session_binding_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cc_session_binding" ADD CONSTRAINT "cc_session_binding_active_generation_id_generation_id_fk" FOREIGN KEY ("active_generation_id") REFERENCES "public"."generation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cc_session_binding" ADD CONSTRAINT "cc_session_binding_forked_from_conversation_id_conversation_id_fk" FOREIGN KEY ("forked_from_conversation_id") REFERENCES "public"."conversation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cc_generation_run_conversation_created_idx" ON "cc_generation_run" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "cc_generation_run_captured_session_idx" ON "cc_generation_run" USING btree ("captured_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cc_session_binding_session_uq" ON "cc_session_binding" USING btree ("cc_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cc_session_binding_active_generation_uq" ON "cc_session_binding" USING btree ("active_generation_id");