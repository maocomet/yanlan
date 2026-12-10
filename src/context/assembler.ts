import { timeSendPhase } from '../diagnostics/send-latency.js';
import { currentEpochHistory, filterEpochHistory, epochTriggerIds } from '../rotation/epoch.js';
import{fitAttachmentMessages}from'./attachment-reference.js';
import {AgentProfileRepository,MessageRepository,GenerationRepository,GenerationMessageLinkRepository,GenerationAttachmentLinkRepository,MessageAttachmentRepository,AttachmentAssetRepository,AttachmentDerivativeRepository,ToolCallRepository,GenerationEventRepository} from '../repository/index.js';
import type {DbClient} from '../db/db.js';
import type { NormalizedContentPart, NormalizedInputMessage } from '../runtime/types.js';
import {
  buildTriggerPartsByMessage,
  loadTriggerAttachments,
  validatePartsAgainstCapabilities,
  downgradeUnsupportedParts,
  type AttachmentPartsDeps,
} from './attachment-parts.js';
import { HistoryBuilder } from './history.js';
import { parseFrozenTimeContext, type FrozenTimeContextV1 } from './message-time.js';
import { MessageTimeStore } from './message-time-store.js';
import { DEFAULT_CONTEXT_TOKEN_BUDGET, truncateContext, estimateTokens,estimateMessageTokens } from './truncation.js';
import { TriggerSelector } from './trigger-selector.js';
import type { ContextAssembled, ContextAssembleInput } from './types.js';

/**
 * ContextAssembler（第三关 §6.8 / 顺序书 5.2）：输入 `{ agent_id, conversation_id, trigger_message_ids?, generation_id? }`
 * → 输出 `{ system_prompt, messages: NormalizedInputMessage[] }`（可直接喂 Chat Runtime）。
 *
 * 属 Chat Backend（硬约束 4）：Provider / External Runtime 不查库、不自行拼历史，
 * 只消费本组件的最终 Model Context。
 *
 * 流程：
 * 1. System Prompt ← `agent_profile.system_prompt`；
 * 2. Trigger（本轮要回答的消息）← TriggerSelector（自动 per-message 未答复判定 / 显式 message_ids）；
 * 3. 历史 ← HistoryBuilder（completed Generation 轮次因果重建）；
 * 4. 历史过滤：排除本轮 Trigger；全程按 `message_id` 去重（取因果最早的有效出现，消除
 *    "A → 旧 assistant → A → 旧 assistant" 式跨代重复）；
 * 5. 确定性截断（System Prompt / Trigger 必保留 + 最近有效因果历史）；
 *    **protected context（System Prompt + 全部 Trigger）超预算 → 抛 `ContextBudgetExceededError`**；
 * 6. 输出 = 历史（因果序） + Trigger（`is_trigger=true`）。
 *
 * @throws {ContextBudgetExceededError} 当 protected context 本身超过 tokenBudget（5.2 Review fail-closed）。
 */

/** ContextAssembler 依赖（窄接口，可注入真实仓储或测试 fake）。 */
export interface ContextAssemblerDeps {
  client?:DbClient;
  agentProfile: Pick<AgentProfileRepository, 'getByAgent'>;
  triggerSelector: TriggerSelector;
  historyBuilder: HistoryBuilder;
  /**
   * Gate 4a：附件装载（Trigger 消息的 `message_attachment` → content parts）。
   * 缺省未提供 → Trigger 无附件 parts（纯文本行为，与 v0.1 一致）。
   */
  attachmentParts?: AttachmentPartsDeps;
}

export class ContextAssembler {
  constructor(private readonly deps: ContextAssemblerDeps) {}

