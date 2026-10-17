#!/usr/bin/env python3
"""Backed-up, additive migration of ONLY the task-owned CC Yanlan preview.

Never changes DNS, production/staging services, global PostgreSQL config or other
workers. Private backups are root-only; subprocess stderr/data stay private.
"""
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request

SOURCE = Path('/home/codexdev/workspaces/yanlan')
ROOT = Path('/opt/yanlan-v03')
DATABASE = 'yanlan_v03_preview_test'
UNITS = ['yanlan-v03-preview.service', 'yanlan-v03-worker-preview.service']
FRONTEND = Path('/etc/systemd/system/yanlan-diary-connected.service')
FRONT_ROOT = Path('/home/codexdev/workspaces/yanlan-diary-live-releases')


def run(args, **kwargs):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, **kwargs)


def pg(args, **kwargs):
    return run(['runuser', '-u', 'postgres', '--', *args], **kwargs)


def query(db, text):
    return pg(['psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', db,
               '-c', text]).stdout.decode().strip()


def healthy():
    for _ in range(40):
        try:
            with urllib.request.urlopen('http://127.0.0.1:4503/readyz', timeout=2) as r:
                if r.status == 200:
                    return
        except OSError:
            pass
        time.sleep(1)
    raise RuntimeError('preview readiness failed')


