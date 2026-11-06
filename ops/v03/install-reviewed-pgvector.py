#!/usr/bin/env python3
"""One reviewed PG16 module only, no repository configuration or PG upgrade.
Requires a completed encrypted backup/independent restore from this release.
The official Jammy binary is intentionally explicit: its LLVM15 bitcode was
validated on the existing Noble PG16/LLVM17 build in an independent instance.
Never substitutes the incompatible Noble/LLVM19 build or ignores dependencies.
"""
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

VERSION = '0.8.7-1.pgdg22.04+1'
SHA256 = '57cfb7332d21d96605d14c40131628742fc01005e2bac0051574f31166f8a19d'

def run(args, **kwargs):
    p = subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=120,**kwargs)
    if p.returncode:raise RuntimeError('command_failed')
    return p.stdout.decode()

def pids():
    names = [line.split()[0] for line in run(['systemctl','list-units','--type=service','--state=running','--plain','--no-legend']).splitlines() if line.split()]
    return {name:run(['systemctl','show',name,'--property=MainPID','--value']).strip() for name in names}

def main():
    if os.geteuid()!=0 or len(sys.argv)!=3:raise RuntimeError('root_and_explicit_receipt_and_deb_required')
    os.umask(0o077)
    receipt=Path(sys.argv[1]).resolve();root=Path('/var/backups/yanlan-v03-memory-v2')
    if receipt.name!='receipt.json' or receipt.parent.parent!=root or receipt.stat().st_uid!=0 or receipt.stat().st_mode&0o077:raise RuntimeError('untrusted_backup_receipt')
    evidence=json.loads(receipt.read_text())
    for key in ['encrypted_backup','separate_instance_restore','no_tcp','all_table_multisets_and_acl_match','validated_foreign_keys','live_drift_check','restore_stopped']:
        if evidence.get(key) is not True:raise RuntimeError('backup_restore_incomplete')
    age=(datetime.datetime.now(datetime.timezone.utc)-datetime.datetime.strptime(evidence['utc'],'%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc)).total_seconds()
    if not 0<=age<3600:raise RuntimeError('backup_too_old')
    package=Path(sys.argv[2]).resolve()
    payload=package.read_bytes()
    if hashlib.sha256(payload).hexdigest()!=SHA256:raise RuntimeError('package_digest_mismatch')
    spec=importlib.util.spec_from_file_location('probe',Path(__file__).with_name('memory-v2-release-preflight.py'))
    probe=importlib.util.module_from_spec(spec);spec.loader.exec_module(probe)
    state=probe.collect()
    if probe.assess(state,Path(__file__).resolve().parents[2])!=['PGVECTOR_UNAVAILABLE']:raise RuntimeError('production_state_changed')
    if run(['dpkg','--audit']).strip():raise RuntimeError('dpkg_not_clean')
    # APT receives an immutable root-owned copy. No trust/allow-unauthenticated flags.
    folder=Path('/var/cache/yanlan-reviewed-packages');folder.mkdir(mode=0o755,exist_ok=True)
    target=folder/('postgresql-16-pgvector_'+VERSION+'_amd64.deb')
    if target.exists():raise RuntimeError('package_staging_exists')
    target.write_bytes(payload);target.chmod(0o644)
    if hashlib.sha256(target.read_bytes()).hexdigest()!=SHA256:raise RuntimeError('staging_changed')
    plan=run(['apt-get','-s','--no-install-recommends','--no-remove','--no-upgrade','install',str(target)])
    actions=[l for l in plan.splitlines() if l.startswith(('Inst ','Remv ','Conf '))]
    if len(actions)!=2 or not actions[0].startswith('Inst postgresql-16-pgvector ('+VERSION+' ') or not actions[1].startswith('Conf postgresql-16-pgvector ('+VERSION+' '):raise RuntimeError('package_plan_changed')
    before=pids();pg_binary=hashlib.sha256(Path('/usr/lib/postgresql/16/bin/postgres').read_bytes()).hexdigest()
    installed=run(['dpkg-query','-W','-f=${Package} ${Version}\n']).splitlines()
    env=dict(os.environ,DEBIAN_FRONTEND='noninteractive',NEEDRESTART_SUSPEND='1',NEEDRESTART_MODE='l')
    # Existing official apt hook explicitly honors NEEDRESTART_SUSPEND. The
    # common PostgreSQL trigger updates dictionaries then exits without restart.
    run(['apt-get','--yes','--no-install-recommends','--no-remove','--no-upgrade','install',str(target)],env=env)
    after=pids()
    if any(after.get(k)!=v for k,v in before.items()):raise RuntimeError('running_service_pid_changed')
    if hashlib.sha256(Path('/usr/lib/postgresql/16/bin/postgres').read_bytes()).hexdigest()!=pg_binary:raise RuntimeError('pg_binary_changed')
    delta=set(run(['dpkg-query','-W','-f=${Package} ${Version}\n']).splitlines())-set(installed)
    if delta!={'postgresql-16-pgvector '+VERSION} or run(['dpkg','--audit']).strip():raise RuntimeError('unexpected_package_change')
    report={'version':VERSION,'sha256':SHA256,'only_module_added':True,'all_previous_running_service_pids_unchanged':True,'postgres_binary_unchanged':True,'no_repository_added':True,'no_database_migration':True,'backup_receipt_verified':True}
    (receipt.parent/'module-install.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report))

if __name__=='__main__':
    try:main()
    except Exception as e:
        # Fixed exception class only: apt/config paths or private values never print.
        print(json.dumps({'module_install_verified':False,'error_type':type(e).__name__}),file=sys.stderr);sys.exit(2)
