#!/usr/bin/env python3
"""Task-owned temporary HTTPS preview; never changes existing tunnels or DNS."""
import os,pathlib,subprocess
if os.geteuid()!=0:raise SystemExit('root required')
root=pathlib.Path('/opt/yanlan-v03')
if (root/'OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown ownership')
unit=pathlib.Path('/etc/systemd/system/yanlan-v03-preview-tunnel.service')
if unit.exists():raise SystemExit('preserve existing task tunnel; do not overwrite')
user='yanlan-v03-tunnel';home='/var/lib/yanlan-v03-tunnel'
if subprocess.run(['id','-u',user],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode:subprocess.run(['useradd','--system','--user-group','--home-dir',home,'--shell','/usr/sbin/nologin',user],check=True)
subprocess.run(['install','-d','-m','0700','-o',user,'-g',user,home],check=True)
unit.write_text(f'''[Unit]
Description=Yanlan v0.3 temporary HTTPS preview (no production route)
After=network-online.target yanlan-v03-preview.service
Wants=network-online.target
[Service]
User={user}
Group={user}
Environment=HOME={home}
ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:4503
Restart=on-failure
RestartSec=10
MemoryMax=256M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths={home}
[Install]
WantedBy=multi-user.target
''');unit.chmod(0o644)
subprocess.run(['systemctl','daemon-reload'],check=True)
subprocess.run(['systemctl','enable','--now',unit.name],check=True)
print('Task-owned quick tunnel started; production DNS unchanged.')