  /** Bind all context reads to the same edit/create transaction. */
  withClient(client:DbClient):ContextAssembler {
    return new ContextAssembler({client,agentProfile:new AgentProfileRepository(client),
      triggerSelector:new TriggerSelector({messages:new MessageRepository(client)}),
      historyBuilder:new HistoryBuilder({client,toolCalls:new ToolCallRepository(client),events:new GenerationEventRepository(client),generations:new GenerationRepository(client),links:new GenerationMessageLinkRepository(client),attachmentLinks:new GenerationAttachmentLinkRepository(client)}),
      ...(this.deps.attachmentParts ? {attachmentParts:{loadPlainText:this.deps.attachmentParts.loadPlainText,messageAttachments:new MessageAttachmentRepository(client),assets:new AttachmentAssetRepository(client),derivatives:new AttachmentDerivativeRepository(client)}} : {})});
  }
  async assemble(input: ContextAssembleInput): Promise<ContextAssembled> {
    const profile = await this.deps.agentProfile.getByAgent(input.agentId);
    const systemPrompt = profile?.systemPrompt ?? '';
    // 保守缺省：未知能力一律按不支持（附件本地快速失败，不向上游发请求，D4）。
    const caps = input.attachmentCapabilities ?? { image: false, file: false, audio: false };
    const model = input.model ?? 'unknown';

    const triggers = input.internalTrigger?[]:await this.deps.triggerSelector.select(input.conversationId, input.triggerMessageIds);
    const triggerIds = new Set(triggers.map((t) => t.id));

    // Gate 4a：Trigger 消息的附件（当前 `message_attachment` 状态 + 资源 + 派生）→ 有序 content parts。
    // 缺省未注入 attachmentParts → 无附件（纯文本向后兼容）。buildPartForAttachment 内部已按资源
    // 状态/模型能力抛 attachment_processing / attachment_invalid / attachment_too_large / unsupported_attachment。
    let triggerPartsByMessage: Map<string, NormalizedContentPart[]> | undefined;
    if (this.deps.attachmentParts !== undefined) {
      const data = await loadTriggerAttachments(
        this.deps.attachmentParts,
        triggers.map((t) => t.id),
        true, // Bounded, integrity-checked UTF-8 is text for both API and CLI.
        (input.tokenBudget??DEFAULT_CONTEXT_TOKEN_BUDGET)*4,
      );
      triggerPartsByMessage = buildTriggerPartsByMessage(data, caps, model, input.unsupportedAttachments === "placeholder");
    }

    const client = this.deps.client;
    const epoch = client ? await currentEpochHistory(client, input.conversationId) : null;
    const epochTriggers = client ? await timeSendPhase('epoch_trigger_query', () => epochTriggerIds(client, input.conversationId, epoch)) : undefined;
    const completeRounds = await this.deps.historyBuilder.build(input.conversationId, input.generationId, epochTriggers, epoch);
    const rounds = client ? await filterEpochHistory(client, input.conversationId, completeRounds, epoch) : completeRounds;
    // Recover old omitted text internally only, from the hash-verified original; no extra model tool.
    if(this.deps.attachmentParts?.loadPlainText){
      const parts=rounds.flatMap(r=>r.messages.flatMap(m=>m.parts??[])).filter((p):p is Extract<NormalizedContentPart,{type:'derived_text'}>=>p.type==='derived_text'&&!!p.metadata?.raw_file_reference);
      const assets=parts.length?await this.deps.attachmentParts.assets.listByIds([...new Set(parts.map(p=>p.attachmentId))]):[];
      for(const part of parts){if(part.type!=='derived_text')continue;const asset=assets.find(a=>a.id===part.attachmentId&&a.sha256===part.sha256);if(!asset)continue;
        const text=await this.deps.attachmentParts.loadPlainText(asset,(input.tokenBudget??DEFAULT_CONTEXT_TOKEN_BUDGET)*4);
        if(text&&!text.startsWith('[ATTACHMENT_REFERENCE ')){part.text=text;part.metadata={...part.metadata,raw_file_reference:false,content_omitted:false,restored_from_verified_original:true};}
      }
    }

    // 历史重建：按轮次因果序 + 排除本轮 Trigger + 按 message_id 去重（取因果最早）。
    // Gate 4a：历史消息附件 parts 从 `generation_attachment_link.snapshot.content_part` 冻结重建
    // （HistoryBuilder 已按 ordinal 归位），不被当前消息编辑 / 附件软删悄悄改写。
    const seen = new Set<string>();
    const historyRounds: NormalizedInputMessage[][] = [];
    const interrupted=new Map<string,typeof rounds[number]['messages'][number]>();
    for (const round of rounds) {
      const reused=round.messages.filter(m=>m.isTrigger&&triggerIds.has(m.messageId));
      if(reused.length&&input.retainInterruptedTriggerHistory&&['failed','aborted'].includes(round.status??'')){
        for(const old of reused){const current=triggers.find(t=>t.id===old.messageId);
          if(current?.content===(old.sourceContent??old.content))interrupted.set(old.messageId,old);
        }
        continue;
      }
      if(input.excludeTriggerRounds&&reused.length)continue;
      const msgs: NormalizedInputMessage[] = [];
      for (const h of round.messages) {
        if (triggerIds.has(h.messageId)) continue;
        if (seen.has(h.messageId)) continue;
        seen.add(h.messageId);
        msgs.push({
          messageId: h.messageId,
          role: h.role,
          ...(h.sourceContent !== undefined ? { sourceContent: h.sourceContent } : {}),
          ...(h.timeContext !== undefined ? { timeContext: h.timeContext } : {}),
          ...(h.historyAfter?{historyAfter:h.historyAfter}:{}),
          ...(h.recallReferences?{recallReferences:h.recallReferences}:{}),
          content: h.content,
          ...(h.parts !== undefined && h.parts.length > 0 ? { parts: (input.unsupportedAttachments === "placeholder" || input.unsupportedAttachments === "history-placeholder") ? downgradeUnsupportedParts(h.parts,caps,model) : h.parts } : {}),
          isTrigger: false,
        });
      }
      if (msgs.length > 0) historyRounds.push(msgs);
    }

    const triggerTimeById = this.deps.client && triggers.length > 0
      ? await new MessageTimeStore(this.deps.client).resolveAndFreezeUserMessages(
          input.conversationId,
          triggers.map((t) => t.id),
        )
      : new Map<string, FrozenTimeContextV1>();

    const triggerMessages: NormalizedInputMessage[] = triggers.map((t) => {
      const parts = triggerPartsByMessage?.get(t.id);
      const timeContext =
        interrupted.get(t.id)?.timeContext ??
        parseFrozenTimeContext((t as { timeContextV1?: unknown }).timeContextV1) ??
        triggerTimeById.get(t.id);
      return {
        messageId: t.id,
        role: 'user',
        sourceContent: interrupted.get(t.id)?.sourceContent ?? t.content,
        ...(timeContext !== undefined ? { timeContext } : {}),
        content:interrupted.get(t.id)?.content??t.content,
        ...(interrupted.get(t.id)?.historyAfter?{historyAfter:interrupted.get(t.id)!.historyAfter}:{}),
        ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
        isTrigger: true,
      };
    });

    if(input.internalTrigger)triggerMessages.push(input.internalTrigger);
    const budget = input.tokenBudget ?? DEFAULT_CONTEXT_TOKEN_BUDGET;
    const needsReferences=estimateTokens(systemPrompt)+[...historyRounds.flat(),...triggerMessages].reduce((n,m)=>n+estimateMessageTokens(m),0)>budget;
    const fittedRounds=historyRounds.map(r=>fitAttachmentMessages(r,input.sourceGenerationId??'legacy',budget,needsReferences));
    const fittedTriggers=fitAttachmentMessages(triggerMessages,input.sourceGenerationId??'legacy',budget,needsReferences);
    const { messages, droppedHistoryCount } = truncateContext({
      systemPrompt,
      historyRounds:fittedRounds,
      triggers:fittedTriggers,
      tokenBudget: budget,
    });

    // 发送前能力校验（§5.2）：最终 Model Context 全部 messages 的附件 parts 必须被模型接受。
    // 历史消息的图片/文件/音频（冻结快照）在模型不支持时同样快速失败——绝不静默丢弃。
    // 截断丢弃的历史不在上下文中，不参与校验（不会因丢弃项失败）。
    for (const m of messages) {
      if (m.parts !== undefined && m.parts.length > 0) {
        validatePartsAgainstCapabilities(m.parts, caps, model);
      }
    }

    return {
      systemPrompt,
      messages,
      triggerMessageIds: triggers.map((t) => t.id),
      truncatedCount: droppedHistoryCount,
      historyRounds:fittedRounds.filter(r=>r.some(m=>messages.includes(m))),
      contextMetadata:{droppedRounds:fittedRounds.filter(r=>!r.some(m=>messages.includes(m))).length,retainedRounds:fittedRounds.filter(r=>r.some(m=>messages.includes(m))).length,compressedAttachments:messages.flatMap(m=>m.parts??[]).filter(p=>p.type==='derived_text'&&p.metadata?.content_omitted===true).length},
    };
  }

