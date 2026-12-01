import type { DbClient, TransactionManager } from '../db/db.js';
import {
  KiroGenerationRunRepository as RunRepo,
  KiroSessionBindingRepository as BindingRepo,
  type KiroGenerationRunRepository,
  type KiroSessionBindingRepository,
} from '../repository/index.js';
import type { NormalizedInputMessage } from '../runtime/types.js';
import { computeKiroConfigHash, prepareAgentSteeringWorkspace } from './steering.js';

export interface FrozenKiroSessionPlan {
  mode: 'new' | 'load' | 'reuse';
  requestedSessionId?: string;
  cwd: string;
  configHash: string;
  clearActiveSession?: boolean;
  rebuildReason?: 'configuration_changed' | 'context_epoch_changed' | 'history_diverged' | 'retry';
  previousMessageId?: string | null;
}

export function planKiroSession(input: {
  binding:
    | {
        kiroSessionId: string | null;
        cwd: string;
        configHash: string;
        contextEpochId: string | null;
        lastMessageId: string | null;
        status: string;
      }
    | undefined;
  workspaceRoot: string;
  agentId: string;
  model: string;
  systemPrompt: string;
  currentEpochId: string | null;
  expectedPreviousMessageId: string | null;
  historyEditStamp?: string | null;
  isRetryOrRebuild?: boolean;
}): FrozenKiroSessionPlan {
  const { cwd } = prepareAgentSteeringWorkspace(input.workspaceRoot, input.agentId, input.systemPrompt);
  const configHash = computeKiroConfigHash({
    agentId: input.agentId,
    model: input.model,
    systemPrompt: input.systemPrompt,
    cwd,
    historyEditStamp: input.historyEditStamp,
  });

  if (input.isRetryOrRebuild) {
    return { mode: 'new', cwd, configHash, clearActiveSession: true, rebuildReason: 'retry' };
  }

  const b = input.binding;
  if (!b || !b.kiroSessionId || b.status === 'invalidated' || b.status === 'failed') {
    return { mode: 'new', cwd, configHash, clearActiveSession: b !== undefined };
  }
  if (b.configHash !== configHash || b.cwd !== cwd) {
    return {
      mode: 'new',
      cwd,
      configHash,
      clearActiveSession: true,
      rebuildReason: 'configuration_changed',
    };
  }
  if ((b.contextEpochId ?? null) !== (input.currentEpochId ?? null)) {
    return {
      mode: 'new',
      cwd,
      configHash,
      clearActiveSession: true,
      rebuildReason: 'context_epoch_changed',
    };
  }
  if ((b.lastMessageId ?? null) !== (input.expectedPreviousMessageId ?? null)) {
    return {
      mode: 'new',
      cwd,
      configHash,
      clearActiveSession: true,
      rebuildReason: 'history_diverged',
    };
  }

  return {
    mode: 'load',
    requestedSessionId: b.kiroSessionId,
    cwd,
    configHash,
    previousMessageId: b.lastMessageId ?? null,
  };
}

/**
 * Format bounded Yanlan frozen context into plain ACP V3 user prompt text:
 * - On continuation ('load' | 'reuse'): send ONLY the current trigger message(s) (delta).
 * - On fresh/rebuilt session ('new'): include bounded historical rounds before the trigger if present.
 */
export function buildKiroPromptText(
  messages: NormalizedInputMessage[],
  mode: 'new' | 'load' | 'reuse',
): string {
  const triggers = messages.filter((m) => m.isTrigger === true);
  const triggerText = (triggers.length > 0 ? triggers : messages.slice(-1))
    .map((m) => m.content)
    .filter((s) => s !== '')
    .join('\n\n');

  if (mode !== 'new') {
    return triggerText;
  }

  const history = messages.filter((m) => m.isTrigger !== true);
  if (history.length === 0) {
    return triggerText;
  }

  const historyLines = history
    .map((m) => {
      const label = m.role === 'assistant' ? 'Assistant' : m.role === 'system' ? 'Context' : 'User';
      return `[${label}]\n${m.content}`;
    })
    .join('\n\n');

  return `<conversation_history>\n${historyLines}\n</conversation_history>\n\n${triggerText}`;
}

export class KiroSessionCoordinator {
  constructor(
    private readonly tx: Pick<TransactionManager, 'tx'>,
    private readonly repoFactory: (client: DbClient) => {
      bindings: Pick<KiroSessionBindingRepository, 'captureIfActive' | 'finishIfActive'>;
      runs: Pick<KiroGenerationRunRepository, 'findByGeneration' | 'update'>;
    } = (client) => ({ bindings: new BindingRepo(client), runs: new RunRepo(client) }),
  ) {}

  async capture(
    generationId: string,
    resolvedSessionId: string,
    effectiveMode: 'new' | 'load' | 'reuse',
    pid: number | null,
  ): Promise<void> {
    await this.tx.tx(async (client) => {
      const { bindings, runs } = this.repoFactory(client);
      const run = await runs.findByGeneration(generationId);
      if (!run) throw new Error('kiro run not planned');
      const now = new Date();
      await runs.update(generationId, {
        sessionMode: effectiveMode,
        resolvedSessionId,
        status: 'running',
        lastSeenAt: now,
        updatedAt: now,
      });
      await bindings.captureIfActive(run.conversationId, generationId, {
        kiroSessionId: resolvedSessionId,
        processId: pid,
        configHash: run.configHash,
        status: 'busy',
        lastSeenAt: now,
        updatedAt: now,
      });
    });
  }

  async finish(
    generationId: string,
    status: 'completed' | 'failed' | 'aborted',
    options: {
      resolvedSessionId?: string | null;
      lastMessageId?: string | null;
      errorCode?: string | null;
      invalidateSession?: boolean;
    } = {},
  ): Promise<void> {
    await this.tx.tx(async (client) => {
      const { bindings, runs } = this.repoFactory(client);
      const run = await runs.findByGeneration(generationId);
      if (!run) return;
      const now = new Date();
      await runs.update(generationId, {
        status,
        ...(options.resolvedSessionId !== undefined ? { resolvedSessionId: options.resolvedSessionId } : {}),
        errorCode: options.errorCode ?? null,
        lastSeenAt: now,
        updatedAt: now,
      });
      await bindings.finishIfActive(run.conversationId, generationId, {
        ...(options.invalidateSession
          ? { kiroSessionId: null, status: 'invalidated' as const }
          : {
              ...(options.resolvedSessionId !== undefined ? { kiroSessionId: options.resolvedSessionId } : {}),
              status: status === 'completed' || status === 'aborted' ? ('idle' as const) : ('failed' as const),
            }),
        ...(options.lastMessageId !== undefined ? { lastMessageId: options.lastMessageId } : {}),
        processId: null,
        activeGenerationId: null,
        lastSeenAt: now,
        updatedAt: now,
      });
    });
  }
}
