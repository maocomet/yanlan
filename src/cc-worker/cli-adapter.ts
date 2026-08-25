import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { CcProcessHandle, CcRunCompletion, CcRunRequest, CcRuntimeAdapter, CcWorkerEvent } from './adapter.js';
import { classifyCcEvent } from './events.js';
import { IncrementalNdjsonParser } from './ndjson.js';
import { buildClaudeStreamArgv, captureSessionId } from './session.js';
import { sanitizeStderr } from './stderr.js';

export interface ClaudeCliAdapterOptions {
  binaryPath: string;
  cwd: string;
  mcpConfigPath: string;
  privateTempDir: string;
  env: NodeJS.ProcessEnv;
  maxLineBytes?: number;
  terminateGraceMs?: number;
  spawnImpl?: typeof spawn;
  maxPromptBytes?: number;
  maxTempFiles?: number;
  maxTempBytes?: number;
}

/** Official CLI adapter boundary. It never invokes a shell and never reads Claude transcript JSONL. */
export class ClaudeCliAdapter implements CcRuntimeAdapter {
  constructor(private readonly options: ClaudeCliAdapterOptions) {
    const paths: Array<[string, string]> = [['binaryPath', options.binaryPath], ['cwd', options.cwd], ['mcpConfigPath', options.mcpConfigPath], ['privateTempDir', options.privateTempDir]];
    for (const [label, value] of paths) {
      if (!isAbsolute(value) || value.includes('\u0000')) throw new Error(`${label} must be an absolute path`);
    }
  }

  run(request: CcRunRequest): CcProcessHandle {
    mkdirSync(this.options.privateTempDir, { recursive: true, mode: 0o700 });
    const systemPrompt = request.systemPrompt ?? '';
    const promptBytes = Buffer.byteLength(request.prompt) + Buffer.byteLength(systemPrompt);
    if (promptBytes > (this.options.maxPromptBytes ?? 2 * 1024 * 1024)) throw new Error('CC prompt exceeds local byte limit');
    this.assertTempBudget(Buffer.byteLength(systemPrompt));
    const systemPromptPath = resolve(this.options.privateTempDir, `system-${randomUUID()}.txt`);
    const rel = relative(resolve(this.options.privateTempDir), systemPromptPath);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('system prompt path escaped private temp directory');
    writeFileSync(systemPromptPath, systemPrompt, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      try { rmSync(systemPromptPath, { force: true }); } catch { /* best-effort private file cleanup */ }
    };
    try {
      const argv = buildClaudeStreamArgv({ session: request.session, model: request.model, mcpConfigPath: this.options.mcpConfigPath, systemPromptPath });
      const child = (this.options.spawnImpl ?? spawn)(this.options.binaryPath, argv, {
        shell: false,
        cwd: this.options.cwd,
        env: {
          ...this.options.env,
          DISABLE_AUTOUPDATER: '1',
          YANLAN_GENERATION_ID: request.generationId,
          YANLAN_AGENT_ID: request.agentId,
        },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
      return new ClaudeCliProcess(child, request, this.options.maxLineBytes, this.options.terminateGraceMs, cleanup);
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  private assertTempBudget(incomingBytes: number): void {
    const entries = readdirSync(this.options.privateTempDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.startsWith('system-'));
    if (entries.length >= (this.options.maxTempFiles ?? 32)) throw new Error('CC private temp file limit reached');
    const used = entries.reduce((sum, entry) => sum + statSync(resolve(this.options.privateTempDir, entry.name)).size, 0);
    if (used + incomingBytes > (this.options.maxTempBytes ?? 8 * 1024 * 1024)) throw new Error('CC private temp byte limit reached');
  }
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;
  push(value: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value, done: false });
    else this.values.push(value);
  }
  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as T, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => {
      const value = this.values.shift();
      if (value !== undefined) return Promise.resolve({ value, done: false });
      if (this.ended) return Promise.resolve({ value: undefined as T, done: true });
      return new Promise((resolve) => this.waiters.push(resolve));
    } };
  }
}

