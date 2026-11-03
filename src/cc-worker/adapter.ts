import type { CcInputBlock } from './input.js';
import type { CcProtocolEvent } from './events.js';
import type { CcSessionDirective } from './session.js';
import type { WorkerTerminalState } from './state-machine.js';

export interface CcRunRequest {
  generationId: string;
  agentId: string;
  prompt: string;
  inputBlocks?: CcInputBlock[];
  systemPrompt?: string;
  model?: string;
  session: CcSessionDirective;
  timeoutMs?: number;
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export type CcWorkerEvent =
  | { type: 'protocol'; event: CcProtocolEvent }
  | { type: 'diagnostic'; failureCode: CcFailureCode }
  | { type: 'exit'; code: number | null; signal: CcAllowedSignal | null };

export const CC_FAILURE_CODES = [
  'result_error', 'process_exit_nonzero', 'spawn_error', 'protocol_parse_error',
  'invalid_completed_session', 'first_byte_timeout', 'idle_timeout', 'run_timeout',
  'aborted', 'authentication', 'rate_limit', 'upstream_unavailable',
  'mcp_initialization', 'cli_configuration', 'unknown',
] as const;

export type CcFailureCode = (typeof CC_FAILURE_CODES)[number];
export type CcAllowedSignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'SIGHUP';
export type CcAllowedResultSubtype = 'error' | 'failed' | 'error_during_execution'
  | 'error_max_turns' | 'error_max_budget_usd' | 'error_max_structured_output_retries';

export interface CcRunCompletion {
  state: WorkerTerminalState;
  sessionId?: string;
  exitCode?: number | null;
  failureCode?: CcFailureCode;
  signal?: CcAllowedSignal;
  resultSubtype?: CcAllowedResultSubtype;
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
