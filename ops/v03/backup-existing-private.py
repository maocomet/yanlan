#!/usr/bin/env python3
"""Supplement existing Yanlan backup with root-private recovery configuration.

Archives only fixed Yanlan paths, never emits archive contents or credentials.
No source configuration or service is changed. Refuses to overwrite a backup.
"""
import os, pathlib, subprocess, hashlib, json

if os.geteuid() != 0:
    raise SystemExit('root required')
os.umask(0o077)
base = pathlib.Path('/var/backups/yanlan/v03-preparation-20261016-r2')
if not (base / 'receipt.json').is_file() or base.is_symlink():
    raise SystemExit('verified original backup required')
paths = [
    'etc/yanlan/gate7-staging.secret.env',
    'etc/yanlan/cc-worker-gate7-staging.secret.env',
    'etc/yanlan/claude-mcp.gate7-staging.json',
    'etc/systemd/system/yanlan-gate7-staging.service',
    'etc/systemd/system/yanlan-cc-worker-gate7-staging.service',
    'var/lib/yanlan-cc',
]
if not all(pathlib.Path('/' + p).exists() for p in paths):
    raise SystemExit('required Yanlan recovery path missing')
archive = base / 'yanlan-private-recovery.tar.gz'
with archive.open('xb') as output:
    subprocess.run(['tar', '-C', '/', '-czf', '-', *paths], stdout=output,
                   stderr=subprocess.DEVNULL, check=True)
subprocess.run(['tar', '-tzf', str(archive)], stdout=subprocess.DEVNULL,
               stderr=subprocess.DEVNULL, check=True)
digest = hashlib.sha256()
with archive.open('rb') as stream:
    while chunk := stream.read(1024 * 1024):
        digest.update(chunk)
receipt = {'archive': archive.name, 'sha256': digest.hexdigest(),
           'bytes': archive.stat().st_size, 'archive_readable': True,
           'live_worker_state_atomic_snapshot': False,
           'source_services_changed': False}
with (base / 'private-recovery-receipt.json').open('x') as output:
    json.dump(receipt, output, indent=2)
    output.write('\n')
print(json.dumps({'backup_directory': str(base), 'private_archive_readable': True,
                  'source_services_changed': False}))
