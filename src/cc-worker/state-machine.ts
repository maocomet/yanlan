export type WorkerRunState = 'pending' | 'running' | 'completed' | 'aborted' | 'timed_out' | 'error';
export type WorkerTerminalState = Extract<WorkerRunState, 'completed' | 'aborted' | 'timed_out' | 'error'>;

export class WorkerRunStateMachine {
  private current: WorkerRunState = 'pending';
  private timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly onTerminal?: (state: WorkerTerminalState) => void,
  ) {}

  get state(): WorkerRunState {
    return this.current;
  }

  start(timeoutMs?: number): boolean {
    if (this.current !== 'pending') return false;
    if (timeoutMs !== undefined) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('timeoutMs must be positive');
    }
    this.current = 'running';
    if (timeoutMs !== undefined) {
      this.timeout = setTimeout(() => this.finish('timed_out'), timeoutMs);
    }
    return true;
  }

  complete(): boolean { return this.finish('completed'); }
  abort(): boolean { return this.finish('aborted'); }
  fail(): boolean { return this.finish('error'); }

  private finish(next: WorkerTerminalState): boolean {
    if (this.current !== 'pending' && this.current !== 'running') return false;
    this.current = next;
    if (this.timeout !== undefined) clearTimeout(this.timeout);
    this.timeout = undefined;
    this.onTerminal?.(next);
    return true;
  }
}
