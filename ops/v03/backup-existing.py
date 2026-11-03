#!/usr/bin/env python3
"""Root-only, Yanlan-scoped online backup and isolated restore verification. Never prints data or credentials."""
import os, pathlib, subprocess, json, hashlib, datetime
if os.geteuid()!=0:raise SystemExit('root required')
os.umask(0o077)
base=pathlib.Path('/var/backups/yanlan/v03-preparation-20261016-r2')
if base.exists():raise SystemExit('STOP: backup target already exists; inspect existing receipt instead of overwriting')
base.mkdir(mode=0o700)
def pg(args,**kwargs):
 if kwargs.pop('capture_output',False):kwargs['stdout']=subprocess.PIPE
 return subprocess.run(['runuser','-u','postgres','--',*args],check=True,stderr=subprocess.DEVNULL,**kwargs)
dump=base/'yanlan-staging.dump'
with dump.open('wb') as out:pg(['pg_dump','-Fc','--lock-wait-timeout=5s','yanlan_gate7_staging_test'],stdout=out)
pg(['pg_restore','--list'],stdin=dump.open('rb'),stdout=subprocess.DEVNULL)
subprocess.run(['tar','-C','/var/lib/yanlan-gate7','-czf',str(base/'attachments-avatars.tar.gz'),'attachments','avatars'],check=True,stderr=subprocess.DEVNULL)
subprocess.run(['tar','-tzf',str(base/'attachments-avatars.tar.gz')],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
target='yanlan_v03_restore_20261016_test'
exists=pg(['psql','-X','-At','-d','postgres','-c',f"SELECT count(*) FROM pg_database WHERE datname='{target}'"],capture_output=True,text=True).stdout.strip()
if exists!='0':raise SystemExit('STOP: restore database already exists')
pg(['createdb',target])
with dump.open('rb') as stream:pg(['pg_restore','--no-owner','--no-privileges','--exit-on-error','-d',target],stdin=stream,stdout=subprocess.DEVNULL)
query="SELECT (SELECT count(*) FROM drizzle.__drizzle_migrations),(SELECT count(*) FROM user_account),(SELECT count(*) FROM conversation),(SELECT count(*) FROM message),(SELECT count(*) FROM attachment_asset);"
counts=pg(['psql','-X','-At','-F','|','-d',target,'-c',query],capture_output=True,text=True).stdout.strip()
receipt={'time':datetime.datetime.now(datetime.timezone.utc).isoformat(),'source_database':'yanlan_gate7_staging_test','restore_database':target,'restore_metadata_counts':counts,'database_restore_verified':True,'files_archive_readable':True,'application_generation_tested':False,'old_release':os.path.realpath('/opt/yanlan/staging-current'),'files':[]}
for p in [dump,base/'attachments-avatars.tar.gz']:
 h=hashlib.sha256()
 with p.open('rb') as f:
  while chunk:=f.read(1024*1024):h.update(chunk)
 receipt['files'].append({'name':p.name,'bytes':p.stat().st_size,'sha256':h.hexdigest()})
(base/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
# Keep both backup and isolated restored database for review; no old resources are deleted.
print(json.dumps({'backup_directory':str(base),'database_restore_verified':True,'restore_database':target,'files_archive_readable':True}))
