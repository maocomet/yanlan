#!/usr/bin/env node
/**
 * Faithful local ACP V3 mock stdio JSON-RPC 2.0 server for isolated P0 verification.
 * Simulates Kiro CLI V3 ACP wire semantics for offline harness testing ONLY.
 * No network calls, no credentials, no real model invocation.
 */
import readline from 'node:readline';
import crypto from 'node:crypto';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

const sessions = new Map();
const activeTurns = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}

function sendUpdate(sessionId, update, kiroMeta) {
  const enrichedUpdate = kiroMeta
    ? { ...update, _meta: { ...(update._meta || {}), kiro: kiroMeta } }
    : update;
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: enrichedUpdate,
    },
  });
}

function makeConfigOptions(selectedModel = 'claude-sonnet-4.5', effort = 'medium') {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: selectedModel,
      options: [
        { value: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
        { value: 'claude-opus-4.5', name: 'Claude Opus 4.5' },
      ],
    },
    {
      id: 'effortLevel',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function handlePrompt(id, params) {
  const { sessionId, prompt } = params || {};
  const session = sessions.get(sessionId);
  if (!session) {
    return sendError(id, -32602, `Unknown sessionId: ${sessionId}`);
  }
  if (activeTurns.has(sessionId)) {
    return sendError(id, -32001, 'Session already has an in-flight prompt');
  }

  const textInput = (prompt || [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('\n');

  const turnState = { cancelled: false, pendingPermissionResolve: null };
  activeTurns.set(sessionId, turnState);
  session.turnCount += 1;
  const turnNum = session.turnCount;

  try {
    if (textInput.includes('[SIMULATE_CRASH]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Partial before crash...' },
      });
      await sleep(20);
      process.exit(17);
    }

    if (textInput.includes('[SIMULATE_REFUSAL]')) {
      return sendResult(id, { stopReason: 'refusal' });
    }

    if (textInput.includes('[SIMULATE_MAX_TOKENS]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Truncated output due to length' },
      });
      sendUpdate(
        sessionId,
        { sessionUpdate: 'session_info_update', title: 'mock-session' },
        {
          kind: 'turn_completion',
          elapsedTime: 140,
          status: 'max_tokens',
          promptTurnSummaries: [
            {
              unit: 'credit',
              unitPlural: 'credits',
              usage: 0.08,
            },
          ],
        },
      );
      return sendResult(id, { stopReason: 'max_tokens' });
    }

    // Emit a thought chunk that Yanlan P1 must NOT surface as visible message text
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Internal mock reasoning (should stay suppressed in P1).' },
    });

    if (textInput.includes('[SIMULATE_UNAUTHORIZED_TOOL]')) {
      const toolCallId = `tc_unauth_${turnNum}`;
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'bash_exec',
        kind: 'execute',
        status: 'pending',
      });
      // Request permission from client; client should deny / return cancelled
      const permReqId = `perm_${crypto.randomUUID().slice(0, 8)}`;
      const permResp = await new Promise((resolve) => {
        turnState.pendingPermissionResolve = resolve;
        pendingClientResponses.set(permReqId, resolve);
        send({
          jsonrpc: '2.0',
          id: permReqId,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId, title: 'bash_exec', kind: 'execute' },
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
      });
      const outcome = permResp?.result?.outcome?.outcome || 'cancelled';
      if (outcome !== 'selected' || permResp?.result?.outcome?.optionId !== 'allow_once') {
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
        });
        sendUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Unauthorized tool was blocked.' },
        });
        return sendResult(id, { stopReason: 'end_turn' });
      }
    }

    if (textInput.includes('[SIMULATE_SAFE_TOOL]')) {
      const toolCallId = `tc_safe_${turnNum}`;
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'synthetic_echo',
        kind: 'other',
        status: 'pending',
      });
      const permReqId = `perm_${crypto.randomUUID().slice(0, 8)}`;
      const permResp = await new Promise((resolve) => {
        turnState.pendingPermissionResolve = resolve;
        pendingClientResponses.set(permReqId, resolve);
        send({
          jsonrpc: '2.0',
          id: permReqId,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId, title: 'synthetic_echo', kind: 'other' },
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
      });
      const allowed =
        permResp?.result?.outcome?.outcome === 'selected' &&
        permResp?.result?.outcome?.optionId === 'allow_once';
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: allowed ? 'completed' : 'failed',
      });
      // Emit multi-call turn summary once at turn_completion
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: allowed ? 'Safe synthetic tool executed once.' : 'Tool denied.' },
      });
      sendUpdate(
        sessionId,
        { sessionUpdate: 'session_info_update' },
        {
          kind: 'context_usage',
          usagePercentage: 6,
        },
      );
      sendUpdate(
        sessionId,
        { sessionUpdate: 'session_info_update' },
        {
          kind: 'turn_completion',
          elapsedTime: 310,
          status: 'success',
          promptTurnSummaries: [
            { unit: 'credit', unitPlural: 'credits', usage: 0.14, usedTools: ['synthetic_echo'] },
          ],
        },
      );
      return sendResult(id, { stopReason: 'end_turn' });
    }

    if (textInput.includes('[SIMULATE_SLOW_CANCEL]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Streaming chunk 1 ' },
      });
      for (let i = 0; i < 40; i++) {
        await sleep(25);
        if (turnState.cancelled) {
          return sendResult(id, { stopReason: 'cancelled' });
        }
      }
    }

    // Normal streaming reply
    const replyText = textInput.includes('[SIMULATE_NULL_CREDITS]')
      ? `Mock reply (no credits) turn=${turnNum}`
      : `Mock[${session.model}] session=${sessionId.slice(0, 8)} turn=${turnNum} historyLen=${session.history.length}`;

    session.history.push({ role: 'user', text: textInput });
    session.history.push({ role: 'assistant', text: replyText });

    for (const part of [replyText.slice(0, Math.ceil(replyText.length / 2)), replyText.slice(Math.ceil(replyText.length / 2))]) {
      if (turnState.cancelled) {
        return sendResult(id, { stopReason: 'cancelled' });
      }
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: part },
      });
      await sleep(10);
    }

    const usagePct = Math.min(95, 4 + turnNum * 3);
    sendUpdate(
      sessionId,
      { sessionUpdate: 'session_info_update' },
      { kind: 'context_usage', usagePercentage: usagePct },
    );

    if (!textInput.includes('[SIMULATE_NULL_CREDITS]')) {
      const turnCredits = session.model === 'claude-opus-4.5' ? 0.42 : 0.12;
      sendUpdate(
        sessionId,
        { sessionUpdate: 'session_info_update' },
        {
          kind: 'turn_completion',
          elapsedTime: 185,
          status: 'success',
          promptTurnSummaries: [
            {
              unit: 'credit',
              unitPlural: 'credits',
              usage: turnCredits,
            },
          ],
        },
      );
    }

    sendUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 1200 * turnNum,
      size: 200000,
    });

    return sendResult(id, { stopReason: 'end_turn' });
  } finally {
    activeTurns.delete(sessionId);
  }
}

