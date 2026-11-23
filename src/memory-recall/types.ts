export type MemoryRecallMode = 'auto' | 'manual' | 'off';

export interface MemoryRecallBudget {
  topK: number;
  maxItemChars: number;
  maxTotalChars: number;
  maxEstimatedTokens: number;
  timeoutMs: number;
  maxConcurrent: number;
}

export interface MemoryRecallConfig extends MemoryRecallBudget {
  mode: MemoryRecallMode;
  toolName: 'breath_search';
  toolVersion: string;
}

export interface FrozenMemoryDependency {
  id: string;
  kind: 'social_person';
  title?: string;
  section: 'SOCIAL_PERSON';
  memoryVersion: number;
  projectionHash: string;
  content: string;
  contentHash: string;
}

export interface FrozenMemoryItem {
  policy?: 'ALWAYS'|'RECALL';
  title?: string;
  section?: string;
  matchedKeyword?: string;
  personId?: string;
  eventId?: string;
  memoryVersion?: number;
  /** Private comparison stamp, never model prose. */
  projectionHash?: string;
  appendEpoch?: number;
  /** Backend-only Unicode offsets into this immutable candidate, never whole-memory delivery. */
  fragment?: { sourceHash: string; start: number; end: number };
  /** Linked person dependency bundled with a social_event so the pair counts as one user-visible unit. */
  dependencies?: FrozenMemoryDependency[];
  id: string;
  content: string;
  contentHash: string;
  truncated: boolean;
}

export type MemoryRecallStatus = 'disabled' | 'unsupported' | 'completed' | 'empty' | 'failed' | 'timeout';

export interface MemoryRecallSnapshot {
  /** Number omitted because an identical version remains in this request's effective history. */
  deduplicatedCount?: number;
  /** Safe bounded observations only; no query text, private bodies, credentials or vector values. */
  retrieval?: {algorithm:'hybrid-v1'|'recall-v1'|'classic_keyword';mode:'active';reason:string;keywordCount:number;vectorCount:number;candidateCount:number;elapsedMs:number;estimatedTokens?:number;injectedCount?:number;inputTokens?:number|null};
  schemaVersion: 1;
  initializationGenerationId?: string;
  initializedThisGeneration?: boolean;
  mode: MemoryRecallMode;
  query: string | null;
  normalizedQuery: string | null;
  queryHash: string | null;
  toolName: 'breath_search' | 'managed_memory';
  toolVersion: string;
  bridgeVersion: string;
  requestedAt: string;
  completedAt: string;
  status: MemoryRecallStatus;
  budget: MemoryRecallBudget;
  items: FrozenMemoryItem[];
  truncated: boolean;
  contextTruncated: boolean;
  /** Exact backend-only reference submitted to ContextAssembler/runtime; never returned by public DTO. */
  renderedReference?: string;
  /** Managed memory prompt sections, frozen once; absent on historical/OB snapshots. */
  promptSections?: { always: string; recall: string };
  failureCode?: string;
}

export interface MemoryRecallRequest {
  /** Internal, metadata-only observation; never serialized into memory text. */
  generationId?: string;
  cutoff?: { asOf: Date | string; excludeGenerationId?: string; allowHistoricalReconstruction?: boolean };
  poolForDedup?: boolean;
  includeAlways?: boolean;
  fullAlways?: boolean;
  agentId: string;
  conversationId: string;
  modeConfig: unknown;
  triggerText: string;
  manualQuery?: string;
  toolDeclarations: Array<{
    name: string;
    tool_kind?: 'builtin' | 'mcp';
    mcp_server_id?: string;
    read_only_hint?: boolean;
    parameters?: unknown;
  }>;
}
