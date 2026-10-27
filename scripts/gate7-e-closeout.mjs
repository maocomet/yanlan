import { execFileSync, spawnSync } from 'node:child_process';
import pg from '/opt/yanlan/releases/gate7-r3-staging/node_modules/pg/lib/index.js';

const unit = execFileSync('systemctl', ['cat', 'yanlan-gate7-staging.service'], { encoding: 'utf8' });
const databaseUrl = unit.match(/DATABASE_URL=([^\s"']+)/u)?.[1];
if (!databaseUrl) throw new Error('db_unavailable');
const pool = new pg.Pool({ connectionString: databaseUrl });
const result = await pool.query(`select
  (select count(*)::int from generation where status in ('pending','running','streaming')) active,
  (select count(*)::int from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and state<>'idle') nonidle,
  (select count(*)::int from mcp_server where enabled=1 and cached_tools @> '{"tools":[{"name":"yanlan_test_echo"}]}'::jsonb) echo`);
await pool.end();
const services = execFileSync('systemctl', ['is-active', 'yanlan-gate7-staging.service', 'yanlan-cc-worker-gate7-staging.service'], { encoding: 'utf8' })
  .trim().split(/\s+/u).every((status) => status === 'active');
const worker = JSON.parse(execFileSync('curl', ['--silent', '--unix-socket', '/run/yanlan-gate7/cc-worker.sock', 'http://localhost/healthz'], { encoding: 'utf8' }));
const children = spawnSync('pgrep', ['-u', 'claude', '-f', '/opt/yanlan/runtime/claude/2.1.236/claude'], { encoding: 'utf8' }).stdout.trim();
process.stdout.write(`${JSON.stringify({
  services,
  workerReady: worker.status === 'ok',
  activeRuns: worker.active_runs,
  activeGenerations: result.rows[0].active,
  nonIdleDatabaseSessions: result.rows[0].nonidle,
  enabledEchoServers: result.rows[0].echo,
  claudeChildren: children === '' ? 0 : children.split(/\r?\n/u).length,
})}\n`);
