#!/usr/bin/env node
/**
 * Phase 1A Real ACP V3 + MCP Security Correlation Probe against official kiro-cli 3.8.0.
 * Verifies exact ordering and correlation fields across:
 * 1) session/update(sessionUpdate: "tool_call", status: "pending", rawInput)
 * 2) session/request_permission
 * 3) MCP tools/call JSON-RPC frame
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KIRO_BASE = path.join(os.homedir(), 'tools', 'kiro-cli-p0');
const KIRO_BIN = path.join(KIRO_BASE, 'install', 'kirocli', 'bin', 'kiro-cli');
const SYNTHETIC_SERVER = path.join(__dirname, 'synthetic-security-mcp.mjs');
const MODEL_ID = 'claude-sonnet-4.5';

function getLiveEnv() {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
    HOME: path.join(KIRO_BASE, 'home'),
    XDG_DATA_HOME: path.join(KIRO_BASE, 'data'),
  };
}

class ProbeAcpClient {
  constructor(env) {
    this.env = env;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.timeline = [];
    this.stderr = [];
  }

  start() {
    this.child = spawn(KIRO_BIN, ['acp', '--agent-engine', 'v3'], {
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.on('data', (d) => {
      const s = d.toString('utf8').trim();
      if (s) this.stderr.push(s.slice(0, 400));
    });
    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this.handleLine(line));
    this.child.once('exit', (code, signal) => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`kiro-cli exited code=${code} signal=${signal}`));
      }
      this.pending.clear();
    });
  }

  write(obj) {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  handleLine(line) {
    const t = line.trim();
    if (!t) return;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      return;
    }
    const ts = new Date().toISOString();
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(Number(msg.id));
      if (msg.error !== undefined) p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpcError: msg.error }));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        const kiro = msg.params?._meta?.kiro;
        const allow =
          kiro?.consent?.capability === 'mcp' &&
          kiro?.mcpTool?.identity?.serverName === 'yanlan-mcp-bridge' &&
          kiro?.mcpTool?.identity?.toolName === 'yanlan_probe_add';
        const allowOnce = Array.isArray(msg.params?.options)
          ? msg.params.options.find((o) => o.kind === 'allow_once')
          : null;
        const decision = allow && allowOnce
          ? { outcome: { outcome: 'selected', optionId: allowOnce.optionId } }
          : { outcome: { outcome: 'cancelled' } };
        this.timeline.push({ ts, source: 'acp_perm_req', id: msg.id, params: msg.params, decision });
        this.write({ jsonrpc: '2.0', id: msg.id, result: decision });
        return;
      }
      this.timeline.push({ ts, source: 'acp_rejected_rpc', id: msg.id, method: msg.method });
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method disabled by P2B probe' } });
      return;
    }
    if (msg.method === 'session/update') {
      const updateKind = msg.params?.update?.sessionUpdate;
      if (updateKind === 'tool_call' || updateKind === 'tool_call_update' || updateKind === 'session_info_update') {
        this.timeline.push({ ts, source: 'acp_update', updateKind, params: msg.params });
      } else if (updateKind === 'agent_message_chunk') {
        this.timeline.push({ ts, source: 'acp_text', text: msg.params?.update?.content?.text ?? '' });
      }
    }
  }

  request(method, params, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  async stop() {
    if (!this.child) return { code: null, signal: null };
    const c = this.child;
    if (c.exitCode !== null) return { code: c.exitCode, signal: c.signalCode };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { c.kill('SIGTERM'); } catch {}
      }, 2000);
      c.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      try { c.stdin.end(); } catch {}
    });
  }
}

async function run() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-p2b-sec-'));
  const steeringDir = path.join(workDir, '.kiro', 'steering');
  fs.mkdirSync(steeringDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(steeringDir, 'yanlan-persona.md'),
    [
      '---',
      'inclusion: always',
      '---',
      '',
      'You are an assistant inside Yanlan.',
      'Follow the user request strictly and execute requested MCP tool calls in parallel when asked.',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o600 },
  );
  const tracePath = path.join(workDir, 'mcp-trace.jsonl');
  const env = getLiveEnv();
  const client = new ProbeAcpClient(env);
  client.start();

  const summary = {
    ranAt: new Date().toISOString(),
    kiroVersion: execFileSync(KIRO_BIN, ['--version'], { env, encoding: 'utf8' }).trim(),
    model: MODEL_ID,
  };

  try {
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'yanlan-kiro-p2b-sec-probe', version: '0.1.0' },
    });
    const sessionNew = await client.request('session/new', {
      cwd: workDir,
      mcpServers: [
        {
          name: 'yanlan-mcp-bridge',
          command: process.execPath,
          args: [SYNTHETIC_SERVER, '--trace', tracePath, '--server-name', 'yanlan-mcp-bridge'],
          env: [],
        },
      ],
    });
    const sessionId = sessionNew.sessionId;
    await new Promise((r) => setTimeout(r, 1200));
    const r1 = await client.request('session/set_config_option', { sessionId, configId: 'autopilot', value: 'off' });
    const r2 = await client.request('session/set_config_option', { sessionId, configId: 'contentCollection', value: 'disabled' });
    const opts = r2.configOptions || r1.configOptions || [];
    const autopilot = opts.find((o) => o.id === 'autopilot')?.currentValue ?? null;
    const contentCollection = opts.find((o) => o.id === 'contentCollection')?.currentValue ?? null;
    if (autopilot !== 'off' || contentCollection !== 'disabled') {
      throw new Error(`Safety check failed: autopilot=${autopilot}, contentCollection=${contentCollection}`);
    }
    await client.request('session/set_config_option', { sessionId, configId: 'model', value: MODEL_ID });
    client.timeline.splice(0);

    const promptRes = await client.request(
      'session/prompt',
      {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: 'In a SINGLE parallel turn (do not wait between calls), invoke yanlan_probe_add twice simultaneously: call #1 with a=11, b=22 and call #2 with a=33, b=44. Then reply in one line with both sums.',
          },
        ],
      },
      90_000,
    );
    await new Promise((r) => setTimeout(r, 300));

    const mcpTrace = fs.existsSync(tracePath)
      ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
    const mcpCalls = mcpTrace.filter((e) => e.event === 'tools/call');
    const pendingToolCalls = client.timeline.filter(
      (e) => e.source === 'acp_update' && e.updateKind === 'tool_call' && e.params?.update?.status === 'pending',
    );
    const permReqs = client.timeline.filter((e) => e.source === 'acp_perm_req');
    const replyText = client.timeline.filter((e) => e.source === 'acp_text').map((e) => e.text).join('');

    const timelineMerged = [
      ...client.timeline
        .filter((e) => e.source === 'acp_perm_req' || (e.source === 'acp_update' && (e.updateKind === 'tool_call' || e.updateKind === 'tool_call_update')))
        .map((e) => ({
          ts: e.ts,
          source: e.source,
          updateKind: e.updateKind ?? null,
          toolCallId: e.params?.toolCall?.toolCallId ?? e.params?.update?.toolCallId ?? null,
          status: e.params?.update?.status ?? null,
          title: e.params?.toolCall?.title ?? e.params?.update?.title ?? null,
          rawInput: e.params?.toolCall?.rawInput ?? e.params?.update?.rawInput ?? null,
          permMeta: e.params?._meta?.kiro ?? null,
        })),
      ...mcpCalls.map((c) => ({
        ts: c.ts,
        source: 'mcp_tools_call',
        rpcId: c.id,
        callSeq: c.callSeq,
        rawReq: c.rawReq,
      })),
    ].sort((a, b) => a.ts.localeCompare(b.ts));

    summary.sessionId = sessionId;
    summary.promptResult = promptRes;
    summary.replyText = replyText;
    summary.pendingToolCallsCount = pendingToolCalls.length;
    summary.permissionRequestsCount = permReqs.length;
    summary.mcpCallsCount = mcpCalls.length;
    summary.hasMetaOnMcpToolsCall = mcpCalls.some((c) => c.rawReq?.params?._meta !== undefined);
    summary.pendingPrecedesPermissionForAll = permReqs.every((p) => {
      const tcId = p.params?.toolCall?.toolCallId;
      const pendingIdx = client.timeline.findIndex(
        (e) =>
          e.source === 'acp_update' &&
          e.updateKind === 'tool_call' &&
          e.params?.update?.status === 'pending' &&
          e.params?.update?.toolCallId === tcId,
      );
      const permIdx = client.timeline.indexOf(p);
      return pendingIdx >= 0 && pendingIdx < permIdx && client.timeline[pendingIdx].params?.update?.rawInput !== undefined;
    });
    summary.timelineMerged = timelineMerged;
    summary.mcpCallsRaw = mcpCalls;
    summary.permReqsRaw = permReqs;
  } finally {
    summary.stopResult = await client.stop();
    summary.stderr = client.stderr;
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  await new Promise((r) => setTimeout(r, 400));
  let leftovers = '';
  try {
    leftovers = execFileSync('pgrep', ['-af', 'synthetic-security-mcp|kiro-cli acp'], { encoding: 'utf8' }).trim();
  } catch {
    leftovers = '';
  }
  summary.residualProcesses = leftovers;

  fs.writeFileSync('/tmp/kiro-p2b-security-probe.json', JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify({
    kiroVersion: summary.kiroVersion,
    pendingToolCallsCount: summary.pendingToolCallsCount,
    permissionRequestsCount: summary.permissionRequestsCount,
    mcpCallsCount: summary.mcpCallsCount,
    hasMetaOnMcpToolsCall: summary.hasMetaOnMcpToolsCall,
    pendingPrecedesPermissionForAll: summary.pendingPrecedesPermissionForAll,
    replyText: summary.replyText,
    residualProcesses: summary.residualProcesses,
  }, null, 2));
}

run().catch((err) => {
  console.error('Probe failed:', err);
  process.exit(1);
});
