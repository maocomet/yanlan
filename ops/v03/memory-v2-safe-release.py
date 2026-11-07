#!/usr/bin/env python3
"""One-off, fail-closed Yanlan joint release. Never downgrades schema/data.
--prepare stages a root-owned immutable artifact only. --apply requires exact
HEAD CI, a recent verified encrypted backup and same-code local rehearsal.
On a post-migration failure use the tested current-schema read-only entry,
never old code or an old database. Only the task-owned idle Worker may restart because Requires=backend; no independent Worker, proxy, DNS or PG restart.
"""
import hashlib
import http.client
import socket
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

ROOT=Path(__file__).resolve().parents[2]
INSTALL=Path('/opt/yanlan-v03')
BACKEND='yanlan-v03-preview.service'
FRONTEND='yanlan-paper-ui-review.service'
OWN_WORKER='yanlan-v03-worker-preview.service'
BASE='fa1eebf2c4b42ec79fee7a2973b7542037c49d0b'
READER='yanlan_memory_reader_v2';WORKER='yanlan_memory_worker_v2'
STAGE='initial_checks'
DROPIN='~yanlan-memory-v2-release.conf'

def run(args, *, env=None, data=None, timeout=180):
    p=subprocess.run(args,input=data,env=env,cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=timeout)
    if p.returncode:raise RuntimeError('command_failed')
    return p.stdout

def module(filename):
    spec=importlib.util.spec_from_file_location(filename.replace('-','_'),Path(__file__).with_name(filename+'.py'))
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m

