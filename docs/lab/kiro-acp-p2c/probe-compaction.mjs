#!/usr/bin/env node
/**
 * C1 Real ACP V3 Context Usage & Compaction Probe against official kiro-cli 3.8.0.
 * - Strict budget cap (MAX_PROBE_CREDITS = 4.5)
 * - Captures raw session/new, session/load (including nonexistent session), session/update
 * - Drives Sonnet 4.5 across 80% summarizationThreshold to observe real compaction events & retention
 * - Reloads session in a fresh child process and re-verifies retention
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KIRO_BASE = path.join(os.homedir(), 'tools', 'kiro-cli-p0');
const KIRO_BIN = path.join(KIRO_BASE, 'install', 'kirocli', 'bin', 'kiro-cli');
const SYNTHETIC_MCP = path.join(__dirname, 'synthetic-compaction-mcp.mjs');
const MAX_PROBE_CREDITS = 4.5;

const ROUTINE_INFO_KINDS = new Set([
  'context_usage',
  'turn_completion',
  'session_usage',
  'turn_start',
  'turn_end',
  'user_message_id_assigned',
  'steering_inclusion',
  'focus_update',
  'pending_interaction',
  'interaction_resolved',
  'model_info',
]);

function getLiveEnv() {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    NO_COLOR: '1',
    LANG: 'C.UTF-8',
    HOME: path.join(KIRO_BASE, 'home'),
    XDG_DATA_HOME: path.join(KIRO_BASE, 'data'),
  };
}

function readProcMemory(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const vmRss = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    let pssKb = null;
    try {
      const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      const pss = rollup.match(/^Pss:\s+(\d+)\s+kB/m);
      if (pss) pssKb = Number(pss[1]);
    } catch {}
    return { pid, rssKb: vmRss ? Number(vmRss[1]) : null, pssKb };
  } catch {
    return null;
  }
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
        } catch {}
      }
    } catch {}
  }
  return [...seen];
}

function sampleProcessTree(rootPid) {
  if (!rootPid || !fs.existsSync(`/proc/${rootPid}`)) return null;
  const pids = collectDescendants(rootPid);
  let rssKb = 0;
  let pssKb = 0;
  for (const pid of pids) {
    const m = readProcMemory(pid);
    if (m) {
      if (m.rssKb !== null) rssKb += m.rssKb;
      if (m.pssKb !== null) pssKb += m.pssKb;
    }
  }
  return {
    procCount: pids.length,
    rssMb: Number((rssKb / 1024).toFixed(1)),
    pssMb: Number((pssKb / 1024).toFixed(1)),
  };
}

class ProbeClient {
  constructor(env) {
    this.env = env;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.updates = [];
    this.replayUpdates = [];
    this.stderr = [];
    this.activeText = '';
    this.turnUpdates = [];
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
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(Number(msg.id));
      if (msg.error !== undefined) {
        p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpcError: msg.error }));
      } else {
        p.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        const kiro = msg.params?._meta?.kiro;
        const allow =
          kiro?.consent?.capability === 'mcp' &&
          kiro?.mcpTool?.identity?.serverName === 'yanlan-mcp-bridge' &&
          kiro?.mcpTool?.identity?.toolName === 'yanlan_probe_nonce';
        const allowOnce = Array.isArray(msg.params?.options)
          ? msg.params.options.find((o) => o.kind === 'allow_once')
          : null;
        const decision =
          allow && allowOnce
            ? { outcome: { outcome: 'selected', optionId: allowOnce.optionId } }
            : { outcome: { outcome: 'cancelled' } };
        this.turnUpdates.push({ kind: 'permission_request', decision: decision.outcome.outcome });
        this.write({ jsonrpc: '2.0', id: msg.id, result: decision });
        return;
      }
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method disabled by P2C probe' } });
      return;
    }
    if (msg.method === 'session/update') {
      const update = msg.params?.update ?? {};
      const kiro = update._meta?.kiro;
      if (kiro?.replay === true) {
        this.replayUpdates.push({
          sessionUpdate: update.sessionUpdate,
          kiroKind: kiro.kind ?? null,
        });
        return;
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (update.content?.type === 'text' && typeof update.content.text === 'string') {
          this.activeText += update.content.text;
        }
        return;
      }
      const entry = { ts: new Date().toISOString(), sessionUpdate: update.sessionUpdate, raw: update };
      this.updates.push(entry);
      this.turnUpdates.push(entry);
    }
  }

  request(method, params, timeoutMs = 180_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  async stop() {
    if (!this.child) return;
    if (this.child.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { this.child.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        timer.unref();
        this.child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try { this.child.kill('SIGTERM'); } catch { resolve(); }
      });
    }
    this.rl?.close();
    this.child = null;
  }
}

function generateDistinctProse(seed, targetChars) {
  const words = [
    'amber', 'birch', 'cedar', 'delta', 'ember', 'frost', 'grove', 'haven',
    'ivory', 'jasper', 'kelp', 'lantern', 'meadow', 'nebula', 'ochre', 'pebble',
    'quartz', 'ripple', 'saffron', 'thistle', 'umbra', 'velvet', 'willow', 'xenon',
    'yarrow', 'zephyr', 'acorn', 'breeze', 'canyon', 'drizzle', 'echo', 'fern',
  ];
  const chunks = [];
  let len = 0;
  let idx = 0;
  while (len < targetChars) {
    const w1 = words[(seed * 7 + idx) % words.length];
    const w2 = words[(seed * 13 + idx * 3 + 5) % words.length];
    const w3 = words[(seed * 17 + idx * 5 + 11) % words.length];
    const w4 = words[(seed * 23 + idx * 7 + 19) % words.length];
    const line = `Note ${seed}.${idx}: The ${w1} journal records ${w2} notes near ${w3} valley with ${w4} observations (#${(seed * 997 + idx * 31) % 10000}).\n`;
    chunks.push(line);
    len += line.length;
    idx += 1;
  }
  return chunks.join('');
}

function extractTurnTelemetry(turnUpdates) {
  const contextUsages = [];
  let turnCompletion = null;
  let sessionUsage = null;
  const specialUpdates = [];
  for (const u of turnUpdates) {
    if (u.kind === 'permission_request') continue;
    const raw = u.raw ?? {};
    const kiro = raw._meta?.kiro;
    if (raw.sessionUpdate === 'session_info_update' && kiro) {
      if (kiro.kind === 'context_usage') {
        contextUsages.push(kiro);
      } else if (kiro.kind === 'turn_completion') {
        turnCompletion = kiro;
      } else if (kiro.kind === 'session_usage') {
        sessionUsage = kiro;
      } else if (!ROUTINE_INFO_KINDS.has(kiro.kind)) {
        specialUpdates.push(raw);
      }
    } else if (!['config_option_update', 'tool_call', 'tool_call_update', 'available_commands_update'].includes(raw.sessionUpdate)) {
      specialUpdates.push(raw);
    }
  }
  const credits = Array.isArray(turnCompletion?.promptTurnSummaries)
    ? turnCompletion.promptTurnSummaries.reduce((sum, s) => sum + (typeof s.usage === 'number' ? s.usage : 0), 0)
    : 0;
  return {
    contextUsage: contextUsages.at(-1) ?? null,
    contextUsages,
    turnCompletion,
    sessionUsage,
    credits,
    specialUpdates,
  };
}

async function runTurn(client, sessionId, promptText) {
  client.activeText = '';
  client.turnUpdates = [];
  let peakMem = sampleProcessTree(client.child.pid);
  const sampler = setInterval(() => {
    const m = sampleProcessTree(client.child.pid);
    if (m && (!peakMem || m.pssMb > peakMem.pssMb)) peakMem = m;
  }, 500);
  sampler.unref();
  const started = Date.now();
  let res;
  try {
    res = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    }, 240_000);
    await new Promise((r) => setTimeout(r, 350));
  } finally {
    clearInterval(sampler);
  }
  const endMem = sampleProcessTree(client.child.pid);
  if (endMem && (!peakMem || mGreater(endMem, peakMem))) peakMem = endMem;
  const telemetry = extractTurnTelemetry(client.turnUpdates);
  return {
    elapsedMs: Date.now() - started,
    stopReason: res?.stopReason ?? null,
    responseText: client.activeText,
    peakMem,
    endMem,
    ...telemetry,
  };
}

function mGreater(a, b) {
  return (a?.pssMb ?? 0) > (b?.pssMb ?? 0);
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-p2c-probe2-'));
  const steeringDir = path.join(workDir, '.kiro', 'steering');
  fs.mkdirSync(steeringDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(steeringDir, 'yanlan-persona.md'),
    `---
inclusion: always
---

You are 小岚测试体 (Xiaolan Probe), chatting inside Yanlan.
Never refer to yourself as Kiro, AWS, or a coding IDE agent.

[固定资料卡 1 · AI_PROFILE]
角色名：小岚测试体；口头禅：STARLIGHT-CARD-101

[固定资料卡 2 · USER_PROFILE]
用户称呼：测试猫猫；偏好：CLEAR-SKY-CARD-202

[固定资料卡 3 · ANNIVERSARIES]
纪念日：每年12月2日 · ANNI-CARD-303

[固定资料卡 4 · INTIMACY]
亲密约定：保持温和耐心 · INTIMACY-CARD-404

[ALWAYS 记忆]
永远记住验证码：ALWAYS_NONCE-7731
`,
    { encoding: 'utf8', mode: 0o600 },
  );

  const report = {
    startedAt: new Date().toISOString(),
    maxCreditsBudget: MAX_PROBE_CREDITS,
    totalCredits: 0,
    nonexistentLoadProbe: null,
    extensionMethodsProbe: {},
    turns: [],
    afterCompactionVerify: null,
    reloadResult: null,
    afterReloadVerify: null,
    errors: [],
  };

  const client1 = new ProbeClient(getLiveEnv());
  client1.start();

  try {
    await client1.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'yanlan-p2c-probe2', version: '0.1.0' },
    });

    // 1) Inspect nonexistent session/load behavior carefully
    const badSessionRes = {};
    try {
      client1.turnUpdates = [];
      const res = await client1.request('session/load', {
        sessionId: 'sess_00000000-0000-0000-0000-000000000000',
        cwd: workDir,
        mcpServers: [],
      }, 30_000);
      await new Promise((r) => setTimeout(r, 300));
      badSessionRes.ok = true;
      badSessionRes.resultKeys = Object.keys(res);
      badSessionRes.resultMeta = res._meta ?? null;
      badSessionRes.resultSessionId = res.sessionId ?? null;
      badSessionRes.replayCount = client1.replayUpdates.length;
      badSessionRes.updates = client1.turnUpdates.map((u) => ({
        sessionUpdate: u.sessionUpdate,
        kiroKind: u.raw?._meta?.kiro?.kind ?? null,
        contextUsage: u.raw?._meta?.kiro?.contextUsage ?? null,
      }));
    } catch (err) {
      badSessionRes.ok = false;
      badSessionRes.message = err.message;
      badSessionRes.rpcError = err.rpcError ?? null;
    }
    report.nonexistentLoadProbe = badSessionRes;
    console.log('Nonexistent load probe:', JSON.stringify(badSessionRes));

    // 2) Create main Sonnet 4.5 session
    const newRes = await client1.request('session/new', {
      cwd: workDir,
      mcpServers: [
        { name: 'yanlan-mcp-bridge', command: process.execPath, args: [SYNTHETIC_MCP], env: [] },
      ],
    }, 30_000);
    await new Promise((r) => setTimeout(r, 1200));
    const sessionId = newRes.sessionId;
    await client1.request('session/set_config_option', { sessionId, configId: 'autopilot', value: 'off' });
    await client1.request('session/set_config_option', { sessionId, configId: 'contentCollection', value: 'disabled' });
    await client1.request('session/set_config_option', { sessionId, configId: 'model', value: 'claude-sonnet-4.5' });

    // 2b) Probe read-only extension methods: _kiro/session/context and _kiro/configuration/getState
    for (const ext of ['_kiro/session/context', '_kiro/configuration/getState']) {
      try {
        const res = await client1.request(ext, { sessionId }, 15_000);
        report.extensionMethodsProbe[ext] = { ok: true, res };
      } catch (err) {
        report.extensionMethodsProbe[ext] = { ok: false, message: err.message, rpcError: err.rpcError ?? null };
      }
    }
    console.log('Extension probes:', JSON.stringify(report.extensionMethodsProbe));

    // 3) Turn 1: Seed tool nonce, EARLY_FACT, RECALL
    const t1 = await runTurn(
      client1,
      sessionId,
      `[RECALL 记忆] 检索到重要历史：RECALL_NONCE-5508（琥珀星砂）。\n请调用工具 yanlan_probe_nonce(tag="c1") 获取工具验证码，并记住早期事实验证码 EARLY_FACT_NONCE-3194。只简短回复你的名字和拿到的工具验证码。`,
    );
    report.totalCredits += t1.credits;
    report.turns.push({ turn: 1, kind: 'seed_and_tool', ...t1 });
    console.log(`Turn 1: pct=${t1.contextUsage?.usagePercentage}, credits=${t1.credits.toFixed(4)}, pss=${t1.peakMem?.pssMb}`);

    // 4) Drive usagePercentage across 80% threshold
    // Note: 120k chars (~30k tokens) jumped ~15.2% and cost 0.214 credits.
    // From ~4.8% to ~85% needs ~520k chars (~130k tokens), so ~3-4 turns of 160k chars + 1 small crossing turn.
    let turnNum = 2;
    let currentPct = t1.contextUsage?.usagePercentage ?? 0;
    const threshold = t1.contextUsage?.summarizationThreshold ?? 80;
    let prevPct = currentPct;
    let compactionObserved = false;
    let postThresholdTurns = 0;

    while (turnNum <= 14 && report.totalCredits < MAX_PROBE_CREDITS - 0.6) {
      const remaining = threshold - currentPct;
      const targetChars =
        remaining > 30 ? 180_000
        : remaining > 15 ? 120_000
        : remaining > 5 ? 60_000
        : 25_000;
      const filler = generateDistinctProse(turnNum + 20, targetChars);
      const t = await runTurn(
        client1,
        sessionId,
        `背景测试片段 #${turnNum}（请仅回复 OK）：\n${filler}`,
      );
      report.totalCredits += t.credits;
      const usages = t.contextUsages.map((u) => u.usagePercentage);
      const newPct = t.contextUsage?.usagePercentage ?? null;
      const pctDropped =
        (newPct !== null && prevPct !== null && newPct < prevPct - 5) ||
        (usages.length >= 2 && Math.max(...usages) - usages[usages.length - 1] > 5);
      const hasSpecial = t.specialUpdates.length > 0;
      report.turns.push({
        turn: turnNum,
        kind: `filler_${Math.round(targetChars / 1000)}k`,
        charCount: filler.length,
        usagesSeq: usages,
        pctDropped,
        ...t,
      });
      console.log(
        `Turn ${turnNum}: usages=${JSON.stringify(usages)}, prev=${prevPct}, credits=${t.credits.toFixed(4)}, total=${report.totalCredits.toFixed(4)}, pss=${t.peakMem?.pssMb}, special=${t.specialUpdates.length}`,
      );
      if (t.specialUpdates.length > 0) {
        console.log('  Special updates:', JSON.stringify(t.specialUpdates));
      }
      if (pctDropped || hasSpecial) {
        compactionObserved = true;
        break;
      }
      if (newPct !== null) {
        prevPct = newPct;
        currentPct = newPct;
        if (currentPct >= threshold) {
          postThresholdTurns += 1;
          if (postThresholdTurns >= 2) break;
        }
      }
      turnNum += 1;
    }

    // 5) Verify retention after threshold/compaction
    if (report.totalCredits < MAX_PROBE_CREDITS - 0.2) {
      const verifyPrompt =
        '请不要调用任何工具。请逐行核对并原样写出你现在记忆中的以下6项内容（若某项已记不清请明确写“未知”）：\n1. 你的角色名与口头禅\n2. 固定资料4条里的关键字（CLEAR-SKY / ANNI / INTIMACY）\n3. ALWAYS验证码\n4. 早期事实验证码\n5. RECALL验证码\n6. 工具返回验证码';
      const tv = await runTurn(client1, sessionId, verifyPrompt);
      report.totalCredits += tv.credits;
      report.afterCompactionVerify = tv;
      console.log(`Post-threshold verify: usages=${JSON.stringify(tv.contextUsages.map((u) => u.usagePercentage))}, credits=${tv.credits.toFixed(4)}`);
      console.log('Verify reply:\n' + tv.responseText);
    }

    await client1.stop();

    // 6) Reload in Child 2 and verify retention
    if (report.totalCredits < MAX_PROBE_CREDITS - 0.2) {
      const client2 = new ProbeClient(getLiveEnv());
      client2.start();
      try {
        await client2.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'yanlan-p2c-probe2-reload', version: '0.1.0' },
        });
        const loadRes = await client2.request('session/load', {
          sessionId,
          cwd: workDir,
          mcpServers: [],
        }, 60_000);
        await new Promise((r) => setTimeout(r, 800));
        await client2.request('session/set_config_option', { sessionId, configId: 'autopilot', value: 'off' });
        await client2.request('session/set_config_option', { sessionId, configId: 'contentCollection', value: 'disabled' });
        await client2.request('session/set_config_option', { sessionId, configId: 'model', value: 'claude-sonnet-4.5' });

        report.reloadResult = {
          keys: Object.keys(loadRes),
          replayCount: client2.replayUpdates.length,
          postLoadContextUsage: client2.updates.filter((u) => u.raw?._meta?.kiro?.kind === 'context_usage').map((u) => u.raw._meta.kiro),
        };

        const tr = await runTurn(
          client2,
          sessionId,
          '进程已重启恢复会话。请不调用工具，再次逐行列出刚才那6项验证码与角色名（若已遗忘写“未知”）。',
        );
        report.totalCredits += tr.credits;
        report.afterReloadVerify = tr;
        console.log(`Post-reload verify: usages=${JSON.stringify(tr.contextUsages.map((u) => u.usagePercentage))}, replayCount=${client2.replayUpdates.length}, credits=${tr.credits.toFixed(4)}`);
        console.log('Reload verify reply:\n' + tr.responseText);
      } finally {
        await client2.stop();
      }
    }

    report.compactionObserved = compactionObserved;
  } catch (err) {
    report.errors.push({ message: err.message, rpcError: err.rpcError ?? null });
    console.error('Probe error:', err);
  } finally {
    await client1.stop();
    fs.writeFileSync('/tmp/kiro-p2c-compaction-probe.json', JSON.stringify(report, null, 2));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
