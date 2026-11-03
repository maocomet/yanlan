import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const BINARY = '/opt/yanlan/runtime/claude/2.1.236/claude';
const EXPECTED_SERVER = 'ombre-brain';
const MAX_OUTPUT_BYTES = 64 * 1024;

export function summarizeMcpList(stdout, stderr, status, errorCode) {
  const diagnostic = `${stdout ?? ''}\n${stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/gu, '');
  const lines = diagnostic.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const serverLines = lines.filter((line) => /:\s*(?:https?:\/\/|\S+\s+-\s+)/u.test(line));
  const expected = serverLines.filter((line) => line.startsWith(`${EXPECTED_SERVER}:`));
  return {
    exit_code: status ?? 1,
    server_count: serverLines.length,
    expected_server_present: expected.length === 1,
    expected_server_connected: expected.length === 1 && /(?:connected|✓)/iu.test(expected[0]),
    stderr_present: (stderr ?? '').trim() !== '',
    timed_out: errorCode === 'ETIMEDOUT',
  };
}

function main() {
  const passwd = execFileSync('getent', ['passwd', 'claude'], { encoding: 'utf8' }).trim().split(':');
  const uid = Number(passwd[2]);
  const home = passwd[5];
  const gid = Number(execFileSync('getent', ['group', 'yanlan'], { encoding: 'utf8' }).trim().split(':')[2]);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || home === '') throw new Error('identity_unavailable');
  const result = spawnSync(BINARY, ['mcp', 'list'], {
    uid,
    gid,
    cwd: home,
    env: {
      PATH: '/opt/yanlan/runtime/claude/2.1.236:/opt/yanlan/runtime/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: home,
    },
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: 30_000,
    shell: false,
  });
  process.stdout.write(`${JSON.stringify(summarizeMcpList(result.stdout, result.stderr, result.status, result.error?.code))}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
