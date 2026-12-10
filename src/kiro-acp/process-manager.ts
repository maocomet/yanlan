import { markSendDispatch, timeSendPhase } from '../diagnostics/send-latency.js';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeToolDeclaration } from '../runtime/types.js';
import type { KiroToolBridgeBroker } from './bridge-broker.js';
import {
  classifyKiroJsonRpcError,
  evaluateKiroPermissionRequest,
  hashToolArguments,
  KIRO_MANAGED_BRIDGE_SERVER_NAME,
  KiroAcpError,
  normalizeConfigOptions,
  parseKiroLoadTimingEventCount,
  parseKiroPermissionRequest,
  parseKiroSessionUpdate,
  parseModelOptionsFromConfigOptions,
  verifySafetyConfigOptions,
  type KiroConfigOption,
  type KiroModelOption,
} from './protocol.js';
import { prepareAgentSteeringWorkspace } from './steering.js';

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
  toolsEnabled?: boolean;
  memoryEnabled?: boolean;
  rotationEnabled?: boolean;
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
  bridgeBroker?: KiroToolBridgeBroker;
  bridgeEntryPath?: string;
  log?: Partial<KiroLogger>;
}

export interface KiroTurnInput {
  generationId: string;
  agentId?: string;
  conversationId?: string;
  configHash?: string;
  mode: 'new' | 'load' | 'reuse';
  requestedSessionId?: string | null;
  cwd: string;
  model: string;
  systemPrompt?: string;
  promptText: string;
  /** Optional lazy prompt builder resolved AFTER effectiveMode (new/load/reuse) is finalized before prompt dispatch. */
  buildPromptText?: (effectiveMode: 'new' | 'load' | 'reuse') => string;
  tools?: readonly RuntimeToolDeclaration[];
  turnTimeoutMs?: number;
  checkLiveAuthorization?: (toolName: string, args?: unknown, generationId?: string) => Promise<boolean>;
  signal?: AbortSignal;
  onSessionResolved?: (info: { sessionId: string; effectiveMode: 'new' | 'load' | 'reuse'; pid: number | null }) => void | Promise<void>;
  onPromptDispatched?: () => void;
  beforePrompt?: () => Promise<void>;
  background?: boolean;
  onTextDelta?: (text: string) => void | Promise<void>;
}

export interface KiroTurnResult {
  sessionId: string;
  effectiveMode: 'new' | 'load' | 'reuse';
  stopReason: string;
  promptDispatched: boolean;
  credits: string | null;
  elapsedMs: number | null;
  turnStatus: string | null;
  contextUsagePercent: number | null;
  summarizationThreshold: number | null;
  compactionDetected: boolean;
  compactionReason: string | null;
  sessionCumulativeCredits: string | null;
  executionId: string | null;
  turnId: string | null;
  permissionDenials: number;
  permissionApprovals: number;
  memoryRssMb: number | null;
  memoryPssMb: number | null;
}

export interface KiroStatusSnapshot {
  enabled: boolean;
  tools_enabled: boolean;
  memory_enabled: boolean;
  rotation_enabled: boolean;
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

interface PendingToolInputEntry {
  serverName: string | null;
  rawInput: unknown;
  hasRawInput: boolean;
}

interface ActiveTurnState {
  generationId: string;
  sessionId: string | null;
  model: string;
  toolsEnabled: boolean;
  allowedToolNames: Set<string>;
  bridgeHandleId: string | null;
  seenToolCallIds: Set<string>;
  pendingToolInputs: Map<string, PendingToolInputEntry>;
  promptDispatched: boolean;
  checkLiveAuthorization?: (toolName: string, args?: unknown, generationId?: string) => Promise<boolean>;
  signal?: AbortSignal;
  credits: string | null;
  elapsedMs: number | null;
  turnStatus: string | null;
  prePromptContextUsagePercent: number | null;
  contextUsagePercent: number | null;
  summarizationThreshold: number | null;
  summarizationStarted: boolean;
  summarizationCompleted: boolean;
  compactionDetected: boolean;
  compactionReason: string | null;
  sessionCumulativeCredits: string | null;
  executionId: string | null;
  turnId: string | null;
  hasTurnCompletion: boolean;
  cancel?: () => void;
  permissionDenials: number;
  permissionApprovals: number;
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
  private bridgeBroker: KiroToolBridgeBroker | null;
  private readonly bridgeEntryPath: string | null;

