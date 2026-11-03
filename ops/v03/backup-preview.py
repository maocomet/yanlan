#!/usr/bin/env python3
"""Root-only task-owned backups. No retention deletion; no credential/data output."""
import os,pathlib,subprocess,datetime,json,hashlib,sys,shutil,time
if os.geteuid()!=0:raise SystemExit('root required')
if pathlib.Path('/opt/yanlan-v03/OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown ownership')
os.umask(0o077)
stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
base=pathlib.Path('/var/backups/yanlan-v03')/stamp;base.mkdir(parents=True,mode=0o700,exist_ok=False)
def run(args,**kwargs):return subprocess.run(args,check=True,stderr=subprocess.DEVNULL,**kwargs)
def pg(args,**kwargs):return run(args,user='postgres',group='postgres',extra_groups=[],env={**os.environ,'PGHOST':'/run/postgresql','PGPASSFILE':'/dev/null','PGCONNECT_TIMEOUT':'5'},**kwargs)
dump=base/'database.dump'
if '--staged-dump' in sys.argv:
 staged=pathlib.Path('/var/lib/yanlan-v03-db-backup/current.dump')
 if not staged.is_file() or time.time()-staged.stat().st_mtime>300:raise SystemExit('fresh task-owned database export required')
 shutil.copyfile(staged,dump)
else:
 with dump.open('wb') as stream:pg(['pg_dump','-Fc','--lock-wait-timeout=5s','yanlan_v03_preview_test'],stdout=stream)
with dump.open('rb') as stream:run(['pg_restore','--list'],stdin=stream,stdout=subprocess.DEVNULL)
archive=base/'private-files.tar.gz'
paths=['var/lib/yanlan-v03/attachments','var/lib/yanlan-v03/avatars','var/lib/yanlan-v03-cc','etc/yanlan-v03','etc/systemd/system/yanlan-v03-preview.service','etc/systemd/system/yanlan-v03-worker-preview.service']
run(['tar','-C','/','-czf',str(archive),*paths],stdout=subprocess.DEVNULL)
run(['tar','-tzf',str(archive)],stdout=subprocess.DEVNULL)
receipt={'utc':stamp,'database':'yanlan_v03_preview_test','commit':pathlib.Path('/opt/yanlan-v03/current/DEPLOYED_COMMIT').read_text().strip(),'root_private_only':True,'archive_readable':True,'restore_verified':False,'offsite_copy':False,'atomic_database_files_snapshot':False}
if '--verify-restore' in sys.argv:
 target='yanlan_v03_restore_'+stamp.lower()+'_test'
 pg(['createdb',target],stdout=subprocess.DEVNULL)
 with dump.open('rb') as stream:pg(['pg_restore','--no-owner','--no-privileges','--exit-on-error','-d',target],stdin=stream,stdout=subprocess.DEVNULL)
 meta=pg(['psql','-X','-At','-d',target,'-c',"SELECT (SELECT count(*) FROM drizzle.__drizzle_migrations),(SELECT count(*) FROM information_schema.tables WHERE table_schema='public');"],stdout=subprocess.PIPE,text=True).stdout.strip()
 if meta!='18|41':raise SystemExit('restore schema verification failed')
 check=base/'restore-files';check.mkdir(mode=0o700)
 run(['tar','-C',str(check),'--no-same-owner','-xzf',str(archive)],stdout=subprocess.DEVNULL)
 verified=0
 for relative in paths[:2]:
  for original in pathlib.Path('/'+relative).rglob('*'):
   if original.is_file():
    restored=check/str(original).lstrip('/')
    if hashlib.sha256(original.read_bytes()).digest()!=hashlib.sha256(restored.read_bytes()).digest():raise SystemExit('restored file checksum mismatch')
    verified+=1
 receipt.update(restore_verified=True,restore_database=target,restored_attachment_avatar_files=verified)
receipt['files']=[]
for file in [dump,archive]:
 digest=hashlib.sha256()
 with file.open('rb') as stream:
  while chunk:=stream.read(1024*1024):digest.update(chunk)
 receipt['files'].append({'name':file.name,'bytes':file.stat().st_size,'sha256':digest.hexdigest()})
(base/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
print(json.dumps({'backup_directory':str(base),'restore_verified':receipt['restore_verified'],'private_contents_not_displayed':True}))
