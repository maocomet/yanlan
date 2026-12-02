import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import {
  classifyKiroJsonRpcError,
  KiroAcpError,
  normalizeConfigOptions,
  parseKiroSessionUpdate,
  parseModelOptionsFromConfigOptions,
  verifySafetyConfigOptions,
  type KiroConfigOption,
  type KiroModelOption,
} from './protocol.js';

export interface KiroLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

const SILENT_LOGGER: KiroLogger = {
  info() {},
  warn() {},
  error() {},
};

export interface KiroProcessManagerOptions {
  enabled: boolean;
  binaryPath?: string;
  /** Optional argv override (default ['acp']); primarily for deterministic mock-ACP tests. */
  binaryArgs?: string[];
  homeDir?: string;
  dataDir?: string;
  workspaceRoot: string;
  idleTimeoutMs?: number;
  memoryMaxMb?: number;
  turnTimeoutMs?: number;
  modelCatalogTtlMs?: number;
  allowedModels?: string[];
  log?: Partial<KiroLogger>;
}

export interface KiroTurnInput {
  generationId: string;
  mode: 'new' | 'load' | 'reuse';
  requestedSessionId?: string | null;
  cwd: string;
  model: string;
  promptText: string;
  signal?: AbortSignal;
  onSessionResolved?: (info: { sessionId: string; effectiveMode: 'new' | 'load' | 'reuse'; pid: number | null }) => void | Promise<void>;
  onTextDelta?: (text: string) => void | Promise<void>;
}

export interface KiroTurnResult {
  sessionId: string;
  effectiveMode: 'new' | 'load' | 'reuse';
  stopReason: string;
  credits: string | null;
  elapsedMs: number | null;
  turnStatus: string | null;
  contextUsagePercent: number | null;
  sessionCumulativeCredits: string | null;
  executionId: string | null;
  turnId: string | null;
  permissionDenials: number;
  memoryRssMb: number | null;
  memoryPssMb: number | null;
}

export interface KiroStatusSnapshot {
  enabled: boolean;
  available: boolean;
  auth_status: 'disabled' | 'ready' | 'unauthenticated' | 'unknown';
  process_state: 'stopped' | 'running';
  active_session_id: string | null;
  memory_rss_mb: number | null;
  memory_pss_mb: number | null;
  memory_max_mb: number;
  last_error?: string | null;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnState {
  generationId: string;
  sessionId: string | null;
  model: string;
  credits: string | null;
  elapsedMs: number | null;
  turnStatus: string | null;
  contextUsagePercent: number | null;
  sessionCumulativeCredits: string | null;
  executionId: string | null;
  turnId: string | null;
  hasTurnCompletion: boolean;
  permissionDenials: number;
  cancelRequested: boolean;
  latestConfigOptions: KiroConfigOption[];
  chunkChain: Promise<void>;
  onTextDelta?: (text: string) => void | Promise<void>;
  onConfigOptionsUpdated?: (options: KiroConfigOption[]) => void;
}

function readProcStatusValueKb(pid: number, file: 'status' | 'smaps_rollup', key: string): number | null {
  try {
    const raw = readFileSync(`/proc/${pid}/${file}`, 'utf8');
    const re = new RegExp(`^${key}:\\s*(\\d+)\\s*kB`, 'm');
    const match = raw.match(re);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function collectDescendantPids(rootPid: number): number[] {
  const seen = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      const taskDir = `/proc/${pid}/task`;
      for (const tid of readdirSync(taskDir)) {
        try {
          const children = readFileSync(join(taskDir, tid, 'children'), 'utf8')
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          for (const child of children) {
            const cpid = Number(child);
            if (Number.isInteger(cpid) && cpid > 0 && !seen.has(cpid)) {
              queue.push(cpid);
            }
          }
        } catch {
          // Process/task exited cleanly while scanning.
        }
      }
    } catch {
      // Ignore vanished PIDs.
    }
  }
  return [...seen];
}

/** Sample resident/proportional memory across child + bundled KAS/node descendants. */
export function sampleProcessTreeMemoryMb(rootPid: number | undefined): {
  rssMb: number | null;
  pssMb: number | null;
} {
  if (!rootPid || rootPid <= 0) return { rssMb: null, pssMb: null };
  if (!existsSync(`/proc/${rootPid}`)) return { rssMb: null, pssMb: null };
  const pids = collectDescendantPids(rootPid);
  let rssKb = 0;
  let pssKb = 0;
  let hasRss = false;
  let hasPss = false;
  for (const pid of pids) {
    const r = readProcStatusValueKb(pid, 'status', 'VmRSS');
    if (r !== null) {
      rssKb += r;
      hasRss = true;
    }
    const p = readProcStatusValueKb(pid, 'smaps_rollup', 'Pss');
    if (p !== null) {
      pssKb += p;
      hasPss = true;
    }
  }
  return {
    rssMb: hasRss ? Number((rssKb / 1024).toFixed(1)) : null,
    pssMb: hasPss ? Number((pssKb / 1024).toFixed(1)) : null,
  };
}

/**
 * Single-lane on-demand Kiro ACP V3 stdio process manager.
 * - Spawns zero child processes when disabled or unused.
 * - Enforces empty clientCapabilities + fail-closed permission denial.
 * - Forces autopilot="off" and contentCollection="disabled" on every new/load session.
 * - Reclaims child process after idle timeout or MemoryMax breach.
 */
export class KiroProcessManager {
  private readonly log: KiroLogger;
  private readonly binaryPath: string;
  private readonly binaryArgs: string[];
  private readonly idleTimeoutMs: number;
  private readonly memoryMaxMb: number;
  private readonly turnTimeoutMs: number;
  private readonly modelCatalogTtlMs: number;
  private readonly allowedModelsSet: Set<string> | null;

