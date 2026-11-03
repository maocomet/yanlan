#!/usr/bin/env python3
"""Renew only the pinned, independent quota profile through the official CLI.

No model prompt, no copied chat authorization, no custom OAuth refresh endpoint.
Designed for a separate bounded oneshot; stdout contains fixed status codes only.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import signal
import stat
import struct
import subprocess
import termios
import time

CLI = '/opt/yanlan-v03/runtime/claude-2.1.280'
CLI_SHA256 = '1e08503dbdf3c2cb0d706d32f3408277388d1c76ef108673e8fe42c1b322925b'
PROFILE = Path('/var/lib/yanlan-v03-cc/quota-auth-20261026')
WORKER = 'yanlan-v03-worker-preview.service'


def private_json(path, maximum=32768):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as file:
        info = os.fstat(file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_mode & 0o077 or info.st_size > maximum):
            raise ValueError('private_file_rejected')
        return json.load(file)


def authorization(profile, expected):
    info = profile.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError('private_directory_rejected')
    if not expected or private_json(profile / '.claude.json', 1024 * 1024).get('oauthAccount', {}).get('accountUuid') != expected:
        raise ValueError('account_pin_rejected')
    auth = private_json(profile / '.credentials.json').get('claudeAiOauth', {})
    if ('user:profile' not in auth.get('scopes', [])
            or not isinstance(auth.get('expiresAt'), (int, float))):
        raise ValueError('quota_scope_rejected')
    return auth


def cli_environment(worker_env, profile):
    # Never inherit ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, tool tokens,
    # arbitrary Node options, debug/log overrides, or unrelated worker settings.
    clean = {k: worker_env[k] for k in ('PATH', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY') if k in worker_env}
    clean.update(CLAUDE_CONFIG_DIR=str(profile), DISABLE_AUTOUPDATER='1', DISABLE_UPDATES='1',
                 TERM='xterm-256color', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
                 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION='0')
    return clean


def cli_command(binary):
    return [binary, '/usage', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']


def run_cli(command, env, directory, renewed, timeout=25):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 32, 110, 0, 0))
    process = None
    try:
        process = subprocess.Popen(command, env=env, cwd=directory, stdin=slave,
                                   stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        slave = None
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and process.poll() is None:
            if renewed():
                break
            ready, _, _ = select.select([master], [], [], min(0.5, max(0, deadline - time.monotonic())))
            if ready:
                try:
                    os.read(master, 65536)  # Discard; never retain/print terminal output.
                except OSError:
                    break
    finally:
        if slave is not None:
            os.close(slave)
        if process is not None:
            # Kill the whole independently-created process group, including children
            # even when the direct CLI process has already exited.
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=3)
        os.close(master)


def renew(profile, expected, worker_env, runner=run_cli, now=time.time):
    # Lock precedes both reading and writing. No file with tokens is created by us.
    lock = os.open(profile / '.yanlan-quota-renew.lock', os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            return 'lock_rejected'
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 'already_running'
        auth = authorization(profile, expected)
        if auth['expiresAt'] > (now() + 300) * 1000:
            return 'not_due'
        if not auth.get('refreshToken'):
            return 'reauthorization_required'
        # At most three CLI startups an hour, including process restarts. Never
        # continuously launch the CLI when the authorization server is unavailable.
        state_path = profile / '.yanlan-quota-renew-state.json'
        attempts = []
        if state_path.exists():
            attempts = [t for t in private_json(state_path).get('attempts', []) if now() - 3600 < t <= now()]
        if len(attempts) >= 3 or (attempts and now() - attempts[-1] < 180):
            return 'backoff'
        attempts.append(now())
        fd = os.open(state_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as file:
            os.fchmod(file.fileno(), 0o600)
            json.dump({'attempts': attempts}, file)
            file.flush()
            os.fsync(file.fileno())
        previous_expiry = auth['expiresAt']
        def renewed():
            try:
                updated = authorization(profile, expected)
                return updated['expiresAt'] > max(previous_expiry, (now() + 300) * 1000)
            except (OSError, ValueError, TypeError):
                return False
        runner(cli_command(CLI), cli_environment(worker_env, profile), str(profile), renewed)
        return 'renewed' if renewed() else 'renewal_unavailable'
    finally:
        os.close(lock)


def main():
    # The pin remains server-only. Missing pin fails before starting any CLI.
    expected = os.environ.get('CC_QUOTA_EXPECTED_ACCOUNT_ID', '')
    auth = authorization(PROFILE, expected)
    if auth['expiresAt'] > (time.time() + 300) * 1000:
        return 'not_due'
    with Path(CLI).open('rb') as binary:
        if hashlib.file_digest(binary, 'sha256').hexdigest() != CLI_SHA256:
            raise ValueError('cli_identity_rejected')
    pid = subprocess.check_output(['systemctl', 'show', WORKER, '-p', 'MainPID', '--value'], text=True, timeout=5).strip()
    if not pid.isdigit() or pid == '0':
        return 'worker_unavailable'
    worker_env = dict(item.split('=', 1) for item in Path('/proc/' + pid + '/environ').read_text().split('\0') if '=' in item)
    return renew(PROFILE, expected, worker_env)


if __name__ == '__main__':
    try:
        print('quota_authorization:' + main())
    except Exception:
        # Never log provider response, terminal output, profile contents or exceptions.
        print('quota_authorization:check_failed')
        raise SystemExit(1)
