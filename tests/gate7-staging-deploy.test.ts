import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const backend = readFileSync('deploy/systemd/yanlan-gate7-staging.service.example', 'utf8');
const worker = readFileSync('deploy/systemd/yanlan-cc-worker-gate7-staging.service.example', 'utf8');
const productionWorker = readFileSync('deploy/systemd/yanlan-cc-worker.service.example', 'utf8');
const tmpfiles = readFileSync('deploy/tmpfiles.d/yanlan-gate7-staging.conf', 'utf8');
const mcp = JSON.parse(readFileSync('deploy/claude-code/mcp.gate7-staging.example.json', 'utf8')) as {
  mcpServers: Record<string, { command: string; args: string[] }>;
};
const oauth = readFileSync('deploy/claude-code/configure-gate7-staging-oauth.sh', 'utf8');
const cloudflared = readFileSync('deploy/systemd/cloudflared-yanlan-cc-staging.service.example', 'utf8');
const cloudflaredToken = readFileSync('deploy/cloudflared/configure-yanlan-cc-staging-token.sh', 'utf8');

describe('Gate 7 staging deployment templates', () => {
  it('binds the backend only to loopback and a peer-auth _test database', () => {
    expect(backend).toContain('Environment=HOST=127.0.0.1');
    expect(backend).toContain('postgresql:///yanlan_gate7_staging_test?host=/var/run/postgresql');
    expect(backend).not.toContain('0.0.0.0');
    expect(backend).toContain('YANLAN_TOOL_RUNTIME_SOCKET=/run/yanlan-gate7/tool-runtime.sock');
    expect(backend).toContain('Environment=COOKIE_SECURE=true');
    expect(backend).toContain(
      'MCP_OAUTH_REDIRECT_URI=https://yanlan-staging.maomao.im/api/v1/mcp-oauth/callback',
    );
    expect(backend).toContain('MCP_OAUTH_ALLOWED_ORIGINS=https://brain.maomao.im');
    expect(backend).toContain('MEMORY_RECALL_MCP_SERVER_NAME=ombre-brain');
    expect(backend).toContain('MEMORY_RECALL_MCP_ORIGIN=https://brain.maomao.im');
  });

  it('pins worker safety, quota-off, proxy and local Unix sockets', () => {
    expect(worker).toContain('Environment=CLAUDE_CODE_VERSION=2.1.236');
    expect(worker).toContain('Environment=CLAUDE_BINARY=/opt/yanlan/runtime/claude/2.1.236/claude');
    expect(worker).toContain('Environment=DISABLE_AUTOUPDATER=1');
    expect(worker).toContain('Environment=DISABLE_UPDATES=1');
    expect(worker).toContain('Environment=CC_QUOTA_ENDPOINT_ENABLED=0');
    expect(worker).toContain('Environment=HTTP_PROXY=http://127.0.0.1:7890');
    expect(worker).toContain('Environment=CC_WORKER_SOCKET=/run/yanlan-gate7/cc-worker.sock');
    expect(worker).not.toContain('--dangerously-skip-permissions');
    for (const unit of [worker, productionWorker]) {
      expect(unit).toContain('Environment=CLAUDE_CODE_VERSION=2.1.236');
      expect(unit).toContain('Environment=CLAUDE_BINARY=/opt/yanlan/runtime/claude/2.1.236/claude');
      expect(unit).toContain('Environment=DISABLE_AUTOUPDATER=1');
      expect(unit).toContain('Environment=DISABLE_UPDATES=1');
    }
  });

  it('uses a stable non-world-writable shared runtime directory with real lifecycle coupling', () => {
    expect(tmpfiles).toContain('d /run/yanlan-gate7 0770 yanlan yanlan -');
    expect(tmpfiles).not.toMatch(/\s077[1-7]\s/u);
    expect(backend).not.toContain('RuntimeDirectory=yanlan-gate7');
    expect(worker).not.toContain('RuntimeDirectory=yanlan-gate7');
    expect(backend).toContain('After=network-online.target postgresql.service systemd-tmpfiles-setup.service');
    expect(worker).toContain('BindsTo=yanlan-gate7-staging.service');
    expect(worker).toContain('PartOf=yanlan-gate7-staging.service');
    expect(worker).toContain('After=network-online.target yanlan-gate7-staging.service systemd-tmpfiles-setup.service');
    expect(backend).toContain('YANLAN_TOOL_RUNTIME_SOCKET=/run/yanlan-gate7/tool-runtime.sock');
    expect(worker).toContain('YANLAN_TOOL_RUNTIME_SOCKET=/run/yanlan-gate7/tool-runtime.sock');
    expect(worker).toContain('CC_WORKER_SOCKET=/run/yanlan-gate7/cc-worker.sock');
    expect(worker).toContain(
      'ExecStartPre=/usr/bin/curl --silent --show-error --output /dev/null --max-time 2 --unix-socket /run/yanlan-gate7/tool-runtime.sock http://localhost/healthz',
    );
    expect(worker).not.toContain('ExecStartPre=/usr/bin/test -S /run/yanlan-gate7/tool-runtime.sock');
  });

  it('routes every staging process through the atomic release symlink', () => {
    expect(backend).toContain('WorkingDirectory=/opt/yanlan/staging-current');
    expect(backend).toContain('/opt/yanlan/staging-current/dist/server/index.js');
    expect(worker).toContain('WorkingDirectory=/opt/yanlan/staging-current');
    expect(worker).toContain('/opt/yanlan/staging-current/dist/cc-worker/main.js');
    expect(backend).not.toContain('/opt/yanlan/releases/');
    expect(worker).not.toContain('/opt/yanlan/releases/');
  });

  it('exposes exactly the Yanlan MCP Bridge in strict staging config', () => {
    expect(Object.keys(mcp.mcpServers)).toEqual(['yanlan-mcp-bridge']);
    expect(mcp.mcpServers['yanlan-mcp-bridge']?.args).toEqual([
      '/opt/yanlan/staging-current/dist/mcp-bridge/main.js',
      '--socket',
      '/run/yanlan-gate7/tool-runtime.sock',
    ]);
  });

  it('uses hidden interactive OAuth input and never prints the value', () => {
    expect(oauth).toContain('IFS= read -r oauth_token');
    expect(oauth).toContain('stty -echo');
    expect(oauth).not.toMatch(/echo\s+["']?\$oauth_token/);
    expect(oauth).not.toContain('set -x');
    expect(oauth).toContain('chmod 0640');
  });

  it('keeps the dedicated staging tunnel fail-closed until an interactive token is installed', () => {
    expect(cloudflared).toContain('User=cloudflared-yanlan');
    expect(cloudflared).toContain('Group=cloudflared-yanlan');
    expect(cloudflared).toContain(
      'ExecCondition=/usr/bin/test -s /etc/cloudflared-yanlan/yanlan-cc-staging.token',
    );
    expect(cloudflared).not.toContain('ExecStartPre=/usr/bin/test -s');
    expect(cloudflared).toContain('http://127.0.0.1:4400/readyz');
    expect(cloudflared).toContain('--metrics 127.0.0.1:20242');
    expect(cloudflared).toContain(
      '--token-file /etc/cloudflared-yanlan/yanlan-cc-staging.token',
    );
    expect(cloudflared).not.toMatch(/--token(?:\s|=)(?!-file)/u);
    expect(cloudflared).not.toContain('TUNNEL_TOKEN=');
    expect(cloudflared).not.toContain('/etc/yanlan/cloudflared');
    expect(cloudflared).not.toContain('0.0.0.0');
    expect(cloudflared).not.toMatch(/(?:yanlan|brain)\.maomao\.im/u);

    expect(cloudflaredToken).toContain("IFS= read -r -s -p");
    expect(cloudflaredToken).toContain('chmod 0640');
    expect(cloudflaredToken).toContain('token_dir=/etc/cloudflared-yanlan');
    expect(cloudflaredToken).toContain('chown root:"$service_user"');
    expect(cloudflaredToken).toContain('refusing to overwrite it');
    expect(cloudflaredToken).toContain('systemctl enable --now "$service_name"');
    expect(cloudflaredToken).not.toMatch(/echo\s+["']?\$tunnel_token/u);
    expect(cloudflaredToken).not.toContain('set -x');
  });
});
