import { startSendPhase } from '../diagnostics/send-latency.js';
import { currentEpochHistory, type EpochHistoryBoundary } from '../rotation/epoch.js';
import {sql} from 'drizzle-orm';
import type {DbClient} from '../db/db.js';
import {toolboxHistory} from '../toolbox/core.js';
import{deliveredRecallEntries}from'./recall-dedup.js';
import{wakeupMessage}from'../wakeup/trigger.js';
import type {
  GenerationAttachmentLinkRepository, GenerationAttachmentLinkRow,
  GenerationMessageLinkRepository,
  GenerationRepository,ToolCallRepository,GenerationEventRepository,
} from '../repository/index.js';
import {withMemoryReference} from './memory-reference.js';
import { parseFrozenTimeContext, type FrozenTimeContextV1 } from './message-time.js';
import { isRealUserMessageMeta, MessageTimeStore } from './message-time-store.js';
import{buildToolTranscript,modelToolResult,type ToolTranscript}from'./tool-transcript.js';
import type {RuntimeSnapshot} from '../chat/types.js';
import { buildPartsFromFrozenLinks } from './attachment-parts.js';
import type { HistoryRound } from './types.js';

/** generation_attachment_link.snapshot 冻结结构（`content_part` 原样冻结；见 attachment-parts.ts）。 */
export type { FrozenAttachmentSnapshot } from './attachment-parts.js';

/**
 * HistoryBuilder：按 completed Generation **轮次**恢复 Historical Context 因果顺序
 * （第三关 §6.8 / 顺序书 5.2；不按 conversation_seq 物理顺序）。
 *
 * 规则（顺序书 5.2）：
 * - 每轮只取该 Generation 的 `is_trigger=true` input links + 全部 output links
 *   （"本轮真正的新消息 + 对应回复"），`seq_in_generation` 保序；
 * - **绝不**把该 Generation 的 `is_trigger=false` input snapshot 再次加入下一轮历史
 *   （那是"本轮实际看到什么"的审计事实，不是新一轮上下文）；
 * - 排除已软删消息（link 带出 message 当前 `deleted_at`）。
 *
 * 全程按 `message_id` 去重、排除本轮 Trigger 属 assembler 职责（有完整视图）。
 */

/** HistoryBuilder 依赖的仓储窄接口（可注入真实仓储或测试 fake）。 */
export interface HistoryBuilderDeps {
  client?:DbClient;
  toolCalls?: Pick<ToolCallRepository, 'listByGeneration'> & Partial<Pick<ToolCallRepository, 'listHistoryByGenerations'>>;
  events?: Pick<GenerationEventRepository, 'listAfter'> & Partial<Pick<GenerationEventRepository, 'listHistoryByGenerations'>>;
  generations: Pick<GenerationRepository, 'listCompletedByConversation'> & Partial<Pick<GenerationRepository, 'listHistoryByConversation'>>;
  links: Pick<GenerationMessageLinkRepository, 'listContextLinksByGeneration'> & Partial<Pick<GenerationMessageLinkRepository, 'listContextLinksByGenerations'>>;
  /**
   * Gate 4a：`generation_attachment_link`（每 Generation 的附件快照）。提供时按冻结
   * `snapshot.content_part` 重建消息附件 parts（历史不被当前附件状态悄悄改写）；未提供 → 纯文本历史。
   */
  attachmentLinks?: Pick<GenerationAttachmentLinkRepository, 'listByGeneration'> & Partial<Pick<GenerationAttachmentLinkRepository, 'listByGenerations'>>;
}

const HISTORY_BATCH_SIZE = 64;

function groupByGeneration<Row extends { generationId: string }>(rows: Row[]): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.generationId);
    if (group) group.push(row);
    else groups.set(row.generationId, [row]);
  }
  return groups;
}

export class HistoryBuilder {
  constructor(private readonly deps: HistoryBuilderDeps) {}

