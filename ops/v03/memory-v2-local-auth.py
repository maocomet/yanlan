#!/usr/bin/env python3
"""Exact local peer rules for two restricted roles, not a shared policy rewrite.
No passwords, TCP listener, pg_hba trust, OS users or privileged membership.
Only a release coordinator after gates may call apply(); pure plan is testable.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import time

MARKER='# Yanlan memory v2 exact local roles'
MAP='yanlan_memory_v2'

def token(value):
    if not re.fullmatch('[a-z][a-z0-9_-]{0,62}',value):raise ValueError('unsafe_auth_identifier')
    return value

def plan(hba, ident, database, os_user, reader, worker):
    for value in (database,os_user,reader,worker):token(value)
    if database in ('all','sameuser','samerole','samegroup','replication') or any(x in ('all','postgres') for x in (reader,worker)):raise ValueError('reserved_auth_identifier')
    if reader==worker:raise ValueError('distinct_roles_required')
    if MARKER in hba or MAP in ident:raise ValueError('existing_mapping_requires_review')
    rule=MARKER+'\nlocal '+database+' '+reader+','+worker+' peer map='+MAP+'\n'
    mapping='\n'+MARKER+'\n'+MAP+' '+os_user+' '+reader+'\n'+MAP+' '+os_user+' '+worker+'\n'
    return rule+hba, ident+mapping

def replace(path, body):
    path=Path(path);st=path.stat()
    if path.is_symlink() or not path.is_file():raise RuntimeError('auth_path_not_regular')
    temporary=path.with_name(path.name+'.yanlan-memory-v2-next')
    fd=os.open(temporary,os.O_CREAT|os.O_EXCL|os.O_WRONLY,st.st_mode&0o777)
    with os.fdopen(fd,'w') as f:f.write(body);f.flush();os.fsync(f.fileno())
    os.chown(temporary,st.st_uid,st.st_gid);os.replace(temporary,path)

def apply(backup, source_env, app_os_user, database, reader, worker, private_dir):
    # backup is the reviewed helper, whose pg() suppresses SQL/rows in logs.
    snapshot=Path(private_dir)/'auth-before.json.gpg'
    if not snapshot.is_file() or snapshot.stat().st_uid!=0 or snapshot.stat().st_mode&0o077:raise RuntimeError('encrypted_auth_backup_required')
    metadata=json.loads(backup.pg(source_env,"SELECT json_build_object('hba',current_setting('hba_file'),'ident',current_setting('ident_file'),'loaded',extract(epoch FROM pg_conf_load_time()),'pending',EXISTS(SELECT 1 FROM pg_settings WHERE pending_restart),'files',(SELECT json_agg(DISTINCT sourcefile) FROM pg_file_settings))"))
    if metadata['pending']:raise RuntimeError('pending_shared_pg_config')
    core={}
    for value in metadata['files'] or []:
        p=Path(value)
        if p.stat().st_mtime>float(metadata['loaded']):raise RuntimeError('unloaded_shared_config_change')
        core[p]=hashlib.sha256(p.read_bytes()).hexdigest()
    hba=Path(metadata['hba']);ident=Path(metadata['ident'])
    old_hba=hba.read_text();old_ident=ident.read_text()
    new_hba,new_ident=plan(old_hba,old_ident,database,app_os_user,reader,worker)
    # Caller persists original auth files encrypted before invoking apply().
    for p,digest in core.items():
        if hashlib.sha256(p.read_bytes()).hexdigest()!=digest:raise RuntimeError('shared_config_race')
    replaced=False
    try:
        replace(ident,new_ident);replace(hba,new_hba);replaced=True
        bad=backup.pg(source_env,"SELECT (SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL)+(SELECT count(*) FROM pg_ident_file_mappings WHERE error IS NOT NULL)").strip()
        if bad!=b'0':raise RuntimeError('peer_rules_invalid')
        for p,digest in core.items():
            if hashlib.sha256(p.read_bytes()).hexdigest()!=digest:raise RuntimeError('shared_config_race')
        if backup.pg(source_env,'SELECT pg_reload_conf()').strip()!=b't':raise RuntimeError('auth_reload_failed')
        # This reload does not restart shared PG; authenticate using the actual OS
        # service user and the independent roles, never SET ROLE as app/admin.
        for role in (reader,worker):
            child=dict(source_env,PGUSER=role,PGPASSWORD='',PGOPTIONS='-c statement_timeout=3000')
            ok=False
            for _ in range(20):
                try:
                    value=backup.command(['/usr/sbin/runuser','-u',app_os_user,'--',backup.BIN+'psql','-XqAt','-v','ON_ERROR_STOP=1','-c','SELECT current_user;'],env=child)
                    if value.strip()==role.encode():ok=True;break
                except RuntimeError:pass
                time.sleep(0.1)
            if not ok:raise RuntimeError('restricted_peer_auth_failed')
        return {'exact_local_database_only':True,'independent_session_authorization':True,'no_passwords':True,'original_rules_preserved':True,'no_tcp_changes':True,'shared_pg_restart':False}
    except Exception:
        # Even an intermediate file failure is reversible; no old rule is lost.
        if ident.read_text()!=old_ident:replace(ident,old_ident)
        if hba.read_text()!=old_hba:replace(hba,old_hba)
        if replaced:backup.pg(source_env,'SELECT pg_reload_conf()')
        raise
