import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMainEntrypoint, loadWorkerConfig } from '../src/cc-worker/main.js';

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function stubValidConfig(): string {
  const root = mkdtempSync(join(tmpdir(), 'yanlan-worker-config-'));
  dirs.push(root);
  vi.stubEnv('PATH', [join(root, 'bin'), join(root, 'node')].join(delimiter));
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'home', '.claude'));
  vi.stubEnv('CC_WORKER_SOCKET', join(root, 'cc-worker.sock'));
  vi.stubEnv('CLAUDE_BINARY', join(root, 'bin', 'claude'));
  vi.stubEnv('CC_WORKDIR', join(root, 'workspace'));
  vi.stubEnv('YANLAN_MCP_CONFIG', join(root, 'mcp.json'));
  vi.stubEnv('CC_PRIVATE_TEMP_DIR', join(root, 'private'));
  vi.stubEnv('CC_SERVICE_TOKEN', 'fake-service-token-123');
  vi.stubEnv('CLAUDE_CODE_VERSION', '2.1.236');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'fake-oauth-token-never-print');
  vi.stubEnv('YANLAN_TOOL_RUNTIME_TOKEN', 'fake-tool-runtime-token');
  vi.stubEnv('YANLAN_TOOL_RUNTIME_SOCKET', join(root, 'tool-runtime.sock'));
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  return root;
}

describe('CC worker secure config', () => {
  it('keeps pinned quota authorization separate from the chat child environment',()=>{
    const root=stubValidConfig();
    vi.stubEnv('CC_QUOTA_AUTH_FILE',join(root,'quota','.credentials.json'));
    vi.stubEnv('CC_QUOTA_EXPECTED_ACCOUNT_ID','fictional-verified-account');
    const config=loadWorkerConfig();
    expect(config.quotaExpectedAccountId).toBe('fictional-verified-account');
    expect(config.cliEnv.CC_QUOTA_AUTH_FILE).toBeUndefined();
    expect(config.cliEnv.CC_QUOTA_EXPECTED_ACCOUNT_ID).toBeUndefined();
    expect(config.cliEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-oauth-token-never-print');
  });
  it('recognizes a symlinked executable path after canonicalization', () => {
    const releaseEntry = join('opt', 'yanlan', 'releases', 'gate75', 'dist', 'cc-worker', 'main.js');
    const symlinkEntry = join('opt', 'yanlan', 'staging-current', 'dist', 'cc-worker', 'main.js');
    const importUrl = pathToFileURL(releaseEntry).href;
    expect(isMainEntrypoint(importUrl, symlinkEntry, () => releaseEntry)).toBe(true);
    expect(isMainEntrypoint(importUrl, undefined, () => releaseEntry)).toBe(false);
  });

  it('passes subscription OAuth and explicit config/home to the child environment', () => {
    stubValidConfig();
    const config = loadWorkerConfig();
    expect(config.cliEnv).toMatchObject({
      HOME: expect.stringContaining('home'), CLAUDE_CONFIG_DIR: expect.stringContaining('.claude'),
      CLAUDE_CODE_OAUTH_TOKEN: expect.any(String), DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1',
    });
    expect(config).toMatchObject({ quotaEndpointEnabled: false });
    expect(config.expectedClaudeVersion).toBe('2.1.236');
    expect(config).not.toHaveProperty('model');
    expect(config.cliEnv).not.toHaveProperty('model');
    expect(config.quotaAuthorization).toBeUndefined();
    expect(JSON.stringify({ ...config, cliEnv: { ...config.cliEnv, CLAUDE_CODE_OAUTH_TOKEN: '[REDACTED]' } })).not.toContain('fake-oauth-token-never-print');
  });

  it('wires the optional quota endpoint only behind an explicit feature flag', () => {
    stubValidConfig();
    vi.stubEnv('CC_QUOTA_ENDPOINT_ENABLED', '1');
    vi.stubEnv('CC_QUOTA_ENDPOINT', 'https://fixture.invalid/usage');
    const config = loadWorkerConfig();
    expect(config).toMatchObject({ quotaEndpointEnabled: true, quotaEndpoint: 'https://fixture.invalid/usage', quotaAuthorization: expect.any(String) });
    expect(JSON.stringify({ ...config, quotaAuthorization: '[REDACTED]', cliEnv: {} })).not.toContain('fake-oauth-token-never-print');
  });

  it('fails closed when ANTHROPIC_API_KEY could override subscription OAuth identity', () => {
    stubValidConfig();
    vi.stubEnv('ANTHROPIC_API_KEY', 'fake-api-key-never-print');
    let message = '';
    try { loadWorkerConfig(); } catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toContain('conflicts with subscription OAuth identity');
    expect(message).not.toContain('fake-api-key-never-print');
    expect(message).not.toContain('fake-oauth-token-never-print');
  });
});
