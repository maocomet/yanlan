#!/usr/bin/env python3
"""Verify a private backup of the owned preview before an additive code-only update."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess

if os.geteuid()!=0:raise SystemExit('normal sudo required')
if Path('/opt/yanlan-v03/OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown preview ownership')
os.umask(0o077)
def pg(args,**kw):return subprocess.run(['runuser','-u','postgres','--',*args],check=True,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,**kw)
def query(db,sql):return pg(['psql','-X','-At','-d',db,'-v','ON_ERROR_STOP=1','-c',sql]).stdout.strip()
source='yanlan_v03_preview_test'
if query(source,"SELECT count(*) FROM generation WHERE status IN ('pending','running','streaming')")!=b'0':raise SystemExit('active generation; no update now')
result=subprocess.run(['python3',str(Path(__file__).with_name('backup-preview.py'))],check=True,capture_output=True,text=True)
base=Path(json.loads(result.stdout)['backup_directory'])
if base.parent!=Path('/var/backups/yanlan-v03'):raise SystemExit('unexpected backup target')
target='yanlan_v03_stream_restore_'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dt%H%M%Sz')+'_test'
pg(['createdb',target]);query('postgres',f'REVOKE CONNECT,TEMPORARY ON DATABASE {target} FROM PUBLIC')
with (base/'database.dump').open('rb') as stream:pg(['pg_restore','--no-owner','--no-privileges','--exit-on-error','-d',target],stdin=stream)
meta="SELECT (SELECT count(*) FROM drizzle.__drizzle_migrations),(SELECT count(*) FROM message),(SELECT count(*) FROM conversation),(SELECT count(*) FROM attachment_asset),(SELECT count(*) FROM user_account)"
if query(source,meta)!=query(target,meta):raise SystemExit('restored metadata differs')
folder=base/'restore-asset-check';folder.mkdir(mode=0o700)
paths=['var/lib/yanlan-v03/attachments','var/lib/yanlan-v03/avatars']
subprocess.run(['tar','-C',str(folder),'--no-same-owner','-xzf',str(base/'private-files.tar.gz'),*paths],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
count=0
for relative in paths:
 for file in Path('/'+relative).rglob('*'):
  if file.is_file():
   if hashlib.sha256(file.read_bytes()).digest()!=hashlib.sha256((folder/str(file).lstrip('/')).read_bytes()).digest():raise SystemExit('asset checksum differs')
   count+=1
receipt={'backup_directory':str(base),'restore_database':target,'restore_verified':True,'asset_checksums':count,'private_contents_not_displayed':True,'live_worker_state_atomic':False,'production_touched':False}
(base/'stream-update-restore-receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
print(json.dumps(receipt))
