#!/usr/bin/env python3
"""Install two NEW, independently removable UI-review units; existing services untouched."""
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile

if os.geteuid() != 0:
    raise SystemExit('normal sudo approval required')
release = Path(sys.argv[1]).resolve()
if release.parent != Path('/home/codexdev/workspaces/yanlan-paper-ui-releases') or not re.fullmatch(r'[0-9a-f]{40}', release.name):
    raise SystemExit('unexpected immutable review release')
for name in ['prototypes/paper-ui-review/serve.mjs', 'ui/paper-stream.js', 'ui/relationship-stars.js']:
    if not (release / name).is_file():
        raise SystemExit('incomplete review release')
units = ['yanlan-paper-ui-review.service', 'yanlan-paper-ui-review-tunnel.service']
for name in units:
    if (Path('/etc/systemd/system') / name).exists():
        raise SystemExit('preserve existing unit: ' + name)
    result = subprocess.run(['systemctl', 'show', name, '-p', 'LoadState', '--value'], capture_output=True, text=True, check=True)
    if result.stdout.strip() != 'not-found':
        raise SystemExit('unknown unit ownership')
for port in [4526, 4527]:
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', port))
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
Description=Yanlan independent paper UI review frontend
After=network-online.target
Wants=network-online.target
[Service]
{common}Environment=PORT=4526
ExecStart=/opt/claude-p/runtime/node/current/bin/node {release}/prototypes/paper-ui-review/serve.mjs
[Install]
WantedBy=multi-user.target
''',
    units[1]: f'''[Unit]
Description=Yanlan independent paper UI review temporary HTTPS tunnel
After=network-online.target {units[0]}
Wants=network-online.target {units[0]}
[Service]
{common}UnsetEnvironment=TUNNEL_TOKEN TUNNEL_ORIGIN_CERT TUNNEL_CRED_FILE CLOUDFLARED_CONFIG
ExecStart=/usr/bin/cloudflared tunnel --config /dev/null --origincert /dev/null --no-autoupdate --protocol http2 --metrics 127.0.0.1:4527 --url http://127.0.0.1:4526
[Install]
WantedBy=multi-user.target
''',
}
with tempfile.TemporaryDirectory(prefix='yanlan-paper-review-units-') as directory:
    candidates = []
    for name, body in content.items():
        p = Path(directory) / name
        p.write_text(body)
        candidates.append(str(p))
    subprocess.run(['systemd-analyze', 'verify', *candidates], check=True)
for name, body in content.items():
    p = Path('/etc/systemd/system') / name
    p.write_text(body)
    p.chmod(0o644)
subprocess.run(['systemctl', 'daemon-reload'], check=True)
subprocess.run(['systemctl', 'enable', '--now', *units], check=True)
print(json.dumps({'release': str(release), 'new_units_only': units, 'backend_modified': False, 'database_migrated': False, 'existing_routes_changed': False, 'mock_demo_path': '/review/'}))
