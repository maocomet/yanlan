import type { CcAllowedSignal, CcProcessHandle, CcRunCompletion, CcRunRequest, CcRuntimeAdapter, CcWorkerEvent } from './adapter.js';
import { classifyCcEvent } from './events.js';
import { captureSessionId } from './session.js';
import { StderrFailureClassifier } from './stderr.js';
import { WorkerRunStateMachine } from './state-machine.js';

export type FakeStep =
  | { type: 'event'; value: unknown }
  | { type: 'stderr'; value: string }
  | { type: 'delay'; ms: number }
  | { type: 'exit'; code: number | null; signal?: CcAllowedSignal | null };

export class FakeCcRuntimeAdapter implements CcRuntimeAdapter {
  readonly requests: CcRunRequest[] = [];

  constructor(private readonly steps: readonly FakeStep[]) {}

  run(request: CcRunRequest): CcProcessHandle {
    this.requests.push(structuredClone(request));
    return new FakeCcProcess(this.steps, request.timeoutMs);
  }
}

class FakeCcProcess implements CcProcessHandle {
  private readonly controller = new AbortController();
  private readonly state: WorkerRunStateMachine;
  private resolveCompletion!: (result: CcRunCompletion) => void;
  private sessionId: string | undefined;
  private exitCode: number | null | undefined;
  readonly completion: Promise<CcRunCompletion>;
  readonly events: AsyncIterable<CcWorkerEvent>;

  constructor(steps: readonly FakeStep[], timeoutMs?: number) {
    this.completion = new Promise((resolve) => { this.resolveCompletion = resolve; });
    this.state = new WorkerRunStateMachine((terminal) => {
      this.controller.abort();
      this.resolveCompletion({ state: terminal, sessionId: this.sessionId, exitCode: this.exitCode });
    });
    this.state.start(timeoutMs);
    this.events = this.iterate(steps);
  }

  abort(): void {
    this.state.abort();
  }

  private async *iterate(steps: readonly FakeStep[]): AsyncGenerator<CcWorkerEvent> {
    for (const step of steps) {
      if (this.state.state !== 'running') return;
      if (step.type === 'delay') {
        await abortableDelay(step.ms, this.controller.signal);
        continue;
      }
      if (step.type === 'stderr') {
        const classifier = new StderrFailureClassifier();
        classifier.push(step.value);
        yield { type: 'diagnostic', failureCode: classifier.result() ?? 'unknown' };
        continue;
      }
      if (step.type === 'event') {
        if (typeof step.value === 'object' && step.value !== null) {
          this.sessionId ??= captureSessionId(step.value as Record<string, unknown>);
        }
        yield { type: 'protocol', event: classifyCcEvent(step.value) };
        continue;
      }
      this.exitCode = step.code;
      yield { type: 'exit', code: step.code, signal: step.signal ?? null };
      if (step.code === 0) this.state.complete();
      else this.state.fail();
      return;
    }
    if (this.state.state === 'running') this.state.complete();
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}
