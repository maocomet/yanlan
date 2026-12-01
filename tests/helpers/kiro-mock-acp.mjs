#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Map();
let sessionSeq = 1;
let pendingServerReqId = 9000;
const serverPending = new Map();
let activeCancel = null;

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
    const sessionId = `mock-sess-${sessionSeq++}`;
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

    // Emit historical replay frames exactly like real kiro-cli 3.8.0 (params.update._meta.kiro.replay === true).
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
    state.turns += 1;

    if (text.includes('[scenario:invalid_model_server]') || state.model === 'forced-invalid-server-model') {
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

    if (text.includes('[scenario:crash]')) {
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

    if (text.includes('[scenario:cancel]')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'partial-before-cancel' },
          },
        },
      });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        activeCancel = {
          sessionId,
          cancel: () => {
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

    if (text.includes('[scenario:permission_request]')) {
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

    const reply = `[session:${sessionId};turn:${state.turns};model:${state.model};prompt:${JSON.stringify(text)}]`;
    const half = Math.ceil(reply.length / 2);
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, half) } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(half) } },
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
              usagePercentage: 12.5,
              breakdown: { 'tools.builtin.tokens': 4938 },
            },
          },
        },
      },
    });

    if (text.includes('[scenario:missing_credits]')) {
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
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
});
