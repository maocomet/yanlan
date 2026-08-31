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
}

export interface Gate7EPreflightResult {
  ok: boolean;
  fixtureExact: boolean;
  refreshExact: boolean;
  resolverExact: boolean;
  tools: number;
  echo: number;
  unknown: number;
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

  return {
    ok: fixtureExact && refreshExact && resolverExact,
    fixtureExact,
    refreshExact,
    resolverExact,
    tools: input.resolvedTools.length,
    echo,
    unknown,
  };
}
