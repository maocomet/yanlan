import { createHash } from 'node:crypto';
import type { CcGenerationRunRepository, CcSessionBindingRepository } from '../repository/index.js';
import type { CcSessionDirective } from './session.js';

export interface FrozenCcSessionPlan {
  mode: CcSessionDirective['mode'];
  requestedSessionId?: string;
  forkedFromSessionId?: string;
  configHash: string;
}

export function computeCcConfigHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
}

export function planCcSession(
  binding: { ccSessionId: string | null; configHash?: string; forkedFromSessionId?: string | null } | undefined,
  configHash: string,
  forkedFromSessionId?: string,
): FrozenCcSessionPlan {
  // A changed persona/model/MCP/cwd configuration must not inherit a session created under old authority.
  // Start clean and let Yanlan resend its frozen DB context instead of mutating Claude transcript files.
  if (binding?.configHash !== undefined && binding.configHash !== configHash) return { mode: 'new', configHash };
  const forkSource = forkedFromSessionId ?? (binding?.ccSessionId === null ? binding.forkedFromSessionId ?? undefined : undefined);
  if (forkSource !== undefined) {
    return { mode: 'fork', requestedSessionId: forkSource, forkedFromSessionId: forkSource, configHash };
  }
  if (binding?.ccSessionId !== null && binding?.ccSessionId !== undefined) {
    return { mode: 'resume', requestedSessionId: binding.ccSessionId, configHash };
  }
  return { mode: 'new', configHash };
}

export class CcSessionCoordinator {
  constructor(
    private readonly bindings: Pick<CcSessionBindingRepository, 'findByConversation' | 'upsert' | 'markInterrupted'>,
    private readonly runs: Pick<CcGenerationRunRepository, 'findByGeneration' | 'update'>,
  ) {}

  async capture(generationId: string, capturedSessionId: string, processId?: string): Promise<void> {
    const run = await this.runs.findByGeneration(generationId);
    if (run === undefined) throw new Error('cc run not planned');
    if (run.sessionMode === 'resume' && run.requestedSessionId !== capturedSessionId) {
      throw new Error('resumed CC session id changed unexpectedly');
    }
    if (run.sessionMode === 'fork' && run.requestedSessionId === capturedSessionId) {
      throw new Error('fork did not create a distinct CC session id');
    }
    const now = new Date();
    await this.runs.update(generationId, {
      capturedSessionId, processId: processId ?? null, status: 'running', startedAt: run.startedAt ?? now,
      lastSeenAt: now, updatedAt: now,
    });
    const existing = await this.bindings.findByConversation(run.conversationId);
    await this.bindings.upsert({
      conversationId: run.conversationId,
      ccSessionId: capturedSessionId,
      processId: processId ?? null,
      configHash: run.configHash,
      status: 'running',
      activeGenerationId: generationId,
      forkedFromConversationId: existing?.forkedFromConversationId ?? null,
      forkedFromSessionId: run.forkedFromSessionId,
      lastSeenAt: now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  async finish(generationId: string, status: 'completed' | 'failed' | 'aborted' | 'interrupted', errorCode?: string): Promise<void> {
    const run = await this.runs.findByGeneration(generationId);
    if (run === undefined) return;
    const now = new Date();
    await this.runs.update(generationId, {
      status, errorCode: errorCode ?? null, finishedAt: now, processId: null, lastSeenAt: now, updatedAt: now,
    });
    const binding = await this.bindings.findByConversation(run.conversationId);
    if (binding === undefined || binding.activeGenerationId !== generationId) return;
    await this.bindings.upsert({
      ...binding,
      processId: null,
      activeGenerationId: null,
      status: status === 'completed' || status === 'aborted' ? 'idle' : 'interrupted',
      lastSeenAt: now,
      updatedAt: now,
    });
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
