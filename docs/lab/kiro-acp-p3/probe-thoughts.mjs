// Run with the HOME/XDG directories of an isolated, signed-in development account.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { parseKiroSessionUpdate } from '../../../dist/kiro-acp/protocol.js';

const [binary, cwd, ...flags] = process.argv.slice(2);
assert.ok(binary && cwd && flags.every(flag => flag === '--catalog-only'),
  'Usage: node docs/lab/kiro-acp-p3/probe-thoughts.mjs /absolute/kiro-cli /isolated/workspace [--catalog-only]');

const child = spawn(binary, ['acp', '--agent-engine=v3'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
const closed = once(child, 'close').catch(() => undefined);
const lines = createInterface({ input: child.stdout });
const pending = new Map();
const updates = [];
let nextId = 0;

function send(message) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function request(method, params, timeoutMs = 20_000) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' timed out'));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, method });
    send({ id, method, params });
  });
}

function rejectPending() {
  for (const { timer, reject } of pending.values()) {
    clearTimeout(timer);
    reject(new Error('Kiro ACP process disconnected'));
  }
  pending.clear();
}

child.on('error', rejectPending);
child.on('close', rejectPending);
child.stdin.on('error', rejectPending);
lines.on('line', line => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { method, id, params } = message;
  if (method === 'session/request_permission' && id !== undefined) {
    send({ id, result: { outcome: { outcome: 'cancelled' } } });
  } else if (method && id !== undefined) {
    send({ id, error: { code: -32601, message: 'Unsupported client method' } });
  } else if (method === 'session/update' && params?.update) {
    updates.push({ sessionId: params.sessionId, update: params.update, at: performance.now() });
  } else if (pending.has(id)) {
    const entry = pending.get(id);
    clearTimeout(entry.timer);
    pending.delete(id);
    if (message.error) entry.reject(new Error(entry.method + ' RPC error ' + message.error.code));
    else entry.resolve(message.result);
  }
});

const report = (kind, fields) => console.log(JSON.stringify({ kind, ...fields }));
const setOption = (sessionId, configId, value) =>
  request('session/set_config_option', { sessionId, configId, value });
const models = ['claude-sonnet-4.5', 'claude-haiku-4.5', 'claude-opus-4.5', 'deepseek-3.2'];
const problem = 'Three boxes have respectively 2 red and 1 blue token, 1 red and 3 blue tokens, and 4 red and 2 blue tokens. Choose one box uniformly and draw two tokens without replacement. Given that exactly one token is red, what is the probability the chosen box was the second? Reply with the reduced fraction only. Do not use tools.';

try {
  const { protocolVersion, agentCapabilities } = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'yanlan-p3-synthetic', version: '1' },
  });
  report('initialize', { protocolVersion, loadSession: agentCapabilities?.loadSession, prompt: agentCapabilities?.promptCapabilities });
  const first = await request('session/new', { cwd, mcpServers: [] });
  const options = first.configOptions ?? [];
  const catalog = options.find(option => option.id === 'model')?.options?.map(option => option.value) ?? [];
  report('catalog', { models: catalog, controls: options.map(option => option.id) });

  let probeSession = null;
  for (const model of flags.includes('--catalog-only') ? [] : models) {
    if (!catalog.includes(model)) {
      report('unavailable', { model });
      continue;
    }
    const { sessionId } = model === models[0] ? first : await request('session/new', { cwd, mcpServers: [] });
    await setOption(sessionId, 'autopilot', 'off');
    const { configOptions } = await setOption(sessionId, 'contentCollection', 'disabled');
    assert.equal(configOptions.find(option => option.id === 'autopilot')?.currentValue, 'off');
    assert.equal(configOptions.find(option => option.id === 'contentCollection')?.currentValue, 'disabled');
    const selected = await setOption(sessionId, 'model', model);
    const effort = selected.configOptions.find(option => /effort|reasoning/i.test(option.id));
    const effortValue = effort?.options?.some(option => option.value === 'high') ? 'high' : effort?.currentValue;
    if (effortValue && effortValue !== effort.currentValue) await setOption(sessionId, effort.id, effortValue);

    updates.length = 0;
    const start = performance.now();
    const { stopReason } = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: problem }] }, 120_000);
    const frames = updates.filter(frame => frame.sessionId === sessionId && frame.update._meta?.kiro?.replay !== true);
    const thoughts = frames.filter(frame => frame.update.sessionUpdate === 'agent_thought_chunk');
    const reply = frames.find(frame => frame.update.sessionUpdate === 'agent_message_chunk');
    const terminal = frames.map(frame => parseKiroSessionUpdate(frame.update)).find(event => event.kind === 'turn_completion');
    report('turn', {
      model, effort: effortValue ?? null, stopReason, credits: terminal?.credits ?? null,
      firstReplyMs: reply ? Math.round(reply.at - start) : null, totalMs: Math.round(performance.now() - start),
      thoughtChunks: thoughts.length,
      thoughtTextLength: thoughts.reduce((size, { update }) => size + (typeof update.content?.text === 'string' ? update.content.text.length : 0), 0),
      thoughtContentTypes: [...new Set(thoughts.map(frame => frame.update.content?.type))],
      updateTypes: [...new Set(frames.map(({ update }) => update._meta?.kiro?.kind ?? update.sessionUpdate))],
    });
    if (thoughts.length > 0 && !probeSession) probeSession = { sessionId, model };
  }

  if (probeSession) {
    const { sessionId, model } = probeSession;
    updates.length = 0;
    await request('session/load', { sessionId, cwd, mcpServers: [] });
    const thoughts = updates.filter(frame => frame.sessionId === sessionId && frame.update.sessionUpdate === 'agent_thought_chunk');
    report('load', { model, thoughtChunks: thoughts.length, markedReplay: thoughts.filter(frame => frame.update._meta?.kiro?.replay === true).length });
  }
} finally {
  lines.close();
  child.stdin.end();
  const killTimer = setTimeout(() => child.kill('SIGKILL'), 3_000);
  killTimer.unref();
  child.kill('SIGTERM');
  await closed;
  clearTimeout(killTimer);
}