class ClaudeCliProcess implements CcProcessHandle {
  readonly events: AsyncIterable<CcWorkerEvent>;
  readonly completion: Promise<CcRunCompletion>;
  private readonly queue = new AsyncQueue<CcWorkerEvent>();
  private readonly parser: IncrementalNdjsonParser;
  private sessionId: string | undefined;
  private terminal = false;
  private closed = false;
  private requestedTerminal: 'aborted' | 'timed_out' | undefined;
  private protocolFailure = false;
  private processFailure = false;
  private terminating = false;
  private timeout: NodeJS.Timeout | undefined;
  private firstByteTimeout: NodeJS.Timeout | undefined;
  private idleTimeout: NodeJS.Timeout | undefined;
  private resolveCompletion!: (value: CcRunCompletion) => void;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly request: CcRunRequest,
    maxLineBytes = 1024 * 1024,
    private readonly terminateGraceMs = 2_000,
    private readonly cleanup: () => void = () => undefined,
  ) {
    this.events = this.queue;
    this.parser = new IncrementalNdjsonParser(maxLineBytes);
    this.completion = new Promise((resolve) => { this.resolveCompletion = resolve; });
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      this.resetIdleTimeout();
      this.queue.push({ type: 'stderr', text: sanitizeStderr(chunk.toString('utf8')) });
    });
    child.once('error', () => {
      this.processFailure = true;
      this.clearRunTimeout();
      this.terminate();
    });
    child.once('close', (code, signal) => {
      this.closed = true;
      if (!this.protocolFailure) {
        try { for (const raw of this.parser.finish()) this.emitProtocol(raw); } catch { this.protocolFailure = true; }
      }
      this.queue.push({ type: 'exit', code, signal });
      const validSession = this.hasValidCompletedSession();
      const state = this.requestedTerminal
        ?? (this.protocolFailure || this.processFailure || code !== 0 || !validSession ? 'error' : 'completed');
      this.finish({ state, sessionId: this.sessionId, exitCode: code });
    });
    if (request.timeoutMs !== undefined) {
      this.timeout = setTimeout(() => this.requestTimeout(), request.timeoutMs);
    }
    if (request.firstByteTimeoutMs !== undefined) {
      this.firstByteTimeout = setTimeout(() => this.requestTimeout(), request.firstByteTimeoutMs);
    }
    this.resetIdleTimeout();
    const input = {
      type: 'user',
      message: { role: 'user', content: request.prompt },
      parent_tool_use_id: null,
      session_id: request.session.mode === 'new' ? '' : request.session.sessionId,
    };
    child.stdin.end(`${JSON.stringify(input)}\n`, 'utf8');
  }

  abort(): void {
    if (this.terminal || this.requestedTerminal !== undefined) return;
    this.requestedTerminal = 'aborted';
    this.terminate();
  }

  private onStdout(chunk: Buffer): void {
    if (this.terminal || this.requestedTerminal !== undefined) return;
    if (this.firstByteTimeout !== undefined) { clearTimeout(this.firstByteTimeout); this.firstByteTimeout = undefined; }
    this.resetIdleTimeout();
    try {
      for (const raw of this.parser.push(chunk)) this.emitProtocol(raw);
    } catch {
      this.protocolFailure = true;
      this.clearRunTimeout();
      this.terminate();
    }
  }

  private emitProtocol(raw: unknown): void {
    if (typeof raw === 'object' && raw !== null) {
      const record = raw as Record<string, unknown>;
      if (record.type === 'system' && record.subtype === 'init') {
        const captured = captureSessionId(record);
        if (captured === undefined ||
          (this.request.session.mode === 'resume' && captured !== this.request.session.sessionId) ||
          (this.request.session.mode === 'fork' && captured === this.request.session.sessionId)) {
          this.protocolFailure = true;
          this.clearRunTimeout();
          this.terminate();
          return;
        }
        this.sessionId = captured;
      }
    }
    this.queue.push({ type: 'protocol', event: classifyCcEvent(raw) });
  }

  private finish(value: CcRunCompletion): void {
    if (this.terminal) return;
    this.terminal = true;
    this.clearRunTimeout();
    this.cleanup();
    this.queue.end();
    this.resolveCompletion(value);
  }

  private terminate(): void {
    if (this.closed || this.terminating) return;
    this.terminating = true;
    this.child.kill('SIGINT');
    setTimeout(() => {
      if (this.closed) return;
      this.child.kill('SIGTERM');
      setTimeout(() => { if (!this.closed) this.child.kill('SIGKILL'); }, this.terminateGraceMs).unref();
    }, this.terminateGraceMs).unref();
  }

  private hasValidCompletedSession(): boolean {
    if (this.sessionId === undefined) return false;
    if (this.request.session.mode === 'resume') return this.sessionId === this.request.session.sessionId;
    if (this.request.session.mode === 'fork') return this.sessionId !== this.request.session.sessionId;
    return true;
  }

  private clearRunTimeout(): void {
    if (this.timeout !== undefined) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
    if (this.firstByteTimeout !== undefined) { clearTimeout(this.firstByteTimeout); this.firstByteTimeout = undefined; }
    if (this.idleTimeout !== undefined) { clearTimeout(this.idleTimeout); this.idleTimeout = undefined; }
  }

  private resetIdleTimeout(): void {
    if (this.idleTimeout !== undefined) clearTimeout(this.idleTimeout);
    if (this.request.idleTimeoutMs !== undefined) {
      this.idleTimeout = setTimeout(() => this.requestTimeout(), this.request.idleTimeoutMs);
    }
  }

  private requestTimeout(): void {
    if (this.closed || this.terminal || this.requestedTerminal !== undefined) return;
    this.requestedTerminal = 'timed_out';
    this.clearRunTimeout();
    this.terminate();
  }
}
