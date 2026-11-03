#!/usr/bin/env python3
"""Install ONLY the two new diary test-entry units; no credentials, DNS or existing units."""
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile

if os.geteuid() != 0:
    raise SystemExit('Run using the normal sudo approval path.')
release = Path(sys.argv[1]).resolve()
expected = Path('/home/codexdev/workspaces/yanlan-diary-live-releases')
if release.parent != expected or not re.fullmatch(r'[0-9a-f]{40}', release.name):
    raise SystemExit('Unexpected release path; refusing.')
for item in ['ui/diary/serve.mjs', 'ui/diary/live.js', 'prototypes/diary-v1/app.js']:
    if not (release / item).is_file():
        raise SystemExit('Incomplete release; refusing.')
units = ['yanlan-diary-connected.service', 'yanlan-diary-connected-tunnel.service']
unit_root = Path('/etc/systemd/system')
for unit in units:
    if (unit_root / unit).exists():
        raise SystemExit('Preserve existing unit; refusing overwrite: ' + unit)
    result = subprocess.run(['systemctl', 'show', unit, '--property=LoadState', '--value'], capture_output=True, text=True)
    if result.stdout.strip() != 'not-found':
        raise SystemExit('Unit name already owned; refusing: ' + unit)
for port in [4518, 4519]:
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', port))
node = Path('/opt/claude-p/runtime/node/current/bin/node')
if not node.is_file():
    raise SystemExit('Expected Node binary unavailable.')
common = f'''User=codexdev
Group=codexdev
WorkingDirectory={release}
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
CapabilityBoundingSet=
Restart=on-failure
RestartSec=3
MemoryMax=192M
StandardOutput=journal
StandardError=journal
'''
content = {
    units[0]: f'''[Unit]
Description=Yanlan diary connected test frontend (no production switch)
After=network-online.target yanlan-v03-preview.service
Wants=network-online.target
[Service]
{common}ExecStart={node} {release}/ui/diary/serve.mjs
[Install]
WantedBy=multi-user.target
''',
    units[1]: f'''[Unit]
Description=Yanlan diary connected test HTTPS tunnel (no DNS configuration)
After=network-online.target yanlan-diary-connected.service
Wants=network-online.target yanlan-diary-connected.service
[Service]
{common}UnsetEnvironment=TUNNEL_TOKEN TUNNEL_ORIGIN_CERT TUNNEL_CRED_FILE CLOUDFLARED_CONFIG
ExecStart=/usr/bin/cloudflared tunnel --config /dev/null --origincert /dev/null --no-autoupdate --protocol http2 --metrics 127.0.0.1:4519 --url http://127.0.0.1:4518
[Install]
WantedBy=multi-user.target
''',
}
with tempfile.TemporaryDirectory(prefix='yanlan-diary-units-') as directory:
    paths = []
    for unit, body in content.items():
        item = Path(directory) / unit
        item.write_text(body)
        paths.append(str(item))
    subprocess.run(['systemd-analyze', 'verify', *paths], check=True)
for unit, body in content.items():
    target = unit_root / unit
    target.write_text(body)
    target.chmod(0o644)
subprocess.run(['systemctl', 'daemon-reload'], check=True)
subprocess.run(['systemctl', 'enable', '--now', *units], check=True)
print(json.dumps({'release': str(release), 'units': units, 'backend_port': 4503, 'frontend_port': 4518, 'production_entry_switched': False}))
