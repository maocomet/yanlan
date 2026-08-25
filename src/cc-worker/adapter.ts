import type { CcProtocolEvent } from './events.js';
import type { CcSessionDirective } from './session.js';
import type { WorkerTerminalState } from './state-machine.js';

export interface CcRunRequest {
  generationId: string;
  agentId: string;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  session: CcSessionDirective;
  timeoutMs?: number;
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export type CcWorkerEvent =
  | { type: 'protocol'; event: CcProtocolEvent }
  | { type: 'stderr'; text: string }
  | { type: 'exit'; code: number | null; signal: string | null };

export interface CcRunCompletion {
  state: WorkerTerminalState;
  sessionId?: string;
  exitCode?: number | null;
}

export interface CcProcessHandle {
  readonly events: AsyncIterable<CcWorkerEvent>;
  readonly completion: Promise<CcRunCompletion>;
  abort(): void;
}

/** Replaceable boundary for CLI subprocess, official Agent SDK, or a deterministic fake. */
export interface CcRuntimeAdapter {
  run(request: CcRunRequest): CcProcessHandle;
}
