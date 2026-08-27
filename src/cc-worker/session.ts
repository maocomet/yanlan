export type CcSessionDirective =
  | { mode: 'new' }
  | { mode: 'resume'; sessionId: string }
  | { mode: 'fork'; sessionId: string };

export interface ClaudeStreamArgvInput {
  session: CcSessionDirective;
  model?: string;
  mcpConfigPath?: string;
  systemPromptPath?: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CLAUDE_CLI_VERSION_AS_MODEL = /^(?:claude[-_ ]?code[-_ ]?v?\d+\.\d+\.\d+|v?\d+\.\d+\.\d+\s*\(\s*claude code\s*\))$/iu;

/** Claude-only guard: a CLI build/version label is never a model selector. */
export function isClaudeCliVersionModel(model: string): boolean {
  return CLAUDE_CLI_VERSION_AS_MODEL.test(model.trim());
}

export function assertClaudeModel(model: string | undefined): void {
  if (model === undefined) return;
  if (model.length === 0 || model.startsWith('-')) throw new Error('invalid model');
  if (isClaudeCliVersionModel(model)) throw new Error('invalid Claude model configuration');
}

/**
 * Produces an argv array for direct process spawning (shell must remain false).
 * Session lineage is delegated to Claude Code; JSONL/parentUuid are never read or synthesized.
 */
export function buildClaudeStreamArgv(input: ClaudeStreamArgvInput): string[] {
  assertClaudeModel(input.model);
  const argv = [
    '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--permission-mode', 'dontAsk',
    // CLI contract: --tools restricts only the built-in set; the empty value disables all of it.
    '--tools', '',
    // Do not inherit user/project/local settings, hooks, plugins, skills, or auto-discovered MCP.
    '--setting-sources', '', '--disable-slash-commands',
    // The sole Yanlan stdio bridge is supplied explicitly below.
    '--strict-mcp-config',
  ];
  if (input.model !== undefined) {
    argv.push('--model', input.model);
  }
  if (input.mcpConfigPath !== undefined) {
    if (!/^(?:\/|[A-Za-z]:[\\/])/.test(input.mcpConfigPath) || input.mcpConfigPath.includes('\u0000')) {
      throw new Error('invalid MCP config path');
    }
    argv.push('--mcp-config', input.mcpConfigPath);
  }
  if (input.systemPromptPath !== undefined) {
    if (!/^(?:\/|[A-Za-z]:[\\/])/.test(input.systemPromptPath) || input.systemPromptPath.includes('\u0000')) {
      throw new Error('invalid system prompt path');
    }
    argv.push('--system-prompt-file', input.systemPromptPath);
  }
  if (input.session.mode !== 'new') {
    if (!SESSION_ID.test(input.session.sessionId)) throw new Error('invalid session id');
    argv.push('--resume', input.session.sessionId);
    if (input.session.mode === 'fork') argv.push('--fork-session');
  }
  return argv;
}

export function captureSessionId(event: CcProtocolSessionEvent): string | undefined {
  const value = event.session_id;
  return typeof value === 'string' && SESSION_ID.test(value) ? value : undefined;
}

export interface CcProtocolSessionEvent {
  session_id?: unknown;
  [key: string]: unknown;
}
