ALTER TABLE managed_memory ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK(version > 0);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_history_pages ON memory_mutation_v03(agent_id,memory_id,id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memory_revision_pages ON memory_revision_v03(memory_id,id DESC);