def verify_source(sha):
    if not re.fullmatch('[a-f0-9]{40}',sha) or run(['git','rev-parse','HEAD']).decode().strip()!=sha:raise RuntimeError('source_sha_mismatch')
    run(['git','merge-base','--is-ancestor',BASE,sha])
    run(['git','diff','--quiet','HEAD','--','src','ui','prototypes','apps','drizzle','ops','tests','scripts','package.json','package-lock.json','.github'])
    if (INSTALL/'OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise RuntimeError('ownership_mismatch')

def manifest(folder):
    return {str(p.relative_to(folder)):hashlib.sha256(p.read_bytes()).hexdigest() for p in folder.rglob('*') if p.is_file() and p.name!='release-manifest.json'}

def stage_artifact(sha):
    verify_source(sha);target=INSTALL/'releases'/sha
    if target.exists():
        m=json.loads((target/'release-manifest.json').read_text())
        if m['sha']!=sha or m['files']!=manifest(target):raise RuntimeError('immutable_artifact_mismatch')
        return target
    node=unit_command(BACKEND,'dist/server/index.js')
    for config in ('tsconfig.json','tsconfig.scripts.json'):
        run(['/usr/sbin/runuser','-u','codexdev','--',node,str(ROOT/'node_modules/typescript/bin/tsc'),'-p',config],timeout=300)
    verify_source(sha)
    if not (ROOT/'dist/server/read-only-entry.js').is_file():raise RuntimeError('build_and_compatible_fallback_required')
    target.mkdir(mode=0o755)
    archive=run(['git','archive','--format=tar',sha]);run(['tar','-C',str(target),'-xf','-'],data=archive)
    shutil.copytree(ROOT/'dist',target/'dist');shutil.copytree(ROOT/'node_modules',target/'node_modules',symlinks=True)
    for name in ['src/cc-worker','src/mcp-bridge']:
        run(['git','diff','--quiet','7a9088b4137334951a1e52a411d32d0115d2009c',sha,'--',name])
    for directory,dirs,files in os.walk(target):
        os.chmod(directory,0o755)
        for name in files:
            p=Path(directory)/name
            if not p.is_symlink():p.chmod(p.stat().st_mode&0o555|0o444)
    (target/'DEPLOYED_COMMIT').write_text(sha+'\n')
    m={'sha':sha,'current_schema_fallback':'dist/server/read-only-entry.js','files':manifest(target)}
    (target/'release-manifest.json').write_text(json.dumps(m)+'\n')
    return target

def current():
    pid=run(['systemctl','show',BACKEND,'--property=MainPID','--value']).decode().strip()
    raw=dict(x.split(b'=',1) for x in Path('/proc/'+pid+'/environ').read_bytes().split(b'\0') if b'=' in x)
    probe=module('memory-v2-release-preflight')
    env=probe.connection_environment(raw[b'DATABASE_URL'].decode())
    env.update(PGUSER='postgres',PGPASSWORD='',PGOPTIONS='-c statement_timeout=120000')
    return env,raw,run(['systemctl','show',BACKEND,'--property=User','--value']).decode().strip()

def effective_environment(unit):
    values={}
    for item in shlex.split(run(['systemctl','show',unit,'--property=Environment','--value']).decode()):
        if '=' in item:
            key,value=item.split('=',1);values[key]=value
    listing=run(['systemctl','show',unit,'--property=EnvironmentFiles','--value']).decode().strip()
    files=re.findall(r'([^\s]+) \(ignore_errors=(yes|no)\)',listing)
    if listing and not files:raise RuntimeError('environment_file_syntax_unreviewed')
    for name,optional in files:
        p=Path(name)
        if not p.is_file():
            if optional=='yes':continue
            raise RuntimeError('environment_file_missing')
        for line in p.read_text().splitlines():
            text=line.strip()
            if not text or text.startswith('#'):continue
            if '=' not in text:raise RuntimeError('environment_file_syntax_unreviewed')
            key,value=text.split('=',1);parts=shlex.split(value,comments=False)
            if len(parts)>1:raise RuntimeError('environment_file_syntax_unreviewed')
            values[key]=parts[0] if parts else ''
    return values

def validate_pending_environment(unit,raw,keys):
    configured=effective_environment(unit)
    for key in keys:
        actual=raw.get(key.encode())
        if (actual.decode() if actual is not None else None)!=configured.get(key):raise RuntimeError('pending_identity_or_data_config_change')

def worker_state():
    pid=run(['systemctl','show',OWN_WORKER,'--property=MainPID','--value']).decode().strip()
    raw=dict(x.split(b'=',1) for x in Path('/proc/'+pid+'/environ').read_bytes().split(b'\0') if b'=' in x)
    keys=['CLAUDE_BINARY','CLAUDE_CODE_VERSION','CLAUDE_CONFIG_DIR','CC_WORKDIR','CC_PRIVATE_TEMP_DIR','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','CLAUDE_CODE_OAUTH_TOKEN','CC_SERVICE_TOKEN','YANLAN_TOOL_RUNTIME_TOKEN']
    validate_pending_environment(OWN_WORKER,raw,keys)
    connection=http.client.HTTPConnection('localhost',timeout=3)
    def connect():
        connection.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);connection.sock.settimeout(3);connection.sock.connect(raw[b'CC_WORKER_SOCKET'].decode())
    connection.connect=connect
    try:
        connection.request('GET','/v1/status');response=connection.getresponse();value=json.loads(response.read(8192))
        if response.status!=200 or value.get('active_runs')!=0:raise RuntimeError('own_worker_not_idle')
        connection.request('GET','/readyz');response=connection.getresponse();response.read(8192)
        if response.status!=200:raise RuntimeError('own_worker_not_ready')
    finally:connection.close()
    keys=['CLAUDE_BINARY','CLAUDE_CODE_VERSION','CLAUDE_CONFIG_DIR','CC_WORKDIR','CC_PRIVATE_TEMP_DIR','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','CLAUDE_CODE_OAUTH_TOKEN','CC_SERVICE_TOKEN','YANLAN_TOOL_RUNTIME_TOKEN']
    return {k:raw.get(k.encode()) for k in keys}

def ci(sha):
    rows=json.loads(run(['/usr/sbin/runuser','-u','codexdev','--','gh','run','list','--repo','maocomet/yanlan','--commit',sha,'--limit','30','--json','workflowName,status,conclusion,headSha,databaseId']))
    needed=['Memory v2 and performance unified acceptance','Memory production read-only preflight safety']
    result=[]
    for name in needed:
        found=[x for x in rows if x['workflowName']==name and x['headSha']==sha and x['status']=='completed' and x['conclusion']=='success']
        if not found:raise RuntimeError('exact_head_ci_required')
        result.append(found[0]['databaseId'])
    return result

def backup_receipt(stamp):
    if not re.fullmatch('[0-9]{8}T[0-9]{6}Z',stamp):raise RuntimeError('invalid_backup_reference')
    root=Path('/var/backups/yanlan-v03-memory-v2')/stamp
    p=root/'receipt.json';r=json.loads(p.read_text())
    if p.stat().st_uid!=0 or p.stat().st_mode&0o077 or time.time()-p.stat().st_mtime>900:raise RuntimeError('recent_private_backup_required')
    for key in ['encrypted_backup','separate_instance_restore','all_table_multisets_and_acl_match','validated_foreign_keys','live_drift_check','restore_stopped']:
        if r.get(key) is not True:raise RuntimeError('backup_not_verified')
    return root