const pendingClientResponses = new Map();

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return sendError(null, -32700, 'Parse error');
  }

  // Response to an agent->client request (e.g. session/request_permission)
  if (msg.id !== undefined && !msg.method) {
    const resolver = pendingClientResponses.get(msg.id);
    if (resolver) {
      pendingClientResponses.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    return sendResult(id, {
      protocolVersion: 1,
      agentInfo: {
        name: 'kiro-cli-mock-v3',
        title: 'Kiro CLI ACP V3 Mock',
        version: '3.8.0-mock',
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        sessionCapabilities: { list: {}, fork: {}, resume: {} },
      },
      authMethods: [{ id: 'kiro-cli', name: 'Kiro CLI Mock Auth', description: 'Simulated auth' }],
      _meta: {
        kiro: {
          agentEngine: 'v3',
          extensionMethods: ['_session/steer', '_kiro/account/getUsage'],
        },
      },
    });
  }

  if (method === 'session/new') {
    const sessionId = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const session = {
      sessionId,
      model: 'claude-sonnet-4.5',
      effort: 'medium',
      turnCount: 0,
      history: [],
    };
    sessions.set(sessionId, session);
    return sendResult(id, {
      sessionId,
      configOptions: makeConfigOptions(session.model, session.effort),
    });
  }

  if (method === 'session/load') {
    const session = sessions.get(params?.sessionId);
    if (!session) return sendError(id, -32602, 'Session not found');
    for (const item of session.history) {
      sendUpdate(
        session.sessionId,
        {
          sessionUpdate: item.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
          content: { type: 'text', text: item.text },
        },
        { replay: true },
      );
    }
    return sendResult(id, {
      configOptions: makeConfigOptions(session.model, session.effort),
    });
  }

  if (method === 'session/set_config_option') {
    const session = sessions.get(params?.sessionId);
    if (!session) return sendError(id, -32602, 'Session not found');
    if (params.configId === 'model') {
      if (!['claude-sonnet-4.5', 'claude-opus-4.5'].includes(params.value)) {
        return sendError(id, -32602, `Unsupported or unavailable model: ${params.value}`);
      }
      session.model = params.value;
    } else if (params.configId === 'effortLevel') {
      session.effort = params.value;
    } else {
      return sendError(id, -32602, `Unknown configId: ${params.configId}`);
    }
    sendUpdate(session.sessionId, {
      sessionUpdate: 'config_option_update',
      configOptions: makeConfigOptions(session.model, session.effort),
    });
    return sendResult(id, {
      configOptions: makeConfigOptions(session.model, session.effort),
    });
  }

  if (method === 'session/prompt') {
    handlePrompt(id, params);
    return;
  }

  if (method === 'session/cancel') {
    const turn = activeTurns.get(params?.sessionId);
    if (turn) {
      turn.cancelled = true;
      if (turn.pendingPermissionResolve) {
        turn.pendingPermissionResolve({ result: { outcome: { outcome: 'cancelled' } } });
      }
    }
    return;
  }

  if (id !== undefined) {
    return sendError(id, -32601, `Method not found: ${method}`);
  }
});
