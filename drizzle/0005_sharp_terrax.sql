ALTER TABLE "provider_connection" DROP CONSTRAINT "provider_connection_provider_check";--> statement-breakpoint
ALTER TABLE "runtime_config" DROP CONSTRAINT "runtime_config_runtime_type_check";--> statement-breakpoint
ALTER TABLE "provider_connection" ADD CONSTRAINT "provider_connection_provider_check" CHECK ("provider_connection"."provider" in ('openrouter','glm','deepseek'));--> statement-breakpoint
ALTER TABLE "runtime_config" ADD CONSTRAINT "runtime_config_runtime_type_check" CHECK ("runtime_config"."runtime_type" in ('openrouter','glm','external','deepseek'));