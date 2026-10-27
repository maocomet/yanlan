CREATE INDEX IF NOT EXISTS memory_legacy_clear_barriers ON memory_mutation_v03(memory_id,created_at) WHERE action='clear';