  private child: ChildProcessWithoutNullStreams | null = null;
  private readline: ReadlineInterface | null = null;
  private initialized = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private laneChain: Promise<void> = Promise.resolve();
  private activeSessionId: string | null = null;
  private activeTurn: ActiveTurnState | null = null;
  private cachedModels: { models: KiroModelOption[]; fetchedAtMs: number } | null = null;
  private inflightModels: Promise<KiroModelOption[]> | null = null;
  private lastError: string | null = null;
  private closed = false;

  constructor(private readonly opts: KiroProcessManagerOptions) {
    this.binaryPath = opts.binaryPath ?? 'kiro-cli';
    this.binaryArgs = opts.binaryArgs ?? ['acp'];
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 300_000;
    this.memoryMaxMb = opts.memoryMaxMb ?? 1024;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 180_000;
    this.modelCatalogTtlMs = opts.modelCatalogTtlMs ?? 6 * 60 * 60 * 1000;
    this.allowedModelsSet =
      opts.allowedModels && opts.allowedModels.length > 0 ? new Set(opts.allowedModels) : null;
    this.log = {
      info: opts.log?.info ? opts.log.info.bind(opts.log) : SILENT_LOGGER.info,
      warn: opts.log?.warn ? opts.log.warn.bind(opts.log) : SILENT_LOGGER.warn,
      error: opts.log?.error ? opts.log.error.bind(opts.log) : SILENT_LOGGER.error,
    };
  }

  isEnabled(): boolean {
    return this.opts.enabled && !this.closed;
  }

  getWorkspaceRoot(): string {
    return this.opts.workspaceRoot;
  }

  private assertEnabled(): void {
    if (!this.opts.enabled) {
      throw new KiroAcpError('disabled', 'Kiro CLI provider is disabled by configuration', 'Kiro CLI 提供商当前未启用');
    }
    if (this.closed) {
      throw new KiroAcpError('disabled', 'Kiro process manager is closed', 'Kiro CLI 服务已关闭');
    }
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      NO_COLOR: '1',
      LANG: 'C.UTF-8',
    };
    if (this.opts.homeDir) env.HOME = this.opts.homeDir;
    else if (process.env.HOME) env.HOME = process.env.HOME;
    if (this.opts.dataDir) env.XDG_DATA_HOME = this.opts.dataDir;
    else if (process.env.XDG_DATA_HOME) env.XDG_DATA_HOME = process.env.XDG_DATA_HOME;
    return env;
  }

