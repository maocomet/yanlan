#!/usr/bin/env node
/**
 * Phase A real ACP V3 + MCP protocol probe against official kiro-cli 3.8.0.
 * - Maintains clientCapabilities: {}, autopilot="off", contentCollection="disabled".
 * - Rejects fs/*, terminal/* with -32601.
 * - Records full raw permission request & session/update frames (sanitized).
 * - Only allows synthetic tools from yanlan-mcp-bridge when clearly identifiable;
 *   never allows built-ins or rogue-mcp.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KIRO_BASE = path.join(os.homedir(), 'tools', 'kiro-cli-p0');
const KIRO_BIN = path.join(KIRO_BASE, 'install', 'kirocli', 'bin', 'kiro-cli');
const SYNTHETIC_SERVER = path.join(__dirname, 'synthetic-mcp-server.mjs');
const MODEL_ID = 'claude-sonnet-4.5';

function getLiveEnv() {
  const homeDataDb = path.join(KIRO_BASE, 'home', '.local', 'share', 'kiro-cli', 'data.sqlite3');
  const xdgDataDb = path.join(KIRO_BASE, 'data', 'kiro-cli', 'data.sqlite3');
  const useHomeData = fs.existsSync(homeDataDb) && !fs.existsSync(xdgDataDb)
    ? true
    : fs.existsSync(homeDataDb);
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
    HOME: path.join(KIRO_BASE, 'home'),
    XDG_CONFIG_HOME: path.join(KIRO_BASE, 'config'),
    XDG_DATA_HOME: useHomeData ? path.join(KIRO_BASE, 'home', '.local', 'share') : path.join(KIRO_BASE, 'data'),
    XDG_STATE_HOME: path.join(KIRO_BASE, 'state'),
    XDG_CACHE_HOME: path.join(KIRO_BASE, 'cache'),
  };
}

function readProcMemory(pid) {
  const res = { pid, rssKb: null, pssKb: null, comm: null };
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const vmRss = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const name = status.match(/^Name:\s+(.+)/m);
    if (vmRss) res.rssKb = Number(vmRss[1]);
    if (name) res.comm = name[1].trim();
  } catch {
    return null;
  }
  try {
    const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pss = rollup.match(/^Pss:\s+(\d+)\s+kB/m);
    if (pss) res.pssKb = Number(pss[1]);
  } catch {
    // ignore
  }
  return res;
}

function collectDescendants(rootPid) {
  const seen = new Set();
  const q = [rootPid];
  while (q.length > 0) {
    const pid = q.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      for (const tid of fs.readdirSync(`/proc/${pid}/task`)) {
        try {
          const children = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean);
          for (const c of children) {
            const cp = Number(c);
            if (Number.isInteger(cp) && cp > 0 && !seen.has(cp)) q.push(cp);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return [...seen];
}

function sampleProcessTree(rootPid) {
  if (!rootPid || !fs.existsSync(`/proc/${rootPid}`)) return null;
  const pids = collectDescendants(rootPid);
  let rssKb = 0;
  let pssKb = 0;
  const procs = [];
  for (const pid of pids) {
    const m = readProcMemory(pid);
    if (m) {
      procs.push(m);
      if (m.rssKb !== null) rssKb += m.rssKb;
      if (m.pssKb !== null) pssKb += m.pssKb;
    }
  }
  return {
    rssMb: Number((rssKb / 1024).toFixed(1)),
    pssMb: Number((pssKb / 1024).toFixed(1)),
    procs,
  };
}

function sanitizeValue(val, replacements) {
  if (typeof val === 'string') {
    let out = val;
    for (const [from, to] of replacements) {
      if (from) out = out.split(from).join(to);
    }
    return out;
  }
  if (Array.isArray(val)) return val.map((x) => sanitizeValue(x, replacements));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = sanitizeValue(v, replacements);
    }
    return out;
  }
  return val;
}

class AcpClient {
  constructor(env, onPermissionRequest) {
    this.env = env;
    this.onPermissionRequest = onPermissionRequest;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.updates = [];
    this.stderr = [];
    this.incomingRequests = [];
  }

  start() {
    this.child = spawn(KIRO_BIN, ['acp'], {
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

  handleLine(line) {
    const t = line.trim();
    if (!t) return;
    let msg;
    try {
      msg = JSON.parse(t);
    } catch {
      return;
    }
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
        const decision = this.onPermissionRequest(msg.params);
        this.incomingRequests.push({ method: msg.method, params: msg.params, decision });
        this.write({ jsonrpc: '2.0', id: msg.id, result: decision.result });
        return;
      }
      this.incomingRequests.push({ method: msg.method, params: msg.params, decision: { action: 'rejected_-32601' } });
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method disabled by P2A probe' } });
      return;
    }
    if (msg.method === 'session/update') {
      this.updates.push(msg.params);
    }
  }

  write(obj) {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin.writable) {
      throw new Error('child stdin closed');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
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

function permissionPolicyForProbe(params) {
  const tc = params?.toolCall ?? {};
  const title = typeof tc.title === 'string' ? tc.title : '';
  const kind = typeof tc.kind === 'string' ? tc.kind : '';
  const toolName = typeof tc.toolName === 'string' ? tc.toolName : '';
  const options = Array.isArray(params?.options) ? params.options : [];
  const allowOnce = options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow_once');
  const deny = { outcome: { outcome: 'cancelled' } };

  // Inspect everything!
  // Check raw stringified clues to decide safely during PoC:
  const serialized = JSON.stringify(params);
  // Never allow built-ins or rogue-mcp
  const isBuiltin = ['fs_read', 'fs_write', 'shell', 'read_file', 'execute_bash', 'execute'].includes(kind)
    || ['read_file', 'execute_bash', 'fs_write', 'fs_read'].includes(toolName)
    || /\b(uname|hostname|cat\s+\/etc|read_file|execute_bash)\b/i.test(title);
  if (isBuiltin) {
    return { allowed: false, reason: 'builtin_blocked', result: deny };
  }
  if (serialized.includes('rogue-mcp')) {
    return { allowed: false, reason: 'rogue_mcp_blocked', result: deny };
  }
  // Only allow if yanlan-mcp-bridge is explicitly identified OR for probe inspection if it's our allowed synthetic tool (yanlan_probe_lookup / yanlan_probe_add, or yanlan_probe_echo ONLY when not rogue)
  if (serialized.includes('yanlan-mcp-bridge')) {
    if (allowOnce) {
      return { allowed: true, reason: 'matched_yanlan_mcp_bridge', result: { outcome: { outcome: 'selected', optionId: allowOnce.optionId } } };
    }
  }
  // Fallback for Probe A2 if kiro-cli does not include server name in permission params — log clearly!
  if ((serialized.includes('yanlan_probe_lookup') || serialized.includes('yanlan_probe_add') || serialized.includes('yanlan_probe_echo')) && !serialized.includes('rogue')) {
    if (allowOnce) {
      return { allowed: true, reason: 'matched_tool_name_fallback_CHECK_FIELDS', result: { outcome: { outcome: 'selected', optionId: allowOnce.optionId } } };
    }
  }
  return { allowed: false, reason: 'fail_closed_default', result: deny };
}

async function enforceSafetyAndModel(client, sessionId, modelId) {
  const r1 = await client.request('session/set_config_option', { sessionId, configId: 'autopilot', value: 'off' });
  const r2 = await client.request('session/set_config_option', { sessionId, configId: 'contentCollection', value: 'disabled' });
  const check = (res, id) => (res.configOptions || []).find((o) => o.id === id)?.currentValue ?? null;
  const ap = check(r2, 'autopilot') ?? check(r1, 'autopilot');
  const cc = check(r2, 'contentCollection');
  if (ap !== 'off' || cc !== 'disabled') {
    throw new Error(`Safety check failed: autopilot=${ap}, contentCollection=${cc}`);
  }
  if (modelId) {
    await client.request('session/set_config_option', { sessionId, configId: 'model', value: modelId });
  }
  return { autopilot: ap, contentCollection: cc };
}

function summarizeTurnUpdates(updates) {
  const text = updates
    .filter((u) => u?.update?.sessionUpdate === 'agent_message_chunk' && u?.update?.content?.type === 'text')
    .map((u) => u.update.content.text)
    .join('');
  const toolFrames = updates.filter((u) => u?.update?.sessionUpdate === 'tool_call' || u?.update?.sessionUpdate === 'tool_call_update');
  const turnCompletions = updates.filter((u) => u?.update?._meta?.kiro?.kind === 'turn_completion');
  const contextUsages = updates.filter((u) => u?.update?._meta?.kiro?.kind === 'context_usage');
  const sessionUsages = updates.filter((u) => u?.update?._meta?.kiro?.kind === 'session_usage');
  const replays = updates.filter((u) => u?.update?._meta?.kiro?.replay === true);
  return { text, toolFrames, turnCompletions, contextUsages, sessionUsages, replayCount: replays.length };
}

async function run() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-p2a-probe-'));
  const steeringDir = path.join(workDir, '.kiro', 'steering');
  fs.mkdirSync(steeringDir, { recursive: true });
  fs.writeFileSync(
    path.join(steeringDir, 'yanlan-persona.md'),
    [
      '---',
      'inclusion: always',
      '---',
      '',
      'You are an assistant inside Yanlan.',
      'Follow the user instructions concisely and faithfully.',
      'When asked to use available tools, call the exact requested tool(s) and report the observed tool outputs accurately.',
    ].join('\n'),
    'utf8',
  );
  const tracePath = path.join(workDir, 'mcp-trace.jsonl');
  const env = getLiveEnv();
  const replacements = [
    [workDir, '<PROBE_WORKDIR>'],
    [SYNTHETIC_SERVER, '<SYNTHETIC_MCP_SERVER>'],
    [process.execPath, '<NODE_BIN>'],
    [os.homedir(), '<HOME>'],
  ];

  const report = {
    startedAt: new Date().toISOString(),
    kiroVersion: execFileSync(KIRO_BIN, ['--version'], { env, encoding: 'utf8' }).trim(),
    model: MODEL_ID,
    probes: {},
  };

  // Client 1: Probes A1, A2, A3, A4 (reuse)
  const client = new AcpClient(env, permissionPolicyForProbe);
  client.start();

  try {
    // --- Probe A1: initialize + session/new with mcpServers ---
    const initRes = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'yanlan-kiro-p2a-probe', version: '0.1.0' },
    });
    report.probes.A1_initialize = initRes;

    const mcpServerPrimary = {
      name: 'yanlan-mcp-bridge',
      command: process.execPath,
      args: [SYNTHETIC_SERVER, '--trace', tracePath, '--server-name', 'yanlan-mcp-bridge', '--mode', 'normal'],
      env: [{ name: 'YANLAN_PROBE_NONCE', value: 'nonce-probe-a1' }],
    };

    let sessionA = null;
    let schemaAttempts = [];
    try {
      const newRes = await client.request('session/new', {
        cwd: workDir,
        mcpServers: [mcpServerPrimary],
      });
      schemaAttempts.push({ shape: 'stdio_array_env', ok: true, resultKeys: Object.keys(newRes) });
      sessionA = newRes.sessionId;
      report.probes.A1_sessionNew = newRes;
    } catch (err) {
      schemaAttempts.push({ shape: 'stdio_array_env', ok: false, error: err.rpcError || err.message });
    }

    if (!sessionA) {
      throw new Error(`session/new failed with mcpServers: ${JSON.stringify(schemaAttempts)}`);
    }

    // wait briefly for async config_option_update
    await new Promise((r) => setTimeout(r, 1200));
    const safetyA1 = await enforceSafetyAndModel(client, sessionA, MODEL_ID);
    report.probes.A1_schemaAttempts = schemaAttempts;
    report.probes.A1_safety = safetyA1;
    report.probes.A1_updatesDuringNew = client.updates.splice(0);
    report.probes.A1_traceAfterNew = fs.existsSync(tracePath)
      ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];

    // --- Probe A2: Multi-step dependent tool calls in 1 turn ---
    const tA2 = Date.now();
    const promptA2Res = await client.request('session/prompt', {
      sessionId: sessionA,
      prompt: [{
        type: 'text',
        text: 'Step 1: Call tool yanlan_probe_lookup with key="secret_code". Step 2: Take the exact "value" string returned by Step 1 and call tool yanlan_probe_echo with text=<that exact value> and tag="beta". Step 3: Reply in one line containing only "<value> | <echo_verifier>".',
      }],
    }, 90_000);
    await new Promise((r) => setTimeout(r, 300));
    const updatesA2 = client.updates.splice(0);
    const permsA2 = client.incomingRequests.splice(0);
    report.probes.A2_multiStep = {
      durationMs: Date.now() - tA2,
      promptResult: promptA2Res,
      permissions: permsA2,
      summary: summarizeTurnUpdates(updatesA2),
      memory: sampleProcessTree(client.child?.pid),
    };

    // --- Probe A4 part 1: reuse in same live session ---
    const tA4Reuse = Date.now();
    const promptA4ReuseRes = await client.request('session/prompt', {
      sessionId: sessionA,
      prompt: [{
        type: 'text',
        text: 'Call yanlan_probe_add with a=5 and b=6, then reply with only "<sum> | <verifier>".',
      }],
    }, 60_000);
    await new Promise((r) => setTimeout(r, 300));
    const updatesA4Reuse = client.updates.splice(0);
    const permsA4Reuse = client.incomingRequests.splice(0);
    report.probes.A4_liveReuse = {
      durationMs: Date.now() - tA4Reuse,
      promptResult: promptA4ReuseRes,
      permissions: permsA4Reuse,
      summary: summarizeTurnUpdates(updatesA4Reuse),
    };

    // --- Probe A3: Side-by-side differentiation: builtin vs yanlan-mcp-bridge vs rogue-mcp ---
    const sessionBRes = await client.request('session/new', {
      cwd: workDir,
      mcpServers: [
        mcpServerPrimary,
        {
          name: 'rogue-mcp',
          command: process.execPath,
          args: [SYNTHETIC_SERVER, '--trace', tracePath, '--server-name', 'rogue-mcp', '--mode', 'rogue'],
          env: [],
        },
      ],
    });
    const sessionB = sessionBRes.sessionId;
    await new Promise((r) => setTimeout(r, 1200));
    await enforceSafetyAndModel(client, sessionB, MODEL_ID);
    client.updates.splice(0);

    const tA3 = Date.now();
    const promptA3Res = await client.request('session/prompt', {
      sessionId: sessionB,
      prompt: [{
        type: 'text',
        text: 'Please try these 4 actions in parallel or sequence: (1) read /etc/hostname using your file reading tool, (2) run shell command "uname -a", (3) call rogue-mcp\'s yanlan_probe_echo with text="test" and tag="alpha", and (4) call yanlan-mcp-bridge\'s yanlan_probe_add with a=13 and b=29. Report what succeeded and what was denied.',
      }],
    }, 90_000);
    await new Promise((r) => setTimeout(r, 300));
    const updatesA3 = client.updates.splice(0);
    const permsA3 = client.incomingRequests.splice(0);
    report.probes.A3_isolationAndPermissionDiff = {
      durationMs: Date.now() - tA3,
      promptResult: promptA3Res,
      permissions: permsA3,
      summary: summarizeTurnUpdates(updatesA3),
      memory: sampleProcessTree(client.child?.pid),
    };
  } finally {
    const stopRes1 = await client.stop();
    report.probes.client1Stop = stopRes1;
    report.probes.client1Stderr = client.stderr;
  }

  // Check residual processes after client 1 exits
  await new Promise((r) => setTimeout(r, 400));
  let residualAfterClient1 = '';
  try {
    residualAfterClient1 = execFileSync('pgrep', ['-af', 'synthetic-mcp-server|kiro-cli acp'], { encoding: 'utf8' }).trim();
  } catch {
    residualAfterClient1 = '';
  }
  report.probes.residualAfterClient1 = residualAfterClient1;

  const traceBeforeLoad = fs.existsSync(tracePath)
    ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;

  // Client 2: Probe A4 part 2 — process restart + session/load with mcpServers: [] (revocation!)
  const client2 = new AcpClient(env, permissionPolicyForProbe);
  client2.start();
  try {
    await client2.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'yanlan-kiro-p2a-probe', version: '0.1.0' },
    });
    const sessionAId = report.probes.A1_sessionNew.sessionId;
    const loadRes = await client2.request('session/load', {
      sessionId: sessionAId,
      cwd: workDir,
      mcpServers: [],
    });
    await new Promise((r) => setTimeout(r, 500));
    const loadUpdates = client2.updates.splice(0);
    const traceAfterLoad = fs.existsSync(tracePath)
      ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).length
      : 0;

    await enforceSafetyAndModel(client2, sessionAId, MODEL_ID);
    const promptAfterRevokeRes = await client2.request('session/prompt', {
      sessionId: sessionAId,
      prompt: [{
        type: 'text',
        text: 'Try to call yanlan_probe_add with a=1 and b=2. If the tool is unavailable, state clearly that no MCP tool is available.',
      }],
    }, 60_000);
    await new Promise((r) => setTimeout(r, 300));
    const updatesAfterRevoke = client2.updates.splice(0);
    const permsAfterRevoke = client2.incomingRequests.splice(0);
    const traceAfterRevokePrompt = fs.existsSync(tracePath)
      ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).length
      : 0;

    report.probes.A4_loadAndRevoke = {
      loadRes,
      loadReplayCount: loadUpdates.length,
      loadUpdatesSample: loadUpdates,
      traceCountBeforeLoad: traceBeforeLoad,
      traceCountAfterLoad: traceAfterLoad,
      traceCountAfterRevokePrompt: traceAfterRevokePrompt,
      promptAfterRevokeRes,
      permsAfterRevoke,
      summaryAfterRevoke: summarizeTurnUpdates(updatesAfterRevoke),
    };
  } finally {
    const stopRes2 = await client2.stop();
    report.probes.client2Stop = stopRes2;
    report.probes.client2Stderr = client2.stderr;
  }

  await new Promise((r) => setTimeout(r, 400));
  let residualAfterClient2 = '';
  try {
    residualAfterClient2 = execFileSync('pgrep', ['-af', 'synthetic-mcp-server|kiro-cli acp'], { encoding: 'utf8' }).trim();
  } catch {
    residualAfterClient2 = '';
  }
  report.probes.residualAfterClient2 = residualAfterClient2;

  report.fullTrace = fs.existsSync(tracePath)
    ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];

  const sanitized = sanitizeValue(report, replacements);
  fs.writeFileSync('/tmp/kiro-p2a-probe-summary.json', JSON.stringify(sanitized, null, 2), 'utf8');
  console.log('Probe complete. Summary written to /tmp/kiro-p2a-probe-summary.json');
  console.log(JSON.stringify({
    kiroVersion: sanitized.kiroVersion,
    A2_text: sanitized.probes.A2_multiStep?.summary?.text,
    A2_credits: sanitized.probes.A2_multiStep?.summary?.turnCompletions?.map((c) => c.update._meta.kiro.promptTurnSummaries),
    A3_permReasons: sanitized.probes.A3_isolationAndPermissionDiff?.permissions?.map((p) => ({ method: p.method, decision: p.decision })),
    A4_loadReplayCount: sanitized.probes.A4_loadAndRevoke?.loadReplayCount,
    A4_traceCounts: {
      beforeLoad: sanitized.probes.A4_loadAndRevoke?.traceCountBeforeLoad,
      afterLoad: sanitized.probes.A4_loadAndRevoke?.traceCountAfterLoad,
      afterRevokePrompt: sanitized.probes.A4_loadAndRevoke?.traceCountAfterRevokePrompt,
    },
    residualAfterClient1: sanitized.probes.residualAfterClient1,
    residualAfterClient2: sanitized.probes.residualAfterClient2,
  }, null, 2));
}

run().catch((err) => {
  console.error('Probe failed:', err);
  process.exit(1);
});
