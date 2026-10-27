#!/usr/bin/env python3
"""Provision only the new Yanlan v0.3 preview. Does not switch existing routes/services or touch Claude P."""
import os,pathlib,subprocess,secrets,base64,json,shutil
if os.geteuid()!=0:raise SystemExit('root required')
os.umask(0o077)
source=pathlib.Path('/home/codexdev/workspaces/yanlan')
root=pathlib.Path('/opt/yanlan-v03');marker=root/'OWNED_BY_TASK';task='yanlan-v03-20261016'
if root.exists() and (not marker.exists() or marker.read_text().strip()!=task):raise SystemExit('STOP: deployment root has unknown ownership')
root.mkdir(mode=0o755,exist_ok=True);marker.write_text(task+'\n')
def run(args,**kwargs):return subprocess.run(args,check=True,**kwargs)
def pg(args,**kwargs):return run(['runuser','-u','postgres','--',*args],**kwargs)
def metadata(query,db='postgres'):return pg(['psql','-X','-At','-d',db,'-c',query],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True).stdout.strip()
for user,home in [('yanlan-v03','/var/lib/yanlan-v03'),('yanlan-v03-cc','/var/lib/yanlan-v03-cc')]:
 if subprocess.run(['id','-u',user],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode:
  args=['useradd','--system','--home-dir',home,'--shell','/usr/sbin/nologin']
  args+=['--user-group'] if user=='yanlan-v03' else ['--gid','yanlan-v03']
  run(args+[user])
for directory,user in [('/var/lib/yanlan-v03','yanlan-v03'),('/var/lib/yanlan-v03/attachments','yanlan-v03'),('/var/lib/yanlan-v03/avatars','yanlan-v03'),('/var/lib/yanlan-v03-cc','yanlan-v03-cc'),('/var/lib/yanlan-v03-cc/home','yanlan-v03-cc'),('/var/lib/yanlan-v03-cc/config','yanlan-v03-cc'),('/var/lib/yanlan-v03-cc/workspace','yanlan-v03-cc'),('/var/lib/yanlan-v03-cc/private','yanlan-v03-cc')]:
 run(['install','-d','-m','0700','-o',user,'-g','yanlan-v03',directory])
conf=pathlib.Path('/etc/yanlan-v03');conf.mkdir(mode=0o750,exist_ok=True);conf.chmod(0o750)
env=conf/'runtime.env'
if not env.exists():
 env.write_text('SECRET_MASTER_KEY='+base64.b64encode(secrets.token_bytes(32)).decode()+'\nAUTH_TOKEN='+secrets.token_urlsafe(48)+'\nCC_SERVICE_TOKEN='+secrets.token_urlsafe(48)+'\nYANLAN_TOOL_RUNTIME_TOKEN='+secrets.token_urlsafe(48)+'\n')
 env.chmod(0o600)
# Independent runtime copies: originals are read only.
runtime=root/'runtime'
if not (runtime/'node/bin/node').exists():
 runtime.mkdir(mode=0o755,exist_ok=True)
 shutil.copytree('/opt/claude-p/runtime/node/v24.21.0',runtime/'node',symlinks=True)
if not (runtime/'claude').exists():
 shutil.copyfile('/opt/yanlan/runtime/claude/2.1.236/claude',runtime/'claude');(runtime/'claude').chmod(0o755)
sha=run(['git','-C',str(source),'rev-parse','HEAD'],capture_output=True,text=True).stdout.strip()
release=root/'releases'/sha
if release.exists():raise SystemExit('STOP: immutable release already exists; commit changes before another deployment')
release.mkdir(parents=True,mode=0o755)
for name in ['dist','drizzle','ui','node_modules','ops']:
 shutil.copytree(source/name,release/name,symlinks=True)
for name in ['package.json','package-lock.json']:
 shutil.copyfile(source/name,release/name)
(release/'DEPLOYED_COMMIT').write_text(sha+'\n')
# Code contains no runtime secrets; PostgreSQL migration role needs read/traverse access.
for path,dirs,files in os.walk(root):
 os.chmod(path,0o755)
 for f in files:
  p=pathlib.Path(path)/f
  if not p.is_symlink():p.chmod(p.stat().st_mode|0o444)
if metadata("SELECT count(*) FROM pg_roles WHERE rolname='yanlan-v03'")=='0':metadata('CREATE ROLE "yanlan-v03" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION')
db='yanlan_v03_preview_test'
if metadata(f"SELECT count(*) FROM pg_database WHERE datname='{db}'")!='0':raise SystemExit('STOP: preview database already exists; preserve it and deploy updates separately')
pg(['createdb','--owner=yanlan-v03',db])
pg(['psql','-X','-q','-d','postgres','-c',f'REVOKE CONNECT,TEMPORARY ON DATABASE {db} FROM PUBLIC'])
url=f'postgresql:///{db}?host=/run/postgresql&user=postgres&options=-c%20role%3Dyanlan-v03'
pg([str(runtime/'node/bin/node'),str(release/'dist/scripts/migrate.js')],env={**os.environ,'DATABASE_URL':url},cwd=release,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
# Copy only the existing login's password/recovery hashes through an OS pipe. No values enter logs or agent output.
columns='id,username,password_hash,password_algorithm,recovery_code_hash,recovery_created_at,created_at,updated_at'
producer=subprocess.Popen(['runuser','-u','postgres','--','psql','-X','-q','-d','yanlan_gate7_staging_test','-c',f'COPY (SELECT {columns} FROM user_account) TO STDOUT WITH CSV'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
consumer=subprocess.run(['runuser','-u','postgres','--','psql','-X','-q','-d',db,'-c',f'COPY user_account({columns}) FROM STDIN WITH CSV'],stdin=producer.stdout,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
producer.stdout.close()
if producer.wait() or consumer.returncode:raise SystemExit('STOP: login copy failed; old account remains untouched')
link=root/'current';tmp=root/'current.next';tmp.symlink_to(release);tmp.replace(link)
(conf/'mcp.json').write_text(json.dumps({'mcpServers':{'yanlan-mcp-bridge':{'command':str(runtime/'node/bin/node'),'args':[str(root/'current/dist/mcp-bridge/main.js')]}}},indent=2)+'\n')
run(['chown','root:yanlan-v03',str(conf),str(conf/'mcp.json')]);(conf/'mcp.json').chmod(0o640)
backend=f'''[Unit]
Description=Yanlan v0.3 isolated preview backend
After=network-online.target postgresql.service
Wants=network-online.target
[Service]
User=yanlan-v03
Group=yanlan-v03
WorkingDirectory={root}/current
EnvironmentFile={conf}/runtime.env
Environment=BUILD_ID={sha}
Environment=NODE_ENV=production HOST=127.0.0.1 PORT=4503 COOKIE_SECURE=true
Environment=DATABASE_URL=postgresql:///{db}?host=/run/postgresql&user=yanlan-v03
Environment=YANLAN_ATTACHMENT_DIR=/var/lib/yanlan-v03/attachments AVATAR_DATA_DIR=/var/lib/yanlan-v03/avatars
Environment=YANLAN_TOOL_RUNTIME_SOCKET=/run/yanlan-v03/tool-runtime.sock
ExecStart={runtime}/node/bin/node {root}/current/dist/server/index.js
RuntimeDirectory=yanlan-v03
RuntimeDirectoryMode=0770
UMask=0077
Restart=on-failure
RestartSec=3
MemoryMax=512M
TasksMax=128
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/yanlan-v03 /run/yanlan-v03
[Install]
WantedBy=multi-user.target
'''
worker=f'''[Unit]
Description=Yanlan v0.3 isolated Claude Code Worker
After=yanlan-v03-preview.service network-online.target
Requires=yanlan-v03-preview.service
[Service]
User=yanlan-v03-cc
Group=yanlan-v03
WorkingDirectory={root}/current
EnvironmentFile=/etc/yanlan/cc-worker-gate7-staging.secret.env
EnvironmentFile={conf}/runtime.env
Environment=HOME=/var/lib/yanlan-v03-cc/home CLAUDE_CONFIG_DIR=/var/lib/yanlan-v03-cc/config
Environment=CC_WORKER_SOCKET=/run/yanlan-v03/cc-worker.sock YANLAN_TOOL_RUNTIME_SOCKET=/run/yanlan-v03/tool-runtime.sock
Environment=CC_WORKDIR=/var/lib/yanlan-v03-cc/workspace CC_PRIVATE_TEMP_DIR=/var/lib/yanlan-v03-cc/private
Environment=CLAUDE_BINARY={runtime}/claude CLAUDE_CODE_VERSION=2.1.236 CC_WORKER_VERSION=0.3
Environment=YANLAN_MCP_CONFIG={conf}/mcp.json CC_QUOTA_ENDPOINT_ENABLED=0
Environment=PATH={runtime}/node/bin:/usr/local/bin:/usr/bin:/bin
Environment=HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 NO_PROXY=localhost,127.0.0.1,::1
ExecStart={runtime}/node/bin/node {root}/current/dist/cc-worker/main.js
UMask=0077
Restart=on-failure
RestartSec=3
MemoryMax=1536M
TasksMax=128
IPAddressDeny=any
IPAddressAllow=localhost
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/yanlan-v03-cc /run/yanlan-v03
[Install]
WantedBy=multi-user.target
'''
for name,body in [('yanlan-v03-preview.service',backend),('yanlan-v03-worker-preview.service',worker)]:
 path=pathlib.Path('/etc/systemd/system')/name
 if path.exists():raise SystemExit('STOP: service name already exists')
 path.write_text(body);path.chmod(0o644)
run(['systemctl','daemon-reload']);run(['systemctl','enable','--now','yanlan-v03-preview.service','yanlan-v03-worker-preview.service'],stdout=subprocess.DEVNULL)
# Load only newly generated preview secrets via systemd, without exposing them to shell arguments or output.
run(['systemd-run','--wait','--pipe','--collect','--unit=yanlan-v03-provision','--property=User=yanlan-v03','--property=Group=yanlan-v03',f'--property=EnvironmentFile={env}',f'--setenv=DATABASE_URL=postgresql:///{db}?host=/run/postgresql&user=yanlan-v03',str(runtime/'node/bin/node'),str(root/'current/ops/v03/provision-preview.mjs')],cwd=root/'current')
receipt={'release':str(release),'commit':sha,'database':db,'backend_port':4503,'old_services_modified':False,'production_entry_switched':False,'login_reused':True,'real_model_requests':0}
(root/'preview-receipt.json').write_text(json.dumps(receipt,indent=2)+'\n');print(json.dumps(receipt))
