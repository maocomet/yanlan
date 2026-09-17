CREATE TABLE "agent_avatar_history" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"avatar_asset_id" text NOT NULL,
	"changed_by" text NOT NULL,
	"reason" text,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_avatar_history_changed_by_check" CHECK ("agent_avatar_history"."changed_by" in ('ai','system'))
);
--> statement-breakpoint
CREATE TABLE "agent_avatar_state" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"avatar_asset_id" text,
	"changed_by" text NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_avatar_state_changed_by_check" CHECK ("agent_avatar_state"."changed_by" in ('ai','system'))
);
--> statement-breakpoint
CREATE TABLE "agent_mcp_link" (
	"agent_id" text NOT NULL,
	"mcp_server_id" text NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_mcp_link_enabled_check" CHECK ("agent_mcp_link"."enabled" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "agent_profile" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"tagline" text,
	"about" text,
	"avatar_emoji" text,
	"system_prompt" text DEFAULT '' NOT NULL,
	"ai_managed" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"user_managed" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_edited_by" text DEFAULT 'system' NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_profile_last_edited_by_check" CHECK ("agent_profile"."last_edited_by" in ('user','ai','system'))
);
--> statement-breakpoint
CREATE TABLE "ai_actor" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'ai' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"fuxia_actor_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_actor_kind_check" CHECK ("ai_actor"."kind" in ('ai')),
	CONSTRAINT "ai_actor_status_check" CHECK ("ai_actor"."status" in ('active','disabled','archived'))
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"actor_agent_id" text,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"request_id" text,
	"ip" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "audit_log_actor_check" CHECK ("audit_log"."actor" in ('user','ai','system'))
);
--> statement-breakpoint
CREATE TABLE "avatar_asset" (
	"id" text PRIMARY KEY NOT NULL,
	"storage_key" text NOT NULL,
	"original_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"width" integer,
	"height" integer,
	"checksum_sha256" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "avatar_asset_size_bytes_check" CHECK ("avatar_asset"."size_bytes" > 0),
	CONSTRAINT "avatar_asset_status_check" CHECK ("avatar_asset"."status" in ('active','deleted'))
);
--> statement-breakpoint
CREATE TABLE "conversation" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"title" text,
	"status" text DEFAULT 'active' NOT NULL,
	"pinned" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "conversation_status_check" CHECK ("conversation"."status" in ('active','archived')),
	CONSTRAINT "conversation_pinned_check" CHECK ("conversation"."pinned" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "external_runtime_config" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"auth_token_ref" text NOT NULL,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'unknown' NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "external_runtime_config_status_check" CHECK ("external_runtime_config"."status" in ('unknown','ok','error')),
	CONSTRAINT "external_runtime_config_enabled_check" CHECK ("external_runtime_config"."enabled" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "generation" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"agent_id" text,
	"runtime_config_id" text,
	"runtime_snapshot" jsonb NOT NULL,
	"system_prompt_snapshot" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"parent_generation_id" text,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "generation_status_check" CHECK ("generation"."status" in ('pending','running','streaming','completed','failed','aborted'))
);
--> statement-breakpoint
CREATE TABLE "generation_event" (
	"id" text PRIMARY KEY NOT NULL,
	"generation_id" text NOT NULL,
	"seq" integer NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "generation_message_link" (
	"id" text PRIMARY KEY NOT NULL,
	"generation_id" text NOT NULL,
	"message_id" text NOT NULL,
	"direction" text NOT NULL,
	"seq_in_generation" integer NOT NULL,
	"is_trigger" boolean DEFAULT false NOT NULL,
	"role_snapshot" text NOT NULL,
	"content_snapshot" text NOT NULL,
	CONSTRAINT "generation_message_link_direction_check" CHECK ("generation_message_link"."direction" in ('input','output'))
);
--> statement-breakpoint
CREATE TABLE "generation_usage" (
	"generation_id" text PRIMARY KEY NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"total_tokens" integer,
	"reasoning_tokens" integer,
	"cache_read_tokens" integer,
	"cache_creation_tokens" integer,
	"cost_amount" text,
	"cost_currency" text DEFAULT 'USD',
	"accuracy" text DEFAULT 'official' NOT NULL,
	"derived_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"estimated_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "generation_usage_accuracy_check" CHECK ("generation_usage"."accuracy" in ('official','estimated','unavailable'))
);
--> statement-breakpoint
CREATE TABLE "idempotency_record" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"response_status" integer NOT NULL,
	"response_snapshot" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_server" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"url" text NOT NULL,
	"transport" text DEFAULT 'streamable-http' NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"auth_token_ref" text,
	"cached_tools" jsonb,
	"status" text DEFAULT 'disconnected' NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mcp_server_transport_check" CHECK ("mcp_server"."transport" in ('streamable-http','sse','stdio')),
	CONSTRAINT "mcp_server_auth_type_check" CHECK ("mcp_server"."auth_type" in ('none','bearer','oauth')),
	CONSTRAINT "mcp_server_status_check" CHECK ("mcp_server"."status" in ('disconnected','connected','error')),
	CONSTRAINT "mcp_server_enabled_check" CHECK ("mcp_server"."enabled" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "message" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"conversation_seq" integer NOT NULL,
	"author_kind" text NOT NULL,
	"agent_id" text,
	"role" text DEFAULT 'user' NOT NULL,
	"content_type" text DEFAULT 'text' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'complete' NOT NULL,
	"edited_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "message_author_kind_check" CHECK ("message"."author_kind" in ('user','ai')),
	CONSTRAINT "message_role_check" CHECK ("message"."role" in ('user','assistant')),
	CONSTRAINT "message_content_type_check" CHECK ("message"."content_type" in ('text')),
	CONSTRAINT "message_status_check" CHECK ("message"."status" in ('pending','streaming','complete','error'))
);
--> statement-breakpoint
CREATE TABLE "message_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"revision_seq" integer NOT NULL,
	"content_before" text NOT NULL,
	"edited_at" timestamp with time zone NOT NULL,
	"edited_by" text DEFAULT 'user' NOT NULL,
	CONSTRAINT "message_revision_edited_by_check" CHECK ("message_revision"."edited_by" in ('user','ai'))
);
--> statement-breakpoint
CREATE TABLE "provider_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"base_url" text,
	"api_key_ciphertext" "bytea" NOT NULL,
	"key_ref" text,
	"status" text DEFAULT 'untested' NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_connection_provider_check" CHECK ("provider_connection"."provider" in ('openrouter','glm')),
	CONSTRAINT "provider_connection_status_check" CHECK ("provider_connection"."status" in ('untested','ok','error')),
	CONSTRAINT "provider_connection_enabled_check" CHECK ("provider_connection"."enabled" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "provider_model" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_connection_id" text NOT NULL,
	"model_id" text NOT NULL,
	"supports_streaming" integer DEFAULT 1 NOT NULL,
	"supports_tools" integer DEFAULT 0 NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_model_supports_streaming_check" CHECK ("provider_model"."supports_streaming" in (0,1)),
	CONSTRAINT "provider_model_supports_tools_check" CHECK ("provider_model"."supports_tools" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "runtime_config" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"runtime_type" text NOT NULL,
	"provider_connection_id" text,
	"external_runtime_config_id" text,
	"model" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "runtime_config_runtime_type_check" CHECK ("runtime_config"."runtime_type" in ('openrouter','glm','external'))
);
--> statement-breakpoint
CREATE TABLE "search_provider_config" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"api_key_ref" text NOT NULL,
	"default_max_results" integer DEFAULT 5 NOT NULL,
	"status" text DEFAULT 'untested' NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "search_provider_config_provider_check" CHECK ("search_provider_config"."provider" in ('tavily')),
	CONSTRAINT "search_provider_config_status_check" CHECK ("search_provider_config"."status" in ('untested','ok','error')),
	CONSTRAINT "search_provider_config_enabled_check" CHECK ("search_provider_config"."enabled" in (0,1))
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"description" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tool_call" (
	"id" text PRIMARY KEY NOT NULL,
	"generation_id" text NOT NULL,
	"call_seq" integer NOT NULL,
	"tool_name" text NOT NULL,
	"tool_kind" text NOT NULL,
	"mcp_server_id" text,
	"arguments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"result" jsonb,
	"error_code" text,
	"error_detail" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"idempotency_key" text,
	"parent_call_id" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "tool_call_tool_kind_check" CHECK ("tool_call"."tool_kind" in ('mcp','builtin','external')),
	CONSTRAINT "tool_call_status_check" CHECK ("tool_call"."status" in ('pending','running','completed','failed','cancelled'))
);
--> statement-breakpoint
ALTER TABLE "agent_avatar_history" ADD CONSTRAINT "agent_avatar_history_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_avatar_history" ADD CONSTRAINT "agent_avatar_history_avatar_asset_id_avatar_asset_id_fk" FOREIGN KEY ("avatar_asset_id") REFERENCES "public"."avatar_asset"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_avatar_state" ADD CONSTRAINT "agent_avatar_state_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_avatar_state" ADD CONSTRAINT "agent_avatar_state_avatar_asset_id_avatar_asset_id_fk" FOREIGN KEY ("avatar_asset_id") REFERENCES "public"."avatar_asset"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_mcp_link" ADD CONSTRAINT "agent_mcp_link_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_mcp_link" ADD CONSTRAINT "agent_mcp_link_mcp_server_id_mcp_server_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."mcp_server"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_profile" ADD CONSTRAINT "agent_profile_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_agent_id_ai_actor_id_fk" FOREIGN KEY ("actor_agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation" ADD CONSTRAINT "generation_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation" ADD CONSTRAINT "generation_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation" ADD CONSTRAINT "generation_runtime_config_id_runtime_config_id_fk" FOREIGN KEY ("runtime_config_id") REFERENCES "public"."runtime_config"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation" ADD CONSTRAINT "generation_parent_generation_id_generation_id_fk" FOREIGN KEY ("parent_generation_id") REFERENCES "public"."generation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_event" ADD CONSTRAINT "generation_event_generation_id_generation_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_message_link" ADD CONSTRAINT "generation_message_link_generation_id_generation_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_message_link" ADD CONSTRAINT "generation_message_link_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_usage" ADD CONSTRAINT "generation_usage_generation_id_generation_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_revision" ADD CONSTRAINT "message_revision_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_model" ADD CONSTRAINT "provider_model_provider_connection_id_provider_connection_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."provider_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_config" ADD CONSTRAINT "runtime_config_agent_id_ai_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."ai_actor"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_config" ADD CONSTRAINT "runtime_config_provider_connection_id_provider_connection_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."provider_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_config" ADD CONSTRAINT "runtime_config_external_runtime_config_id_external_runtime_config_id_fk" FOREIGN KEY ("external_runtime_config_id") REFERENCES "public"."external_runtime_config"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_call" ADD CONSTRAINT "tool_call_generation_id_generation_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."generation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_call" ADD CONSTRAINT "tool_call_mcp_server_id_mcp_server_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."mcp_server"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_call" ADD CONSTRAINT "tool_call_parent_call_id_tool_call_id_fk" FOREIGN KEY ("parent_call_id") REFERENCES "public"."tool_call"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_avatar_history_agent_changed_at_idx" ON "agent_avatar_history" USING btree ("agent_id","changed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_mcp_link_uq" ON "agent_mcp_link" USING btree ("agent_id","mcp_server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_actor_slug_uq" ON "ai_actor" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_actor_fuxia_actor_id_uq" ON "ai_actor" USING btree ("fuxia_actor_id");--> statement-breakpoint
CREATE INDEX "audit_log_created_at_idx" ON "audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "audit_log" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "audit_log_actor_idx" ON "audit_log" USING btree ("actor");--> statement-breakpoint
CREATE UNIQUE INDEX "avatar_asset_storage_key_uq" ON "avatar_asset" USING btree ("storage_key");--> statement-breakpoint
CREATE UNIQUE INDEX "avatar_asset_checksum_sha256_uq" ON "avatar_asset" USING btree ("checksum_sha256");--> statement-breakpoint
CREATE INDEX "avatar_asset_status_idx" ON "avatar_asset" USING btree ("status");--> statement-breakpoint
CREATE INDEX "conversation_agent_id_idx" ON "conversation" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "conversation_last_message_at_idx" ON "conversation" USING btree ("last_message_at");--> statement-breakpoint
CREATE UNIQUE INDEX "external_runtime_config_name_uq" ON "external_runtime_config" USING btree ("name");--> statement-breakpoint
CREATE INDEX "generation_conversation_created_at_idx" ON "generation" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "generation_status_idx" ON "generation" USING btree ("status");--> statement-breakpoint
CREATE INDEX "generation_agent_id_idx" ON "generation" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "generation_runtime_config_id_idx" ON "generation" USING btree ("runtime_config_id");--> statement-breakpoint
CREATE UNIQUE INDEX "generation_single_active_idx" ON "generation" USING btree ("conversation_id") WHERE "generation"."status" in ('pending','running','streaming');--> statement-breakpoint
CREATE UNIQUE INDEX "generation_event_seq_uq" ON "generation_event" USING btree ("generation_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "generation_message_link_message_uq" ON "generation_message_link" USING btree ("generation_id","message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "generation_message_link_seq_uq" ON "generation_message_link" USING btree ("generation_id","direction","seq_in_generation");--> statement-breakpoint
CREATE INDEX "generation_message_link_message_id_idx" ON "generation_message_link" USING btree ("message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_record_scope_key_uq" ON "idempotency_record" USING btree ("scope","idempotency_key");--> statement-breakpoint
CREATE INDEX "idempotency_record_expires_at_idx" ON "idempotency_record" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_server_name_uq" ON "mcp_server" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "message_conversation_seq_uq" ON "message" USING btree ("conversation_id","conversation_seq");--> statement-breakpoint
CREATE INDEX "message_conversation_created_at_idx" ON "message" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "message_agent_id_idx" ON "message" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_revision_uq" ON "message_revision" USING btree ("message_id","revision_seq");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_model_uq" ON "provider_model" USING btree ("provider_connection_id","model_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runtime_config_agent_id_uq" ON "runtime_config" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tool_call_generation_seq_uq" ON "tool_call" USING btree ("generation_id","call_seq");--> statement-breakpoint
CREATE INDEX "tool_call_mcp_server_id_idx" ON "tool_call" USING btree ("mcp_server_id");--> statement-breakpoint
CREATE INDEX "tool_call_status_idx" ON "tool_call" USING btree ("status");