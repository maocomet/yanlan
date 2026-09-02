import type { RuntimeToolDeclaration } from '../src/runtime/types.js';
import { isDeepStrictEqual } from 'node:util';

export const GATE7_E_ECHO_TOOL = 'yanlan_test_echo';
export const GATE7_E_AVATAR_TOOLS = ['list_avatar_gallery', 'set_my_avatar'] as const;

export interface Gate7EFixtureObservation {
  initializeCount: number;
  toolsListCount: number;
  tools: Array<{
    name: string;
    inputSchema?: unknown;
    annotations?: { readOnlyHint?: unknown };
  }>;
}

export interface Gate7ERefreshResponse {
  refresh?: {
    status?: unknown;
    tool_count?: unknown;
    fetched_at?: unknown;
    version?: unknown;
  };
}

export interface Gate7EPreflightInput {
  fixture: Gate7EFixtureObservation;
  refresh: Gate7ERefreshResponse;
  resolvedTools: RuntimeToolDeclaration[];
  expectedServerId: string;
  runtime: Gate7ERuntimeDto;
  expectedExternalRuntimeId: string;
}

export interface Gate7EPreflightResult {
  ok: boolean;
  fixtureExact: boolean;
  refreshExact: boolean;
  resolverExact: boolean;
  runtimeExact: boolean;
  tools: number;
  echo: number;
  unknown: number;
}

export interface Gate7ERuntimeDto {
  runtime_type: string;
  provider_connection_id?: string | null;
  external_runtime_config_id?: string | null;
  model: string;
  params: Record<string, unknown>;
  capabilities: Record<string, unknown>;
}

export interface Gate7EArgvResult {
  ok: boolean;
  permissionExact: boolean;
  toolsExact: boolean;
  allowedToolsExact: boolean;
  settingsExact: boolean;
  strictMcpExact: boolean;
  safe: boolean;
}

const EXPECTED_ALLOWED_TOOL = 'mcp__yanlan-mcp-bridge__*';
const BUILTIN_TOOL_NAMES = new Set(['Read', 'Write', 'Edit', 'Bash', 'WebFetch', 'WebSearch']);

function optionValues(argv: readonly string[], option: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === option) values.push(argv[index + 1] ?? '__missing__');
  }
  return values;
}

/** Validate the actual argv array produced by the deployed production builder; never inspect source text. */
export function validateGate7EClaudeArgv(argv: readonly string[], expectedMcpConfigPath: string): Gate7EArgvResult {
  const permissions = optionValues(argv, '--permission-mode');
  const tools = optionValues(argv, '--tools');
  const allowedTools = optionValues(argv, '--allowedTools');
  const settings = optionValues(argv, '--setting-sources');
  const mcpConfigs = optionValues(argv, '--mcp-config');
  const dangerous = argv.some((value) =>
    value.includes('dangerously-skip') || value === 'bypassPermissions' || BUILTIN_TOOL_NAMES.has(value),
  );
  const unexpectedNamespace = argv.some(
    (value) => value.startsWith('mcp__') && value !== EXPECTED_ALLOWED_TOOL,
  );
  const permissionExact = permissions.length === 1 && permissions[0] === 'dontAsk';
  const toolsExact = tools.length === 1 && tools[0] === '';
  const allowedToolsExact = allowedTools.length === 1 && allowedTools[0] === EXPECTED_ALLOWED_TOOL;
  const settingsExact = settings.length === 1 && settings[0] === '';
  const strictMcpExact =
    argv.filter((value) => value === '--strict-mcp-config').length === 1 &&
    argv.filter((value) => value === '--disable-slash-commands').length === 1 &&
    mcpConfigs.length === 1 &&
    mcpConfigs[0] === expectedMcpConfigPath;
  const safe = !dangerous && !unexpectedNamespace;
  return {
    ok: permissionExact && toolsExact && allowedToolsExact && settingsExact && strictMcpExact && safe,
    permissionExact,
    toolsExact,
    allowedToolsExact,
    settingsExact,
    strictMcpExact,
    safe,
  };
}

