ALTER TABLE generation ADD COLUMN IF NOT EXISTS context_transcript jsonb;
ALTER TABLE tool_call ADD COLUMN IF NOT EXISTS model_result text;
