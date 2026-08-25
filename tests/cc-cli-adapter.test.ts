import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCliAdapter } from '../src/cc-worker/index.js';
import { validateStrictMcpConfig } from '../src/cc-worker/main.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('Claude CLI runtime adapter', () => {
  it('accepts only one absolute stdio Yanlan MCP bridge', () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-mcp-config-'));
    tempDirs.push(root);
    const path = join(root, 'mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { 'yanlan-mcp-bridge': { command: join(root, 'bridge'), args: ['--socket', join(root, 'tool.sock')] } } }));
    expect(() => validateStrictMcpConfig(path)).not.toThrow();
    writeFileSync(path, JSON.stringify({ mcpServers: { 'yanlan-mcp-bridge': { url: 'http://127.0.0.1:9999' }, userTool: { command: join(root, 'other') } } }));
    expect(() => validateStrictMcpConfig(path)).toThrow('only yanlan-mcp-bridge');
  });

  it('spawns directly, keeps the system prompt in a private file, and removes it at terminal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-adapter-'));
    tempDirs.push(root);
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn(() => true);
    let capturedArgv: string[] = [];
    let capturedOptions: Record<string, unknown> = {};
    const spawnImpl = ((_binary: string, argv: string[], options: Record<string, unknown>) => {
      capturedArgv = argv;
      capturedOptions = options;
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'),
      privateTempDir: join(root, 'private'), env: { PATH: root }, spawnImpl,
    });

    const handle = adapter.run({ generationId: 'gen-1', prompt: 'hello', systemPrompt: 'private persona', session: { mode: 'new' } });
    const promptFlag = capturedArgv.indexOf('--system-prompt-file');
    expect(promptFlag).toBeGreaterThan(-1);
    const promptPath = capturedArgv[promptFlag + 1]!;
    expect(readFileSync(promptPath, 'utf8')).toBe('private persona');
    expect(capturedArgv.join(' ')).not.toContain('private persona');
    expect(capturedOptions).toMatchObject({ shell: false, windowsHide: true });
    expect((capturedOptions.env as NodeJS.ProcessEnv).DISABLE_AUTOUPDATER).toBe('1');

    child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-1' })}\n`);
    child.emit('close', 0, null);
    await expect(handle.completion).resolves.toMatchObject({ state: 'completed', sessionId: 'session-1' });
    expect(existsSync(promptPath)).toBe(false);
  });
});
