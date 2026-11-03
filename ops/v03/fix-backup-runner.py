#!/usr/bin/env python3
"""Run PostgreSQL export as its service user before root-only file archiving; keep NNP."""
import os,pathlib,subprocess
if os.geteuid()!=0:raise SystemExit('root required')
root=pathlib.Path('/opt/yanlan-v03')
if (root/'OWNED_BY_TASK').read_text().strip()!='yanlan-v03-20261016':raise SystemExit('unknown ownership')
unit=pathlib.Path('/etc/systemd/system/yanlan-v03-backup.service')
if 'Yanlan v0.3 private local backup' not in unit.read_text():raise SystemExit('unknown backup service')
stage=pathlib.Path('/etc/systemd/system/yanlan-v03-database-backup.service')
if stage.exists():raise SystemExit('preserve existing database backup unit')
subprocess.run(['install','-d','-m','0700','-o','postgres','-g','postgres','/var/lib/yanlan-v03-db-backup'],check=True)
stage.write_text('''[Unit]
Description=Yanlan v0.3 isolated database backup export
After=postgresql.service
[Service]
Type=oneshot
User=postgres
Group=postgres
Environment=PGHOST=/run/postgresql PGPASSFILE=/dev/null PGCONNECT_TIMEOUT=5
ExecStart=/usr/bin/pg_dump -Fc --lock-wait-timeout=5s --file=/var/lib/yanlan-v03-db-backup/current.dump yanlan_v03_preview_test
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/yanlan-v03-db-backup
RestrictAddressFamilies=AF_UNIX
''');stage.chmod(0o644)
unit.write_text(unit.read_text().replace('Description=Yanlan v0.3 private local backup','Description=Yanlan v0.3 private local backup\nRequires=yanlan-v03-database-backup.service\nAfter=yanlan-v03-database-backup.service').replace('backup-preview.py\n','backup-preview.py --staged-dump\n'))
subprocess.run(['install','-m','0644',str(pathlib.Path(__file__).parent/'backup-preview.py'),str(root/'ops/backup-preview.py')],check=True)
subprocess.run(['systemctl','daemon-reload'],check=True)
subprocess.run(['systemctl','start',unit.name],check=True)
print('Task-owned database export and root-private archive completed with NoNewPrivileges retained.')
