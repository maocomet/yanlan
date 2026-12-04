#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Map();
const companionFixture = join(process.env.HOME ?? '', 'mock-companion.json');
const captureCompanion = existsSync(companionFixture);
let sessionSeq = 1;
let pendingServerReqId = 9000;
const serverPending = new Map();
let activeCancel = null;

function buildMcpChildEnv(envEntries) {
  const out = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
  };
  if (Array.isArray(envEntries)) {
    for (const entry of envEntries) {
      if (entry && typeof entry.name === 'string' && typeof entry.value === 'string') {
        out[entry.name] = entry.value;
      }
    }
  }
  return out;
}

class MockMcpClient {
  constructor(spec) {
    this.name = spec.name;
    this.child = spawn(spec.command, Array.isArray(spec.args) ? spec.args : [], {
      env: buildMcpChildEnv(spec.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      let msg;
      try {
        msg = JSON.parse(t);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error !== undefined) p.reject(Object.assign(new Error(msg.error.message || 'mcp error'), { rpcError: msg.error }));
        else p.resolve(msg.result ?? {});
      }
    });
    this.child.once('exit', () => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('mcp bridge exited'));
      }
      this.pending.clear();
      this.rl.close();
    });
  }

  request(method, params, timeoutMs = 15_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timeout`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    if (this.child.exitCode === null && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }
  }

  async init() {
    await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'kiro-mock-acp', version: '3.8.0-mock' },
    });
    this.notify('notifications/initialized', {});
    const listRes = await this.request('tools/list', {});
    this.tools = Array.isArray(listRes.tools) ? listRes.tools : [];
  }

  async close() {
    this.rl.close();
    if (this.child.exitCode !== null) return;
    try {
      this.child.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          this.child.kill('SIGTERM');
        } catch {}
        resolve();
      }, 300);
      t.unref();
      this.child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

async function attachMcpServers(state, mcpServers) {
  if (state.mcpClients) {
    for (const c of state.mcpClients.values()) {
      await c.close();
    }
  }
  state.mcpClients = new Map();
  if (!Array.isArray(mcpServers)) return;
  for (const spec of mcpServers) {
    if (!spec || typeof spec.name !== 'string' || typeof spec.command !== 'string') continue;
    const client = new MockMcpClient(spec);
    await client.init();
    state.mcpClients.set(spec.name, client);
  }
}

async function closeAllMcpClients() {
  for (const state of sessions.values()) {
    if (state.mcpClients) {
      for (const c of state.mcpClients.values()) {
        await c.close();
      }
      state.mcpClients.clear();
    }
  }
}

rl.on('close', () => {
  void closeAllMcpClients();
});

process.on('SIGTERM', () => {
  void closeAllMcpClients().finally(() => process.exit(0));
});

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendRpcRequest(method, params) {
  const id = pendingServerReqId++;
  return new Promise((resolve) => {
    serverPending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function defaultConfigOptions(state) {
  return [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: state.model,
      options: [
        { value: 'claude-sonnet-4.5', name: 'claude-sonnet-4.5', description: 'Claude Sonnet 4.5 (Credit multiplier: 1.3x)' },
        { value: 'claude-opus-4.5', name: 'claude-opus-4.5', description: 'Claude Opus 4.5 (Credit multiplier: 2.2x)' },
      ],
    },
    {
      id: 'autopilot',
      name: 'Autopilot',
      currentValue: state.autopilot,
      options: [
        { value: 'on', name: 'On' },
        { value: 'off', name: 'Off' },
      ],
    },
    {
      id: 'contentCollection',
      name: 'Content Collection',
      currentValue: state.contentCollection,
      options: [
        { value: 'enabled', name: 'Enabled' },
        { value: 'disabled', name: 'Disabled' },
      ],
    },
  ];
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to server-initiated request
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = serverPending.get(msg.id);
    if (resolve) {
      serverPending.delete(msg.id);
      resolve(msg);
    }
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === 'session/cancel') {
    if (activeCancel && activeCancel.sessionId === params.sessionId) {
      activeCancel.cancel();
    }
    return;
  }

  if (method === 'initialize') {
    if (process.env.KIRO_MOCK_REQUIRE_EMPTY_CAPS === '1') {
      const caps = params.clientCapabilities ?? {};
      if (Object.keys(caps).length > 0) {
        send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'clientCapabilities must be empty' } });
        return;
      }
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'kiro-mock-acp-v3', version: '3.8.0-mock' },
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = `mock-sess-${captureCompanion ? process.pid + '-' : ''}${sessionSeq++}`;
    const state = {
      sessionId,
      cwd: params.cwd ?? '',
      model: 'claude-sonnet-4.5',
      autopilot: 'on',
      contentCollection: 'enabled',
      turns: 0,
      cumulativeCredits: 0,
      history: [],
    };
    sessions.set(sessionId, state);
    await attachMcpServers(state, params.mcpServers);
    if (process.env.KIRO_MOCK_ASYNC_CATALOG === '1') {
      send({ jsonrpc: '2.0', id, result: { sessionId, configOptions: [] } });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: defaultConfigOptions(state),
            },
          },
        });
      }, 60);
    } else {
      send({
        jsonrpc: '2.0',
        id,
        result: { sessionId, configOptions: defaultConfigOptions(state) },
      });
    }
    return;
  }

  if (method === 'session/load') {
    const sessionId = params.sessionId;
    if (typeof sessionId === 'string' && sessionId.startsWith('missing-')) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session not found' } });
      return;
    }
    const state = sessions.get(sessionId) ?? {
      sessionId,
      cwd: params.cwd ?? '',
      model: 'claude-sonnet-4.5',
      autopilot: 'on',
      contentCollection: 'enabled',
      turns: 1,
      cumulativeCredits: 0.55,
      history: ['prior user', 'prior assistant'],
    };
    sessions.set(sessionId, state);
    await attachMcpServers(state, params.mcpServers);
    if (typeof sessionId === 'string' && sessionId.startsWith('empty-')) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          configOptions: defaultConfigOptions(state),
          _meta: { kiro: { loadTiming: { counts: { events: 0 } } } },
        },
      });
      return;
    }

    // Emit historical replay frames exactly like real kiro-cli 3.8.0 (params.update._meta.kiro.replay === true).
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'replayed_tc_1',
          title: '@yanlan-mcp-bridge/replayed_tool',
          kind: 'other',
          status: 'pending',
          _meta: { kiro: { replay: true, serverName: 'yanlan-mcp-bridge' } },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'replayed_tc_1',
          status: 'completed',
          _meta: { kiro: { replay: true, serverName: 'yanlan-mcp-bridge' } },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '[REPLAYED_OLD_REPLY]' },
          _meta: { kiro: { replay: true } },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            kiro: {
              replay: true,
              kind: 'turn_completion',
              status: 'success',
              elapsedTime: 9999,
              promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: 9.99 }],
            },
          },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          _meta: {
            kiro: {
              replay: true,
              kind: 'session_usage',
              credits: [{ unit: 'credit', usage: 9.99 }],
            },
          },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: defaultConfigOptions(state) },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    const state = sessions.get(params.sessionId);
    if (!state) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session not found' } });
      return;
    }
    if (params.configId === 'autopilot') {
      state.autopilot = process.env.KIRO_MOCK_FAIL_SAFETY === '1' ? 'on' : String(params.value);
    } else if (params.configId === 'contentCollection') {
      state.contentCollection = String(params.value);
    } else if (params.configId === 'model') {
      state.model = String(params.value);
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: defaultConfigOptions(state) },
    });
    return;
  }

  if (method === 'session/prompt') {
    const sessionId = params.sessionId;
    const state = sessions.get(sessionId);
    if (!state) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'session not found' } });
      return;
    }
    if (state.autopilot !== 'off' || state.contentCollection !== 'disabled') {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'unsafe session config options' } });
      return;
    }
    const text = Array.isArray(params.prompt) ? params.prompt.map((p) => p.text ?? '').join('') : '';
    const currentTurnText = text.includes('</conversation_history>')
      ? text.slice(text.lastIndexOf('</conversation_history>') + '</conversation_history>'.length)
      : text;
    state.turns += 1;
    if (process.env.HOME) {
      try {
        appendFileSync(join(process.env.HOME, 'mock-wire-prompts.jsonl'), JSON.stringify({ sessionId, cwd: state.cwd, turn: state.turns, text }) + '\n');
      } catch {}
    }
    if (captureCompanion) appendFileSync(join(process.env.HOME, 'mock-companion-wire.ndjson'), JSON.stringify({ sessionId, model: state.model, text }) + '\n');
    const companion = captureCompanion ? JSON.parse(readFileSync(companionFixture, 'utf8')) : {};
    const readingStart = currentTurnText.includes('本次工作 message。') && currentTurnText.includes('开始共读');
    const readingFinish = currentTurnText.includes('本次工作 finish。');

    if (currentTurnText.includes('[scenario:invalid_model_server]') || state.model === 'forced-invalid-server-model') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: 'Model unavailable on server',
          data: { errorType: 'InvalidModelError' },
        },
      });
      return;
    }

    if (currentTurnText.includes('[scenario:crash]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'partial-before-crash' },
          },
        },
      });
      setTimeout(() => process.exit(42), 30);
      return;
    }

    if (currentTurnText.includes('[scenario:cancel]') || currentTurnText.includes('[p3-hold-call]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: currentTurnText.includes('[p3-hold-call]') ? '已播放的句子。尚未播放的句子。' : 'partial-before-cancel' },
          },
        },
      });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        activeCancel = {
          sessionId,
          cancel: () => {
            if (currentTurnText.includes('[p3-ignore-cancel]')) return;
            clearTimeout(timer);
            resolve();
          },
        };
      });
      activeCancel = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'turn_completion',
                status: 'aborted',
                elapsedTime: 420,
                promptTurnSummaries: [],
              },
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      return;
    }

    if (currentTurnText.includes('[scenario:permission_request]')) {
      const permResp = await sendRpcRequest('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc-1', title: 'execute_bash' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      const fsResp = await sendRpcRequest('fs/read_text_file', { path: '/etc/passwd' });
      const termResp = await sendRpcRequest('terminal/create', { command: 'id' });
      const permOutcome = permResp?.result?.outcome?.outcome ?? 'missing';
      const fsCode = fsResp?.error?.code ?? 0;
      const termCode = termResp?.error?.code ?? 0;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `[perm:${permOutcome};fs:${fsCode};term:${termCode}]` },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'turn_completion',
                status: 'success',
                elapsedTime: 310,
                promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: 0.01 }],
              },
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    const maintenanceConfigPath = process.env.HOME ? join(process.env.HOME, 'mock-maintenance-specs.json') : '';
    let maintenanceConfig = null;
    if (
      maintenanceConfigPath &&
      !currentTurnText.includes('[scenario:mcp_spec:') &&
      (currentTurnText.includes('记忆整理') ||
        currentTurnText.includes('后台上下文整理任务') ||
        currentTurnText.includes('维护') ||
        currentTurnText.includes('rotation') ||
        currentTurnText.includes('后台上下文轮换') ||
        currentTurnText.includes('[scenario:maintenance]')) &&
      existsSync(maintenanceConfigPath)
    ) {
      try {
        maintenanceConfig = JSON.parse(readFileSync(maintenanceConfigPath, 'utf8'));
      } catch {
        maintenanceConfig = null;
      }
    }

    const maintenanceDelayMs =
      maintenanceConfig && typeof maintenanceConfig === 'object' && !Array.isArray(maintenanceConfig) && Number(maintenanceConfig.delayMs) > 0
        ? Number(maintenanceConfig.delayMs)
        : 0;
    const slowMatch = currentTurnText.match(/\[scenario:slow_maintenance:(\d+)\]/);
    const waitMs = slowMatch ? Number(slowMatch[1]) : maintenanceDelayMs;
    if (waitMs > 0) {
      let cancelledSlow = false;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        activeCancel = {
          sessionId,
          cancel: () => {
            cancelledSlow = true;
            clearTimeout(timer);
            resolve();
          },
        };
      });
      activeCancel = null;
      if (cancelledSlow) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'session_info_update',
              _meta: {
                kiro: {
                  kind: 'turn_completion',
                  status: 'aborted',
                  elapsedTime: 120,
                  promptTurnSummaries: [],
                },
              },
            },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        return;
      }
    }

    const maintenanceSpecs = Array.isArray(maintenanceConfig)
      ? maintenanceConfig
      : Array.isArray(maintenanceConfig?.specs)
        ? maintenanceConfig.specs
        : null;
    const isMaintenancePrompt = Boolean(maintenanceSpecs && maintenanceSpecs.length > 0);

    if (currentTurnText.includes('[scenario:mcp_spec:') || isMaintenancePrompt || (readingStart && companion.readingTools)) {
      let specs = [];
      if (currentTurnText.includes('[scenario:mcp_spec:')) {
        const matches = [...currentTurnText.matchAll(/\[scenario:mcp_spec:([^\]]+)\]/g)];
        const m = matches[matches.length - 1];
        specs = m ? JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) : [];
      } else if (readingStart && companion.readingTools) {
        specs = companion.readingTools;
      } else if (maintenanceSpecs) {
        specs = maintenanceSpecs;
      }
      const results = [];
      let cancelledMidTurn = false;
      let stepSeq = 0;

      const hasPriorToolResults = currentTurnText.includes('<prior_tool_results');

      async function executeSpecStep(step, thisStepSeq) {
        if (step.skipIfPriorToolResults && hasPriorToolResults) {
          return { toolName: step.toolName, reusedPriorToolResults: true };
        }
        const serverName = step.serverName ?? 'yanlan-mcp-bridge';
        const toolName = step.toolName;
        const capability = step.capability ?? 'mcp';
        const toolCallId = step.forceToolCallId ?? `tooluse_mock_${state.turns}_${thisStepSeq}`;
        const args = step.args ?? {};
        const resolvedArgs = step.usePrevResultAsText && results.length > 0
          ? { ...args, text: JSON.stringify(results[results.length - 1]) }
          : args;

        if (step.emitLoadResource) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: `load_${toolCallId}`,
                title: 'Tool Load',
                kind: 'other',
                status: 'in_progress',
                rawInput: { id: `tool::${serverName}::${toolName}` },
                _meta: { kiro: { toolOrigin: 'default' } },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: `load_${toolCallId}`,
                status: 'completed',
                title: 'Tool Load',
                _meta: { kiro: { toolOrigin: 'default' } },
              },
            },
          });
        }

        if (step.directCallWithoutPermission) {
          const client = state.mcpClients?.get(serverName);
          if (!client) {
            return { toolName, error: 'no_mcp_client' };
          }
          try {
            const callRes = await client.request('tools/call', { name: toolName, arguments: resolvedArgs });
            return { toolName, callRes };
          } catch (err) {
            return { toolName, directError: err?.rpcError ?? err?.message };
          }
        }

        if (!step.omitPendingToolCallUpdate) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                title: step.titleOverride ?? `@${serverName}/${toolName}`,
                kind: 'other',
                status: 'pending',
                rawInput: resolvedArgs,
                _meta: { kiro: { serverName: step.pendingServerName ?? serverName, toolOrigin: 'default' } },
              },
            },
          });
        }

        const kiroPermMeta =
          capability === 'mcp'
            ? {
                toolId: step.toolId ?? `mcp_${serverName.replace(/[^a-zA-Z0-9]/g, '_')}_${toolName}`,
                agentManagesTrust: true,
                consent: {
                  capability: 'mcp',
                  resource: step.consentResource ?? `${serverName}/${toolName}`,
                  askType: 'implicit',
                  scopes: ['session', 'workspace', 'user'],
                },
                consentRound: 1,
                mcpTool: {
                  version: 1,
                  identity: { serverName, toolName },
                },
                askKind: 'tool_call_approval',
                requester: { sessionId: step.requesterSessionId ?? sessionId },
              }
            : {
                toolId: step.toolId ?? toolName,
                consent: {
                  capability,
                  resource: step.consentResource ?? '/etc/hostname',
                  askType: 'implicit',
                },
                askKind: 'tool_call_approval',
                requester: { sessionId: step.requesterSessionId ?? sessionId },
              };

        const permResp = await sendRpcRequest('session/request_permission', {
          sessionId: step.sessionIdOverride ?? sessionId,
          toolCall: {
            toolCallId,
            status: 'pending',
            title: step.titleOverride ?? (capability === 'mcp' ? `@${serverName}/${toolName}` : toolName),
          },
          options: step.options ?? [
            { optionId: 'accept', name: 'Allow', kind: 'allow_once' },
            { optionId: 'always-accept', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject', name: 'Deny', kind: 'reject_once' },
          ],
          _meta: { kiro: kiroPermMeta },
        });

        const outcome = permResp?.result?.outcome?.outcome;
        const optionId = permResp?.result?.outcome?.optionId;
        if (outcome !== 'selected' || !optionId) {
          return { toolName, permissionDenied: true, outcome };
        }

        if (step.crashAfterApprove) {
          setTimeout(() => process.exit(43), 25);
          return { __crashed: true };
        }

        if (step.delayBeforeMcpCallMs > 0) {
          await new Promise((r) => setTimeout(r, step.delayBeforeMcpCallMs));
        }

        const client = state.mcpClients?.get(serverName);
        if (!client) {
          return { toolName, error: 'mcp_client_missing' };
        }

        const callArgs = step.tamperCallArgs ?? resolvedArgs;
        const callPromise = client.request('tools/call', { name: toolName, arguments: callArgs }, step.rpcTimeoutMs ?? 15_000);
        if (step.waitForCancel) {
          const cancelRace = new Promise((resolve) => {
            activeCancel = {
              sessionId,
              cancel: () => resolve({ __cancelled: true }),
            };
          });
          const raced = await Promise.race([callPromise.catch((e) => ({ __error: e })), cancelRace]);
          activeCancel = null;
          if (raced && raced.__cancelled) {
            cancelledMidTurn = true;
            return { __cancelled: true };
          }
          if (raced && raced.__error) {
            return { toolName, mcpError: raced.__error?.rpcError ?? raced.__error?.message };
          }
          return { toolName, result: raced };
        }

        try {
          const callRes = await callPromise;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: callRes?.isError ? 'failed' : 'completed',
                rawOutput: { message: callRes?.content?.[0]?.text ?? '' },
                _meta: { kiro: { serverName, toolOrigin: 'default' } },
              },
            },
          });
          return { toolName, result: callRes };
        } catch (err) {
          return { toolName, mcpError: err?.rpcError ?? err?.message };
        }
      }

      let idx = 0;
      while (idx < specs.length) {
        const step = specs[idx];
        if (typeof step.parallelGroup === 'string' && step.parallelGroup !== '') {
          const group = step.parallelGroup;
          const batch = [];
          while (idx < specs.length && specs[idx].parallelGroup === group) {
            stepSeq += 1;
            batch.push({ step: specs[idx], seq: stepSeq });
            idx += 1;
          }
          const batchResults = await Promise.all(batch.map((b) => executeSpecStep(b.step, b.seq)));
          if (batchResults.some((r) => r?.__crashed)) return;
          for (const r of batchResults) {
            if (!r?.__cancelled) results.push(r);
          }
          if (cancelledMidTurn) break;
        } else {
          stepSeq += 1;
          const r = await executeSpecStep(step, stepSeq);
          if (r?.__crashed) return;
          if (!r?.__cancelled) results.push(r);
          idx += 1;
          if (cancelledMidTurn) break;
        }
      }

      if (cancelledMidTurn) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'session_info_update',
              _meta: { kiro: { kind: 'turn_completion', status: 'aborted', elapsedTime: 350, promptTurnSummaries: [] } },
            },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        return;
      }

      const finalMsg = `[mcp_results:${JSON.stringify(results)}]`;
      if (isMaintenancePrompt) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'session_info_update',
              _meta: {
                kiro: {
                  kind: 'context_usage',
                  usagePercentage: 15.0,
                  summarizationThreshold: 80,
                  breakdown: { 'tools.builtin.tokens': 4938 },
                },
              },
            },
          },
        });
        state.cumulativeCredits = Number((state.cumulativeCredits + 0.05).toFixed(6));
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'session_info_update',
              _meta: {
                kiro: {
                  kind: 'session_usage',
                  credits: [{ unit: 'credit', usage: state.cumulativeCredits }],
                },
              },
            },
          },
        });
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: finalMsg } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'turn_completion',
                status: 'success',
                elapsedTime: 1250,
                executionId: `exec-mcp-${state.turns}`,
                turnId: `turn-mcp-${state.turns}`,
                promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: state.model === 'claude-opus-4.5' ? 0.11 : 0.05 }],
              },
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    const reply = `[session:${sessionId};turn:${state.turns};model:${state.model};prompt:${JSON.stringify(text)}]`;
    const half = Math.ceil(reply.length / 2);
    const wake = currentTurnText.includes('YANLAN_WAKEUP_TRIGGER_V1');
    const chunks = captureCompanion && wake
      ? currentTurnText.includes('p3-silent') ? ['YANLAN_WAKE', 'UP_SILENT'] : ['虚构唤醒回复-P3']
      : captureCompanion && readingFinish ? ['虚构共读摘要-P3，读过第一段。']
      : captureCompanion && companion.callReply && currentTurnText.includes('轻声问候测试') ? [companion.callReply]
      : currentTurnText.includes('[p3-mixed-output]') ? ['前[voi', 'ce]语音文字[/voi', 'ce]中<表', '情：开心>后']
      : [reply.slice(0, half), reply.slice(half)];
    for (const chunk of chunks) send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
      },
    });
    const usageMatch = currentTurnText.match(/\[scenario:usage:(\d+(?:\.\d+)?)\]/);
    const usagePercentage = usageMatch ? Number(usageMatch[1]) : 12.5;
    if (currentTurnText.includes('[scenario:compact]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'context_usage',
                usagePercentage: 82.4,
                summarizationThreshold: 80,
                breakdown: { 'tools.builtin.tokens': 4938 },
              },
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'summarization_started',
                summarization: { status: 'started' },
              },
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'context_usage',
                usagePercentage: 5.2,
                summarizationThreshold: 80,
                breakdown: { 'tools.builtin.tokens': 4938 },
              },
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'summarization_completed',
                summarization: {
                  status: 'success',
                  summary: {
                    conversationSummary: 'mock compacted conversation summary',
                    truncated: false,
                  },
                },
              },
            },
          },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'context_usage',
                usagePercentage,
                summarizationThreshold: 80,
                breakdown: { 'tools.builtin.tokens': 4938 },
              },
            },
          },
        },
      });
    }

    if (currentTurnText.includes('[scenario:missing_credits]')) {
      state.cumulativeCredits += 0.1;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'session_usage',
                credits: [{ unit: 'credit', usage: 0.99 }],
              },
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'turn_completion',
                status: 'success',
                elapsedTime: 1850,
                executionId: 'exec-missing',
                turnId: 'turn-missing',
                promptTurnSummaries: [],
              },
            },
          },
        },
      });
    } else {
      const turnCredit = state.model === 'claude-opus-4.5' ? 0.09 : 0.04;
      state.cumulativeCredits = Number((state.cumulativeCredits + turnCredit).toFixed(6));
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'session_usage',
                credits: [{ unit: 'credit', usage: state.cumulativeCredits }],
              },
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'session_info_update',
            _meta: {
              kiro: {
                kind: 'turn_completion',
                status: 'success',
                elapsedTime: 2100,
                executionId: `exec-${state.turns}`,
                turnId: `turn-${state.turns}`,
                promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: turnCredit }],
              },
            },
          },
        },
      });
    }
    const result = currentTurnText.includes('[scenario:no-terminal-reason]') ? {}
      : { stopReason: currentTurnText.includes('[scenario:truncated-reply]') ? 'max_tokens' : 'end_turn' };
    send({ jsonrpc: '2.0', id, result });
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
});