  /**
   * 恢复该会话过去 **completed** Generation 的因果历史（旧轮在前）。
   * `excludeGenerationId` 防御排除指定 Generation（其 link 不计入历史）。
   */
  async build(
    conversationId: string, excludeGenerationId?: string, triggerIds?: string[], boundary?: EpochHistoryBoundary | null,
  ): Promise<HistoryRound[]> {
    const epoch = boundary === undefined && this.deps.client
      ? await currentEpochHistory(this.deps.client, conversationId)
      : boundary;
    const buildPhase = startSendPhase('history_build');
    const rounds: HistoryRound[] = [];
    const timeStore = this.deps.client ? new MessageTimeStore(this.deps.client) : null;
    for await (const { generation: g, links, visibleLinks, frozenMessages, backfilledUserTimes, attachments, storedCalls, events } of this.loadHistory(conversationId, timeStore, excludeGenerationId, triggerIds, epoch)) {
      const partsByMessage = this.partsByMessage(g.id, attachments);
      const firstTrigger=links.find(l=>l.isTrigger)?.messageId;
      const lastTrigger=links.findLast(l=>l.isTrigger)?.messageId;
      const snapshot = g.runtimeSnapshot as RuntimeSnapshot;
      const callPrefix = snapshot.runtime_type === 'kiro-cli' && g.status !== 'completed'
        ? undefined
        : snapshot.call_event_prefix;
      const reading = snapshot.reading;
      // A P3 child can be moved back to the queue before ACP dispatch.
      // Only a successful turn or recorded tool outcome belongs in its replay history.
      if (reading && snapshot.runtime_type === 'kiro-cli' && g.status !== 'completed' && !storedCalls?.length) continue;
      if(reading?.sharedConversation&&reading.kind==='finish')continue;
      const wake=(g.runtimeSnapshot as RuntimeSnapshot).wakeup;
      const hiddenWake=!!wake&&(g.status!=='completed'||links.filter(l=>l.direction==='output').every(l=>l.messageHidden===true));
      const recall=(g.runtimeSnapshot as RuntimeSnapshot).memory_recall;
      const reference=recall?.renderedReference;
      const recallReferences=deliveredRecallEntries(recall,g);
      const messages:import('./types.js').HistoryMessage[] = visibleLinks
        .map((l) => {
          const parts = partsByMessage.get(l.messageId);
          const frozenMsg = frozenMessages.get(l.messageId);
          const isUserRole = l.roleSnapshot !== 'assistant';
          const timeContext = isUserRole
            ? (parseFrozenTimeContext(frozenMsg?.timeContext) ??
               parseFrozenTimeContext(l.messageTimeContextV1) ??
               backfilledUserTimes.get(l.messageId))
            : undefined;
          const contentWithCallPrefix =
            l.isTrigger && l.messageId === firstTrigger && callPrefix
              ? `${callPrefix}\n\n${l.contentSnapshot}`
              : l.contentSnapshot;
          const base={
            sourceContent:frozenMsg?.sourceContent??l.contentSnapshot,
            ...(timeContext ? { timeContext } : {}),
            messageId: l.messageId,
            role: l.roleSnapshot === 'assistant' ? ('assistant' as const) : ('user' as const),
            content: contentWithCallPrefix,
            ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
            isTrigger: l.isTrigger,
            seqInGeneration: l.seqInGeneration,
          };
          return l.messageId===lastTrigger&&reference?{...withMemoryReference(base,reference),recallReferences}:base;
        });
      if(reading){const trigger=(g.runtimeSnapshot as RuntimeSnapshot).context_messages?.find(m=>m.messageId==='reading-trigger:'+reading.workId);if(trigger)messages.unshift({...structuredClone(trigger),recallReferences,sourceContent:trigger.content,isTrigger:true,seqInGeneration:0});}
      if(wake){
        const frozen=(g.runtimeSnapshot as RuntimeSnapshot).context_messages?.find(m=>m.messageId==='wakeup:'+wake.runId)??wakeupMessage(wake);
        const wakeTimeContext =
          parseFrozenTimeContext(frozen.timeContext) ??
          parseFrozenTimeContext(wake.timeContext) ??
          (timeStore && wake.runId && wake.actualAt
            ? await timeStore.resolveAndFreezeWakeup(conversationId, wake.runId, wake.actualAt, snapshot.runtime_type === 'kiro-cli' ? wake.timezone : undefined)
            : undefined);
        const content=frozen.content+(hiddenWake?'\n[Historical background execution '+g.status+'; no visible reply was delivered. Any following tool results are historical outcomes, not a new human request.]':'');
        messages.unshift({...structuredClone(frozen),...(wakeTimeContext?{timeContext:wakeTimeContext}:{}),content,role:'system',recallReferences,sourceContent:content,isTrigger:true,seqInGeneration:0});
      }
      let transcript=g.contextTranscript?structuredClone(g.contextTranscript as ToolTranscript):null;
      if(transcript&&storedCalls){const byId=new Map(storedCalls.map(c=>[c.id,c]));transcript.pieces=transcript.pieces.map(p=>{const c=p.role==='tool'?byId.get(p.toolCallId):undefined;return c?.status==='completed'&&p.role==='tool'?{...p,content:modelToolResult(toolboxHistory(c.toolName,c.arguments,c.result),c.id)}:p;});}
      if(!transcript&&this.deps.toolCalls){
        const calls=storedCalls??[];
        if(calls.length){
          transcript=buildToolTranscript(calls.map(c=>({id:c.id,tool_name:c.toolName,arguments:c.arguments,status:c.status,result:c.result,error_detail:c.errorDetail,model_result:c.modelResult})),events.map(e=>({event_type:e.eventType,payload:e.payload,seq:e.seq})),g.status);
          if(!events.some(e=>e.eventType==='message.completed'||e.eventType==='text.delta'||e.eventType==='message.delta'))for(const m of messages.filter(m=>m.role==='assistant'))transcript.pieces.push({role:'assistant',content:m.content,toolCalls:[]});
        }
      }
      // Silent/failed/cancelled execution must not turn hidden assistant prose into delivered history.
      // Keep actual tool calls/results, including failures, without re-executing them.
      if(hiddenWake&&transcript)transcript.pieces=transcript.pieces.filter(p=>p.role==='tool'||p.toolCalls.length>0).map(p=>p.role==='assistant'?{...p,content:''}:p);
      if(transcript?.schemaVersion===1&&transcript.pieces.length){
        const trigger=messages.findLast(m=>m.isTrigger);
        if(trigger){Object.assign(trigger,{historyAfter:transcript.pieces});rounds.push({...(reading?.sharedConversation?{sharedReading:true,readingTaskId:reading.taskId,contextEpochId:(g.runtimeSnapshot as RuntimeSnapshot).context_epoch_id??undefined}:{}),...(wake?{wakeup:true,contextEpochId:(g.runtimeSnapshot as RuntimeSnapshot).context_epoch_id??undefined,wakeupAt:wake.actualAt}:{}),visibleMessageIds:links.filter(l=>l.messageDeletedAt===null&&l.messageHidden!==true).map(l=>l.messageId),createdAt:g.createdAt.toISOString(),status:g.status,generationId:g.id,messages:messages.filter(m=>m.role!=='assistant')});}
      }else rounds.push({...(reading?.sharedConversation?{sharedReading:true,readingTaskId:reading.taskId,contextEpochId:(g.runtimeSnapshot as RuntimeSnapshot).context_epoch_id??undefined}:{}),...(wake?{wakeup:true,contextEpochId:(g.runtimeSnapshot as RuntimeSnapshot).context_epoch_id??undefined,wakeupAt:wake.actualAt}:{}),visibleMessageIds:links.filter(l=>l.messageDeletedAt===null&&l.messageHidden!==true).map(l=>l.messageId), createdAt:g.createdAt.toISOString(),status:g.status,generationId: g.id, messages });
    }
    if(this.deps.client){
      const visibleSummary = sql`m.conversation_id = ${conversationId} AND m.source_event->>'kind' = 'reading_summary'
        AND m.role = 'assistant' AND m.deleted_at IS NULL AND NOT m.hidden`;
      const summaryFields = sql`m.id, m.content, m.conversation_seq, m.created_at, m.source_event->>'task_id' AS task_id`;
      const summaries = (await this.deps.client.execute<{
        id: string; content: string; conversation_seq: number; created_at: Date; task_id: string;
      }>(epoch ? sql`
        SELECT ${summaryFields} FROM message m
        WHERE ${visibleSummary} AND m.conversation_seq > ${epoch.boundary_user_seq}
        UNION ALL
        SELECT ${summaryFields} FROM message m
        WHERE ${visibleSummary} AND m.conversation_seq <= ${epoch.boundary_user_seq}
          AND m.id = ANY(${sql.param(epoch.basis_message_ids)}::text[])
        ORDER BY conversation_seq
      ` : sql`SELECT ${summaryFields} FROM message m WHERE ${visibleSummary} ORDER BY m.conversation_seq`)).rows;
      for(const m of summaries)rounds.push({generationId:'reading-summary:'+m.id,createdAt:new Date(m.created_at).toISOString(),readingSummary:{messageId:m.id,seq:m.conversation_seq},readingTaskId:m.task_id,visibleMessageIds:[m.id],status:'completed',messages:[{messageId:m.id,role:'assistant',content:m.content,isTrigger:false,seqInGeneration:0}]});
      rounds.sort((a,b)=>(a.createdAt??'').localeCompare(b.createdAt??''));
    }
    buildPhase?.(rounds.length);
    return rounds;
  }

