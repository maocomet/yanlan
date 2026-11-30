import type { AdapterEventSink, RuntimeToolDeclaration, ToolExecutor } from '../runtime/types.js';

export interface BridgeGenerationContext {
  generationId: string;
  agentId: string;
  conversationId?: string;
  interactive?: boolean;
  tools: readonly RuntimeToolDeclaration[];
  executor: ToolExecutor;
  sink: AdapterEventSink;
  signal: AbortSignal;
  calls: Map<string, BridgeCallRecord>;
}

export interface BridgeCallRecord {
  fingerprint: string;
  promise: Promise<BridgeToolCallResult>;
}

export interface BridgeToolCallResult {
  status: 'completed' | 'failed';
  result?: unknown;
  error?: { code: string; message: string };
}

/** In-process capability registry. Context exists only while the matching Generation is active. */
export class BridgeGenerationRegistry {
  private readonly active = new Map<string, BridgeGenerationContext>();

  register(input: Omit<BridgeGenerationContext, 'calls'>): void {
    if (this.active.has(input.generationId)) throw new Error('bridge generation context already active');
    this.active.set(input.generationId, { ...input, calls: new Map() });
  }

  get(generationId: string): BridgeGenerationContext | undefined { return this.active.get(generationId); }
  unregister(generationId: string): void { this.active.delete(generationId); }
}
