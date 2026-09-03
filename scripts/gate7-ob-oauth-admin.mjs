#!/opt/yanlan/runtime/node/bin/node
import { readFile } from 'node:fs/promises';

const API = 'http://127.0.0.1:4400/api/v1';
const ENV_FILE = '/etc/yanlan/gate7-staging.secret.env';
const NAME = 'ombre-brain';
const RESOURCE = 'https://brain.maomao.im/mcp';

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function backendToken() {
  const source = await readFile(ENV_FILE, 'utf8');
  const line = source.split(/\r?\n/u).find((entry) => entry.startsWith('AUTH_TOKEN='));
  if (line === undefined || line.slice('AUTH_TOKEN='.length) === '') throw new Error('AUTH_TOKEN unavailable');
  return line.slice('AUTH_TOKEN='.length);
}

async function request(token, path, init = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const body = response.status === 204 ? {} : await response.json();
  if (!response.ok) throw new Error(`Backend API failed with HTTP ${response.status}`);
  return body;
}

async function configuredServer(token) {
  const listed = await request(token, '/mcp-servers');
  const matches = listed.mcp_servers.filter((server) => server.name === NAME);
  if (matches.length > 1) throw new Error('ombre-brain configuration is not unique');
  if (matches.length === 1) {
    const server = matches[0];
    if (server.url !== RESOURCE || server.auth_type !== 'oauth' || server.enabled !== 0) {
      throw new Error('existing ombre-brain configuration does not match the staging contract');
    }
    return server;
  }
  const created = await request(token, '/mcp-servers', {
    method: 'POST',
    body: JSON.stringify({ name: NAME, url: RESOURCE, transport: 'streamable-http', auth_type: 'oauth', enabled: false }),
  });
  return created.mcp_server;
}

async function main() {
  const mode = process.argv[2];
  if (mode !== 'prepare' && mode !== 'authorize') throw new Error('mode must be prepare or authorize');
  const token = await backendToken();
  const server = await configuredServer(token);
  if (mode === 'prepare') {
    process.stdout.write(JSON.stringify({ configured: true, oauth: true, enabled: false, bound: false, memory_recall: 'off' }) + '\n');
    return;
  }
  const started = await request(token, `/mcp-servers/${server.id}/oauth/start`, { method: 'POST', body: '{}' });
  const authorizationUrl = started.authorization?.url;
  if (typeof authorizationUrl !== 'string' || !authorizationUrl.startsWith('https://')) throw new Error('authorization URL unavailable');
  process.stdout.write(`${authorizationUrl}\n`);
}

main().catch((error) => fail(error instanceof Error ? error.message : 'unknown failure'));
