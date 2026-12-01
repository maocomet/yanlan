#!/usr/bin/env node
/**
 * Isolated ACP V3 stdio JSON-RPC 2.0 P0 experiment harness for Kiro CLI.
 *
 * Modes:
 *   --mode real-offline   Run against isolated official kiro-cli binary without login
 *                         (handshake, V3 flags, unauthenticated error, RSS/PSS/cgroup, concurrency, cleanup).
 *   --mode mock-v3        Run full ACP V3 state-machine, permissions, cancel, replay-dedup,
 *                         crash recovery, and Credits-first metering suite against mock-acp-v3-server.mjs.
 *   --mode real-live      Gated live test suite (requires --confirm-authorized-account AND
 *                         prior isolated official login by account holder). Never auto-logs in.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_KIRO_BASE = path.join(os.homedir(), 'tools', 'kiro-cli-p0');
const DEFAULT_KIRO_BIN = path.join(DEFAULT_KIRO_BASE, 'install/kirocli/bin/kiro-cli');
const MOCK_SERVER = path.join(__dirname, 'mock-acp-v3-server.mjs');

function parseArgs(argv) {
  const opts = {
    mode: 'mock-v3',
    kiroBase: DEFAULT_KIRO_BASE,
    kiroBin: DEFAULT_KIRO_BIN,
    confirmAuthorizedAccount: false,
    idleMs: 3000,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--kiro-base') opts.kiroBase = argv[++i];
    else if (a === '--kiro-bin') opts.kiroBin = argv[++i];
    else if (a === '--idle-ms') opts.idleMs = Number(argv[++i]);
    else if (a === '--json-out') opts.jsonOut = argv[++i];
    else if (a === '--confirm-authorized-account') opts.confirmAuthorizedAccount = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: harness.mjs --mode <real-offline|mock-v3|real-live> [--kiro-base DIR] [--idle-ms N] [--json-out FILE] [--confirm-authorized-account]');
      process.exit(0);
    }
  }
  return opts;
}

function getIsolatedEnv(kiroBase) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: path.join(kiroBase, 'home'),
    XDG_CONFIG_HOME: path.join(kiroBase, 'config'),
    XDG_DATA_HOME: path.join(kiroBase, 'data'),
    XDG_STATE_HOME: path.join(kiroBase, 'state'),
    XDG_CACHE_HOME: path.join(kiroBase, 'cache'),
  };
}

function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true });
    for (const ent of entries) {
      const p = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) total += fs.statSync(p).size;
    }
  }
  return total;
}

function readProcMemory(pid) {
  const res = { pid, rssKb: null, pssKb: null, threads: null, comm: null };
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const vmRss = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const thr = status.match(/^Threads:\s+(\d+)/m);
    const name = status.match(/^Name:\s+(.+)/m);
    if (vmRss) res.rssKb = Number(vmRss[1]);
    if (thr) res.threads = Number(thr[1]);
    if (name) res.comm = name[1].trim();
  } catch {
    return null;
  }
  try {
    const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pss = rollup.match(/^Pss:\s+(\d+)\s+kB/m);
    const rss = rollup.match(/^Rss:\s+(\d+)\s+kB/m);
    if (pss) res.pssKb = Number(pss[1]);
    if (rss && res.rssKb === null) res.rssKb = Number(rss[1]);
  } catch {
    // smaps_rollup unreadable
  }
  return res;
}

function getProcessTreeMemory(rootPid) {
  let allProcs = [];
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
    allProcs = out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [p, pp] = line.trim().split(/\s+/).map(Number);
        return { pid: p, ppid: pp };
      });
  } catch {
    const single = readProcMemory(rootPid);
    return single ? { pids: [single], totalRssKb: single.rssKb || 0, totalPssKb: single.pssKb || 0 } : null;
  }

  const descendants = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const proc of allProcs) {
      if (descendants.has(proc.ppid) && !descendants.has(proc.pid)) {
        descendants.add(proc.pid);
        changed = true;
      }
    }
  }

  const pids = [];
  let totalRssKb = 0;
  let totalPssKb = 0;
  let pssComplete = true;
  for (const pid of descendants) {
    const m = readProcMemory(pid);
    if (!m) continue;
    pids.push(m);
    if (m.rssKb !== null) totalRssKb += m.rssKb;
    if (m.pssKb !== null) totalPssKb += m.pssKb;
    else pssComplete = false;
  }
  return {
    pids,
    processCount: pids.length,
    totalRssKb,
    totalPssKb: pssComplete ? totalPssKb : null,
  };
}

function readCgroupMem(pid) {
  try {
    const cgLine = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim();
    const rel = cgLine.split(':').slice(2).join(':');
    const cgDir = path.join('/sys/fs/cgroup', rel);
    const readNum = (f) => {
      try {
        return Number(fs.readFileSync(path.join(cgDir, f), 'utf8').trim());
      } catch {
        return null;
      }
    };
    return {
      cgroupPath: rel,
      memoryCurrentBytes: readNum('memory.current'),
      memoryPeakBytes: readNum('memory.peak'),
    };
  } catch {
    return null;
  }
}

class AcpClient {
  constructor(command, args, spawnOpts = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.stderrLines = [];
    this.permissionHandler = null;
    this.onExit = null;
    this.tSpawn = performance.now();
    this.child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...spawnOpts,
    });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._handleLine(line));
    this.child.stderr.on('data', (buf) => {
      for (const l of buf.toString('utf8').split('\n')) {
        if (l.trim()) this.stderrLines.push(l.trim());
      }
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.on('exit', (code, signal) => {
        for (const [id, entry] of this.pending.entries()) {
          entry.reject(new Error(`Process exited before RPC id=${id} resolved (code=${code}, signal=${signal})`));
        }
        this.pending.clear();
        if (this.onExit) this.onExit({ code, signal });
        resolve({ code, signal });
      });
    });
  }

  _handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.stderrLines.push(`[NON-JSON STDOUT] ${trimmed.slice(0, 200)}`);
      return;
    }

    if (msg.id !== undefined && msg.method) {
      // Agent -> Client request
      this._handleIncomingRequest(msg);
      return;
    }

    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      const elapsedMs = Number((performance.now() - entry.startedAt).toFixed(2));
      if (msg.error) {
        const err = new Error(`RPC error ${msg.error.code}: ${msg.error.message}`);
        err.rpcError = msg.error;
        err.elapsedMs = elapsedMs;
        entry.reject(err);
      } else {
        entry.resolve({ result: msg.result, elapsedMs, raw: msg });
      }
      return;
    }

    if (msg.method) {
      this.notifications.push({
        tMs: Number((performance.now() - this.tSpawn).toFixed(2)),
        msg,
      });
    }
  }

  async _handleIncomingRequest(msg) {
    if (msg.method === 'session/request_permission' && this.permissionHandler) {
      const outcome = await this.permissionHandler(msg.params);
      this._send({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
      return;
    }
    // Fail-closed default for unsupported/unexpected agent->client requests (fs/terminal/etc.)
    if (msg.method === 'session/request_permission') {
      this._send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
      return;
    }
    this._send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Client does not support method: ${msg.method}` },
    });
  }

  _send(obj) {
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params, timeoutMs = 15000) {
    const id = this.nextId++;
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`RPC timeout (${timeoutMs}ms) for ${method} id=${id}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        startedAt,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this._send({ jsonrpc: '2.0', method, params });
  }

  async closeGracefully(timeoutMs = 5000) {
    const t0 = performance.now();
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 1500);
    const killTimer = setTimeout(() => {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    const exitInfo = await this.exitPromise;
    clearTimeout(timer);
    clearTimeout(killTimer);
    return { ...exitInfo, shutdownMs: Number((performance.now() - t0).toFixed(2)) };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function summarizeNotifications(notes, sessionId, { includeReplay = false } = {}) {
  const chunks = [];
  const thoughtChunks = [];
  const toolEvents = [];
  let contextUsagePercent = null;
  let turnCompletion = null;
  let usageUpdate = null;

  for (const n of notes) {
    const { msg } = n;
    if (msg.method !== 'session/update') continue;
    if (sessionId && msg.params?.sessionId !== sessionId) continue;
    const isReplay = msg.params?._meta?.kiro?.replay === true;
    if (isReplay && !includeReplay) continue;

    const u = msg.params?.update || {};
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      chunks.push(u.content.text);
    } else if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.type === 'text') {
      thoughtChunks.push(u.content.text);
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      toolEvents.push(u);
    } else if (u.sessionUpdate === 'session_info_update') {
      const kind = msg.params?._meta?.kiro?.kind;
      if (kind === 'context_usage') {
        contextUsagePercent = msg.params._meta.kiro.usagePercentage ?? null;
      } else if (kind === 'turn_completion') {
        turnCompletion = msg.params._meta.kiro;
      }
    } else if (u.sessionUpdate === 'usage_update') {
      usageUpdate = u;
    }
  }

  // Extract credits exclusively from explicit turn_completion summary (deduped single snapshot)
  let credits = null;
  let elapsedMs = null;
  if (turnCompletion) {
    elapsedMs = typeof turnCompletion.elapsedMs === 'number' ? turnCompletion.elapsedMs : null;
    const summaries = Array.isArray(turnCompletion.promptTurnSummaries)
      ? turnCompletion.promptTurnSummaries
      : [];
    if (summaries.length > 0 && summaries.every((s) => typeof s.credits === 'number')) {
      const sum = summaries.reduce((acc, s) => acc + s.credits, 0);
      credits = sum.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
    }
  }

  return {
    visibleText: chunks.join(''),
    thoughtCount: thoughtChunks.length,
    toolEvents,
    contextUsagePercent,
    turnCompletion,
    usageUpdate,
    credits,
    elapsedMs,
  };
}

async function runRealOffline(opts) {
  const env = getIsolatedEnv(opts.kiroBase);
  const workdir = path.join(opts.kiroBase, 'workspace');
  fs.mkdirSync(workdir, { recursive: true });

  const stateDirs = ['home', 'config', 'data', 'state', 'cache'].map((d) => path.join(opts.kiroBase, d));
  const diskBeforeBytes = stateDirs.reduce((acc, d) => acc + dirBytes(d), 0);

  // 1. Verify V3 flag enforcement: passing v2-only --model alongside --agent-engine=v3
  let v3FlagCheck = null;
  try {
    execFileSync(opts.kiroBin, ['acp', '--agent-engine=v3', '--model', 'claude-sonnet-4.5'], {
      env,
      cwd: workdir,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    v3FlagCheck = { rejected: false };
  } catch (err) {
    v3FlagCheck = {
      rejected: true,
      exitCode: err.status,
      stderr: (err.stderr || '').toString().trim(),
    };
  }

  // 2. Spawn 1-way real kiro-cli acp --agent-engine=v3
  const client = new AcpClient(opts.kiroBin, ['acp', '--agent-engine=v3'], { env, cwd: workdir });
  const initResp = await client.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'yanlan-p0-harness', version: '0.1.0' },
    clientCapabilities: {},
  });

  // 3. Probe unauthenticated session/new (must fail cleanly without auto-login)
  let unauthSessionNew = null;
  try {
    const r = await client.request('session/new', { cwd: workdir, mcpServers: [] });
    unauthSessionNew = { unexpectedSuccess: true, result: r.result };
  } catch (err) {
    unauthSessionNew = {
      unexpectedSuccess: false,
      elapsedMs: err.elapsedMs,
      rpcError: err.rpcError || { message: err.message },
    };
  }

  // 4. Sample idle memory & process tree
  await sleep(opts.idleMs);
  const singleProcMem = getProcessTreeMemory(client.child.pid);
  const singleCgroup = readCgroupMem(client.child.pid);

  // 5. Spawn 2nd concurrent idle kiro-cli acp --agent-engine=v3 to measure 2-way concurrency
  const client2 = new AcpClient(opts.kiroBin, ['acp', '--agent-engine=v3'], { env, cwd: workdir });
  const initResp2 = await client2.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'yanlan-p0-harness-2', version: '0.1.0' },
    clientCapabilities: {},
  });
  await sleep(Math.min(opts.idleMs, 2000));
  const proc1MemDuring2Way = getProcessTreeMemory(client.child.pid);
  const proc2MemDuring2Way = getProcessTreeMemory(client2.child.pid);

  const pid1 = client.child.pid;
  const pid2 = client2.child.pid;
  const exit2 = await client2.closeGracefully();
  const exit1 = await client.closeGracefully();
  await sleep(300);

  const residual1 = readProcMemory(pid1);
  const residual2 = readProcMemory(pid2);

  // 6. Real V3 KAS engine probe via --auth-method=client (still 0 credentials; answers getAccessToken with -32000)
  const v3Client1 = new AcpClient(opts.kiroBin, ['acp', '--agent-engine=v3', '--auth-method=client'], { env, cwd: workdir });
  const v3Init1 = await v3Client1.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'yanlan-p0-harness', version: '0.1.0' },
    clientCapabilities: {},
  });
  await sleep(Math.min(opts.idleMs, 2500));
  const v3Tree1 = getProcessTreeMemory(v3Client1.child.pid);
  const v3Cgroup1 = readCgroupMem(v3Client1.child.pid);

  const v3Client2 = new AcpClient(opts.kiroBin, ['acp', '--agent-engine=v3', '--auth-method=client'], { env, cwd: workdir });
  const v3Init2 = await v3Client2.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'yanlan-p0-harness-2', version: '0.1.0' },
    clientCapabilities: {},
  });
  await sleep(Math.min(opts.idleMs, 2000));
  const v3Tree1During2 = getProcessTreeMemory(v3Client1.child.pid);
  const v3Tree2During2 = getProcessTreeMemory(v3Client2.child.pid);
  const v3Cgroup2 = readCgroupMem(v3Client2.child.pid);

  const v3Pid1 = v3Client1.child.pid;
  const v3Pid2 = v3Client2.child.pid;
  const v3Exit2 = await v3Client2.closeGracefully();
  const v3Exit1 = await v3Client1.closeGracefully();
  await sleep(400);
  const v3Residual1 = readProcMemory(v3Pid1);
  const v3Residual2 = readProcMemory(v3Pid2);

  const diskAfterBytes = stateDirs.reduce((acc, d) => acc + dirBytes(d), 0);

  return {
    mode: 'real-offline',
    evidenceTag: '实测',
    binaryPath: opts.kiroBin,
    v3FlagCheck,
    singleWorker: {
      pid: pid1,
      initializeElapsedMs: initResp.elapsedMs,
      initializeResult: initResp.result,
      unauthSessionNew,
      idleSampleMs: opts.idleMs,
      processTree: singleProcMem,
      cgroup: singleCgroup,
      stderrLines: client.stderrLines,
    },
    twoWayConcurrency: {
      worker2InitializeElapsedMs: initResp2.elapsedMs,
      worker1Tree: proc1MemDuring2Way,
      worker2Tree: proc2MemDuring2Way,
      combinedRssKb: (proc1MemDuring2Way?.totalRssKb || 0) + (proc2MemDuring2Way?.totalRssKb || 0),
      combinedPssKb:
        proc1MemDuring2Way?.totalPssKb !== null && proc2MemDuring2Way?.totalPssKb !== null
          ? proc1MemDuring2Way.totalPssKb + proc2MemDuring2Way.totalPssKb
          : null,
    },
    v3EngineOfflineProbe: {
      note: 'Launched with --auth-method=client (0 credentials provided; getAccessToken denied) to measure real V3 KAS process tree & initialize capabilities',
      initializeElapsedMs: v3Init1.elapsedMs,
      initializeResult: v3Init1.result,
      singleProcessTree: v3Tree1,
      singleCgroup: v3Cgroup1,
      twoWayConcurrency: {
        worker2InitializeElapsedMs: v3Init2.elapsedMs,
        worker1Tree: v3Tree1During2,
        worker2Tree: v3Tree2During2,
        combinedRssKb: (v3Tree1During2?.totalRssKb || 0) + (v3Tree2During2?.totalRssKb || 0),
        combinedPssKb:
          v3Tree1During2?.totalPssKb !== null && v3Tree2During2?.totalPssKb !== null
            ? v3Tree1During2.totalPssKb + v3Tree2During2.totalPssKb
            : null,
        cgroup: v3Cgroup2,
      },
      exit1: v3Exit1,
      exit2: v3Exit2,
      residualAfterExit: { pid1Alive: v3Residual1 !== null, pid2Alive: v3Residual2 !== null },
    },
    shutdownAndCleanup: {
      exit1,
      exit2,
      residualAfterExit: { pid1Alive: residual1 !== null, pid2Alive: residual2 !== null },
      diskBeforeBytes,
      diskAfterBytes,
      diskDeltaBytes: diskAfterBytes - diskBeforeBytes,
    },
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function runMockV3() {
  const results = [];
  const client = new AcpClient(process.execPath, [MOCK_SERVER]);
  const allowedTools = new Set(['synthetic_echo']);
  client.permissionHandler = async (params) => {
    const title = params?.toolCall?.title;
    if (allowedTools.has(title)) {
      return { outcome: 'selected', optionId: 'allow_once' };
    }
    return { outcome: 'cancelled' };
  };

  // 1. Initialize
  const init = await client.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'yanlan-mock-test', version: '0.1.0' },
    clientCapabilities: {},
  });
  assert(init.result.protocolVersion === 1, 'protocolVersion must be 1');
  assert(init.result._meta?.kiro?.agentEngine === 'v3', 'agentEngine must be v3');
  results.push({ test: 'initialize_v3', passed: true, agentInfo: init.result.agentInfo });

  // 2. Session A + Sonnet 4.5 + 2-turn continuation
  const sA = await client.request('session/new', { cwd: '/tmp', mcpServers: [] });
  const sidA = sA.result.sessionId;
  const modelOpt = sA.result.configOptions.find((o) => o.id === 'model');
  assert(modelOpt.currentValue === 'claude-sonnet-4.5', 'default model is claude-sonnet-4.5');

  let noteStart = client.notifications.length;
  const tA1 = await client.request('session/prompt', {
    sessionId: sidA,
    prompt: [{ type: 'text', text: 'Turn 1 synthetic hello' }],
  });
  assert(tA1.result.stopReason === 'end_turn', 'turn A1 end_turn');
  const sumA1 = summarizeNotifications(client.notifications.slice(noteStart), sidA);
  assert(!sumA1.visibleText.includes('Internal mock reasoning'), 'thought chunk suppressed');
  assert(sumA1.credits === '0.12', 'turn A1 credits 0.12');
  assert(sumA1.contextUsagePercent === 7, 'turn A1 contextUsagePercent 7');

  noteStart = client.notifications.length;
  const tA2 = await client.request('session/prompt', {
    sessionId: sidA,
    prompt: [{ type: 'text', text: 'Turn 2 follow-up' }],
  });
  assert(tA2.result.stopReason === 'end_turn', 'turn A2 end_turn');
  const sumA2 = summarizeNotifications(client.notifications.slice(noteStart), sidA);
  assert(sumA2.visibleText.includes('turn=2 historyLen=2'), 'session A preserved turn history');
  results.push({ test: 'sonnet_4_5_multi_turn', passed: true, sampleTurnCompletion: sumA2.turnCompletion });

  // 3. Invalid model error (no silent fallback)
  let badModelErr = null;
  try {
    await client.request('session/set_config_option', {
      sessionId: sidA,
      configId: 'model',
      value: 'nonexistent-model',
    });
  } catch (e) {
    badModelErr = e.rpcError;
  }
  assert(badModelErr && badModelErr.code === -32602, 'invalid model rejected explicitly');
  results.push({ test: 'reject_invalid_model_no_fallback', passed: true, error: badModelErr });

  // 4. Separate Session B isolation + Opus 4.5 switch
  const sB = await client.request('session/new', { cwd: '/tmp', mcpServers: [] });
  const sidB = sB.result.sessionId;
  assert(sidB !== sidA, 'separate sessionId');
  await client.request('session/set_config_option', {
    sessionId: sidB,
    configId: 'model',
    value: 'claude-opus-4.5',
  });
  noteStart = client.notifications.length;
  await client.request('session/prompt', {
    sessionId: sidB,
    prompt: [{ type: 'text', text: 'Session B isolated turn' }],
  });
  const sumB1 = summarizeNotifications(client.notifications.slice(noteStart), sidB);
  assert(sumB1.visibleText.includes('Mock[claude-opus-4.5]') && sumB1.visibleText.includes('historyLen=0'), 'session B isolated');
  assert(sumB1.credits === '0.42', 'Opus 4.5 credits 0.42');
  results.push({ test: 'session_isolation_and_opus_4_5', passed: true });

  // 5. session/load replay filtering (replay=true ignored from new message creation)
  noteStart = client.notifications.length;
  await client.request('session/load', { sessionId: sidA, cwd: '/tmp', mcpServers: [] });
  const sumReplayFiltered = summarizeNotifications(client.notifications.slice(noteStart), sidA, { includeReplay: false });
  const sumReplayRaw = summarizeNotifications(client.notifications.slice(noteStart), sidA, { includeReplay: true });
  assert(sumReplayFiltered.visibleText === '', 'replay chunks excluded from live output');
  assert(sumReplayFiltered.credits === null, 'replay does not double-count credits');
  assert(sumReplayRaw.visibleText.length > 0, 'raw replay actually arrived');
  results.push({ test: 'session_load_replay_dedup', passed: true });

  // 6. Unauthorized built-in tool denied; authorized synthetic tool allowed once
  noteStart = client.notifications.length;
  await client.request('session/prompt', {
    sessionId: sidB,
    prompt: [{ type: 'text', text: '[SIMULATE_UNAUTHORIZED_TOOL]' }],
  });
  const sumUnauthTool = summarizeNotifications(client.notifications.slice(noteStart), sidB);
  assert(sumUnauthTool.toolEvents.some((e) => e.status === 'failed'), 'unauthorized tool denied');

  noteStart = client.notifications.length;
  await client.request('session/prompt', {
    sessionId: sidB,
    prompt: [{ type: 'text', text: '[SIMULATE_SAFE_TOOL]' }],
  });
  const sumSafeTool = summarizeNotifications(client.notifications.slice(noteStart), sidB);
  assert(sumSafeTool.toolEvents.some((e) => e.status === 'completed'), 'authorized synthetic tool completed');
  assert(sumSafeTool.credits === '0.14', 'tool turn credits single summary');
  results.push({ test: 'tool_permission_and_credits_dedup', passed: true });

  // 7. Cancel active turn
  noteStart = client.notifications.length;
  const slowP = client.request('session/prompt', {
    sessionId: sidA,
    prompt: [{ type: 'text', text: '[SIMULATE_SLOW_CANCEL]' }],
  });
  await sleep(50);
  client.notify('session/cancel', { sessionId: sidA });
  const slowRes = await slowP;
  assert(slowRes.result.stopReason === 'cancelled', 'cancel stopReason');
  results.push({ test: 'active_turn_cancel', passed: true });

  // 8. Refusal, max_tokens, and null credits
  const refRes = await client.request('session/prompt', {
    sessionId: sidA,
    prompt: [{ type: 'text', text: '[SIMULATE_REFUSAL]' }],
  });
  assert(refRes.result.stopReason === 'refusal', 'refusal stopReason');

  const maxRes = await client.request('session/prompt', {
    sessionId: sidA,
    prompt: [{ type: 'text', text: '[SIMULATE_MAX_TOKENS]' }],
  });
  assert(maxRes.result.stopReason === 'max_tokens', 'max_tokens stopReason');

  noteStart = client.notifications.length;
  await client.request('session/prompt', {
    sessionId: sidA,
    prompt: [{ type: 'text', text: '[SIMULATE_NULL_CREDITS]' }],
  });
  const sumNull = summarizeNotifications(client.notifications.slice(noteStart), sidA);
  assert(sumNull.credits === null, 'missing credits remains null (never fabricated)');
  results.push({ test: 'terminal_states_and_null_credits', passed: true });

  // 9. Mid-turn crash -> post-dispatch unknown reconciliation (no auto-resend)
  let crashCaught = null;
  try {
    await client.request('session/prompt', {
      sessionId: sidA,
      prompt: [{ type: 'text', text: '[SIMULATE_CRASH]' }],
    });
  } catch (e) {
    crashCaught = e.message;
  }
  assert(crashCaught && crashCaught.includes('exited'), 'crash detected on pending prompt');
  results.push({ test: 'crash_eof_reconciliation_no_autoresend', passed: true, detail: crashCaught });

  return {
    mode: 'mock-v3',
    evidenceTag: '模拟',
    totalTests: results.length,
    passedTests: results.filter((r) => r.passed).length,
    results,
  };
}

async function runRealLive(opts) {
  if (!opts.confirmAuthorizedAccount) {
    throw new Error('Refusing --mode real-live without explicit --confirm-authorized-account flag and prior account-holder device login.');
  }
  const env = getIsolatedEnv(opts.kiroBase);
  const workdir = path.join(opts.kiroBase, 'workspace');
  const whoami = execFileSync(opts.kiroBin, ['whoami'], { env, encoding: 'utf8' }).trim();
  if (/not logged in/i.test(whoami)) {
    throw new Error(`Isolated profile is not logged in (${whoami}). Account holder must run device-flow login first.`);
  }

  const client = new AcpClient(opts.kiroBin, ['acp', '--agent-engine=v3'], { env, cwd: workdir });
  client.permissionHandler = async () => ({ outcome: 'cancelled' }); // fail-closed for live P0 test

  const init = await client.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'yanlan-p0-live', version: '0.1.0' },
    clientCapabilities: {},
  });
  const sess = await client.request('session/new', { cwd: workdir, mcpServers: [] });
  const sid = sess.result.sessionId;
  const modelOpt = (sess.result.configOptions || []).find((o) => o.id === 'model');

  // Verify Claude Sonnet 4.5 (priority 1) if listed
  const options = modelOpt?.options || [];
  const sonnet45 = options.find((o) => /sonnet.*4[._-]?5/i.test(o.value) || /sonnet.*4\.5/i.test(o.name || ''));
  if (!sonnet45) {
    await client.closeGracefully();
    return { mode: 'real-live', evidenceTag: '实测', error: 'Claude Sonnet 4.5 not present in configOptions', modelOptions: options };
  }

  await client.request('session/set_config_option', {
    sessionId: sid,
    configId: modelOpt.id,
    value: sonnet45.value,
  });

  const noteStart = client.notifications.length;
  const promptRes = await client.request('session/prompt', {
    sessionId: sid,
    prompt: [{ type: 'text', text: 'Reply with exactly: P0_OK' }],
  }, 60000);
  const summary = summarizeNotifications(client.notifications.slice(noteStart), sid);
  const mem = getProcessTreeMemory(client.child.pid);
  const exit = await client.closeGracefully();

  return {
    mode: 'real-live',
    evidenceTag: '实测',
    initialize: init.result,
    modelOptions: options,
    selectedSonnet45: sonnet45.value,
    stopReason: promptRes.result.stopReason,
    promptElapsedMs: promptRes.elapsedMs,
    summary,
    processTree: mem,
    exit,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let out;
  if (opts.mode === 'real-offline') out = await runRealOffline(opts);
  else if (opts.mode === 'mock-v3') out = await runMockV3();
  else if (opts.mode === 'real-live') out = await runRealLive(opts);
  else throw new Error(`Unknown --mode: ${opts.mode}`);

  const serialized = JSON.stringify(out, null, 2);
  if (opts.jsonOut) {
    fs.writeFileSync(opts.jsonOut, serialized + '\n');
  }
  console.log(serialized);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