/** Build the full PUT body while changing only capabilities.tools. */
export function buildGate7ERuntimeToolsPut(
  runtime: Gate7ERuntimeDto,
  tools: boolean,
): Omit<Gate7ERuntimeDto, 'provider_connection_id'> {
  if (
    runtime.runtime_type !== 'external' ||
    runtime.params?.adapter !== 'claude-code' ||
    typeof runtime.external_runtime_config_id !== 'string' ||
    runtime.external_runtime_config_id === '' ||
    runtime.model !== 'sonnet'
  ) {
    throw new Error('invalid Gate 7 E runtime');
  }
  return {
    runtime_type: runtime.runtime_type,
    external_runtime_config_id: runtime.external_runtime_config_id,
    model: runtime.model,
    params: structuredClone(runtime.params),
    capabilities: { ...structuredClone(runtime.capabilities), tools },
  };
}

const ECHO_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string', const: 'MCP_PROBE' } },
  required: ['text'],
  additionalProperties: false,
};

function sameJson(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(left, right);
}

/**
 * R3 formal-E zero-model gate.
 *
 * This deliberately never consumes MCPServer DTO cached_tools: that field is an internal repository
 * detail and is intentionally absent from the public API. The authoritative evidence is the fixture's
 * observed tools/list declaration, the public refresh result, and production resolveAgentTools output.
 */
export function validateGate7EPreflight(input: Gate7EPreflightInput): Gate7EPreflightResult {
  const fixtureEcho = input.fixture.tools.filter((tool) => tool.name === GATE7_E_ECHO_TOOL);
  const fixtureExact =
    input.fixture.initializeCount >= 1 &&
    input.fixture.toolsListCount >= 1 &&
    input.fixture.tools.length === 1 &&
    fixtureEcho.length === 1 &&
    sameJson(fixtureEcho[0]?.inputSchema, ECHO_SCHEMA) &&
    fixtureEcho[0]?.annotations?.readOnlyHint === true;

  const refresh = input.refresh.refresh;
  const refreshExact =
    refresh?.status === 'connected' &&
    refresh.tool_count === 1 &&
    typeof refresh.fetched_at === 'string' &&
    refresh.fetched_at.length > 0 &&
    typeof refresh.version === 'string' &&
    refresh.version.length > 0;

  const expectedNames = new Set<string>([...GATE7_E_AVATAR_TOOLS, GATE7_E_ECHO_TOOL]);
  const unknown = input.resolvedTools.filter((tool) => !expectedNames.has(tool.name)).length;
  const echoTools = input.resolvedTools.filter((tool) => tool.name === GATE7_E_ECHO_TOOL);
  const echo = echoTools.length;
  const resolvedEcho = echoTools[0];
  const avatarExact = GATE7_E_AVATAR_TOOLS.every(
    (name) => input.resolvedTools.filter((tool) => tool.name === name).length === 1,
  );
  const resolverExact =
    input.resolvedTools.length === 3 &&
    echo === 1 &&
    unknown === 0 &&
    avatarExact &&
    resolvedEcho?.tool_kind === 'mcp' &&
    resolvedEcho.mcp_server_id === input.expectedServerId &&
    resolvedEcho.read_only_hint === true &&
    sameJson(resolvedEcho.parameters, ECHO_SCHEMA);
  const runtimeExact =
    input.runtime.runtime_type === 'external' &&
    input.runtime.params?.adapter === 'claude-code' &&
    input.runtime.external_runtime_config_id === input.expectedExternalRuntimeId &&
    input.runtime.model === 'sonnet' &&
    input.runtime.capabilities?.tools === true;

  return {
    ok: fixtureExact && refreshExact && resolverExact && runtimeExact,
    fixtureExact,
    refreshExact,
    resolverExact,
    runtimeExact,
    tools: input.resolvedTools.length,
    echo,
    unknown,
  };
}