  private child: ChildProcessWithoutNullStreams | null = null;
  private readline: ReadlineInterface | null = null;
  private initialized = false;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private laneBusy = false;
  private readonly laneQueue: { run: () => Promise<void>; background: boolean }[] = [];
  private activeSessionId: string | null = null;
  private activeTurn: ActiveTurnState | null = null;
  private readonly sessionHandles = new Map<
    string,
    { handleId: string; token: string; conversationId: string; agentId: string; configHash: string; toolsEnabled: boolean }
  >();
  private cachedModels: { models: KiroModelOption[]; fetchedAtMs: number } | null = null;
  private inflightModels: Promise<KiroModelOption[]> | null = null;
  private lastError: string | null = null;
  private closed = false;

  constructor(private readonly opts: KiroProcessManagerOptions) {
    this.binaryPath = opts.binaryPath ?? 'kiro-cli';
    this.binaryArgs = opts.binaryArgs ?? ['acp', '--agent-engine', 'v3'];
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 300_000;
    this.memoryMaxMb = opts.memoryMaxMb ?? 1024;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 180_000;
    this.modelCatalogTtlMs = opts.modelCatalogTtlMs ?? 6 * 60 * 60 * 1000;
    this.allowedModelsSet =
      opts.allowedModels && opts.allowedModels.length > 0 ? new Set(opts.allowedModels) : null;
    this.bridgeBroker = opts.bridgeBroker ?? null;
    this.bridgeEntryPath = opts.bridgeEntryPath ?? null;
    this.log = {
      info: opts.log?.info ? opts.log.info.bind(opts.log) : SILENT_LOGGER.info,
      warn: opts.log?.warn ? opts.log.warn.bind(opts.log) : SILENT_LOGGER.warn,
      error: opts.log?.error ? opts.log.error.bind(opts.log) : SILENT_LOGGER.error,
    };
  }

  isEnabled(): boolean {
    return this.opts.enabled && !this.closed;
  }

  isToolsEnabled(): boolean {
    return this.isEnabled() && this.opts.toolsEnabled === true;
  }

  isMemoryEnabled(): boolean {
    return this.isEnabled() && this.opts.memoryEnabled === true;
  }

  isRotationEnabled(): boolean {
    return this.isToolsEnabled() && this.isMemoryEnabled() && this.opts.rotationEnabled === true;
  }

  invalidateConversationSession(conversationId: string): void {
    this.bridgeBroker?.revokeConversationHandles(conversationId);
    const matchingSessionIds: string[] = [];
    for (const [sid, rec] of this.sessionHandles.entries()) {
      if (rec.conversationId === conversationId) {
        matchingSessionIds.push(sid);
      }
    }
    for (const sid of matchingSessionIds) {
      this.sessionHandles.delete(sid);
      if (this.activeSessionId === sid && this.activeTurn?.sessionId !== sid) {
        this.activeSessionId = null;
      }
    }
  }

  hasBridgeBroker(): boolean {
    return this.bridgeBroker !== null;
  }

  attachBridgeBroker(broker: KiroToolBridgeBroker): void {
    if (this.bridgeBroker === null) {
      this.bridgeBroker = broker;
    }
  }

  getWorkspaceRoot(): string {
    return this.opts.workspaceRoot;
  }

  private resolveBridgeSpawnArgs(): string[] {
    if (this.bridgeEntryPath) {
      return [this.bridgeEntryPath];
    }
    const selfPath = fileURLToPath(import.meta.url);
    const selfDir = dirname(selfPath);
    if (selfPath.endsWith('.ts')) {
      const tsEntry = join(selfDir, 'mcp-bridge-main.ts');
      const tsxLoader = resolve(selfDir, '../../node_modules/tsx/dist/loader.mjs');
      if (existsSync(tsEntry) && existsSync(tsxLoader)) {
        return ['--import', tsxLoader, tsEntry];
      }
    }
    const jsEntry = join(selfDir, 'mcp-bridge-main.js');
    if (existsSync(jsEntry)) {
      return [jsEntry];
    }
    const tsEntry = join(selfDir, 'mcp-bridge-main.ts');
    const tsxLoader = resolve(selfDir, '../../node_modules/tsx/dist/loader.mjs');
    return ['--import', tsxLoader, tsEntry];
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

  private runInLane<T>(fn: () => Promise<T>, signal?: AbortSignal, background = false): Promise<T> {
    const aborted = () => new KiroAcpError('aborted', 'generation aborted before entering Kiro lane', '生成已中止');
    if (signal?.aborted) return Promise.reject(aborted());
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const index = this.laneQueue.indexOf(entry);
        if (index < 0) return;
        this.laneQueue.splice(index, 1);
        reject(aborted());
      };
      const entry = {
        background,
        run: async () => {
          signal?.removeEventListener('abort', onAbort);
          try {
            if (signal?.aborted) throw aborted();
            resolve(await fn());
          } catch (error) {
            reject(error);
          }
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.laneQueue.push(entry);
      this.drainLane();
    });
  }

