#!/usr/bin/env python3
"""US2 Yanlan export into a root-private CC backup; native PG17 isolated restore, no source changes."""
import os,pathlib,subprocess,json,datetime,hashlib
if os.geteuid()!=0:raise SystemExit('root required')
os.umask(0o077)
base=pathlib.Path('/var/backups/yanlan/us2-pre-v03-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ'));base.mkdir(mode=0o700)
ssh=['runuser','-u','codexdev','--','ssh','-o','StrictHostKeyChecking=yes','-o','UpdateHostKeys=no','-o','ConnectTimeout=8','us2']
def remote(command,out,**kwargs):return subprocess.run([*ssh,command],check=True,stdout=out,stderr=subprocess.DEVNULL,**kwargs)
dump=base/'us2-yanlan.dump'
with dump.open('wb') as stream:remote('sudo -n runuser -u postgres -- pg_dump -Fc --lock-wait-timeout=5s chat_backend',stream)
with dump.open('rb') as stream:remote('sudo -n runuser -u postgres -- pg_restore --list',subprocess.DEVNULL,stdin=stream)
# Fixed Yanlan-owned candidates only, no shared proxy or other-project directories.
code="import os; p=['opt/yanlan/current/dist','opt/yanlan/current/drizzle','opt/yanlan/current/ui','opt/yanlan/current/data','opt/yanlan/current/package.json','opt/yanlan/current/package-lock.json','var/lib/yanlan','etc/yanlan.env','etc/systemd/system/yanlan.service'];p=[x for x in p if os.path.exists('/'+x)];os.execvp('tar',['tar','-C','/','-czf','-',*p])"
archive=base/'us2-yanlan-private-files.tar.gz'
import shlex
with archive.open('wb') as stream:remote('sudo -n python3 -c '+shlex.quote(code),stream)
subprocess.run(['tar','-tzf',str(archive)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
target='yanlan_v03_us2_restore_20261016_test'
# createdb fails if the name already exists; never restore into a pre-existing database.
remote('sudo -n runuser -u postgres -- createdb '+target,subprocess.DEVNULL)
with dump.open('rb') as stream:remote('sudo -n runuser -u postgres -- pg_restore --no-owner --no-privileges --exit-on-error -d '+target,subprocess.DEVNULL,stdin=stream)
query="SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='public'),(SELECT count(*) FROM drizzle.__drizzle_migrations);"
meta=remote('sudo -n runuser -u postgres -- psql -X -At -d '+target+' -c '+shlex.quote(query),subprocess.PIPE,text=True).stdout.strip()
if meta!='23|4':raise SystemExit('US2 restore schema differs from audited v0.1; keep backup and investigate')
remote('sudo -n runuser -u postgres -- dropdb '+target,subprocess.DEVNULL)
restore_files=base/'restore-files';restore_files.mkdir(mode=0o700)
subprocess.run(['tar','--no-same-owner','-C',str(restore_files),'-xzf',str(archive)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
receipt={'native_restore_host':'US2','native_postgresql_major':17,'cc_postgresql_major':16,'cc_direct_restore_verified':False,'own_restore_test_database_removed':True,'files_extracted':True,'source':'US2 Yanlan chat_backend (service EnvironmentFile metadata confirmed)','restore_database':target,'restore_verified':True,'restore_schema_tables':23,'restore_migrations':4,'source_services_modified':False,'private_archive_readable':True,'files':[]}
for file in [dump,archive]:
 digest=hashlib.sha256()
 with file.open('rb') as stream:
  while chunk:=stream.read(1024*1024):digest.update(chunk)
 receipt['files'].append({'name':file.name,'bytes':file.stat().st_size,'sha256':digest.hexdigest()})
(base/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
print(json.dumps({'backup_directory':str(base),'restore_verified':True,'source_services_modified':False}))
