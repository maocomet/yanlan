#!/usr/bin/env python3
"""Root-only encrypted backup and no-TCP restore; never installs or deploys.

Private rows/hashes/paths stay in root-owned encrypted artifacts. Any drift,
missing source, active generation or failed comparison fails closed. The
restore server is independent of the shared PG instance and never runs apps.
"""
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import subprocess
import sys

STAGE = 'initial_checks'
BIN = '/usr/lib/postgresql/16/bin/'
SOURCES = ('/etc/yanlan-v03', '/var/lib/yanlan-v03', '/var/lib/yanlan-v03-cc')
UNITS = ('yanlan-v03-preview.service', 'yanlan-v03-worker-preview.service', 'yanlan-paper-ui-review.service')


def command(args, *, env=None, data=None, timeout=240):
    r = subprocess.run(args, input=data, env=env, stdout=subprocess.PIPE,
                       stderr=subprocess.DEVNULL, timeout=timeout)
    if r.returncode:
        raise RuntimeError('subprocess_failed')
    return r.stdout


def pg(env, sql):
    return command(['/usr/sbin/runuser', '-u', 'postgres', '--', BIN+'psql',
                    '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], env=env)


def ident(value):
    return '"'+value.replace('"', '""')+'"'


def files_state():
    result = {}
    for source in SOURCES:
        if not Path(source).is_dir():
            raise RuntimeError('required_source_missing')
        for base, dirs, files in os.walk(source, followlinks=False):
            for name in dirs + files:
                p = Path(base)/name
                if p.is_symlink():
                    result[str(p)] = ['symlink', os.readlink(p)]
                elif p.is_file():
                    h = hashlib.sha256()
                    with p.open('rb') as stream:
                        for block in iter(lambda: stream.read(1048576), b''):
                            h.update(block)
                    result[str(p)] = ['file', p.stat().st_size, h.hexdigest()]
    return result


def fingerprints(env):
    tables = json.loads(pg(env, "SELECT json_agg(json_build_array(schemaname,tablename) ORDER BY schemaname,tablename) FROM pg_tables WHERE schemaname IN ('public','drizzle')"))
    rows = []
    for schema, table in tables:
        name = ident(schema)+'.'+ident(table)
        # Deterministic multiset: retains duplicates; no row text leaves private memory.
        value = json.loads(pg(env, "SELECT json_build_object('n',count(*),'digest',md5(coalesce(string_agg(v,E'\\n' ORDER BY v),''))) FROM (SELECT row_to_json(t)::text v FROM "+name+' t) x'))
        rows.append([schema, table, value])
    acl = json.loads(pg(env, "SELECT coalesce(json_agg(x ORDER BY x.n),'[]') FROM (SELECT n.nspname||'.'||c.relname n,pg_get_userbyid(c.relowner) owner,c.relacl::text acl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','S','p','v','m')) x"))
    return {'tables': rows, 'acl': acl}


def idle(env):
    if pg(env, "SELECT count(*) FROM generation WHERE status NOT IN ('completed','failed','aborted')").strip() != b'0':
        raise RuntimeError('active_generation')
    # Check actual task schemas rather than inferring from a unit name.
    for table in ('rotation_task_v1', 'wakeup_run_v1', 'reading_run_v1'):
        exists = pg(env, "SELECT to_regclass('public."+table+"') IS NOT NULL").strip()
        if exists == b't':
            cols = pg(env, "SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='"+table+"' AND column_name='status'").strip()
            if cols != b'1':
                raise RuntimeError('task_status_unverified')
            statuses = json.loads(pg(env, 'SELECT coalesce(json_agg(DISTINCT status),\'[]\') FROM '+ident(table)))
            if any(x in ('running','claimed','executing','waiting_generation','freezing','summarizing','synthesizing_proposals','rotating') for x in statuses):
                raise RuntimeError('active_background_task')


def main():
    global STAGE
    if os.geteuid() != 0:
        raise RuntimeError('root_required')
    os.umask(0o077)
    spec = importlib.util.spec_from_file_location('preflight', Path(__file__).with_name('memory-v2-release-preflight.py'))
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    metadata = mod.collect()
    if any(x != 'PGVECTOR_UNAVAILABLE' for x in mod.assess(metadata, Path(__file__).resolve().parents[2])):
        raise RuntimeError('preflight_changed')
    pid = command(['systemctl','show',UNITS[0],'--property=MainPID','--value']).decode().strip()
    env_raw = dict(x.split(b'=',1) for x in Path('/proc/'+pid+'/environ').read_bytes().split(b'\0') if b'=' in x)
    source = mod.connection_environment(env_raw[b'DATABASE_URL'].decode())
    if not source['PGHOST'].startswith('/'):
        raise RuntimeError('non_socket_source')
    source.update(PGUSER='postgres', PGPASSWORD='', PGOPTIONS='-c statement_timeout=120000 -c default_transaction_read_only=on')
    STAGE = 'idle_check'
    idle(source)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    base = Path('/var/backups/yanlan-v03-memory-v2')/stamp
    base.mkdir(mode=0o700, parents=True, exist_ok=False)
    key_dir = Path('/root/.yanlan-secrets'); key_dir.mkdir(mode=0o700,exist_ok=True)
    key = key_dir/'memory-v2-backup-passphrase'
    if not key.exists():
        fd = os.open(key, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600)
        with os.fdopen(fd,'w') as f: f.write(secrets.token_hex(48)+'\n')
    if key.is_symlink() or key.stat().st_nlink != 1 or key.stat().st_mode & 0o077 or key.stat().st_uid != 0:
        raise RuntimeError('backup_key_permissions')
    ghome = base/'gpg'; ghome.mkdir(mode=0o700)
    gpg = ['gpg','--homedir',str(ghome),'--batch','--yes','--pinentry-mode','loopback','--passphrase-file',str(key),'--no-symkey-cache']
    def encrypt_pipeline(producer, output, env=None):
        with (base/output).open('xb') as target:
            a = subprocess.Popen(producer, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            try:
                b = subprocess.run(gpg+['--symmetric','--cipher-algo','AES256'], stdin=a.stdout, stdout=target, stderr=subprocess.DEVNULL,timeout=300)
                a.stdout.close()
                if a.wait(timeout=30) or b.returncode:raise RuntimeError('encrypted_backup_failed')
            finally:
                if a.poll() is None:a.kill();a.wait()
    STAGE = 'source_fingerprints'
    before_files = files_state(); before = fingerprints(source)
    required = sum(v[1] for v in before_files.values() if v[0]=='file') + metadata['database']['database_size_bytes']*6
    if shutil.disk_usage(base).free < required + 2*1024**3:
        raise RuntimeError('backup_capacity_insufficient')
    STAGE = 'encrypted_dump'
    encrypt_pipeline(['/usr/sbin/runuser','-u','postgres','--',BIN+'pg_dump','-Fc','--lock-wait-timeout=3s'], 'database.dump.gpg', source)
    # Snapshot a bounded set of task-owned files. tar never follows symlinks.
    STAGE = 'encrypted_files'
    encrypt_pipeline(['tar','-C','/','-czf','-',*[p.lstrip('/') for p in SOURCES], *['etc/systemd/system/'+u for u in UNITS]], 'files.tar.gz.gpg')
    snapshots = {}
    for unit in UNITS:
        p = command(['systemctl','show',unit,'--property=MainPID','--value']).decode().strip()
        snapshots[unit] = {'environment':Path('/proc/'+p+'/environ').read_bytes().decode(errors='strict').split('\0'), 'pid':int(p)}
    private = json.dumps({'source_verification':before,'files':before_files,'runtime':snapshots}).encode()
    (base/'verification.json.gpg').write_bytes(command(gpg+['--symmetric','--cipher-algo','AES256'],data=private))
    # A genuinely separate, private no-TCP PostgreSQL instance. No app/scheduler.
    STAGE = 'prepare_isolated_instance'
    restore_parent = Path('/var/lib/yanlan-v03-private-restore')
    restore_parent.mkdir(mode=0o710,exist_ok=True)
    account = pwd.getpwnam('postgres');os.chown(restore_parent,0,account.pw_gid);restore_parent.chmod(0o710)
    restore = restore_parent/stamp;restore.mkdir(mode=0o700);os.chown(restore,account.pw_uid,account.pw_gid)
    data = restore/'data'; socket = restore/'socket';socket.mkdir(mode=0o700);os.chown(socket,account.pw_uid,account.pw_gid)
    plain = restore/'files';plain.mkdir(mode=0o700) # root only; verified below then retained private
    pguser = ['/usr/sbin/runuser','-u','postgres','--']
    command(pguser+[BIN+'initdb','-D',str(data),'--encoding=UTF8','--no-locale','--auth-local=peer','--auth-host=reject'])
    running = False
    try:
        command(pguser+[BIN+'pg_ctl','-D',str(data),'-l',str(restore/'server.log'),'-o',"-c listen_addresses='' -c unix_socket_directories='"+str(socket)+"' -c unix_socket_permissions=0700 -c port=55478",'-w','start']);running=True
        dst = dict(source, PGHOST=str(socket), PGPORT='55478',PGDATABASE='postgres',PGOPTIONS='-c statement_timeout=120000')
        STAGE = 'restore_roles'
        role = metadata['database']['application_role']
        pg(dst, 'CREATE ROLE '+ident(role)+' NOLOGIN;')
        pg(dst,'CREATE DATABASE yanlan_private_restore TEMPLATE template0 ENCODING \'UTF8\';')
        dst['PGDATABASE']='yanlan_private_restore'
        STAGE = 'decrypt_and_restore'
        decrypt = subprocess.Popen(gpg+['--decrypt',str(base/'database.dump.gpg')],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        try:
            result = subprocess.run(pguser+[BIN+'pg_restore','--exit-on-error','--dbname',dst['PGDATABASE']],env=dst,stdin=decrypt.stdout,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=300)
            decrypt.stdout.close()
            if result.returncode or decrypt.wait(timeout=10):raise RuntimeError('isolated_restore_failed')
        finally:
            if decrypt.poll() is None:decrypt.kill();decrypt.wait()
        STAGE = 'restore_fingerprints'
        restored = fingerprints(dst)
        if restored != before:raise RuntimeError('restored_data_or_acl_mismatch')
        if pg(dst,"SELECT count(*) FROM pg_constraint WHERE contype='f' AND NOT convalidated").strip()!=b'0':raise RuntimeError('foreign_keys_not_validated')
        STAGE = 'restore_files'
        archive = command(gpg+['--decrypt',str(base/'files.tar.gz.gpg')])
        command(['tar','-C',str(plain),'--no-same-owner','-xzf','-'],data=archive)
        for original, value in before_files.items():
            p = plain/original.lstrip('/')
            if value[0]=='file' and (not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest()!=value[2]):raise RuntimeError('file_restore_mismatch')
            if value[0]=='symlink' and (not p.is_symlink() or os.readlink(p)!=value[1]):raise RuntimeError('symlink_restore_mismatch')
        STAGE = 'final_drift_check'
        idle(source)
        if fingerprints(source)!=before or files_state()!=before_files:
            raise RuntimeError('live_data_changed_during_backup')
        if any(int(command(['systemctl','show',u,'--property=MainPID','--value']).strip())!=v['pid'] for u,v in snapshots.items()):raise RuntimeError('process_changed')
        receipt={'utc':stamp,'encrypted_backup':True,'separate_instance_restore':True,'no_tcp':True,'all_table_multisets_and_acl_match':True,'validated_foreign_keys':True,'restored_tables':len(before['tables']),'restored_files':len(before_files),'live_drift_check':True,'production_database_writes':False,'restore_stopped':True}
        (base/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
        print(json.dumps(receipt))
    finally:
        if running:command(pguser+[BIN+'pg_ctl','-D',str(data),'-m','fast','-w','stop'])


if __name__=='__main__':
    try:main()
    except Exception as error:
        # No exception strings, SQL/rows or subprocess stderr in terminal/logs.
        print(json.dumps({'backup_restore_verified':False,'error_type':type(error).__name__,'stage':STAGE}),file=sys.stderr)
        sys.exit(2)
