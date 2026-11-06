#!/usr/bin/env python3
"""Pure SQL plan generator; no DB/network access, no production fallback.
Caller must verify a backup, identity, expected journal, idle state and use a
protected session. New roles authenticate only through narrowly scoped peer mappings.
"""
import hashlib
import json
from pathlib import Path
import re

READER_TABLES=('ai_actor','agent_settings_v03','managed_memory','memory_append_v03','memory_mutation_v03','memory_relation_v2','memory_embedding_index_v2','memory_function_model_v2','memory_retrieval_config_v2','provider_connection','provider_model','generation','memory_check_config_v2','memory_check_run_v2','memory_check_item_v2','memory_todo_v2','memory_todo_event_v2')
VECTOR_TABLES=('memory_function_model_v2','memory_retrieval_config_v2','memory_embedding_index_v2','memory_embedding_job_v2','memory_embedding_usage_v2','memory_shadow_run_v2')
CHECK_TABLES=('memory_check_config_v2','memory_check_run_v2','memory_check_item_v2','memory_todo_v2')

def ident(x):
    if not re.fullmatch('[a-z][a-z0-9_-]{0,62}',x):raise ValueError('unsafe_role_name')
    return '"'+x+'"'

def transaction(root, applied, app_role, reader, worker):
    roles=[ident(x) for x in (app_role,reader,worker)]
    if len(set(roles))!=3:raise ValueError('roles_must_be_distinct')
    entries=json.loads((root/'drizzle/meta/_journal.json').read_text())['entries']
    expected=[(hashlib.sha256((root/'drizzle'/(e['tag']+'.sql')).read_bytes()).hexdigest(),e['when']) for e in entries]
    if len(entries)!=41 or len(applied)!=37 or applied!=expected[:37]:raise ValueError('exact_0036_prefix_required')
    lines=["BEGIN; SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='60s'; SET LOCAL log_statement='none'; SET LOCAL log_min_error_statement='panic';",'SELECT pg_advisory_xact_lock(54634532061106);']
    # Fail if any of these new names already exists; no credential replacement.
    for role in roles[1:]:
        lines.append('CREATE ROLE '+role+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3 PASSWORD NULL;")
    lines.append('CREATE EXTENSION vector WITH SCHEMA public;')
    for entry,(digest,when) in zip(entries[37:],expected[37:]):
        text=(root/'drizzle'/(entry['tag']+'.sql')).read_text()
        lines.append(text.replace('--> statement-breakpoint',''))
        lines.append("INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('"+digest+"',"+str(when)+');')
    provision=(root/'ops/memory-vector/provision.sql').read_text()
    lines.append(provision[provision.index('BEGIN;')+len('BEGIN;'):provision.index('COMMIT;')])
    app,read,write=roles
    for table in VECTOR_TABLES+('memory_relation_v2','memory_embedding_value_v2'):
        lines.append('GRANT SELECT,INSERT,UPDATE,DELETE ON '+table+' TO '+app+';')
    for table in CHECK_TABLES:lines.append('GRANT SELECT,INSERT,UPDATE ON '+table+' TO '+app+';')
    lines.append('GRANT SELECT,INSERT ON memory_todo_event_v2 TO '+app+';')
    for role in (read,write):
        lines.append('GRANT CONNECT ON DATABASE CURRENT_DATABASE_PLACEHOLDER TO '+role+';')
        lines.append('GRANT USAGE ON SCHEMA public TO '+role+';')
        lines.append('GRANT SELECT ON '+','.join(READER_TABLES)+' TO '+role+';')
    lines += ['GRANT SELECT ON memory_embedding_value_v2 TO '+read+';', 'GRANT INSERT,UPDATE ON memory_check_run_v2,memory_check_item_v2,memory_todo_v2 TO '+write+';', 'GRANT INSERT ON memory_todo_event_v2 TO '+write+';', 'GRANT UPDATE(next_due_at) ON memory_check_config_v2 TO '+write+';']
    activate=(root/'ops/memory-vector/grant-application.sql').read_text()
    lines.append(activate[activate.index('BEGIN;')+6:activate.index('COMMIT;')].replace(':"app_role"',app))
    lines.append("DO $$ BEGIN IF (SELECT count(*) FROM drizzle.__drizzle_migrations)<>41 THEN RAISE EXCEPTION 'journal mismatch'; END IF; IF EXISTS(SELECT 1 FROM memory_retrieval_config_v2 WHERE mode<>'off' OR consents<>'{}'::jsonb) OR EXISTS(SELECT 1 FROM memory_check_config_v2 WHERE enabled) THEN RAISE EXCEPTION 'new outbound must be off'; END IF; END $$;")
    lines.append('COMMIT;')
    return '\n'.join(lines)
