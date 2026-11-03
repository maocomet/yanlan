#!/usr/bin/env python3
"""Update only this task's frontend unit; keep the tunnel URL and backend untouched."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

if os.geteuid() != 0:
    raise SystemExit('Use normal sudo approval.')
release = Path(sys.argv[1]).resolve()
base = Path('/home/codexdev/workspaces/yanlan-paper-ui-releases')
if release.parent != base or not re.fullmatch(r'[0-9a-f]{40}', release.name):
    raise SystemExit('Unexpected release directory.')
if not (release / 'prototypes/paper-ui-review/serve.mjs').is_file():
    raise SystemExit('Incomplete independent review release.')
unit = Path('/etc/systemd/system/yanlan-paper-ui-review.service')
body = unit.read_text()
if 'User=codexdev\n' not in body or 'Description=Yanlan independent paper UI review frontend' not in body:
    raise SystemExit('Unit ownership markers differ; refusing.')
previous = re.search(r'^WorkingDirectory=(.+)$', body, re.M)
if not previous or Path(previous.group(1)).parent != base:
    raise SystemExit('Unit does not belong to this test entry.')
body = re.sub(r'^WorkingDirectory=.*$', 'WorkingDirectory=' + str(release), body, flags=re.M)
body = re.sub(r'^ExecStart=.*$', 'ExecStart=/opt/claude-p/runtime/node/current/bin/node ' + str(release / 'prototypes/paper-ui-review/serve.mjs'), body, flags=re.M)
with tempfile.TemporaryDirectory(prefix='yanlan-diary-unit-update-') as directory:
    candidate = Path(directory) / unit.name
    candidate.write_text(body)
    subprocess.run(['systemd-analyze', 'verify', str(candidate)], check=True)
(release / 'previous-frontend-unit.txt').write_text(unit.read_text())
unit.write_text(body)
subprocess.run(['systemctl', 'daemon-reload'], check=True)
subprocess.run(['systemctl', 'restart', unit.name], check=True)
print(json.dumps({'release': str(release), 'previous_release': previous.group(1), 'restarted_only': unit.name, 'tunnel_restarted': False, 'backend_restarted': False, 'production_entry_switched': False}))
