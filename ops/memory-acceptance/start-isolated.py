#!/usr/bin/env python3
"""Create only new transient acceptance units. Never touches existing units or routes."""
import os, pathlib, socket, subprocess
if os.geteuid()!=0: raise SystemExit('Use the normal sudo approval mechanism')
root='/home/codexdev/workspaces/yanlan-ops-artifacts/memory-acceptance-20261021'
release='/home/codexdev/workspaces/yanlan-memory-acceptance-releases/df45a183f01b3da0d091d4f8da3b4c62d475eea8'
node='/opt/claude-p/runtime/node/current/bin/node'
units={k:f'yanlan-memory-acceptance-{k}-20261021.service' for k in ['pg','backend','frontend','tunnel']}
mode=__import__('sys').argv[1]
def run(args):subprocess.run(args,check=True)
def start(kind,command,mb,families='AF_UNIX AF_INET AF_INET6',network=False):
 props={'User':'codexdev','Group':'codexdev','WorkingDirectory':release,'UMask':'0077','NoNewPrivileges':'yes','ProtectSystem':'strict','ProtectHome':'read-only','ReadWritePaths':root,'PrivateTmp':'yes','ProtectKernelTunables':'yes','ProtectKernelModules':'yes','ProtectControlGroups':'yes','RestrictSUIDSGID':'yes','CapabilityBoundingSet':'','MemoryMax':f'{mb}M','CPUQuota':'60%','TasksMax':'64','Restart':'on-failure','RestartSec':'5s','RuntimeMaxSec':'7d','RestrictAddressFamilies':families,'InaccessiblePaths':'-/opt/yanlan-v03 -/home/codexdev/.config -/home/codexdev/.ssh -/etc/yanlan.env'}
 if not network:props.update(IPAddressDeny='any',IPAddressAllow='localhost')
 args=['systemd-run','--unit='+units[kind],'--collect','--setenv=BUILD_ID=df45a183f01b3da0d091d4f8da3b4c62d475eea8']
 for k,v in props.items():args+=['--property='+k+'='+v]
 run(args+command)
if mode=='pg':
 for unit in units.values():
  state=subprocess.check_output(['systemctl','show',unit,'--property=LoadState','--value'],text=True).strip()
  if state!='not-found':raise SystemExit('Preserve existing unit: '+unit)
 for port in [4570,4571,4572,5569]:
  with socket.socket() as s:s.bind(('127.0.0.1',port))
 if not pathlib.Path(root+'/database/PG_VERSION').is_file():raise SystemExit('Only preinitialized own cluster allowed')
 start('pg',['/usr/lib/postgresql/16/bin/postgres','-D',root+'/database','-k',root+'/socket','-p','5569','-c','listen_addresses=','-c','max_connections=15','-c','shared_buffers=32MB','-c','work_mem=2MB','-c','log_statement=none'],192,'AF_UNIX')
elif mode in ['backend','frontend']:
 if subprocess.check_output(['systemctl','show',units[mode],'-p','LoadState','--value'],text=True).strip()!='not-found':raise SystemExit('Refusing unit overwrite')
 if not pathlib.Path(release+'/dist/server/app.js').is_file():raise SystemExit('Frozen build missing')
 start(mode,[node,release+'/ops/memory-acceptance/'+('server.mjs' if mode=='backend' else 'frontend.mjs')],384 if mode=='backend' else 128)
elif mode=='tunnel':
 if subprocess.check_output(['systemctl','show',units[mode],'-p','LoadState','--value'],text=True).strip()!='not-found':raise SystemExit('Refusing unit overwrite')
 start('tunnel',['/usr/bin/cloudflared','--config','/dev/null','--origincert','/dev/null','tunnel','--no-autoupdate','--url','http://127.0.0.1:4571','--protocol','http2','--metrics','127.0.0.1:4572'],128,network=True)
else:raise SystemExit('Unknown stage')