def protect_auth(backup,env,private):
    paths=json.loads(backup.pg(env,"SELECT json_build_array(current_setting('hba_file'),current_setting('ident_file'))"))
    payload=json.dumps({p:Path(p).read_text() for p in paths}).encode()
    args=['gpg','--homedir',str(private/'gpg'),'--batch','--yes','--pinentry-mode','loopback','--passphrase-file','/root/.yanlan-secrets/memory-v2-backup-passphrase','--no-symkey-cache','--symmetric','--cipher-algo','AES256']
    path=private/'auth-before.json.gpg'
    if path.exists():raise RuntimeError('auth_snapshot_exists')
    path.write_bytes(run(args,data=payload));path.chmod(0o600)

def unit_command(unit,ending):
    body=(Path('/etc/systemd/system')/unit).read_text()
    lines=[l for l in body.splitlines() if l.startswith('ExecStart=')]
    if len(lines)!=1:raise RuntimeError('unexpected_unit_entry')
    m=re.fullmatch(r'ExecStart=(/[^ ]+/node) (/[^ ]+/'+re.escape(ending)+')',lines[0])
    if not m:raise RuntimeError('unreviewed_unit_entry')
    return m.group(1)

def verify_units(target,sha):
    for unit,ending in [(BACKEND,'dist/server/index.js'),(BACKEND,'dist/server/read-only-entry.js'),(OWN_WORKER,'dist/cc-worker/main.js'),(FRONTEND,'prototypes/paper-ui-review/serve.mjs')]:
        node=unit_command(unit,{BACKEND:'dist/server/index.js',OWN_WORKER:'dist/cc-worker/main.js',FRONTEND:'prototypes/paper-ui-review/serve.mjs'}[unit])
        original=(Path('/etc/systemd/system')/unit).read_text()
        body='\n'.join(l for l in original.splitlines() if not l.startswith(('ExecStart=','WorkingDirectory=','Environment=BUILD_ID=')))+'\n'
        body=body.replace('[Service]','[Service]\nWorkingDirectory='+str(target)+'\nExecStart='+node+' '+str(target/ending)+'\nEnvironment=BUILD_ID='+sha,1)
        with tempfile.TemporaryDirectory(prefix='yanlan-release-unit-check-') as directory:
            candidate=Path(directory)/unit;candidate.write_text(body)
            run(['systemd-analyze','verify',str(candidate)])

def effective_entry(unit,entry,sha):
    """Check systemd's merged command, including all inherited drop-ins."""
    command=run(['systemctl','show',unit,'--property=ExecStart','--value']).decode()
    directory=run(['systemctl','show',unit,'--property=WorkingDirectory','--value']).decode().strip()
    if set(re.findall(r'\b[a-f0-9]{40}\b',command))!={sha} or str(entry) not in command or directory!=str(entry.parents[2]):
        raise RuntimeError('effective_entry_overridden')

def frontend_ready(sha):
    for _ in range(50):
        try:
            with urllib.request.urlopen('http://127.0.0.1:4526/connection-check-v2',timeout=2) as response:
                if response.status==200 and sha.encode() in response.read(131072):return
        except Exception:pass
        time.sleep(.2)
    raise RuntimeError('frontend_resource_sha_not_ready')

def set_entry(unit,entry,sha,credentials=False):
    node=unit_command(unit,{BACKEND:'dist/server/index.js',OWN_WORKER:'dist/cc-worker/main.js',FRONTEND:'prototypes/paper-ui-review/serve.mjs'}[unit])
    folder=Path('/etc/systemd/system')/(unit+'.d');folder.mkdir(mode=0o755,exist_ok=True)
    p=folder/DROPIN
    if p.exists() and not p.read_text().startswith('# Yanlan memory v2 reviewed release\n'):raise RuntimeError('foreign_dropin')
    body='# Yanlan memory v2 reviewed release\n[Service]\nWorkingDirectory='+str(entry.parents[2] if unit==BACKEND else entry.parents[2])+'\nExecStart=\nExecStart='+node+' '+str(entry)+'\nEnvironment=BUILD_ID='+sha+'\n'
    if credentials:body+='EnvironmentFile=/etc/yanlan-v03/memory-v2-checkup.env\n'
    p.write_text(body);p.chmod(0o644)

