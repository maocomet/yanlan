#!/usr/bin/env python3
"""Read-only release prerequisite evidence. Never migrates, backs up or deploys.

Run through the existing authorized ops account. Connection values are read
from the actual backend process, used only in memory/child environment, and
never returned. Output is an allowlisted metadata DTO, not raw system logs.
Passing this probe does NOT authorize a release: backup/restore, rehearsal,
compatibility and final validation gates are separate mandatory steps.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import urllib.parse


UNITS = (
    'yanlan-paper-ui-review.service', 'yanlan-diary-connected.service',
    'yanlan-v03-preview.service', 'yanlan-v03-worker-preview.service',
    'cloudflared-yanlan-cc-staging.service',
)
EXPECTED = {
    UNITS[0]: '61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd',
    UNITS[1]: '3e7bb54a32c2d617c94c9205cf7a6974734a24cb',
    UNITS[2]: '61b5bcfc11ac2dcdc9b4985dcda7a92290dae0cd',
    UNITS[3]: '7a9088b4137334951a1e52a411d32d0115d2009c',
}
READONLY_OPTIONS = '-c default_transaction_read_only=on -c statement_timeout=4000 -c lock_timeout=1000'
QUERIES = {
    'database': """SELECT json_build_object(
      'server_version',current_setting('server_version'),
      'server_version_num',current_setting('server_version_num')::int,
      'encoding',current_setting('server_encoding'),'application_role',current_user,
      'database_size_bytes',pg_database_size(current_database()),
      'connections',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()),
      'max_connections',current_setting('max_connections')::int,
      'vector_available',(SELECT default_version FROM pg_available_extensions WHERE name='vector'),
      'vector_installed',(SELECT extversion FROM pg_extension WHERE extname='vector'),
      'application_superuser',(SELECT rolsuper FROM pg_roles WHERE rolname=current_user),
      'application_createrole',(SELECT rolcreaterole FROM pg_roles WHERE rolname=current_user),
      'can_create_in_database',has_database_privilege(current_user,current_database(),'CREATE'))""",
    'migration_journal': """SELECT coalesce(json_agg(json_build_object(
      'id',id,'hash',hash,'created_at',created_at) ORDER BY id),'[]'::json)
      FROM drizzle.__drizzle_migrations""",
    'writers': """SELECT coalesce(json_agg(json_build_object(
      'role_category',CASE WHEN r.rolname=current_user THEN 'application'
       WHEN r.rolname='postgres' THEN 'postgres_administrator'
       WHEN r.rolname='pg_write_all_data' THEN 'predefined_data_writer' ELSE 'other_writer' END,
      'superuser',r.rolsuper,'login',r.rolcanlogin,'inherits',r.rolinherit,
      'write_memories',has_table_privilege(r.oid,'managed_memory','INSERT,UPDATE,DELETE'),
      'write_messages',has_table_privilege(r.oid,'message','INSERT,UPDATE,DELETE'))),'[]'::json)
      FROM pg_roles r WHERE has_table_privilege(r.oid,'managed_memory','INSERT,UPDATE,DELETE')
      OR has_table_privilege(r.oid,'message','INSERT,UPDATE,DELETE')""",
    'generation_states': """SELECT coalesce(json_agg(x),'[]'::json)
      FROM (SELECT status,count(*)::int AS count FROM generation GROUP BY status ORDER BY status)x""",
    'v2_tables': """SELECT coalesce(json_agg(tablename ORDER BY tablename),'[]'::json)
      FROM pg_tables WHERE schemaname='public' AND
      (tablename LIKE 'memory_%v2' OR tablename LIKE 'memory_relation%')""",
}


def connection_environment(value):
    url = urllib.parse.urlsplit(value)
    if url.scheme not in ('postgres', 'postgresql'):
        raise ValueError('unsupported_database_protocol')
    query = urllib.parse.parse_qs(url.query)
    host = urllib.parse.unquote(url.hostname) if url.hostname else query.get('host', [''])[0]
    if not (os.path.isabs(host) or host in ('127.0.0.1', 'localhost', '::1')):
        raise ValueError('database_location_requires_review')
    user = urllib.parse.unquote(url.username) if url.username else query.get('user', [''])[0]
    database = urllib.parse.unquote(url.path[1:])
    if not user or not database:
        raise ValueError('database_identity_missing')
    env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'PGHOST': host,
           'PGPORT': str(url.port or query.get('port', ['5432'])[0]),
           'PGUSER': user, 'PGDATABASE': database,
           'PGPASSWORD': urllib.parse.unquote(url.password) if url.password else query.get('password', [''])[0],
           'PGCONNECT_TIMEOUT': '4', 'PGOPTIONS': READONLY_OPTIONS}
    for key in ('sslmode', 'sslrootcert', 'sslcert', 'sslkey'):
        if key in query:
            env['PG' + key.upper()] = query[key][0]
    return env


def metadata_query(app_user, env, sql):
    # Use absolute system clients: the deliberately minimal child's PATH does
    # not include sbin, and must not be expanded to search untrusted programs.
    result = subprocess.run(['/usr/sbin/runuser', '-u', app_user, '--',
        '/usr/lib/postgresql/16/bin/psql', '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql],
        env=env, capture_output=True, text=True, timeout=8)
    if result.returncode:
        raise RuntimeError('readonly_catalog_query_failed')
    return json.loads(result.stdout)


def assess(report, candidate):
    blockers = []
    if report.get('probe_error'):
        return ['PRODUCTION_METADATA_UNVERIFIED']
    db = report.get('database', {})
    if not 160000 <= db.get('server_version_num', 0) < 170000 or db.get('encoding') != 'UTF8':
        blockers.append('DATABASE_ENVIRONMENT_REQUIRES_NEW_REHEARSAL')
    if not db.get('vector_available'):
        blockers.append('PGVECTOR_UNAVAILABLE')
    if db.get('application_superuser') or db.get('application_createrole'):
        blockers.append('APPLICATION_ROLE_TOO_PRIVILEGED')
    rows = report.get('migration_journal')
    expected = []
    try:
        journal = json.loads((candidate / 'drizzle/meta/_journal.json').read_text())['entries']
        for entry in journal:
            sql = (candidate / 'drizzle' / (entry['tag'] + '.sql')).read_bytes()
            expected.append((hashlib.sha256(sql).hexdigest(), entry['when']))
        actual = [(r['hash'], r['created_at']) for r in rows]
        if not actual or actual != expected[:len(actual)]:
            blockers.append('MIGRATION_PREFIX_MISMATCH')
        else:
            report['pending_migrations'] = [x['tag'] for x in journal[len(actual):]]
            report['journal_prefix_verified'] = True
    except (KeyError, TypeError, ValueError, OSError):
        blockers.append('MIGRATION_PREFIX_UNVERIFIED')
    for unit in report.get('units', []):
        if unit.get('state') != 'active' or unit.get('substate') != 'running':
            blockers.append('SERVICE_NOT_RUNNING')
        expected_sha = EXPECTED.get(unit['unit'])
        if expected_sha and unit.get('actual_process_path_shas') != [expected_sha]:
            blockers.append('RUNNING_BUILD_CHANGED')
    if {u['unit'] for u in report.get('units', [])} != set(UNITS):
        blockers.append('SERVICE_INVENTORY_INCOMPLETE')
    states = report.get('generation_states')
    if states is None:
        blockers.append('ACTIVE_GENERATIONS_UNVERIFIED')
    elif any(x['count'] and x['status'] not in ('completed', 'failed', 'aborted') for x in states):
        blockers.append('ACTIVE_GENERATIONS')
    return list(dict.fromkeys(blockers))


def collect():
    if os.geteuid() != 0:
        raise PermissionError('existing_authorized_ops_account_required')
    report = {'checked_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'mode': 'read-only metadata; no private row contents', 'units': []}
    selected, app_user = {}, None
    for unit in UNITS:
        raw = subprocess.check_output(['systemctl', 'show', unit,
          '--property=MainPID,ActiveState,SubState,User,MemoryCurrent,MemoryPeak'], text=True)
        props = dict(x.split('=', 1) for x in raw.splitlines() if '=' in x)
        pid = props.get('MainPID', '0')
        args = Path('/proc/' + pid + '/cmdline').read_bytes().decode().split('\0')
        cwd = os.readlink('/proc/' + pid + '/cwd')
        values = Path('/proc/' + pid + '/environ').read_bytes().split(b'\0')
        env = {x.split(b'=', 1)[0].decode(): x.split(b'=', 1)[1].decode() for x in values
               if x.startswith((b'DATABASE_URL=', b'BUILD_ID=', b'MEMORY_CHECK_READER_DATABASE_URL=', b'MEMORY_CHECK_WORKER_DATABASE_URL='))}
        report['units'].append({'unit': unit, 'state': props.get('ActiveState'),
          'substate': props.get('SubState'), 'os_user': props.get('User'), 'pid': int(pid),
          'actual_process_path_shas': sorted(set(re.findall(r'\b[a-f0-9]{40}\b', ' '.join(args) + ' ' + cwd))),
          'process_build_id': env.get('BUILD_ID') if re.fullmatch('[a-f0-9]{40}', env.get('BUILD_ID', '')) else None,
          'memory_current_bytes': props.get('MemoryCurrent'), 'memory_peak_bytes': props.get('MemoryPeak')})
        if unit == 'yanlan-v03-preview.service':
            selected, app_user = env, props.get('User')
    child_env = connection_environment(selected['DATABASE_URL'])
    for name, sql in QUERIES.items():
        report[name] = metadata_query(app_user, child_env, sql)
    report['restricted_connections_configured'] = {
        'reader': bool(selected.get('MEMORY_CHECK_READER_DATABASE_URL')),
        'worker': bool(selected.get('MEMORY_CHECK_WORKER_DATABASE_URL'))}
    st = os.statvfs(child_env['PGHOST'] if os.path.isabs(child_env['PGHOST']) else '/')
    report['observed_filesystem_available_bytes'] = st.f_bavail * st.f_frsize
    report['filesystem_scope'] = 'socket filesystem only; not a backup capacity certification'
    report['production_mutations_performed'] = False
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate', type=Path, required=True)
    args = parser.parse_args()
    try:
        report = collect()
        blockers = assess(report, args.candidate)
    except Exception as error:
        # Never print raw database/subprocess exceptions, argv or environment.
        report = {'probe_error': type(error).__name__, 'production_mutations_performed': False}
        blockers = ['PRODUCTION_METADATA_UNVERIFIED']
    report.update(blockers=blockers, readonly_preflight_pass=not blockers,
                  release_status='NO-GO' if blockers else 'NOT_READY',
                  later_release_gates='backup/restore, permissions, deployment rehearsal, rollback, current CI and Android compatibility not certified by this probe')
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 2 if blockers else 0


if __name__ == '__main__':
    raise SystemExit(main())
