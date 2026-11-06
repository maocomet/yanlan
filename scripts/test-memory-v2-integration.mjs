// Deliberately refuses deployment configuration and SSH credential fallbacks.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const url = new URL(process.env.TEST_DATABASE_URL || '');
assert.equal(url.hostname, '127.0.0.1');
assert.match(url.pathname, /^\/yanlan_memory[a-z0-9_]*_test$/);
assert.equal(url.pathname.slice(1), process.env.TEST_DATABASE_NAME);
const suites = JSON.parse(readFileSync(new URL('../tests/memory-v2-integration-suites.json', import.meta.url), 'utf8'));
const files = suites[process.argv[2]];
assert.ok(Array.isArray(files), 'Choose memory or chat suite');
const env = {...process.env, DATABASE_URL: url.href};
delete env.TEST_DB_SSH_HOST;
const args = ['vitest', 'run', ...files, '--retry=0'];
if (process.env.INTEGRATION_TEST_REPORT) args.push('--reporter=json', '--outputFile=' + process.env.INTEGRATION_TEST_REPORT);
execFileSync('npx', args, {env, stdio: 'inherit'});
