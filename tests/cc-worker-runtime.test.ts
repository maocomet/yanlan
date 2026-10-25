import { describe, expect, it, vi } from 'vitest';
import {
  buildYanlanMcpAllowedTool,
  buildClaudeStreamArgv,
  FakeCcRuntimeAdapter,
  YANLAN_MCP_SERVER_NAME,
  WorkerRunStateMachine,
} from '../src/cc-worker/index.js';

describe('CC session argv contract', () => {
  it('uses stream-json without a shell or unsafe permission flags', () => {
    expect(buildClaudeStreamArgv({ session: { mode: 'new' }, model: 'sonnet' })).toEqual([
      '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-mode', 'dontAsk', '--tools', '',
      '--allowedTools', 'mcp__yanlan-mcp-bridge__*',
      '--setting-sources', '', '--disable-slash-commands',
      '--settings', '{"showThinkingSummaries":true}', '--strict-mcp-config',
      '--model', 'sonnet',
    ]);
    const resume = buildClaudeStreamArgv({ session: { mode: 'resume', sessionId: 'session-1' } });
    const fork = buildClaudeStreamArgv({ session: { mode: 'fork', sessionId: 'session-1' } });
    expect(resume).toEqual([
      '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-mode', 'dontAsk', '--tools', '',
      '--allowedTools', 'mcp__yanlan-mcp-bridge__*',
      '--setting-sources', '', '--disable-slash-commands',
      '--settings', '{"showThinkingSummaries":true}', '--strict-mcp-config',
      '--resume', 'session-1',
    ]);
    expect(fork).toEqual([...resume, '--fork-session']);
    expect([...resume, ...fork]).not.toContain('--dangerously-skip-permissions');
  });

  it('rejects option injection in model and malformed session ids', () => {
    expect(() => buildClaudeStreamArgv({ session: { mode: 'new' }, model: '--evil' })).toThrow('invalid model');
    expect(() => buildClaudeStreamArgv({ session: { mode: 'resume', sessionId: 'x y' } })).toThrow('invalid session id');
  });

  it.each([
    'claude-code-2.1.231', 'Claude Code 2.1.231', '2.1.231 (Claude Code)',
    'claude-code-2.1.236', 'Claude Code 2.1.236', '2.1.236 (Claude Code)',
  ])('rejects CLI version label %s as a model', (model) => {
    let message = '';
    try { buildClaudeStreamArgv({ session: { mode: 'new' }, model }); } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe('invalid Claude model configuration');
    expect(message).not.toContain(model);
  });

  it('passes MCP and system prompt files as separate validated argv values', () => {
    const argv = buildClaudeStreamArgv({
      session: { mode: 'new' }, mcpConfigPath: '/run/yanlan/mcp.json', systemPromptPath: '/run/yanlan/private/system.txt',
    });
    expect(argv).toContain('--strict-mcp-config');
    expect(argv).toEqual(expect.arrayContaining(['--mcp-config', '/run/yanlan/mcp.json', '--system-prompt-file', '/run/yanlan/private/system.txt']));
    expect(argv.slice(argv.indexOf('--tools'), argv.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(argv.slice(argv.indexOf('--allowedTools'), argv.indexOf('--allowedTools') + 2)).toEqual([
      '--allowedTools', 'mcp__yanlan-mcp-bridge__*',
    ]);
    expect(argv.slice(argv.indexOf('--setting-sources'), argv.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', '']);
    expect(argv).not.toEqual(expect.arrayContaining(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']));
    expect(argv).not.toContain('bypassPermissions');
    expect(argv).not.toEqual(expect.arrayContaining(['Read', 'Write', 'Edit', 'Bash', 'WebFetch', 'WebSearch']));
    expect(argv.filter((value) => value.startsWith('mcp__'))).toEqual(['mcp__yanlan-mcp-bridge__*']);
  });

  it('constructs only the strict Yanlan MCP namespace and rejects injection-shaped components', () => {
    expect(buildYanlanMcpAllowedTool(YANLAN_MCP_SERVER_NAME)).toBe('mcp__yanlan-mcp-bridge__*');
    expect(buildYanlanMcpAllowedTool(YANLAN_MCP_SERVER_NAME, 'yanlan_test_echo')).toBe(
      'mcp__yanlan-mcp-bridge__yanlan_test_echo',
    );
    for (const serverName of ['', ' ', '--evil', 'other-server', 'yanlan-mcp-bridge__other']) {
      expect(() => buildYanlanMcpAllowedTool(serverName)).toThrow('invalid Yanlan MCP server name');
    }
    for (const toolName of ['', ' ', '--evil', '*__other', 'tool name', 'tool\n--permission-mode']) {
      expect(() => buildYanlanMcpAllowedTool(YANLAN_MCP_SERVER_NAME, toolName)).toThrow('invalid Yanlan MCP tool name');
    }
  });
});

describe('CC Worker run state machine', () => {
  it('allows exactly one terminal winner in abort/completion races', () => {
    const terminals: string[] = [];
    const run = new WorkerRunStateMachine((state) => terminals.push(state));
    expect(run.start()).toBe(true);
    expect(run.abort()).toBe(true);
    expect(run.complete()).toBe(false);
    expect(run.fail()).toBe(false);
    expect(run.state).toBe('aborted');
    expect(terminals).toEqual(['aborted']);
  });

  it('transitions to timed_out and ignores late completion', async () => {
    vi.useFakeTimers();
    try {
      const run = new WorkerRunStateMachine();
      run.start(50);
      await vi.advanceTimersByTimeAsync(50);
      expect(run.state).toBe('timed_out');
      expect(run.complete()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('fake CC adapter/process', () => {
  it('captures a session, preserves unknown events, classifies stderr without text, and exits', async () => {
    const adapter = new FakeCcRuntimeAdapter([
      { type: 'event', value: { type: 'system', session_id: 'session-42' } },
      { type: 'event', value: { type: 'new_event' } },
      { type: 'stderr', value: 'token=supersecret' },
      { type: 'exit', code: 0 },
    ]);
    const handle = adapter.run({ generationId: 'g1', agentId: 'agent', prompt: 'hello', session: { mode: 'new' } });
    const events = [];
    for await (const event of handle.events) events.push(event);
    expect(events).toHaveLength(4);
    expect(events[1]).toMatchObject({ type: 'protocol', event: { kind: 'unknown', type: 'new_event' } });
    expect(events[2]).toEqual({ type: 'diagnostic', failureCode: 'unknown' });
    expect(JSON.stringify(events)).not.toContain('supersecret');
    await expect(handle.completion).resolves.toEqual({
      state: 'completed', sessionId: 'session-42', exitCode: 0,
    });
    expect(adapter.requests[0]?.session).toEqual({ mode: 'new' });
  });

  it('aborts a delayed fake process and does not emit later events', async () => {
    const adapter = new FakeCcRuntimeAdapter([
      { type: 'delay', ms: 10_000 },
      { type: 'event', value: { type: 'assistant' } },
    ]);
    const handle = adapter.run({ generationId: 'g2', agentId: 'agent', prompt: 'hello', session: { mode: 'new' } });
    const collected = (async () => {
      const events = [];
      for await (const event of handle.events) events.push(event);
      return events;
    })();
    handle.abort();
    await expect(handle.completion).resolves.toMatchObject({ state: 'aborted' });
    await expect(collected).resolves.toEqual([]);
  });
});

it('pins Opus 5.5 exactly for new/resume/fork without alias or fallback substitution',()=>{
 for(const session of [{mode:'new' as const},{mode:'resume' as const,sessionId:'fixture-parent'},{mode:'fork' as const,sessionId:'fixture-parent'}]){
  const args=buildClaudeStreamArgv({session,model:'claude-opus-5-5'});
  expect(args[args.indexOf('--model')+1]).toBe('claude-opus-5-5');
  expect(args).not.toContain('--fallback-model');
  expect(args[args.indexOf('--tools')+1]).toBe('');
 }
});

 it('requests public summaries consistently for new, resume and fork without broadening settings or tool access',()=>{
  for(const session of [{mode:'new' as const},{mode:'resume' as const,sessionId:'fixture-parent'},{mode:'fork' as const,sessionId:'fixture-parent'}]){
   const args=buildClaudeStreamArgv({session,model:'claude-opus-5-5'});
   expect(args.filter(a=>a==='--settings')).toHaveLength(1);
   expect(JSON.parse(args[args.indexOf('--settings')+1]!)).toEqual({showThinkingSummaries:true});
   expect(args[args.indexOf('--setting-sources')+1]).toBe('');
   expect(args[args.indexOf('--tools')+1]).toBe('');
   expect(args[args.indexOf('--allowedTools')+1]).toBe('mcp__yanlan-mcp-bridge__*');
   expect(args).not.toContain('--thinking-display');
   expect(args).not.toContain('--effort');
  }
 });
