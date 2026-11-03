-- Additive setting only; old epochs, tasks, messages and memory remain unchanged.
ALTER TABLE rotation_config_v1 ADD COLUMN message_interval integer NOT NULL DEFAULT 230;
--> statement-breakpoint
ALTER TABLE rotation_config_v1 ADD CONSTRAINT rotation_message_interval_check CHECK (message_interval BETWEEN 31 AND 10000);