  /**
   * Gate 7 final ContextAssembler pass: fit an independent untrusted reference into the global
   * context budget without weakening protected system+trigger semantics. Returned messages omit
   * the synthetic reference because generation_message_link requires real message FKs; the exact
   * fitted reference is frozen separately in runtime_snapshot and injected by lifecycle.
   */
  includeMemoryReference(
    assembled: ContextAssembled,
    referenceContent: string | undefined,
    tokenBudget = DEFAULT_CONTEXT_TOKEN_BUDGET,
  ): ContextAssembled & { memoryReference?: string; memoryContextTruncated: boolean } {
    const needsReferences=estimateTokens(assembled.systemPrompt)+assembled.messages.reduce((n,m)=>n+estimateMessageTokens(m),0)>tokenBudget;
    const refit=(m:NormalizedInputMessage[])=>fitAttachmentMessages(m,'legacy',tokenBudget,needsReferences);
    const triggers = refit(assembled.messages.filter((m) => m.isTrigger === true));
    const history = refit(assembled.messages.filter((m) => m.isTrigger !== true));
    const syntheticId = 'memory-reference';
    const grouped=assembled.historyRounds?.map(refit)??(history.length === 0 ? [] : [history]);
    const fitted = truncateContext({
      systemPrompt: assembled.systemPrompt,
      historyRounds: grouped,
      triggers,
      ...(referenceContent?{reference:{messageId:syntheticId,role:'user' as const,content:referenceContent,isTrigger:false}}:{}),
      tokenBudget,
    });
    return {
      ...assembled,
      messages: fitted.messages.filter((m) => m.messageId !== syntheticId),
      truncatedCount: assembled.truncatedCount + fitted.droppedHistoryCount,
      ...(fitted.reference !== undefined ? { memoryReference: fitted.reference.content } : {}),
      memoryContextTruncated: fitted.referenceTruncated,
      historyRounds:grouped.filter(r=>r.some(m=>fitted.messages.includes(m))),
      contextMetadata:{droppedRounds:(assembled.contextMetadata?.droppedRounds??0)+grouped.filter(r=>!r.some(m=>fitted.messages.includes(m))).length,retainedRounds:grouped.filter(r=>r.some(m=>fitted.messages.includes(m))).length,compressedAttachments:fitted.messages.flatMap(m=>m.parts??[]).filter(p=>p.type==='derived_text'&&p.metadata?.content_omitted===true).length},
    };
  }
}