  private drainLane(): void {
    if (this.laneBusy || !this.laneQueue.length) return;
    const foreground = this.laneQueue.findIndex(entry => !entry.background);
    const [entry] = this.laneQueue.splice(Math.max(0, foreground), 1);
    this.laneBusy = true;
    void entry!.run().finally(() => {
      this.laneBusy = false;
      this.drainLane();
    });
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
        this.sessionHandles.clear();
        this.bridgeBroker?.revokeAllHandles();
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
        this.sessionHandles.clear();
        this.bridgeBroker?.revokeAllHandles();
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

    // Server-initiated JSON-RPC request -> enforce strict fail-closed / managed-bridge policy!
    if (msg.id !== undefined && typeof msg.method === 'string') {
      const id = msg.id;
      const method = msg.method;
      if (method === 'session/request_permission') {
        void this.handlePermissionRequest(id, msg.params);
        return;
      }
      this.log.warn({ generation_id: this.activeTurn?.generationId ?? null, method }, 'rejected disabled Kiro server RPC method');
      try {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method disabled by Yanlan security policy' },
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
      if (parsed.kind === 'tool_call_pending') {
        turn.pendingToolInputs.set(parsed.toolCallId, {
          serverName: parsed.serverName,
          rawInput: parsed.rawInput,
          hasRawInput: parsed.hasRawInput,
        });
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
        if (parsed.summarizationThreshold !== null) {
          turn.summarizationThreshold = parsed.summarizationThreshold;
        }
        if (parsed.usagePercentage !== null) {
          if (turn.promptDispatched) {
            turn.contextUsagePercent = parsed.usagePercentage;
          } else {
            turn.prePromptContextUsagePercent = parsed.usagePercentage;
          }
        }
        return;
      }
      if (parsed.kind === 'summarization_started') {
        turn.summarizationStarted = true;
        turn.compactionDetected = true;
        turn.compactionReason = 'native_summarization_started';
        return;
      }
      if (parsed.kind === 'summarization_completed') {
        turn.summarizationCompleted = true;
        turn.compactionDetected = true;
        turn.compactionReason =
          parsed.status === 'success' && !parsed.truncated
            ? 'native_summarization_completed'
            : 'native_summarization_unverified';
        return;
      }
      if (parsed.kind === 'session_usage') {
        turn.sessionCumulativeCredits = parsed.sessionCumulativeCredits;
      }
    }
  }

  private sendPermissionCancelled(id: unknown): void {
    try {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'cancelled' } },
      });
    } catch {
      // ignore if child closed
    }
  }

  private async handlePermissionRequest(id: unknown, params: unknown): Promise<void> {
    const turn = this.activeTurn;
    if (!turn) {
      this.log.warn({ generation_id: null, reason: 'no_active_turn' }, 'denied Kiro permission request (fail-closed)');
      this.sendPermissionCancelled(id);
      return;
    }

    const parsed = parseKiroPermissionRequest(params);
    const decision = evaluateKiroPermissionRequest(parsed, {
      activeSessionId: turn.sessionId,
      toolsEnabled: turn.toolsEnabled,
      cancelRequested: turn.cancelRequested || Boolean(turn.signal?.aborted),
      bridgeServerName: KIRO_MANAGED_BRIDGE_SERVER_NAME,
      allowedToolNames: turn.allowedToolNames,
      seenToolCallIds: turn.seenToolCallIds,
    });

    if (!decision.allowed) {
      turn.permissionDenials += 1;
      this.log.warn(
        {
          generation_id: turn.generationId,
          reason: decision.reason,
          capability: parsed.capability,
          mcp_server: parsed.mcpServerName,
          mcp_tool: parsed.mcpToolName,
        },
        'denied Kiro permission request (fail-closed)',
      );
      this.sendPermissionCancelled(id);
      return;
    }

    try {
      const pendingInput = turn.pendingToolInputs.get(decision.toolCallId);
      if (pendingInput?.serverName && pendingInput.serverName !== KIRO_MANAGED_BRIDGE_SERVER_NAME) {
        turn.permissionDenials += 1;
        this.log.warn(
          {
            generation_id: turn.generationId,
            reason: 'server_name_mismatch',
            mcp_tool: decision.toolName,
            pending_server: pendingInput.serverName,
          },
          'denied Kiro permission request (server mismatch)',
        );
        this.sendPermissionCancelled(id);
        return;
      }
      const hasVerifiedInput = parsed.hasRawInput || Boolean(pendingInput?.hasRawInput);
      const rawInput = parsed.hasRawInput ? parsed.rawInput : pendingInput?.rawInput;
      if (!hasVerifiedInput) {
        turn.permissionDenials += 1;
        this.log.warn(
          { generation_id: turn.generationId, reason: 'missing_verified_arguments', mcp_tool: decision.toolName },
          'denied Kiro permission request (missing rawInput)',
        );
        this.sendPermissionCancelled(id);
        return;
      }
      const argsHash = hashToolArguments(rawInput);

      if (turn.checkLiveAuthorization) {
        const stillAuthorized = await turn.checkLiveAuthorization(decision.toolName, rawInput, turn.generationId);
        if (!stillAuthorized) {
          turn.permissionDenials += 1;
          this.log.warn(
            { generation_id: turn.generationId, reason: 'live_authorization_revoked', mcp_tool: decision.toolName },
            'denied Kiro permission request (revoked)',
          );
          this.sendPermissionCancelled(id);
          return;
        }
      }

      if (this.activeTurn !== turn || turn.cancelRequested || turn.signal?.aborted || !turn.bridgeHandleId) {
        turn.permissionDenials += 1;
        this.sendPermissionCancelled(id);
        return;
      }

      turn.seenToolCallIds.add(decision.toolCallId);
      const recorded =
        this.bridgeBroker?.recordPermissionApproval(
          turn.bridgeHandleId,
          turn.generationId,
          decision.toolCallId,
          decision.toolName,
          argsHash,
          turn.sessionId,
        ) ?? false;
      if (!recorded) {
        turn.permissionDenials += 1;
        this.log.warn(
          { generation_id: turn.generationId, reason: 'bridge_ticket_rejected', mcp_tool: decision.toolName },
          'denied Kiro permission request (bridge ticket failed)',
        );
        this.sendPermissionCancelled(id);
        return;
      }

      turn.permissionApprovals += 1;
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'selected', optionId: decision.optionId } },
      });
    } catch {
      turn.permissionDenials += 1;
      this.sendPermissionCancelled(id);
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
      toolsEnabled: false,
      allowedToolNames: new Set(),
      bridgeHandleId: null,
      seenToolCallIds: new Set(),
      pendingToolInputs: new Map(),
      promptDispatched: false,
      credits: null,
      elapsedMs: null,
      turnStatus: null,
      prePromptContextUsagePercent: null,
      contextUsagePercent: null,
      summarizationThreshold: null,
      summarizationStarted: false,
      summarizationCompleted: false,
      compactionDetected: false,
      compactionReason: null,
      sessionCumulativeCredits: null,
      executionId: null,
      turnId: null,
      hasTurnCompletion: false,
      permissionDenials: 0,
      permissionApprovals: 0,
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

      // Real kiro-cli pushes the model catalog asynchronously via config_option_update after network fetch.
      if (parseModelOptionsFromConfigOptions(options).length === 0) {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && parseModelOptionsFromConfigOptions(collectedOptions).length === 0) {
          await new Promise((r) => setTimeout(r, 50));
        }
        options = collectedOptions;
      }

      // Apply safe config options immediately even on probe session.
      if (sessionId) {
        await this.enforceSafetyOptions(sessionId, options);
      }

      const rawModels = parseModelOptionsFromConfigOptions(collectedOptions.length > 0 ? collectedOptions : options);
      const models = this.filterAllowedModels(rawModels);
      if (rawModels.length > 0) {
        this.cachedModels = { models, fetchedAtMs: Date.now() };
      }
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
    const rawTools = input.tools ?? [];
    if (rawTools.length > 0 && !this.isToolsEnabled()) {
      throw new KiroAcpError(
        'provider_error',
        'Kiro CLI tools bridge is disabled by configuration',
        'Kiro CLI 当前版本暂不支持工具或 MCP 调用',
      );
    }
    const turnToolsEnabled = this.isToolsEnabled() && rawTools.length > 0;
    if (turnToolsEnabled && !this.bridgeBroker) {
      throw new KiroAcpError(
        'provider_error',
        'Kiro CLI tool bridge broker is not configured',
        'Kiro CLI 受控工具桥未就绪',
      );
    }

    return this.runInLane(async () => {
      await timeSendPhase('kiro_acp_initialize', () => this.ensureStarted());
      const childPid = this.child?.pid ?? null;
      const agentId = input.agentId ?? 'default-agent';
      const conversationId = input.conversationId ?? input.generationId;
      const configHash = input.configHash ?? '';
      if (input.systemPrompt !== undefined) {
        prepareAgentSteeringWorkspace(this.opts.workspaceRoot, agentId, input.systemPrompt, {
          toolsEnabled: turnToolsEnabled,
          conversationId,
          cwd: input.cwd,
        });
      }
      const allowedToolNames = new Set(turnToolsEnabled ? rawTools.map((t) => t.name) : []);
      const turn: ActiveTurnState = {
        generationId: input.generationId,
        sessionId: null,
        model: input.model,
        toolsEnabled: turnToolsEnabled,
        allowedToolNames,
        bridgeHandleId: null,
        seenToolCallIds: new Set(),
        pendingToolInputs: new Map(),
        promptDispatched: false,
        checkLiveAuthorization: input.checkLiveAuthorization,
        signal: input.signal,
        credits: null,
        elapsedMs: null,
        turnStatus: null,
        prePromptContextUsagePercent: null,
        contextUsagePercent: null,
        summarizationThreshold: null,
        summarizationStarted: false,
        summarizationCompleted: false,
        compactionDetected: false,
        compactionReason: null,
        sessionCumulativeCredits: null,
        executionId: null,
        turnId: null,
        hasTurnCompletion: false,
        permissionDenials: 0,
        permissionApprovals: 0,
        cancelRequested: false,
        latestConfigOptions: [],
        chunkChain: Promise.resolve(),
        onTextDelta: input.onTextDelta,
      };
      this.activeTurn = turn;

      let cancellationTimer: ReturnType<typeof setTimeout> | undefined;
      let recycle: Promise<void> | undefined;
      const onAbort = () => {
        if (turn.cancelRequested) return;
        turn.cancelRequested = true;
        this.bridgeBroker?.abortActiveTurn(turn.generationId);
        if (turn.sessionId) {
          this.sendNotification('session/cancel', { sessionId: turn.sessionId });
        }
        if (turn.promptDispatched && !cancellationTimer) {
          cancellationTimer = setTimeout(() => {
            if (this.activeTurn === turn) recycle = this.stopChild('cancellation_unconfirmed');
          }, 1500);
          cancellationTimer.unref();
        }
      };
      turn.cancel = onAbort;
      input.signal?.addEventListener('abort', onAbort, { once: true });

      let boundHandleId: string | null = null;
      try {
        let sessionId = '';
        let effectiveMode: 'new' | 'load' | 'reuse' = input.mode;
        let options: KiroConfigOption[] = [];

        const existingHandle =
          input.requestedSessionId ? this.sessionHandles.get(input.requestedSessionId) : undefined;
        const canReuse =
          (input.mode === 'reuse' || input.mode === 'load') &&
          Boolean(input.requestedSessionId) &&
          this.activeSessionId === input.requestedSessionId &&
          (turnToolsEnabled
            ? Boolean(
                existingHandle &&
                  existingHandle.toolsEnabled &&
                  existingHandle.agentId === agentId &&
                  existingHandle.conversationId === conversationId &&
                  existingHandle.configHash === configHash,
              )
            : !existingHandle || !existingHandle.toolsEnabled);

        const buildMcpServers = async (): Promise<{
          mcpServers: unknown[];
          handleInfo: { handleId: string; token: string } | null;
        }> => {
          this.bridgeBroker?.revokeConversationHandles(conversationId);
          if (!turnToolsEnabled || !this.bridgeBroker) {
            return { mcpServers: [], handleInfo: null };
          }
          const socketPath = await this.bridgeBroker.start();
          const handleInfo = this.bridgeBroker.createSessionHandle({
            agentId,
            conversationId,
            tools: rawTools,
          });
          return {
            handleInfo,
            mcpServers: [
              {
                name: KIRO_MANAGED_BRIDGE_SERVER_NAME,
                command: process.execPath,
                args: this.resolveBridgeSpawnArgs(),
                env: [
                  { name: 'YANLAN_KIRO_BRIDGE_SOCKET', value: socketPath },
                  { name: 'YANLAN_KIRO_BRIDGE_HANDLE', value: handleInfo.handleId },
                  { name: 'YANLAN_KIRO_BRIDGE_TOKEN', value: handleInfo.token },
                ],
              },
            ],
          };
        };

        const registerSessionHandle = (
          sid: string,
          handleInfo: { handleId: string; token: string } | null,
        ): string | null => {
          if (handleInfo) {
            this.sessionHandles.set(sid, {
              handleId: handleInfo.handleId,
              token: handleInfo.token,
              conversationId,
              agentId,
              configHash,
              toolsEnabled: true,
            });
            return handleInfo.handleId;
          }
          this.sessionHandles.set(sid, {
            handleId: '',
            token: '',
            conversationId,
            agentId,
            configHash,
            toolsEnabled: false,
          });
          return null;
        };

        const createFreshSession = async (): Promise<void> => {
          const { mcpServers, handleInfo } = await buildMcpServers();
          const newRes = (await timeSendPhase('kiro_session_new', () => this.sendRequest(
            'session/new',
            { cwd: input.cwd, mcpServers },
            30_000,
          ))) as Record<string, unknown>;
          if (typeof newRes.sessionId !== 'string' || newRes.sessionId === '') {
            if (handleInfo) this.bridgeBroker?.revokeSessionHandle(handleInfo.handleId);
            throw new KiroAcpError('provider_error', 'Kiro ACP session/new missing sessionId', 'Kiro CLI 未返回有效会话 ID');
          }
          sessionId = newRes.sessionId;
          effectiveMode = 'new';
          options = normalizeConfigOptions(newRes.configOptions);
          boundHandleId = registerSessionHandle(sessionId, handleInfo);
        };

        if (canReuse && input.requestedSessionId) {
          sessionId = input.requestedSessionId;
          effectiveMode = 'reuse';
          if (turnToolsEnabled && existingHandle) {
            boundHandleId = existingHandle.handleId;
          }
        } else if ((input.mode === 'load' || input.mode === 'reuse') && input.requestedSessionId) {
          const { mcpServers, handleInfo } = await buildMcpServers();
          let loadedOk = false;
          try {
            const loadRes = (await timeSendPhase('kiro_session_load', () => this.sendRequest(
              'session/load',
              { sessionId: input.requestedSessionId, cwd: input.cwd, mcpServers },
              30_000,
            ))) as Record<string, unknown>;
            const loadedEvents = parseKiroLoadTimingEventCount(loadRes);
            if (loadedEvents === 0) {
              this.log.warn(
                {
                  generation_id: input.generationId,
                  requested_session_id: input.requestedSessionId,
                  loaded_events: 0,
                },
                'Kiro ACP session/load returned 0 events; falling back to session/new before dispatch',
              );
              if (handleInfo) this.bridgeBroker?.revokeSessionHandle(handleInfo.handleId);
            } else {
              sessionId = input.requestedSessionId;
              effectiveMode = 'load';
              options = normalizeConfigOptions(loadRes.configOptions);
              boundHandleId = registerSessionHandle(sessionId, handleInfo);
              loadedOk = true;
            }
          } catch (loadErr) {
            if (loadErr instanceof KiroAcpError && loadErr.kind === 'session_not_found') {
              this.log.warn(
                {
                  generation_id: input.generationId,
                  requested_session_id: input.requestedSessionId,
                },
                'Kiro ACP session/load reported session_not_found; falling back to session/new before dispatch',
              );
              if (handleInfo) this.bridgeBroker?.revokeSessionHandle(handleInfo.handleId);
            } else {
              if (handleInfo) this.bridgeBroker?.revokeSessionHandle(handleInfo.handleId);
              throw loadErr;
            }
          }
          if (!loadedOk) {
            await createFreshSession();
          }
        } else {
          await createFreshSession();
        }

        turn.sessionId = sessionId;
        turn.bridgeHandleId = boundHandleId;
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

        await input.beforePrompt?.();
        await input.onSessionResolved?.({ sessionId, effectiveMode, pid: childPid });

        if (input.signal?.aborted || turn.cancelRequested) {
          turn.cancelRequested = true;
          this.sendNotification('session/cancel', { sessionId });
          throw new KiroAcpError('aborted', 'generation aborted before prompt dispatch', '生成已取消');
        }

        if (turnToolsEnabled && boundHandleId && this.bridgeBroker) {
          this.bridgeBroker.bindActiveTurn(boundHandleId, {
            generationId: input.generationId,
            agentId,
            conversationId,
            kiroSessionId: sessionId,
            allowedToolNames,
            checkLiveAuthorization: input.checkLiveAuthorization,
          });
        }

        const resolvedPromptText = input.buildPromptText
          ? input.buildPromptText(effectiveMode)
          : input.promptText;

        if (!resolvedPromptText.trim()) throw new KiroAcpError('provider_error', 'empty Kiro prompt', '没有可发送的文本');
        turn.promptDispatched = true;
        input.onPromptDispatched?.();
        const effectiveTurnTimeoutMs = input.turnTimeoutMs ?? (turnToolsEnabled ? Math.max(this.turnTimeoutMs, 600_000) : this.turnTimeoutMs);
        markSendDispatch();
        const promptRes = (await this.sendRequest(
          'session/prompt',
          {
            sessionId,
            prompt: [{ type: 'text', text: resolvedPromptText }],
          },
          effectiveTurnTimeoutMs,
        )) as Record<string, unknown>;

        // Allow trailing session_info_update(turn_completion) notification to flush on stdout.
        if (!turn.hasTurnCompletion) {
          const waitEnd = Date.now() + 300;
          while (Date.now() < waitEnd && !turn.hasTurnCompletion) {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        await turn.chunkChain;

        const stopReason = typeof promptRes.stopReason === 'string' ? promptRes.stopReason : 'unknown';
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
            permission_approvals: turn.permissionApprovals,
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
        const effectiveUsagePercent = turn.contextUsagePercent ?? turn.prePromptContextUsagePercent;
        return {
          sessionId,
          effectiveMode,
          stopReason,
          promptDispatched: turn.promptDispatched,
          credits: cancelled ? null : turn.credits,
          elapsedMs: turn.elapsedMs,
          turnStatus: turn.turnStatus,
          contextUsagePercent: effectiveUsagePercent,
          summarizationThreshold: turn.summarizationThreshold,
          compactionDetected: turn.compactionDetected,
          compactionReason: turn.compactionReason,
          sessionCumulativeCredits: turn.sessionCumulativeCredits,
          executionId: turn.executionId,
          turnId: turn.turnId,
          permissionDenials: turn.permissionDenials,
          permissionApprovals: turn.permissionApprovals,
          memoryRssMb: mem.rssMb,
          memoryPssMb: mem.pssMb,
        };
      } catch (error) {
        if (turn.promptDispatched && !recycle) recycle = this.stopChild('prompt_failed');
        throw error;
      } finally {
        clearTimeout(cancellationTimer);
        await recycle;
        input.signal?.removeEventListener('abort', onAbort);
        if (boundHandleId) {
          this.bridgeBroker?.unbindActiveTurn(boundHandleId, input.generationId);
        }
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
        this.scheduleIdleTimer();
      }
    }, input.signal, input.background);
  }

  async cancelTurn(generationId: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn || turn.generationId !== generationId) return false;
    if (!turn.cancel) return false;
    turn.cancel();
    return true;
  }

  async getStatus(): Promise<KiroStatusSnapshot> {
    if (!this.opts.enabled) {
      return {
        enabled: false,
        tools_enabled: false,
        memory_enabled: false,
        rotation_enabled: false,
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
      tools_enabled: this.isToolsEnabled(),
      memory_enabled: this.isMemoryEnabled(),
      rotation_enabled: this.isRotationEnabled(),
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
    this.sessionHandles.clear();
    this.bridgeBroker?.revokeAllHandles();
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
    await this.bridgeBroker?.close();
  }
}
