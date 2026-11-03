#!/usr/bin/env python3
"""Only task-owned preview units/configuration; never changes production entry."""
import pathlib,subprocess,os,runpy
if os.geteuid()!=0:raise SystemExit('root required')
root=pathlib.Path('/opt/yanlan-v03')
if (root/'OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown ownership')
conf=pathlib.Path('/etc/yanlan-v03');conf.chmod(0o750)
if not (conf/'worker-oauth.env').exists():raise SystemExit('isolated worker credential missing')
worker=pathlib.Path('/etc/systemd/system/yanlan-v03-worker-preview.service');body=worker.read_text()
if 'Yanlan v0.3 isolated Claude Code Worker' not in body:raise SystemExit('unknown worker unit')
worker.write_text(body.replace('EnvironmentFile=/etc/yanlan/cc-worker-gate7-staging.secret.env','EnvironmentFile=/etc/yanlan-v03/worker-oauth.env').replace('RestartSec=3','RestartSec=10'))
backend=pathlib.Path('/etc/systemd/system/yanlan-v03-preview.service');body=backend.read_text()
if 'Yanlan v0.3 isolated preview backend' not in body:raise SystemExit('unknown backend unit')
backend.write_text(body.replace('COOKIE_SECURE=true','COOKIE_SECURE=true RATE_LIMIT_ENABLED=true'))
for name in ['backup-preview.py','verify-preview.mjs']:
 subprocess.run(['install','-m','0644',str(pathlib.Path(__file__).parent/name),str(root/'ops'/name)],check=True)
unit=pathlib.Path('/etc/systemd/system/yanlan-v03-backup.service');timer=pathlib.Path('/etc/systemd/system/yanlan-v03-backup.timer')
if unit.exists() or timer.exists():raise SystemExit('preserve existing backup units')
unit.write_text('''[Unit]
Description=Yanlan v0.3 private local backup
[Service]
Type=oneshot
User=root
ExecStart=/usr/bin/python3 /opt/yanlan-v03/ops/backup-preview.py
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/backups/yanlan-v03
RestrictAddressFamilies=AF_UNIX
''');timer.write_text('''[Unit]
Description=Yanlan v0.3 daily backup
[Timer]
OnCalendar=*-*-* 04:25:00 UTC
RandomizedDelaySec=10m
Persistent=true
[Install]
WantedBy=timers.target
''')
for file in [unit,timer,worker,backend]:file.chmod(0o644)
subprocess.run(['install','-d','-m','0700','/var/backups/yanlan-v03'],check=True)
subprocess.run(['systemctl','daemon-reload'],check=True)
runpy.run_path(str(pathlib.Path(__file__).parent/'fix-backup-runner.py'),run_name='__main__')
subprocess.run(['systemctl','enable','--now',timer.name],check=True)
# Restart only the new preview pair; no old services or production routes are changed.
subprocess.run(['systemctl','restart','yanlan-v03-preview.service','yanlan-v03-worker-preview.service'],check=True)
print('Task-owned preview credentials/rate limits/daily backup finalized; production entry unchanged.')
