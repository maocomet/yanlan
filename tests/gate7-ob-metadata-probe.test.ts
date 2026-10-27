import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { summarizeMcpList } from '../scripts/gate7-ob-metadata-probe.mjs';

describe('Gate 7 OB metadata probe', () => {
  it('reports only fixed metadata for the expected server', () => {
    const secret = 'never-emit-private-token';
    const summary = summarizeMcpList('', `ombre-brain: https://private.invalid/mcp - ✓ Connected ${secret}`, 0, undefined);
    expect(summary).toEqual({ exit_code:0,server_count:1,expected_server_present:true,expected_server_connected:true,stderr_present:true,timed_out:false });
    expect(JSON.stringify(summary)).not.toContain(secret);
    expect(JSON.stringify(summary)).not.toContain('private.invalid');
  });

  it('does not expose unknown server names or diagnostic text', () => {
    const summary = summarizeMcpList('unknown-private: command - Failed to connect', 'private diagnostic', 1, 'ETIMEDOUT');
    expect(summary).toEqual({ exit_code:1,server_count:1,expected_server_present:false,expected_server_connected:false,stderr_present:true,timed_out:true });
    expect(summary).not.toHaveProperty('servers');
    expect(summary).not.toHaveProperty('diagnostic');
  });

  it('never opens Claude configuration or secret files itself', () => {
    const source = readFileSync(new URL('../scripts/gate7-ob-metadata-probe.mjs', import.meta.url), 'utf8');
    expect(source).not.toContain('readFile');
    expect(source).not.toContain('.claude.json');
    expect(source).not.toContain('AUTH_TOKEN');
    expect(source).not.toContain('EnvironmentFile');
    expect(source).toContain("spawnSync(BINARY, ['mcp', 'list']");
    expect(source).toContain('shell: false');
  });
});
