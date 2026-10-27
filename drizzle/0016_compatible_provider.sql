ALTER TABLE provider_connection DROP CONSTRAINT provider_connection_provider_check;
--> statement-breakpoint
ALTER TABLE provider_connection ADD CONSTRAINT provider_connection_provider_check CHECK(provider IN ('openrouter','glm','deepseek','openai-compatible'));
--> statement-breakpoint
ALTER TABLE runtime_config DROP CONSTRAINT runtime_config_runtime_type_check;
--> statement-breakpoint
ALTER TABLE runtime_config ADD CONSTRAINT runtime_config_runtime_type_check CHECK(runtime_type IN ('openrouter','glm','external','deepseek','openai-compatible'));
