#!/usr/bin/env python3
"""Immutable task-owned preview update; dependencies/schema must be unchanged."""
import os,pathlib,subprocess,hashlib,shutil,json
if os.geteuid()!=0:raise SystemExit('root required')
root=pathlib.Path('/opt/yanlan-v03');source=pathlib.Path('/home/codexdev/workspaces/yanlan')
if (root/'OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown deployment ownership')
old=(root/'current').resolve()
if root/'releases' not in old.parents:raise SystemExit('unknown current release')
sha=subprocess.run(['git','-C',str(source),'rev-parse','HEAD'],check=True,capture_output=True,text=True).stdout.strip();new=root/'releases'/sha
if new.exists():raise SystemExit('immutable release already exists')
old_lock=json.loads((old/'package-lock.json').read_text());new_lock=json.loads((source/'package-lock.json').read_text())
for lock in [old_lock,new_lock]:
 lock.pop('version',None);lock.get('packages',{}).get('',{}).pop('version',None)
if old_lock!=new_lock:raise SystemExit('dependency resolution changes require separate installation and verification')
for file in ['drizzle/meta/_journal.json']:
 if hashlib.sha256((old/file).read_bytes()).digest()!=hashlib.sha256((source/file).read_bytes()).digest():raise SystemExit('dependency/schema change requires separately validated deployment')
# Stop before copying if tracked source differs from its declared commit.
if subprocess.run(['git','-C',str(source),'diff','--quiet','HEAD','--','src','ui','drizzle','ops','package.json','package-lock.json']).returncode:raise SystemExit('commit source changes before deployment')
new.mkdir(mode=0o755)
for name in ['dist','drizzle','ui','ops']:shutil.copytree(source/name,new/name,symlinks=True)
for name in ['package.json','package-lock.json']:shutil.copyfile(source/name,new/name)
(new/'node_modules').symlink_to(old/'node_modules',target_is_directory=True);(new/'DEPLOYED_COMMIT').write_text(sha+'\n')
for path,dirs,files in os.walk(new):
 os.chmod(path,0o755)
 for name in files:
  file=pathlib.Path(path)/name
  if not file.is_symlink():file.chmod(file.stat().st_mode|0o444)
link=root/'current.next';link.symlink_to(new);link.replace(root/'current')
unit=pathlib.Path('/etc/systemd/system/yanlan-v03-preview.service');body=unit.read_text()
if 'Yanlan v0.3 isolated preview backend' not in body:raise SystemExit('unknown preview unit')
body='\n'.join(line for line in body.splitlines() if not line.startswith('Environment=BUILD_ID='))+'\n';body=body.replace('[Service]','[Service]\nEnvironment=BUILD_ID='+sha,1);unit.write_text(body)
subprocess.run(['systemctl','daemon-reload'],check=True)
subprocess.run(['systemctl','restart','yanlan-v03-preview.service','yanlan-v03-worker-preview.service'],check=True)
receipt=json.loads((root/'preview-receipt.json').read_text());receipt.update(release=str(new),commit=sha,previous_release=str(old));(root/'preview-receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
print(json.dumps({'commit':sha,'previous_release':str(old),'production_entry_switched':False}))
