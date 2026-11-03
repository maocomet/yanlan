import { describe, expect, it } from 'vitest';

import { buildGate7ERuntimeToolsPut, validateGate7EClaudeArgv, validateGate7EPreflight } from '../scripts/gate7-e-preflight.js';

const schema = {
  type: 'object',
  properties: { text: { type: 'string', const: 'MCP_PROBE' } },
  required: ['text'],
  additionalProperties: false,
};

function validInput() {
  return {
    fixture: {
      initializeCount: 1,
      toolsListCount: 1,
      tools: [{ name: 'yanlan_test_echo', inputSchema: schema, annotations: { readOnlyHint: true } }],
    },
    refresh: {
      // Public DTO intentionally has no cached_tools. Only the documented refresh contract is consumed.
      refresh: { status: 'connected', tool_count: 1, fetched_at: '2026-08-30T00:00:00.000Z', version: 'v1' },
    },
    expectedServerId: 'server-safe-id',
    expectedExternalRuntimeId: 'external-safe-id',
    runtime: {
      runtime_type: 'external',
      provider_connection_id: null,
      external_runtime_config_id: 'external-safe-id',
      model: 'sonnet',
      params: { adapter: 'claude-code', memory_recall: { mode: 'off' } },
      capabilities: { tools: true, streaming: true },
    },
    resolvedTools: [
      { name: 'list_avatar_gallery' },
      { name: 'set_my_avatar' },
      {
        name: 'yanlan_test_echo',
        parameters: schema,
        read_only_hint: true,
        tool_kind: 'mcp' as const,
        mcp_server_id: 'server-safe-id',
      },
    ],
  };
}

describe('Gate 7 formal-E zero-model preflight', () => {
  const mcpPath = '/run/yanlan-gate7/mcp.json';
  const argv = [
    '--print', '--permission-mode', 'dontAsk', '--tools', '',
    '--allowedTools', 'mcp__yanlan-mcp-bridge__*', '--setting-sources', '',
    '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', mcpPath,
    '--model', 'sonnet',
  ];

  it('validates the final generated argv even when the namespace is assembled from constants', () => {
    const server = 'yanlan-mcp-bridge';
    const generated = argv.map((value) => value === 'mcp__yanlan-mcp-bridge__*' ? `mcp__${server}__*` : value);
    expect(validateGate7EClaudeArgv(generated, mcpPath)).toEqual({
      ok: true, permissionExact: true, toolsExact: true, allowedToolsExact: true,
      settingsExact: true, strictMcpExact: true, safe: true,
    });
  });

  it.each([
    [argv.filter((value) => value !== 'mcp__yanlan-mcp-bridge__*')],
    [argv.map((value) => value === 'mcp__yanlan-mcp-bridge__*' ? 'mcp__other__*' : value)],
    [[...argv, '--dangerously-skip-permissions']],
    [[...argv, 'Bash']],
    [[...argv, '--allowedTools', 'mcp__yanlan-mcp-bridge__*']],
  ])('fails closed for missing, foreign, dangerous, built-in, or duplicate permissions', (unsafeArgv) => {
    expect(validateGate7EClaudeArgv(unsafeArgv, mcpPath).ok).toBe(false);
  });

  it('passes from fixture, refresh contract, and production resolver without cached_tools DTO access', () => {
    expect(validateGate7EPreflight(validInput())).toEqual({
      ok: true,
      fixtureExact: true,
      refreshExact: true,
      resolverExact: true,
      runtimeExact: true,
      tools: 3,
      echo: 1,
      unknown: 0,
    });
  });

  it('builds a full tools-only PUT without dropping adapter, memory recall, or other capabilities', () => {
    const original = validInput().runtime;
    const updated = buildGate7ERuntimeToolsPut(original, false);
    expect(updated).toEqual({
      runtime_type: original.runtime_type,
      external_runtime_config_id: original.external_runtime_config_id,
      model: original.model,
      params: original.params,
      capabilities: { tools: false, streaming: true },
    });
    expect(updated.params).not.toBe(original.params);
    expect(updated.capabilities).not.toBe(original.capabilities);
  });

  it('fails closed before PUT for generic, malformed, or wrong-model runtimes', () => {
    const input = validInput();
    expect(() => buildGate7ERuntimeToolsPut({ ...input.runtime, params: {} }, true)).toThrow('invalid Gate 7 E runtime');
    expect(() => buildGate7ERuntimeToolsPut({ ...input.runtime, model: 'haiku' }, true)).toThrow('invalid Gate 7 E runtime');
    expect(() => buildGate7ERuntimeToolsPut({ ...input.runtime, external_runtime_config_id: null }, true)).toThrow('invalid Gate 7 E runtime');
  });

  it('treats JSON object key order as irrelevant while keeping arrays strict', () => {
    const input = validInput();
    const reordered = {
      additionalProperties: false,
      required: ['text'],
      properties: { text: { const: 'MCP_PROBE', type: 'string' } },
      type: 'object',
    };
    input.fixture.tools[0]!.inputSchema = reordered;
    input.resolvedTools[2]!.parameters = reordered;
    expect(validateGate7EPreflight(input)).toMatchObject({ ok: true, fixtureExact: true, resolverExact: true });
  });

  it('fails closed when refresh metadata is incomplete', () => {
    const input = validInput();
    input.refresh.refresh.version = '';
    expect(validateGate7EPreflight(input)).toMatchObject({ ok: false, refreshExact: false });
  });

  it('fails closed for a duplicate/conflicted echo or wrong server ownership', () => {
    const duplicate = validInput();
    duplicate.resolvedTools.push({ ...duplicate.resolvedTools[2]! });
    expect(validateGate7EPreflight(duplicate)).toMatchObject({ ok: false, resolverExact: false, echo: 2 });

    const wrongOwner = validInput();
    wrongOwner.resolvedTools[2]!.mcp_server_id = 'other-server';
    expect(validateGate7EPreflight(wrongOwner)).toMatchObject({ ok: false, resolverExact: false });
  });

  it('fails closed for schema, read-only, or unknown-tool drift', () => {
    const fixtureDrift = validInput();
    fixtureDrift.fixture.tools[0]!.annotations.readOnlyHint = false;
    expect(validateGate7EPreflight(fixtureDrift)).toMatchObject({ ok: false, fixtureExact: false });

    const resolverDrift = validInput();
    resolverDrift.resolvedTools[2]!.parameters = { type: 'object' };
    expect(validateGate7EPreflight(resolverDrift)).toMatchObject({ ok: false, resolverExact: false });

    const unknown = validInput();
    unknown.resolvedTools.push({ name: 'unknown_tool' });
    expect(validateGate7EPreflight(unknown)).toMatchObject({ ok: false, resolverExact: false, unknown: 1 });
  });

  it('fails closed when the runtime is not the same Claude Code runtime', () => {
    const generic = validInput();
    generic.runtime.params = {};
    expect(validateGate7EPreflight(generic)).toMatchObject({ ok: false, runtimeExact: false });

    const wrongExternal = validInput();
    wrongExternal.runtime.external_runtime_config_id = 'other';
    expect(validateGate7EPreflight(wrongExternal)).toMatchObject({ ok: false, runtimeExact: false });

    const toolsOff = validInput();
    toolsOff.runtime.capabilities.tools = false;
    expect(validateGate7EPreflight(toolsOff)).toMatchObject({ ok: false, runtimeExact: false });
  });
});