def ready(port,readonly=False):
    for _ in range(50):
        try:
            with urllib.request.urlopen('http://127.0.0.1:'+str(port)+'/healthz',timeout=2) as r:
                value=json.loads(r.read(16384))
                if r.status==200 and (not readonly or value.get('mode')=='read-only'):return
        except Exception:pass
        time.sleep(0.2)
    raise RuntimeError('backend_not_healthy')

def protected(backup,env,columns=None):
    # Old columns only: new lifecycle metadata must not disguise old body/history edits.
    tables=['managed_memory','memory_append_v03','memory_revision_v03','memory_mutation_v03','cc_session_binding','context_epoch_v1','conversation']
    if columns is None:
        columns={t:json.loads(backup.pg(env,"SELECT json_agg(column_name ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='public' AND table_name='"+t+"'")) for t in tables}
    result={}
    for t,cols in columns.items():
        if not cols:raise RuntimeError('protected_table_missing')
        names=','.join('"'+c.replace('"','""')+'"' for c in cols)
        result[t]=json.loads(backup.pg(env,"SELECT json_build_object('n',count(*),'hash',md5(coalesce(string_agg(v,E'\\n' ORDER BY v),''))) FROM (SELECT row_to_json(x)::text v FROM (SELECT "+names+' FROM '+t+')x)y'))
    return columns,result