def archive_tree(source, target):
    # Source is committed; git archive excludes local data, env files and build output.
    with subprocess.Popen(['git', '-C', str(source), 'archive', 'HEAD'],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as producer:
        run(['tar', '-x', '-C', str(target)], stdin=producer.stdout)
        producer.stdout.close()
        if producer.wait():
            raise RuntimeError('git archive failed')


def main():
    if os.geteuid() != 0:
        raise RuntimeError('normal sudo approval required')
    os.umask(0o077)
    os.environ['GIT_OPTIONAL_LOCKS'] = '0'  # Never rewrite the developer-owned index as root.
    if (ROOT / 'OWNED_BY_TASK').read_text().strip() != 'yanlan-v03-20261016':
        raise RuntimeError('unknown ownership')
    if run(['git', '-C', str(SOURCE), 'status', '--porcelain']).stdout.strip():
        raise RuntimeError('commit source before deployment')
    sha = run(['git', '-C', str(SOURCE), 'rev-parse', 'HEAD']).stdout.decode().strip()
    branch = run(['git', '-C', str(SOURCE), 'branch', '--show-current']).stdout.decode().strip()
    if branch != 'codex/yanlan-usage-avatar-last-turn-v1':
        raise RuntimeError('unexpected branch')
    old = (ROOT / 'current').resolve()
    if old.parent != ROOT / 'releases':
        raise RuntimeError('unknown old release')
    old_journal = json.loads((old / 'drizzle/meta/_journal.json').read_text())['entries']
    new_journal = json.loads((SOURCE / 'drizzle/meta/_journal.json').read_text())['entries']
    if len(old_journal) != 18 or new_journal[:18] != old_journal or len(new_journal) != 20:
        raise RuntimeError('expected exactly two additive migrations')
    for item in old_journal:
        name = 'drizzle/' + item['tag'] + '.sql'
        if (old / name).read_bytes() != (SOURCE / name).read_bytes():
            raise RuntimeError('old migration modified')
    old_lock = json.loads((old / 'package-lock.json').read_text())
    new_lock = json.loads((SOURCE / 'package-lock.json').read_text())
    for lock in (old_lock, new_lock):
        lock.pop('version', None)
        lock.get('packages', {}).get('', {}).pop('version', None)
    if old_lock != new_lock:
        raise RuntimeError('dependency changes need separate review')
    for name, marker in zip(UNITS, ['Yanlan v0.3 isolated preview backend', 'Yanlan v0.3 isolated Claude Code Worker']):
        body = (Path('/etc/systemd/system') / name).read_text()
        if marker not in body or 'WorkingDirectory=/opt/yanlan-v03/current\n' not in body:
            raise RuntimeError('unknown unit ownership')
    old_front = FRONTEND.read_text()
    if 'Description=Yanlan diary connected test frontend' not in old_front:
        raise RuntimeError('unknown frontend ownership')
    if query(DATABASE, 'SELECT count(*) FROM drizzle.__drizzle_migrations') not in ('18', '20'):
        raise RuntimeError('unexpected preview migration state')
    if query(DATABASE, "SELECT count(*) FROM generation WHERE status IN ('pending','running','streaming')") != '0':
        raise RuntimeError('active generation; retry deployment after it finishes')
    # Build before any downtime, on the same immutable source being released.
    node = ROOT / 'runtime/node/bin/node'
    run([str(node), str(SOURCE / 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], cwd=SOURCE)
    run([str(node), str(SOURCE / 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.scripts.json'], cwd=SOURCE)
    release = ROOT / 'releases' / sha
    front = FRONT_ROOT / sha
    if release.exists() or front.exists():
        raise RuntimeError('immutable target exists')
    release.mkdir(mode=0o755)
    for name in ['dist', 'drizzle', 'ui', 'ops']:
        shutil.copytree(SOURCE / name, release / name, symlinks=True)
    for name in ['package.json', 'package-lock.json']:
        shutil.copyfile(SOURCE / name, release / name)
    (release / 'node_modules').symlink_to(old / 'node_modules', target_is_directory=True)
    (release / 'DEPLOYED_COMMIT').write_text(sha + '\n')
    for directory, _, files in os.walk(release):
        os.chmod(directory, 0o755)
        for name in files:
            file = Path(directory) / name
            if not file.is_symlink():
                file.chmod(file.stat().st_mode | 0o444)
    front.mkdir(mode=0o755)
    archive_tree(SOURCE, front)
    for directory, _, files in os.walk(front):
        os.chmod(directory, 0o755)
        for name in files:
            (Path(directory) / name).chmod(0o644)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    backup = Path('/var/backups/yanlan-v03') / (stamp + '-backend-features')
    backup.mkdir(mode=0o700)
    restore = 'yanlan_v03_features_restore_' + stamp.lower() + '_test'
    old_backend_unit = (Path('/etc/systemd/system') / UNITS[0]).read_text()
    receipt_path = ROOT / 'preview-receipt.json'
    old_receipt = receipt_path.read_text()
    receipt = {'commit': sha, 'previous_release': str(old), 'backup_directory': str(backup),
               'restore_database': restore, 'production_entry_switched': False,
               'real_model_requests': 0, 'private_contents_not_displayed': True}
    stopped = False
    try:
        # Stop only this preview; obtain a stable DB/file snapshot with no writer.
        run(['systemctl', 'stop', UNITS[1], UNITS[0]])
        stopped = True
        if query(DATABASE, "SELECT count(*) FROM generation WHERE status IN ('pending','running','streaming')") != '0':
            raise RuntimeError('generation appeared during shutdown; refusing migration')
        dump = backup / 'database.dump'
        dumped = pg(['pg_dump', '-Fc', '--lock-wait-timeout=5s', DATABASE])
        dump.write_bytes(dumped.stdout)
        del dumped
        with dump.open('rb') as stream:
            run(['pg_restore', '--list'], stdin=stream)
        paths = ['var/lib/yanlan-v03/attachments', 'var/lib/yanlan-v03/avatars',
                 'var/lib/yanlan-v03-cc', 'etc/yanlan-v03',
                 'etc/systemd/system/' + UNITS[0], 'etc/systemd/system/' + UNITS[1],
                 'etc/systemd/system/' + FRONTEND.name]
        archive = backup / 'private-files.tar.gz'
        run(['tar', '-C', '/', '-czf', str(archive), *paths])
        run(['tar', '-tzf', str(archive)])
        (backup / 'previous-receipt.json').write_text(old_receipt)
        pg(['createdb', restore])
        query('postgres', f'REVOKE CONNECT,TEMPORARY ON DATABASE {restore} FROM PUBLIC')
        with dump.open('rb') as stream:
            pg(['pg_restore', '--no-owner', '--no-privileges', '--exit-on-error', '-d', restore], stdin=stream)
        counts = "SELECT (SELECT count(*) FROM message),(SELECT count(*) FROM conversation),(SELECT count(*) FROM attachment_asset),(SELECT count(*) FROM user_account)"
        if query(restore, counts) != query(DATABASE, counts):
            raise RuntimeError('restore counts differ')
        extracted = backup / 'restore-files'
        extracted.mkdir(mode=0o700)
        run(['tar', '-C', str(extracted), '--no-same-owner', '-xzf', str(archive)])
        checked = 0
        for relative in paths[:2]:
            for file in Path('/' + relative).rglob('*'):
                if file.is_file():
                    restored = extracted / str(file).lstrip('/')
                    if hashlib.sha256(file.read_bytes()).digest() != hashlib.sha256(restored.read_bytes()).digest():
                        raise RuntimeError('restored asset checksum differs')
                    checked += 1
        def migrate(database, role=None):
            url = f'postgresql:///{database}?host=/run/postgresql&user=postgres'
            if role:
                url += '&options=-c%20role%3D' + role
            pg([str(node), str(release / 'dist/scripts/migrate.js')], cwd=release,
               env={**os.environ, 'DATABASE_URL': url})
        migrate(restore)
        migrate(restore)  # Idempotency, using a restored existing database.
        if query(restore, 'SELECT count(*) FROM drizzle.__drizzle_migrations') != '20':
            raise RuntimeError('restored migration check failed')
        receipt.update(restore_verified=True, restored_asset_checksums=checked,
                       additive_migrations_rehearsed=True)
        migrate(DATABASE, 'yanlan-v03')
        if query(DATABASE, 'SELECT count(*) FROM drizzle.__drizzle_migrations') != '20':
            raise RuntimeError('preview migration check failed')
        link = ROOT / 'current.next'
        link.symlink_to(release)
        link.replace(ROOT / 'current')
        backend_unit = '\n'.join(line for line in old_backend_unit.splitlines()
                                 if not line.startswith('Environment=BUILD_ID=')) + '\n'
        backend_unit = backend_unit.replace('[Service]', '[Service]\nEnvironment=BUILD_ID=' + sha, 1)
        (Path('/etc/systemd/system') / UNITS[0]).write_text(backend_unit)
        run(['systemctl', 'daemon-reload'])
        run(['systemctl', 'start', *UNITS])
        healthy()
        run(['python3', str(SOURCE / 'ops/diary/update-preview.py'), str(front)])
        # No cookie or model calls; check real frontend assets via the existing entry.
        for path in ['/', '/last-turn.js', '/usage.js']:
            for attempt in range(30):
                try:
                    with urllib.request.urlopen('http://127.0.0.1:4518' + path, timeout=5) as response:
                        if response.status == 200:
                            break
                except OSError:
                    if attempt == 29:
                        raise
                time.sleep(1)
            else:
                raise RuntimeError('frontend asset check failed')
        next_receipt = json.loads(old_receipt)
        next_receipt.update(release=str(release), commit=sha, previous_release=str(old),
                            backend_features_backup=str(backup), migrations=20)
        receipt_path.write_text(json.dumps(next_receipt, indent=2) + '\n')
        receipt.update(deployed=True, frontend_release=str(front), migrations=20,
                       units=UNITS + [FRONTEND.name], existing_tunnel_untouched=True)
        (backup / 'deployment-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
        print(json.dumps(receipt), flush=True)
    except Exception:
        if stopped:
            # Additive tables remain. No destructive DB rollback or data deletion.
            run(['systemctl', 'stop', UNITS[1], UNITS[0]])
            link = ROOT / 'rollback.next'
            link.symlink_to(old)
            link.replace(ROOT / 'current')
            (Path('/etc/systemd/system') / UNITS[0]).write_text(old_backend_unit)
            FRONTEND.write_text(old_front)
            receipt_path.write_text(old_receipt)
            run(['systemctl', 'daemon-reload'])
            run(['systemctl', 'start', *UNITS])
            run(['systemctl', 'restart', FRONTEND.name])
            receipt.update(deployed=False, old_code_restored=True)
            (backup / 'deployment-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
        raise


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # No subprocess output/connection strings/private database values.
        print(json.dumps({'deployed': False, 'error_type': type(error).__name__,
                          'detail': str(error) if isinstance(error, RuntimeError) else 'private command failed; old services preserved/restarted when applicable'}), flush=True)
        raise SystemExit(1)