  private hasAuthStoreHint(): boolean {
    const candidates: string[] = [];
    if (this.opts.dataDir) {
      candidates.push(join(this.opts.dataDir, 'kiro-cli', 'data.sqlite3'));
    }
    if (this.opts.homeDir) {
      candidates.push(join(this.opts.homeDir, '.local', 'share', 'kiro-cli', 'data.sqlite3'));
    }
    if (candidates.length === 0) return true;
    return candidates.some((p) => existsSync(p));
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || !this.child) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurn !== null) return;
      this.log.info({ pid: this.child?.pid ?? null, idle_timeout_ms: this.idleTimeoutMs }, 'reclaiming idle Kiro ACP process');
      void this.stopChild('idle_timeout');
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private runInLane<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new KiroAcpError('aborted', 'generation aborted before entering Kiro lane', '生成已中止'));
    }
    const task = this.laneChain.then(async () => {
      if (signal?.aborted) {
        throw new KiroAcpError('aborted', 'generation aborted before execution', '生成已中止');
      }
      return fn();
    });
    this.laneChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async ensureStarted(): Promise<void> {
    this.assertEnabled();
    this.clearIdleTimer();
    if (this.child && this.initialized && this.child.exitCode === null) {
      return;
    }

    await this.stopChild('restart');

    const child = spawn(this.binaryPath, this.binaryArgs, {
      cwd: this.opts.homeDir || process.cwd(),
      env: this.buildChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.initialized = false;
    this.activeSessionId = null;

    child.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        this.lastError = msg.slice(0, 300);
        this.log.warn({ pid: child.pid ?? null, stderr: msg.slice(0, 300) }, 'kiro-acp stderr');
      }
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.readline = rl;
    rl.on('line', (line) => {
      this.handleStdoutLine(line);
    });

    child.once('exit', (code, signal) => {
      const reason = `kiro-acp exited (code=${String(code)}, signal=${String(signal)})`;
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
        this.activeSessionId = null;
        this.readline = null;
      }
      rl.close();
      this.rejectAllPending(new KiroAcpError('provider_error', reason, 'Kiro CLI 子进程意外退出，请重试（未自动重发）'));
    });

    child.once('error', (err) => {
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
        this.activeSessionId = null;
        this.readline = null;
      }
      rl.close();
      this.rejectAllPending(new KiroAcpError('provider_error', `kiro-acp spawn failed: ${err.message}`, 'Kiro CLI 启动失败'));
    });

    await this.sendRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'yanlan-kiro-p1', version: '0.1.0' },
      },
      20_000,
    );
    this.initialized = true;
    this.lastError = null;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin.writable) {
      throw new KiroAcpError('provider_error', 'Kiro CLI stdin unavailable', 'Kiro CLI 进程不可用');
    }
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private sendRequest(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new KiroAcpError('timeout', `Kiro ACP ${method} timed out after ${timeoutMs}ms`, 'Kiro CLI 响应超时'));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.exitCode !== null) return;
    try {
      this.writeFrame({ jsonrpc: '2.0', method, params });
    } catch {
      // Child already exited; caller handles cleanup.
    }
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our request
    if (msg.id !== undefined && msg.method === undefined) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (msg.error !== undefined) {
        const info = classifyKiroJsonRpcError(msg.error);
        const mappedKind =
          info.kind === 'invalid_model'
            ? 'invalid_model'
            : info.kind === 'auth'
              ? 'auth'
              : info.kind === 'session_not_found'
                ? 'session_not_found'
                : 'provider_error';
        pending.reject(new KiroAcpError(mappedKind, info.message, info.message));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    // Server-initiated JSON-RPC request -> enforce fail-closed security policy!
    if (msg.id !== undefined && typeof msg.method === 'string') {
      const id = msg.id;
      const method = msg.method;
      if (method === 'session/request_permission') {
        if (this.activeTurn) {
          this.activeTurn.permissionDenials += 1;
        }
        this.log.warn({ generation_id: this.activeTurn?.generationId ?? null, method }, 'denied Kiro permission request (fail-closed)');
        try {
          this.writeFrame({
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          });
        } catch {
          // ignore if child closed
        }
        return;
      }
      this.log.warn({ generation_id: this.activeTurn?.generationId ?? null, method }, 'rejected disabled Kiro server RPC method');
      try {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method disabled by Yanlan P1 security policy' },
        });
      } catch {
        // ignore if child closed
      }
      return;
    }

    // Server-initiated notification
    if (msg.method === 'session/update') {
      const parsed = parseKiroSessionUpdate(msg.params);
      if (parsed.kind === 'replay_ignored' || parsed.kind === 'ignored') return;
      const turn = this.activeTurn;
      if (!turn) return;
      const paramSessionId =
        typeof msg.params === 'object' && msg.params !== null
          ? (msg.params as Record<string, unknown>).sessionId
          : undefined;
      if (turn.sessionId && typeof paramSessionId === 'string' && paramSessionId !== turn.sessionId) {
        return;
      }

      if (parsed.kind === 'config_options') {
        turn.latestConfigOptions = parsed.configOptions;
        turn.onConfigOptionsUpdated?.(parsed.configOptions);
        return;
      }
      if (parsed.kind === 'text_delta') {
        if (turn.cancelRequested) return;
        const delta = parsed.text;
        turn.chunkChain = turn.chunkChain.then(async () => {
          await turn.onTextDelta?.(delta);
        });
        return;
      }
      if (parsed.kind === 'turn_completion') {
        turn.hasTurnCompletion = true;
        turn.credits = parsed.credits;
        turn.elapsedMs = parsed.elapsedMs;
        turn.turnStatus = parsed.status;
        turn.executionId = parsed.executionId;
        turn.turnId = parsed.turnId;
        return;
      }
      if (parsed.kind === 'context_usage') {
        turn.contextUsagePercent = parsed.usagePercentage;
        return;
      }
      if (parsed.kind === 'session_usage') {
        turn.sessionCumulativeCredits = parsed.sessionCumulativeCredits;
      }
    }
  }

  private filterAllowedModels(models: KiroModelOption[]): KiroModelOption[] {
    if (!this.allowedModelsSet) return models;
    return models.filter((m) => this.allowedModelsSet!.has(m.id));
  }

  private async probeModelsInLane(): Promise<KiroModelOption[]> {
    await this.ensureStarted();
    let collectedOptions: KiroConfigOption[] = [];
    const probeTurn: ActiveTurnState = {
      generationId: 'probe-models',
      sessionId: null,
      model: '',
      credits: null,
      elapsedMs: null,
      turnStatus: null,
      contextUsagePercent: null,
      sessionCumulativeCredits: null,
      executionId: null,
      turnId: null,
      hasTurnCompletion: false,
      permissionDenials: 0,
      cancelRequested: false,
      latestConfigOptions: [],
      chunkChain: Promise.resolve(),
      onConfigOptionsUpdated: (opts) => {
        if (opts.length > 0) collectedOptions = opts;
      },
    };
    this.activeTurn = probeTurn;
    try {
      const res = (await this.sendRequest(
        'session/new',
        { cwd: this.opts.homeDir || process.cwd(), mcpServers: [] },
        30_000,
      )) as Record<string, unknown>;
      const sessionId = typeof res.sessionId === 'string' ? res.sessionId : '';
      probeTurn.sessionId = sessionId;
      this.activeSessionId = sessionId || null;

      let options = normalizeConfigOptions(res.configOptions);
      if (options.length > 0) collectedOptions = options;
      else options = collectedOptions;

      // Real kiro-cli may push model list slightly after session/new via config_option_update.
      if (parseModelOptionsFromConfigOptions(options).length === 0) {
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline && parseModelOptionsFromConfigOptions(collectedOptions).length === 0) {
          await new Promise((r) => setTimeout(r, 50));
        }
        options = collectedOptions;
      }

      // Apply safe config options immediately even on probe session.
      if (sessionId) {
        await this.enforceSafetyOptions(sessionId, options);
      }

      const models = this.filterAllowedModels(parseModelOptionsFromConfigOptions(collectedOptions.length > 0 ? collectedOptions : options));
      this.cachedModels = { models, fetchedAtMs: Date.now() };
      return models;
    } finally {
      this.activeTurn = null;
      this.scheduleIdleTimer();
    }
  }

  private async enforceSafetyOptions(sessionId: string, initialOptions: KiroConfigOption[]): Promise<KiroConfigOption[]> {
    let latest = initialOptions;
    const setAutopilot = (await this.sendRequest(
      'session/set_config_option',
      { sessionId, configId: 'autopilot', value: 'off' },
      15_000,
    )) as Record<string, unknown>;
    if (Array.isArray(setAutopilot.configOptions)) {
      latest = normalizeConfigOptions(setAutopilot.configOptions);
    }

    const setCc = (await this.sendRequest(
      'session/set_config_option',
      { sessionId, configId: 'contentCollection', value: 'disabled' },
      15_000,
    )) as Record<string, unknown>;
    if (Array.isArray(setCc.configOptions)) {
      latest = normalizeConfigOptions(setCc.configOptions);
    }

    const safety = verifySafetyConfigOptions(latest);
    if (!safety.ok) {
      throw new KiroAcpError(
        'safety_violation',
        `Kiro safety verification failed: ${safety.reason}`,
        'Kiro 安全选项校验失败，已拒绝执行',
      );
    }
    return latest;
  }

  async getModels(options: { forceRefresh?: boolean } = {}): Promise<KiroModelOption[]> {
    this.assertEnabled();
    if (
      !options.forceRefresh &&
      this.cachedModels &&
      Date.now() - this.cachedModels.fetchedAtMs < this.modelCatalogTtlMs
    ) {
      return this.cachedModels.models;
    }
    if (this.inflightModels) return this.inflightModels;

    const p = this.runInLane(() => this.probeModelsInLane()).finally(() => {
      this.inflightModels = null;
    });
    this.inflightModels = p;
    return p;
  }

  async validateModel(modelId: string): Promise<KiroModelOption> {
    this.assertEnabled();
    const models = await this.getModels();
    const found = models.find((m) => m.id === modelId);
    if (!found) {
      throw new KiroAcpError(
        'invalid_model',
        `Model "${modelId}" is not in Kiro CLI catalog`,
        `所选模型「${modelId}」在当前 Kiro CLI 可用列表中不存在`,
      );
    }
    return found;
  }

  async runTurn(input: KiroTurnInput): Promise<KiroTurnResult> {
    this.assertEnabled();
    return this.runInLane(async () => {
      await this.ensureStarted();
      const childPid = this.child?.pid ?? null;
      const turn: ActiveTurnState = {
        generationId: input.generationId,
        sessionId: null,
        model: input.model,
        credits: null,
        elapsedMs: null,
        turnStatus: null,
        contextUsagePercent: null,
        sessionCumulativeCredits: null,
        executionId: null,
        turnId: null,
        hasTurnCompletion: false,
        permissionDenials: 0,
        cancelRequested: false,
        latestConfigOptions: [],
        chunkChain: Promise.resolve(),
        onTextDelta: input.onTextDelta,
      };
      this.activeTurn = turn;

      const onAbort = () => {
        turn.cancelRequested = true;
        if (turn.sessionId) {
          this.sendNotification('session/cancel', { sessionId: turn.sessionId });
        }
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        let sessionId = '';
        let effectiveMode: 'new' | 'load' | 'reuse' = input.mode;
        let options: KiroConfigOption[] = [];

        if (
          (input.mode === 'reuse' || input.mode === 'load') &&
          input.requestedSessionId &&
          this.activeSessionId === input.requestedSessionId
        ) {
          sessionId = input.requestedSessionId;
          effectiveMode = 'reuse';
        } else if ((input.mode === 'load' || input.mode === 'reuse') && input.requestedSessionId) {
          const loadRes = (await this.sendRequest(
            'session/load',
            { sessionId: input.requestedSessionId, cwd: input.cwd, mcpServers: [] },
            30_000,
          )) as Record<string, unknown>;
          sessionId = input.requestedSessionId;
          effectiveMode = 'load';
          options = normalizeConfigOptions(loadRes.configOptions);
        } else {
          const newRes = (await this.sendRequest(
            'session/new',
            { cwd: input.cwd, mcpServers: [] },
            30_000,
          )) as Record<string, unknown>;
          if (typeof newRes.sessionId !== 'string' || newRes.sessionId === '') {
            throw new KiroAcpError('provider_error', 'Kiro ACP session/new missing sessionId', 'Kiro CLI 未返回有效会话 ID');
          }
          sessionId = newRes.sessionId;
          effectiveMode = 'new';
          options = normalizeConfigOptions(newRes.configOptions);
        }

        turn.sessionId = sessionId;
        this.activeSessionId = sessionId;

        if (options.length === 0 && turn.latestConfigOptions.length > 0) {
          options = turn.latestConfigOptions;
        }
        // Wait briefly for async config_option_update on fresh sessions when model options weren't eager.
        if (effectiveMode !== 'reuse' && parseModelOptionsFromConfigOptions(options).length === 0) {
          const deadline = Date.now() + 1_500;
          while (Date.now() < deadline && parseModelOptionsFromConfigOptions(turn.latestConfigOptions).length === 0) {
            await new Promise((r) => setTimeout(r, 40));
          }
          if (turn.latestConfigOptions.length > 0) {
            options = turn.latestConfigOptions;
          }
        }

        // Enforce autopilot="off" and contentCollection="disabled" on every session.
        const verifiedOptions = await this.enforceSafetyOptions(sessionId, options);
        const sessionModels = this.filterAllowedModels(
          parseModelOptionsFromConfigOptions(verifiedOptions.length > 0 ? verifiedOptions : turn.latestConfigOptions),
        );
        if (sessionModels.length > 0) {
          this.cachedModels = { models: sessionModels, fetchedAtMs: Date.now() };
          if (!sessionModels.some((m) => m.id === input.model)) {
            throw new KiroAcpError(
              'invalid_model',
              `Requested model "${input.model}" is absent from session catalog`,
              `所选模型「${input.model}」在当前 Kiro 账号下不可用`,
            );
          }
        } else if (this.allowedModelsSet && !this.allowedModelsSet.has(input.model)) {
          throw new KiroAcpError(
            'invalid_model',
            `Requested model "${input.model}" rejected by allowlist`,
            `所选模型「${input.model}」未在允许列表中`,
          );
        }

        // Select requested model (no silent fallback).
        await this.sendRequest(
          'session/set_config_option',
          { sessionId, configId: 'model', value: input.model },
          15_000,
        );

        await input.onSessionResolved?.({ sessionId, effectiveMode, pid: childPid });

        if (input.signal?.aborted) {
          turn.cancelRequested = true;
          this.sendNotification('session/cancel', { sessionId });
          throw new KiroAcpError('aborted', 'generation aborted before prompt dispatch', '生成已取消');
        }

        const promptRes = (await this.sendRequest(
          'session/prompt',
          {
            sessionId,
            prompt: [{ type: 'text', text: input.promptText }],
          },
          this.turnTimeoutMs,
        )) as Record<string, unknown>;

        // Allow trailing session_info_update(turn_completion) notification to flush on stdout.
        if (!turn.hasTurnCompletion) {
          const waitEnd = Date.now() + 300;
          while (Date.now() < waitEnd && !turn.hasTurnCompletion) {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        await turn.chunkChain;

        const stopReason = typeof promptRes.stopReason === 'string' ? promptRes.stopReason : 'end_turn';
        const mem = sampleProcessTreeMemoryMb(this.child?.pid);
        this.log.info(
          {
            generation_id: input.generationId,
            session_id: sessionId,
            mode: effectiveMode,
            stop_reason: stopReason,
            credits: turn.credits,
            elapsed_ms: turn.elapsedMs,
            memory_rss_mb: mem.rssMb,
            memory_pss_mb: mem.pssMb,
            memory_max_mb: this.memoryMaxMb,
            permission_denials: turn.permissionDenials,
          },
          'Kiro ACP turn completed',
        );

        const observedMb = mem.pssMb ?? mem.rssMb;
        if (observedMb !== null && observedMb > this.memoryMaxMb) {
          this.log.warn(
            {
              generation_id: input.generationId,
              observed_mb: observedMb,
              memory_max_mb: this.memoryMaxMb,
            },
            'Kiro ACP memory exceeded MemoryMax; recycling process after turn',
          );
          await this.stopChild('memory_max_exceeded');
        }

        const cancelled = turn.cancelRequested || stopReason === 'cancelled' || turn.turnStatus === 'aborted';
        return {
          sessionId,
          effectiveMode,
          stopReason,
          credits: cancelled ? null : turn.credits,
          elapsedMs: turn.elapsedMs,
          turnStatus: turn.turnStatus,
          contextUsagePercent: turn.contextUsagePercent,
          sessionCumulativeCredits: turn.sessionCumulativeCredits,
          executionId: turn.executionId,
          turnId: turn.turnId,
          permissionDenials: turn.permissionDenials,
          memoryRssMb: mem.rssMb,
          memoryPssMb: mem.pssMb,
        };
      } finally {
        input.signal?.removeEventListener('abort', onAbort);
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
        this.scheduleIdleTimer();
      }
    }, input.signal);
  }

  async cancelTurn(generationId: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn || turn.generationId !== generationId) return false;
    turn.cancelRequested = true;
    if (turn.sessionId) {
      this.sendNotification('session/cancel', { sessionId: turn.sessionId });
    }
    return true;
  }

  async getStatus(): Promise<KiroStatusSnapshot> {
    if (!this.opts.enabled) {
      return {
        enabled: false,
        available: false,
        auth_status: 'disabled',
        process_state: 'stopped',
        active_session_id: null,
        memory_rss_mb: null,
        memory_pss_mb: null,
        memory_max_mb: this.memoryMaxMb,
      };
    }
    const running = Boolean(this.child && this.child.exitCode === null);
    const mem = running ? sampleProcessTreeMemoryMb(this.child?.pid) : { rssMb: null, pssMb: null };
    const authOk = this.hasAuthStoreHint();
    return {
      enabled: true,
      available: authOk,
      auth_status: authOk ? 'ready' : 'unauthenticated',
      process_state: running ? 'running' : 'stopped',
      active_session_id: running ? this.activeSessionId : null,
      memory_rss_mb: mem.rssMb,
      memory_pss_mb: mem.pssMb,
      memory_max_mb: this.memoryMaxMb,
      last_error: this.lastError,
    };
  }

  async stopChild(reason: string): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.activeSessionId = null;
    this.readline?.close();
    this.readline = null;

    if (!child) return;

    this.rejectAllPending(new KiroAcpError('provider_error', `Kiro child stopped (${reason})`, 'Kiro CLI 进程已停止'));

    if (child.exitCode !== null) return;
    await new Promise<void>((resolveStop) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolveStop();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 3_000);
      killTimer.unref();
      child.once('exit', () => {
        clearTimeout(killTimer);
        done();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        done();
      }
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.stopChild('shutdown');
  }
}
