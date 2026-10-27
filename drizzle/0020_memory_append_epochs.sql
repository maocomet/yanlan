ALTER TABLE managed_memory ADD COLUMN IF NOT EXISTS append_epoch integer NOT NULL DEFAULT 0 CHECK(append_epoch >= 0);
--> statement-breakpoint
ALTER TABLE memory_append_v03 ADD COLUMN IF NOT EXISTS append_epoch integer NOT NULL DEFAULT 0 CHECK(append_epoch >= 0);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_append_current_epoch ON memory_append_v03(memory_id,append_epoch,created_at,id);
