import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {publicThinkingExtraBody}from'../src/cc-worker/session.js';
import { ClaudeCliAdapter } from '../src/cc-worker/index.js';
import { validateStrictMcpConfig } from '../src/cc-worker/main.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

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
    const child = fakeChild();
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

    const handle = adapter.run({ generationId: '../outside', agentId: 'agent', prompt: 'hello', systemPrompt: 'private persona', session: { mode: 'new' } });
    const promptFlag = capturedArgv.indexOf('--system-prompt-file');
    expect(promptFlag).toBeGreaterThan(-1);
    const promptPath = capturedArgv[promptFlag + 1]!;
    expect(dirname(promptPath)).toBe(join(root, 'private'));
    expect(readFileSync(promptPath, 'utf8')).toBe('private persona');
    expect(capturedArgv.join(' ')).not.toContain('private persona');
    expect(capturedOptions).toMatchObject({ shell: false, windowsHide: true });
    expect((capturedOptions.env as NodeJS.ProcessEnv).DISABLE_AUTOUPDATER).toBe('1');
    expect((capturedOptions.env as NodeJS.ProcessEnv).DISABLE_UPDATES).toBe('1');
    expect(capturedArgv).toEqual(expect.arrayContaining([
      '--permission-mode', 'dontAsk', '--tools', '', '--allowedTools', 'mcp__yanlan-mcp-bridge__*',
      '--setting-sources', '', '--disable-slash-commands', '--strict-mcp-config',
    ]));
    expect(capturedArgv.filter((value) => value.startsWith('mcp__'))).toEqual(['mcp__yanlan-mcp-bridge__*']);
    expect(capturedArgv).not.toEqual(expect.arrayContaining([
      '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', 'bypassPermissions',
      'Read', 'Write', 'Edit', 'Bash', 'WebFetch', 'WebSearch',
    ]));

    child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-1' })}\n`);
    child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`);
    child.emit('close', 0, null);
    await expect(handle.completion).resolves.toMatchObject({ state: 'completed', sessionId: 'session-1' });
    expect(existsSync(promptPath)).toBe(false);
  });

  it('waits for close after parser push failure and then returns error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-parser-'));
    tempDirs.push(root);
    const child = fakeChild();
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, terminateGraceMs: 10, spawnImpl: (() => child) as unknown as typeof import('node:child_process').spawn,
    });
    const handle = adapter.run({ generationId: 'g', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    let settled = false;
    void handle.completion.then(() => { settled = true; });
    child.stdout.write('not-json\n');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(child.kill).toHaveBeenCalledWith('SIGINT');
    child.emit('close', 0, null);
    await expect(handle.completion).resolves.toMatchObject({ state: 'error', exitCode: 0, failureCode: 'protocol_parse_error' });
  });

  it('treats parser.finish residual failure and exit 0 as error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-residual-'));
    tempDirs.push(root);
    const child = fakeChild();
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, spawnImpl: (() => child) as unknown as typeof import('node:child_process').spawn,
    });
    const handle = adapter.run({ generationId: 'g', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    child.stdout.write('{bad residual');
    child.emit('close', 0, null);
    await expect(handle.completion).resolves.toMatchObject({ state: 'error', exitCode: 0, failureCode: 'protocol_parse_error' });
  });

  it('rejects a CLI version label before prompt-file creation or process spawn', () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-invalid-model-'));
    tempDirs.push(root);
    const privateDir = join(root, 'private');
    const spawnImpl = vi.fn();
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: privateDir,
      env: { PATH: root, CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth-never-print' },
      spawnImpl: spawnImpl as unknown as typeof import('node:child_process').spawn,
    });
    let message = '';
    try {
      adapter.run({ generationId: 'g', agentId: 'agent', prompt: 'Bearer private-body', model: 'claude-code-2.1.231', session: { mode: 'new' } });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe('invalid Claude model configuration');
    expect(message).not.toContain('2.1.231');
    expect(message).not.toContain('Bearer');
    expect(message).not.toContain('fake-oauth-never-print');
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(existsSync(privateDir)).toBe(false);
  });

  it('classifies result errors, allowlisted subtype, and cross-chunk stderr without exposing stderr', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-result-error-'));
    tempDirs.push(root);
    const child = fakeChild();
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, spawnImpl: (() => child) as unknown as typeof import('node:child_process').spawn,
    });
    const handle = adapter.run({ generationId: 'g', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    const events = (async () => { const seen = []; for await (const event of handle.events) seen.push(event); return seen; })();
    child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' })}\n`);
    child.stderr.write('Bearer secret-value rate li');
    child.stderr.write('mit API_KEY=super-secret');
    child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'private body' })}\n`);
    child.emit('close', 1, 'SIGTERM');
    await expect(handle.completion).resolves.toMatchObject({
      state: 'error', failureCode: 'rate_limit', exitCode: 1, signal: 'SIGTERM', resultSubtype: 'error_during_execution',
    });
    expect(JSON.stringify(await events)).not.toContain('secret-value');
    expect(JSON.stringify(await events)).not.toContain('super-secret');
    expect(JSON.stringify(await events)).not.toContain('private body');
  });

  it('classifies spawn errors, nonzero exits, and captured sessions without a completed result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-terminal-class-'));
    tempDirs.push(root);
    const spawnChild = fakeChild();
    const exitChild = fakeChild();
    const incompleteChild = fakeChild();
    const children = [spawnChild, exitChild, incompleteChild];
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, spawnImpl: (() => children.shift()!) as unknown as typeof import('node:child_process').spawn,
    });

    const spawned = adapter.run({ generationId: 'spawn', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    spawnChild.emit('error', new Error('OAuth secret must not escape'));
    spawnChild.emit('close', null, null);
    await expect(spawned.completion).resolves.toMatchObject({ state: 'error', failureCode: 'spawn_error', exitCode: null });

    const exited = adapter.run({ generationId: 'exit', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    exitChild.stderr.write('unrecognized private diagnostic');
    exitChild.emit('close', 23, 'SIGTERM');
    await expect(exited.completion).resolves.toMatchObject({
      state: 'error', failureCode: 'process_exit_nonzero', exitCode: 23, signal: 'SIGTERM',
    });

    const incomplete = adapter.run({ generationId: 'incomplete', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    incompleteChild.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'captured' })}\n`);
    incompleteChild.emit('close', 0, null);
    await expect(incomplete.completion).resolves.toMatchObject({ state: 'error', failureCode: 'invalid_completed_session' });
  });

  it.each([
    [{ mode: 'new' } as const, undefined],
    [{ mode: 'resume', sessionId: 'expected' } as const, 'different'],
    [{ mode: 'fork', sessionId: 'source' } as const, 'source'],
  ])('rejects missing or invalid init session lineage for %o', async (session, captured) => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-session-'));
    tempDirs.push(root);
    const child = fakeChild();
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, spawnImpl: (() => child) as unknown as typeof import('node:child_process').spawn,
    });
    const handle = adapter.run({ generationId: 'g', agentId: 'agent', prompt: 'x', session });
    if (captured !== undefined) child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: captured })}\n`);
    child.emit('close', 0, null);
    await expect(handle.completion).resolves.toMatchObject({ state: 'error', failureCode: 'invalid_completed_session' });
  });

  it('abort and timeout remain pending until child close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-terminal-'));
    tempDirs.push(root);
    const abortChild = fakeChild();
    const timeoutChild = fakeChild();
    const children = [abortChild, timeoutChild];
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, terminateGraceMs: 10, spawnImpl: (() => children.shift()!) as unknown as typeof import('node:child_process').spawn,
    });
    const aborted = adapter.run({ generationId: 'g1', agentId: 'agent', prompt: 'x', session: { mode: 'new' } });
    aborted.abort();
    let abortSettled = false;
    void aborted.completion.then(() => { abortSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(abortSettled).toBe(false);
    abortChild.emit('close', null, 'SIGINT');
    await expect(aborted.completion).resolves.toMatchObject({ state: 'aborted', failureCode: 'aborted' });

    const timed = adapter.run({ generationId: 'g2', agentId: 'agent', prompt: 'x', session: { mode: 'new' }, timeoutMs: 5 });
    let timeoutSettled = false;
    void timed.completion.then(() => { timeoutSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 8));
    expect(timeoutSettled).toBe(false);
    expect(timeoutChild.kill).toHaveBeenCalledWith('SIGINT');
    timeoutChild.emit('close', null, 'SIGTERM');
    await expect(timed.completion).resolves.toMatchObject({ state: 'timed_out', failureCode: 'run_timeout', signal: 'SIGTERM' });
  });

  it.each(['first-byte', 'idle'] as const)('enforces %s timeout and still waits for close', async (kind) => {
    const root = mkdtempSync(join(tmpdir(), `yanlan-cc-${kind}-`));
    tempDirs.push(root);
    const child = fakeChild();
    const adapter = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: join(root, 'private'),
      env: { PATH: root }, terminateGraceMs: 10, spawnImpl: (() => child) as unknown as typeof import('node:child_process').spawn,
    });
    const handle = adapter.run({
      generationId: 'g', agentId: 'agent', prompt: 'x', session: { mode: 'new' },
      ...(kind === 'first-byte' ? { firstByteTimeoutMs: 5 } : { idleTimeoutMs: 5 }),
    });
    if (kind === 'idle') child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 9));
    expect(child.kill).toHaveBeenCalledWith('SIGINT');
    let settled = false;
    void handle.completion.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    child.emit('close', null, 'SIGTERM');
    await expect(handle.completion).resolves.toMatchObject({
      state: 'timed_out', failureCode: kind === 'first-byte' ? 'first_byte_timeout' : 'idle_timeout',
    });
  });

  it('enforces prompt and private temporary directory budgets before spawning', () => {
    const root = mkdtempSync(join(tmpdir(), 'yanlan-cc-budget-'));
    tempDirs.push(root);
    const privateDir = join(root, 'private');
    const spawnImpl = vi.fn();
    const promptLimited = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: privateDir,
      env: { PATH: root }, maxPromptBytes: 3, spawnImpl: spawnImpl as unknown as typeof import('node:child_process').spawn,
    });
    expect(() => promptLimited.run({ generationId: 'g', agentId: 'agent', prompt: 'four', session: { mode: 'new' } })).toThrow('prompt exceeds');
    const fileLimited = new ClaudeCliAdapter({
      binaryPath: join(root, 'claude'), cwd: root, mcpConfigPath: join(root, 'mcp.json'), privateTempDir: privateDir,
      env: { PATH: root }, maxTempFiles: 0, spawnImpl: spawnImpl as unknown as typeof import('node:child_process').spawn,
    });
    expect(() => fileLimited.run({ generationId: 'g', agentId: 'agent', prompt: 'x', session: { mode: 'new' } })).toThrow('temp file limit');
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});

it.each([['claude-opus-5-5',{type:'adaptive',display:'summarized'}],['claude-sonnet-4-5-20250929',{type:'enabled',budget_tokens:31999,display:'summarized'}]] as const)('requests only public summaries for supported %s without changing output/effort',async(model,thinking)=>{
 expect(JSON.parse(publicThinkingExtraBody(model)!)).toEqual({thinking});
 for(const mode of ['new','resume','fork'] as const){
  const root=mkdtempSync(join(tmpdir(),'yanlan-summary-env-'));tempDirs.push(root);const child=fakeChild();let options:Record<string,unknown>={};
  const adapter=new ClaudeCliAdapter({binaryPath:join(root,'claude'),cwd:root,mcpConfigPath:join(root,'mcp.json'),privateTempDir:join(root,'private'),env:{PATH:root},spawnImpl:((_binary:unknown,_args:unknown,opts:Record<string,unknown>)=>{options=opts;return child;}) as unknown as typeof import('node:child_process').spawn});
  const handle=adapter.run({generationId:'fixture',agentId:'fixture',prompt:'fictional',model,session:mode==='new'?{mode}:{mode,sessionId:'fixture-parent'}});
  expect(JSON.parse((options.env as NodeJS.ProcessEnv).CLAUDE_CODE_EXTRA_BODY!)).toEqual({thinking});
  child.emit('close',1,null);await handle.completion;
 }
});
it('does not guess thinking configuration for unknown/custom models',()=>{for(const model of [undefined,'custom-model','sonnet','claude-sonnet-4-6'])expect(publicThinkingExtraBody(model)).toBeUndefined();});
