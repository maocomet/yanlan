// 5.2 ContextAssembler 统一出口（第三关 §6.8 / 顺序书 5.2）。
export { ContextAssembler } from './assembler.js';
export type { ContextAssemblerDeps } from './assembler.js';
export { TriggerSelector } from './trigger-selector.js';
export type { TriggerSelectorDeps } from './trigger-selector.js';
export { HistoryBuilder } from './history.js';
export type { HistoryBuilderDeps } from './history.js';
export {
  DEFAULT_CONTEXT_TOKEN_BUDGET,
  estimateContentPartTokens,
  estimateMessageTokens,
  estimateTokens,
  truncateContext,
} from './truncation.js';
export type { TruncateInput, TruncateOutput } from './truncation.js';
export { ContextBudgetExceededError } from './errors.js';
export {
  buildPartsFromFrozenLinks,
  buildTriggerPartsByMessage,
  loadTriggerAttachments,
  validatePartsAgainstCapabilities,
} from './attachment-parts.js';
export type { AttachmentPartsDeps, FrozenAttachmentSnapshot } from './attachment-parts.js';
export type {
  ContextAssembleInput,
  ContextAssembled,
  HistoryMessage,
  HistoryRound,
} from './types.js';
