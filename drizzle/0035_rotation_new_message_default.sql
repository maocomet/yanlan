-- Keep the existing wire/storage interval compatible: 30 retained + 100 new.
ALTER TABLE rotation_config_v1 ALTER COLUMN message_interval SET DEFAULT 130;
--> statement-breakpoint
-- Move the previous default only; preserve other explicitly customized intervals.
UPDATE rotation_config_v1 SET message_interval=130 WHERE message_interval=230;
