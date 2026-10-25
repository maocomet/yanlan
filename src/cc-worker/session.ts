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
const MCP_TOOL_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const YANLAN_MCP_SERVER_NAME = 'yanlan-mcp-bridge';

/** Build the sole Claude MCP permission rule without accepting a second server namespace. */
export function buildYanlanMcpAllowedTool(serverName: string, toolName: string = '*'): string {
  if (serverName !== YANLAN_MCP_SERVER_NAME) throw new Error('invalid Yanlan MCP server name');
  if (toolName !== '*' && !MCP_TOOL_COMPONENT.test(toolName)) throw new Error('invalid Yanlan MCP tool name');
  return `mcp__${serverName}__${toolName}`;
}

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
    // dontAsk denies unmatched tools; pre-approve only the sole strict Yanlan Bridge namespace.
    '--allowedTools', buildYanlanMcpAllowedTool(YANLAN_MCP_SERVER_NAME),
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

/** Official documented EXTRA_BODY is a shallow override, so keep the exact
 * thinking mode/budget observed in the pinned 2.1.280 CLI mock-request probe.
 * Do not apply a guessed thinking shape to unknown/custom models. */
export function publicThinkingExtraBody(model:string|undefined):string|undefined{
 if(model==='claude-opus-5-5')return JSON.stringify({thinking:{type:'adaptive',display:'summarized'}});
 if(model==='claude-sonnet-4-5-20250929')return JSON.stringify({thinking:{type:'enabled',budget_tokens:31999,display:'summarized'}});
 return undefined;
}
