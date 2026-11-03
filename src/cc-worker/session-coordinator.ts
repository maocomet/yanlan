import { createHash } from 'node:crypto';
import type { CcGenerationRunRepository, CcSessionBindingRepository } from '../repository/index.js';
import { CcGenerationRunRepository as RunRepo, CcSessionBindingRepository as BindingRepo } from '../repository/index.js';
import type { DbClient, TransactionManager } from '../db/db.js';
import type { CcSessionDirective } from './session.js';

export interface FrozenCcSessionPlan {
  mode: CcSessionDirective['mode'];
  requestedSessionId?: string;
  forkedFromSessionId?: string;
  configHash: string;
  /** Config rotation must clear the old active binding before the new session is captured. */
  clearActiveSession?: boolean;
  /** Private immutable pre-rotation binding, never returned by public DTOs. */
  previousBinding?:Record<string,unknown>;
  rebuildReason?:'configuration_changed'|'context_epoch_changed';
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
  if (binding?.configHash !== undefined && binding.configHash !== configHash) {
    return { mode: 'new', configHash, clearActiveSession: true,rebuildReason:'configuration_changed' };
  }
  const forkSource = forkedFromSessionId ?? (binding?.ccSessionId === null ? binding.forkedFromSessionId ?? undefined : undefined);
  if (forkSource !== undefined) {
    return { mode: 'fork', requestedSessionId: forkSource, forkedFromSessionId: forkSource, configHash };
  }
  if (binding?.ccSessionId !== null && binding?.ccSessionId !== undefined) {
    return { mode: 'resume', requestedSessionId: binding.ccSessionId, configHash };
  }
  return { mode: 'new', configHash };
}

export function activeSessionForPlan(plan: FrozenCcSessionPlan, currentSessionId: string | null | undefined): string | null {
  return plan.clearActiveSession === true ? null : currentSessionId ?? null;
}

export class CcSessionCoordinator {
  constructor(
    private readonly tx: Pick<TransactionManager, 'tx'>,
    private readonly repoFactory: (client: DbClient) => {
      bindings: Pick<CcSessionBindingRepository, 'captureIfActive' | 'finishIfActive'>;
      runs: Pick<CcGenerationRunRepository, 'findByGeneration' | 'update'>;
    } = (client) => ({ bindings: new BindingRepo(client), runs: new RunRepo(client) }),
  ) {}

  async capture(generationId: string, capturedSessionId: string, processId?: string): Promise<void> {
    await this.tx.tx(async (client) => {
      const { bindings, runs } = this.repoFactory(client);
      const run = await runs.findByGeneration(generationId);
      if (run === undefined) throw new Error('cc run not planned');
      if (run.sessionMode === 'resume' && run.requestedSessionId !== capturedSessionId) throw new Error('resumed CC session id changed unexpectedly');
      if (run.sessionMode === 'fork' && run.requestedSessionId === capturedSessionId) throw new Error('fork did not create a distinct CC session id');
      const now = new Date();
      const updatedRun = await runs.update(generationId, {
        capturedSessionId, processId: processId ?? null, status: 'running', startedAt: run.startedAt ?? now,
        lastSeenAt: now, updatedAt: now,
      });
      if (updatedRun === undefined) throw new Error('cc run disappeared during capture');
      const binding = await bindings.captureIfActive(run.conversationId, generationId, {
        ccSessionId: capturedSessionId, processId: processId ?? null, configHash: run.configHash,
        status: 'running', lastSeenAt: now, updatedAt: now,
      });
      if (binding === undefined) throw new Error('cc binding is no longer active for generation');
    });
  }

  async finish(generationId: string, status: 'completed' | 'failed' | 'aborted' | 'interrupted', errorCode?: string): Promise<void> {
    await this.tx.tx(async (client) => {
      const { bindings, runs } = this.repoFactory(client);
      const run = await runs.findByGeneration(generationId);
      if (run === undefined) return;
      const now = new Date();
      const updatedRun = await runs.update(generationId, {
        status, errorCode: errorCode ?? null, finishedAt: now, processId: null, lastSeenAt: now, updatedAt: now,
      });
      if (updatedRun === undefined) throw new Error('cc run disappeared during finish');
      await bindings.finishIfActive(run.conversationId, generationId, {
        processId: null, activeGenerationId: null,
        status: status === 'completed' || status === 'aborted' ? 'idle' : 'interrupted',
        lastSeenAt: now, updatedAt: now,
      });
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