def apply(sha,stamp):
    global STAGE
    verify_source(sha);ci_ids=ci(sha);target=stage_artifact(sha);private=backup_receipt(stamp)
    verify_units(target,sha)
    evidence=json.loads((ROOT/'reports/memory-perf-production-release-resume-20261106/evidence/isolated-rehearsal.json').read_text())
    for relative,digest in evidence['source_file_hashes'].items():
        if hashlib.sha256((ROOT/relative).read_bytes()).hexdigest()!=digest:raise RuntimeError('rehearsal_source_changed')
    probe=module('memory-v2-release-preflight');before=probe.collect()
    if probe.assess(before,ROOT):raise RuntimeError('production_preflight_not_clear')
    backup=module('memory-v2-private-backup');gate=module('memory-v2-write-gate');auth=module('memory-v2-local-auth');sql=module('memory-v2-release-sql')
    env,raw,os_user=current();database=env['PGDATABASE'];app_role=before['database']['application_role']
    validate_pending_environment(BACKEND,raw,['DATABASE_URL','AUTH_TOKEN','AUTH_TOKEN_PREVIOUS','SECRET_MASTER_KEY','YANLAN_TOOL_RUNTIME_TOKEN','YANLAN_ATTACHMENT_DIR','AVATAR_DATA_DIR','PORT','HOST'])
    backup.idle(env);worker_before=worker_state()
    soon=backup.pg(env,"SELECT (SELECT count(*) FROM wakeup_plan_v1 WHERE enabled AND deleted_at IS NULL AND next_at<=now()+interval '2 minutes')+(SELECT count(*) FROM wakeup_run_v1 WHERE status IN ('queued','waiting') AND available_at<=now()+interval '2 minutes')+(SELECT count(*) FROM reading_work_v1 WHERE status='queued' AND available_at<=now()+interval '2 minutes')").strip()
    if soon!=b'0':raise RuntimeError('no_safe_schedule_window')
    start_time=backup.pg(env,'SELECT pg_postmaster_start_time()')
    other=module('install-reviewed-pgvector').pids()
    protected_columns,protected_before=protected(backup,env)
    protect_auth(backup,env,private)
    applied=[(x['hash'],x['created_at']) for x in before['migration_journal']]
    transaction=sql.transaction(ROOT,applied,app_role,READER,WORKER).replace('CURRENT_DATABASE_PLACEHOLDER',sql.ident(database))
    port=int(raw.get(b'PORT',b'4503'));guard=False;changed=False;stopped=False
    try:
        STAGE='short_write_gate';backup.pg(env,gate.INSTALL);guard=True
        STAGE='stop_idle_backend';run(['systemctl','stop',BACKEND]);stopped=True
        STAGE='atomic_schema_and_grants';backup.pg(env,transaction);changed=True
        STAGE='restricted_local_auth';auth_report=auth.apply(backup,env,os_user,database,READER,WORKER,private)
        for role in (READER,WORKER):
            child=dict(env,PGUSER=role,PGPASSWORD='')
            values=json.loads(backup.command(['/usr/sbin/runuser','-u',os_user,'--',backup.BIN+'psql','-XqAt','-v','ON_ERROR_STOP=1','-c',"SELECT json_build_object('memory_write',has_table_privilege(current_user,'managed_memory','INSERT,UPDATE,DELETE'),'chat_write',has_table_privilege(current_user,'generation','INSERT,UPDATE,DELETE'),'state_write',has_table_privilege(current_user,'memory_check_run_v2','UPDATE'))"],env=child))
            if values['memory_write'] or values['chat_write'] or values['state_write']!=(role==WORKER):raise RuntimeError('restricted_role_privilege_mismatch')
        _,protected_after=protected(backup,env,protected_columns)
        if protected_after!=protected_before:raise RuntimeError('protected_data_changed')
        # Exact independent principals; no role membership or password is introduced.
        urls={}
        for key,role in [('MEMORY_CHECK_READER_DATABASE_URL',READER),('MEMORY_CHECK_WORKER_DATABASE_URL',WORKER)]:
            urls[key]='postgresql:///'+urllib.parse.quote(database,safe='')+'?'+urllib.parse.urlencode({'host':env['PGHOST'],'port':env['PGPORT'],'user':role})
        cfg=Path('/etc/yanlan-v03/memory-v2-checkup.env')
        if cfg.exists():raise RuntimeError('checkup_config_exists')
        cfg.write_text(''.join(k+'='+v+'\n' for k,v in urls.items()));cfg.chmod(0o600)
        STAGE='new_backend';set_entry(BACKEND,target/'dist/server/index.js',sha,True)
        set_entry(OWN_WORKER,target/'dist/cc-worker/main.js',sha)
        run(['systemctl','daemon-reload'])
        effective_entry(BACKEND,target/'dist/server/index.js',sha)
        effective_entry(OWN_WORKER,target/'dist/cc-worker/main.js',sha)
        run(['systemctl','start',BACKEND]);ready(port)
        run(['systemctl','start',OWN_WORKER])
        for _ in range(30):
            try:
                if worker_state()!=worker_before:raise RuntimeError('worker_identity_or_proxy_changed')
                break
            except (FileNotFoundError,ConnectionError,OSError):time.sleep(0.2)
        else:raise RuntimeError('own_worker_not_ready')
        with urllib.request.urlopen('http://127.0.0.1:'+str(port)+'/readyz',timeout=3) as response:
            if response.status!=200:raise RuntimeError('backend_not_ready')
        if backup.pg(env,'SELECT count(*) FROM drizzle.__drizzle_migrations').strip()!=b'41':raise RuntimeError('migration_journal_changed')
        STAGE='new_frontend';set_entry(FRONTEND,target/'prototypes/paper-ui-review/serve.mjs',sha)
        run(['systemctl','daemon-reload']);effective_entry(FRONTEND,target/'prototypes/paper-ui-review/serve.mjs',sha)
        run(['systemctl','restart',FRONTEND]);frontend_ready(sha)
        fresh=probe.collect()
        for unit in (BACKEND,FRONTEND,OWN_WORKER):
            actual=next(x for x in fresh['units'] if x['unit']==unit)
            if actual['actual_process_path_shas']!=[sha] or actual['state']!='active':raise RuntimeError('running_artifact_mismatch')
        if not all(fresh['restricted_connections_configured'].values()):raise RuntimeError('restricted_connections_not_loaded')
        expected_journal=json.loads((ROOT/'drizzle/meta/_journal.json').read_text())['entries']
        expected_pairs=[(hashlib.sha256((ROOT/'drizzle'/(x['tag']+'.sql')).read_bytes()).hexdigest(),x['when']) for x in expected_journal]
        if [(x['hash'],x['created_at']) for x in fresh['migration_journal']]!=expected_pairs:raise RuntimeError('full_journal_mismatch')

        after=module('install-reviewed-pgvector').pids()
        if any(after.get(k)!=v for k,v in other.items() if k not in (BACKEND,FRONTEND,OWN_WORKER)):raise RuntimeError('unrelated_service_changed')
        if backup.pg(env,'SELECT pg_postmaster_start_time()')!=start_time:raise RuntimeError('shared_pg_restarted')
        flags=backup.pg(env,"SELECT (SELECT count(*) FROM memory_retrieval_config_v2 WHERE mode<>'off' OR consents<>'{}'::jsonb)+(SELECT count(*) FROM memory_check_config_v2 WHERE enabled)").strip()
        if flags!=b'0':raise RuntimeError('new_outbound_not_off')
        STAGE='finish_gate_idle';backup.idle(env);worker_state()
        # Remove maintenance DDL while only the task-owned app is quiescent.
        # Never increase lock timeouts or terminate shared database sessions.
        run(['systemctl','stop',FRONTEND]);run(['systemctl','stop',BACKEND])
        STAGE='finish_gate_remove';backup.pg(env,gate.REMOVE);guard=False
        STAGE='finish_gate_restart';run(['systemctl','start',BACKEND]);ready(port)
        run(['systemctl','start',OWN_WORKER])
        for _ in range(50):
            try:
                identity=worker_state()
                if identity!=worker_before:raise RuntimeError('worker_identity_or_proxy_changed')
                break
            except (FileNotFoundError,ConnectionError,OSError):time.sleep(.2)
        else:raise RuntimeError('own_worker_not_ready')
        run(['systemctl','start',FRONTEND]);frontend_ready(sha)
        fresh=probe.collect()
        if any(next(x for x in fresh['units'] if x['unit']==unit)['actual_process_path_shas']!=[sha] for unit in (BACKEND,FRONTEND,OWN_WORKER)):
            raise RuntimeError('final_running_artifact_mismatch')
        receipt={'deployed':True,'sha':sha,'frontend_sha':sha,'backend_sha':sha,'worker_sha':next(x['actual_process_path_shas'][0] for x in fresh['units'] if x['unit']=='yanlan-v03-worker-preview.service'),'migrations':41,'vector':'0.8.7','ci_runs':ci_ids,'protected_original_rows_unchanged':True,'shared_pg_not_restarted':True,'unrelated_service_pids_unchanged':True,'new_outbound_and_checkup_off':True,'own_worker_idle_dependency_restart':True,'claude_identity_version_and_proxy_unchanged':True,'auth':auth_report,'backup_and_separate_restore_verified':True,'paid_smoke_calls':0}
        (private/'release-receipt.json').write_text(json.dumps(receipt,indent=2)+'\n');print(json.dumps(receipt))
    except Exception as original_error:
        failed_stage=STAGE
        reason=str(original_error)
        print(json.dumps({'failed_stage':failed_stage,'error_type':type(original_error).__name__,'reason_code':reason if re.fullmatch('[a-z_]{3,90}',reason) else 'protected_operation_failed','data_restored_from_old_backup':False}),file=sys.stderr)
        if changed:
            STAGE='compatible_readonly_fallback'
            set_entry(BACKEND,target/'dist/server/read-only-entry.js',sha,False)
            run(['systemctl','daemon-reload']);effective_entry(BACKEND,target/'dist/server/read-only-entry.js',sha)
            run(['systemctl','restart',BACKEND]);ready(port,True)
            run(['systemctl','start',FRONTEND])
            # Keep generation gate while degraded. No old dump/code/schema rollback.
            print(json.dumps({'deployed':False,'safe_readonly_fallback':True,'new_data_preserved':True}),file=sys.stderr)
        else:
            if guard:backup.pg(env,gate.REMOVE)
            if stopped:run(['systemctl','start',BACKEND,OWN_WORKER])
        raise

if __name__=='__main__':
    try:
        if os.geteuid()!=0:raise RuntimeError('existing_authorized_root_required')
        os.umask(0o077)
        if len(sys.argv)==3 and sys.argv[1]=='--prepare':
            target=stage_artifact(sys.argv[2]);verify_units(target,sys.argv[2]);print(json.dumps({'staged':True,'sha':sys.argv[2],'deployed':False}))
        elif len(sys.argv)==4 and sys.argv[1]=='--apply':apply(sys.argv[2],sys.argv[3])
        else:raise RuntimeError('explicit_prepare_or_apply_required')
    except Exception as e:
        print(json.dumps({'release_completed':False,'stage':STAGE,'error_type':type(e).__name__,'reason_code':str(e) if isinstance(e,RuntimeError) and re.fullmatch('[a-z_]{3,90}',str(e)) else 'protected_operation_failed'}),file=sys.stderr);sys.exit(2)
