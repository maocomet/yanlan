#!/usr/bin/env python3
"""Code-only update of the owned preview after a fresh verified private backup."""
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.request
if os.geteuid()!=0:raise SystemExit('normal sudo required')
os.environ['GIT_OPTIONAL_LOCKS']='0'
root=Path('/opt/yanlan-v03')
if (root/'OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown ownership')
receipts=sorted(Path('/var/backups/yanlan-v03').glob('*/stream-update-restore-receipt.json'))
if not receipts or time.time()-receipts[-1].stat().st_mtime>900 or not json.loads(receipts[-1].read_text()).get('restore_verified'):raise SystemExit('fresh verified backup required')
r=subprocess.run(['runuser','-u','postgres','--','psql','-X','-At','-d','yanlan_v03_preview_test','-c',"SELECT count(*) FROM generation WHERE status IN ('pending','running','streaming')"],capture_output=True,text=True,check=True)
if r.stdout.strip()!='0':raise SystemExit('active generation; postpone update')
old=(root/'current').resolve();unit=Path('/etc/systemd/system/yanlan-v03-preview.service');old_unit=unit.read_text();receipt=root/'preview-receipt.json';old_receipt=receipt.read_text()
def run(args):return subprocess.run(args,check=True,capture_output=True,text=True)
try:
 run(['systemctl','stop','yanlan-v03-worker-preview.service','yanlan-v03-preview.service'])
 result=run(['python3',str(Path(__file__).with_name('update-preview.py'))])
 for _ in range(40):
  try:
   with urllib.request.urlopen('http://127.0.0.1:4503/readyz',timeout=2) as health:
    if health.status==200:break
  except OSError:pass
  time.sleep(1)
 else:raise RuntimeError('new readiness failed')
 print(result.stdout.strip())
except Exception:
 run(['systemctl','stop','yanlan-v03-worker-preview.service','yanlan-v03-preview.service'])
 link=root/'stream-rollback.next';link.symlink_to(old);link.replace(root/'current')
 unit.write_text(old_unit);receipt.write_text(old_receipt)
 run(['systemctl','daemon-reload']);run(['systemctl','start','yanlan-v03-preview.service','yanlan-v03-worker-preview.service'])
 raise SystemExit('preview update failed; old backend/worker code restored, database unchanged')