  private async *loadHistory(
    conversationId: string, timeStore: MessageTimeStore | null, excludeGenerationId?: string,
    triggerIds?: string[], epoch?: EpochHistoryBoundary | null,
  ) {
    const { generations, links, attachmentLinks, toolCalls, events } = this.deps;
    const queryPhase = startSendPhase('history_candidates_and_snapshot_query');
    const history = await (generations.listHistoryByConversation
      ? generations.listHistoryByConversation(conversationId, triggerIds, epoch)
      : generations.listCompletedByConversation(conversationId, triggerIds));
    queryPhase?.(history.length);
    const included = history.filter(g => g.id !== excludeGenerationId);
    for (let offset = 0; offset < included.length; offset += HISTORY_BATCH_SIZE) {
      const batch = included.slice(offset, offset + HISTORY_BATCH_SIZE);
      const ids = batch.map(g => g.id);
      const messageRows = await (links.listContextLinksByGenerations?.(ids)
        ?? Promise.all(ids.map(id => links.listContextLinksByGeneration(id))).then(rows => rows.flat()));
      const attachmentPhase = startSendPhase('history_attachment_query');
      const attachmentRows = await (attachmentLinks?.listByGenerations?.(ids)
        ?? (attachmentLinks ? Promise.all(ids.map(id => attachmentLinks.listByGeneration(id))).then(rows => rows.flat()) : []));
      attachmentPhase?.(attachmentRows.length);
      const toolRows = await (toolCalls?.listHistoryByGenerations?.(ids)
        ?? (toolCalls ? Promise.all(ids.map(id => toolCalls.listByGeneration(id))).then(rows => rows.flat().filter(c => !c.parentCallId)) : []));
      const messagesByGeneration = groupByGeneration(messageRows);
      const attachmentsByGeneration = groupByGeneration(attachmentRows);
      const callsByGeneration = groupByGeneration(toolRows);
      const legacyIds = batch.filter(g => !g.contextTranscript && callsByGeneration.has(g.id)).map(g => g.id);
      const legacyEvents = await (events?.listHistoryByGenerations?.(legacyIds)
        ?? (events ? Promise.all(legacyIds.map(id => events.listAfter(id, 0))).then(rows => rows.flat()) : []));
      const eventsByGeneration = groupByGeneration(legacyEvents);
      const rounds = batch.map(generation => {
        const snapshot = generation.runtimeSnapshot as RuntimeSnapshot;
        const links = messagesByGeneration.get(generation.id) ?? [];
        links.sort((a, b) => Number(!a.isTrigger) - Number(!b.isTrigger) || a.seqInGeneration - b.seqInGeneration);
        const visibleLinks = links.filter(l => l.messageDeletedAt === null && (!snapshot.wakeup || l.messageHidden !== true));
        const frozenMessages = new Map((snapshot.context_messages ?? []).map(m => [m.messageId, m]));
        return { generation, links, visibleLinks, frozenMessages };
      });
      const missingTimeIds = timeStore ? rounds.flatMap(({ visibleLinks, frozenMessages }) =>
        visibleLinks.filter(l => l.roleSnapshot !== 'assistant'
          && isRealUserMessageMeta({
            authorKind: l.messageAuthorKind, role: 'user', hidden: l.messageHidden, sourceEvent: l.messageSourceEvent,
          })
          && !parseFrozenTimeContext(frozenMessages.get(l.messageId)?.timeContext)
          && !parseFrozenTimeContext(l.messageTimeContextV1)).map(l => l.messageId)
      ) : [];
      const backfilledUserTimes = timeStore && missingTimeIds.length > 0
        ? await timeStore.resolveAndFreezeUserMessages(conversationId, missingTimeIds)
        : new Map<string, FrozenTimeContextV1>();
      for (const round of rounds) {
        const id = round.generation.id;
        yield {
          ...round,
          backfilledUserTimes,
          attachments: attachmentsByGeneration.get(id) ?? [],
          storedCalls: toolCalls ? callsByGeneration.get(id) ?? [] : undefined,
          events: eventsByGeneration.get(id) ?? [],
        };
      }
    }
  }

  private partsByMessage(generationId: string, links: GenerationAttachmentLinkRow[]) {
    const parts = buildPartsFromFrozenLinks(links);
    for (const list of parts.values()) {
      for (const part of list) {
        if (part.type === 'derived_text') {
          part.metadata = { ...part.metadata, source_generation_id: part.metadata?.source_generation_id ?? generationId };
        }
      }
    }
    return parts;
  }
}
