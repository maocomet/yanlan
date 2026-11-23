import { sql } from 'drizzle-orm';
import { MemoryRetrievalService, fail } from '../service.js';
import { ManagedMemoryService } from '../../managed-memory/service.js';
import { AppError } from '../../errors/AppError.js';
import { digest } from '../projection.js';
import { recallCandidatePages, recallCandidate, recallCandidateStamps } from '../candidates.js';
import type { Candidate, ExperimentInput } from '../scoring-experiment/types.js';
import type { ShadowOutcome } from '../scoring-experiment/experiment.js';
import { shadowSource,reviewerSourceProof,type ReviewerExecutionMode } from './source.js';
import { ReviewerError, parseReview, type ReviewerRunner, type ReviewInput, type ReviewResult } from './core.js';
import { REVIEWER_POLICY_VERSION } from './policy.js';
import { currentVector } from './vector.js';
import { scorePagedCorpus, type CandidateEvidence } from './scoring.js';
import { reviewBatches } from './batches.js';
import { bundleAndCapRecallUnits } from './units.js';
import { MAX_RECALL_UNITS } from '../../context/recall-epoch-ledger.js';
import { resolveContextBudget } from '../../context/budget.js';
import { ProviderModelRepository } from '../../repository/index.js';
import type { DbClient } from '../../db/db.js';

const DETERMINISTIC_BATCH_ERRORS = new Set([
 'reviewer_invalid_json',
 'reviewer_invalid_schema',
 'reviewer_invalid_ids',
 'reviewer_output_exhausted',
 'reviewer_unexpected_tool',
 'reviewer_rate_limit',
 'reviewer_provider_failed',
 'reviewer_provider_overloaded',
 'reviewer_provider_unconfigured',
 'reviewer_empty_response',
 'reviewer_context_budget_exceeded',
 'reviewer_context_limit',
 'reviewer_source_changed',
 'reviewer_model_unavailable',
 'reviewer_model_changed',
]);

export interface ReviewerConfig extends Record<string,unknown>{agent_id:string;version:number;mode:'off'|'shadow';consent:boolean;fingerprint:string|null;daily_requests:number;daily_tokens:number}
export class RecallReviewerService {
 readonly enabled=new Set<string>();private controllers=new Map<string,AbortController>();
 constructor(readonly retrieval:MemoryRetrievalService,readonly runner:ReviewerRunner,_legacyScorer?:(input:ExperimentInput,signal:AbortSignal)=>Promise<ShadowOutcome>){void _legacyScorer;}
 get db(){return this.retrieval.db;}
 observe(_agent:string,_generationId:string,_keyword:string[],_vector:string[]){void _agent;void _generationId;void _keyword;void _vector;/* Frozen snapshots provide legacy comparison; no expiring process-local corpus. */}
 async config(agent:string,db:DbClient=this.db):Promise<ReviewerConfig>{return(await db.execute<ReviewerConfig>(sql`SELECT * FROM memory_reviewer_config_v1 WHERE agent_id=${agent}`)).rows[0]??{agent_id:agent,version:0,mode:'off',consent:false,fingerprint:null,daily_requests:20,daily_tokens:40000};}
 async view(agent:string,before=''){
  if(typeof before!=='string'||before.length>100)fail('记录分页标识无效');
  await this.retrieval.assertAgent(agent);const c=await this.config(agent),formal=await this.retrieval.config(agent),r=await this.retrieval.resolved('reviewer'),e=await this.retrieval.resolved('embedding');
  const recent=(await this.db.execute(sql`SELECT generation_id,(SELECT conversation_id FROM generation WHERE id=generation_id) conversation_id,status,execution_mode,metrics,created_at,updated_at FROM memory_reviewer_run_v1 WHERE agent_id=${agent} AND (${before}='' OR (created_at,generation_id)<(SELECT created_at,generation_id FROM memory_reviewer_run_v1 WHERE generation_id=${before} AND agent_id=${agent})) ORDER BY created_at DESC,generation_id DESC LIMIT 11`)).rows;
  const summary=(await this.db.execute(sql`SELECT count(*)::int runs,count(*) FILTER(WHERE status='completed')::int reviewed,count(*) FILTER(WHERE status='completed' AND metrics->>'reason'='empty')::int empty,count(*) FILTER(WHERE status='failed')::int failed FROM memory_reviewer_run_v1 WHERE agent_id=${agent}`)).rows[0];
  const index=(await this.db.execute(sql`SELECT state,count(*)::int n FROM memory_recall_embedding_v3 WHERE agent_id=${agent} GROUP BY state`)).rows;
  return{index,config:c,formal_mode:formal.mode==='active'?'v1':'classic',retrieval_version:formal.version,model:r?{name:r.connection.name,model:r.model.selection!.model,fingerprint:r.fingerprint}:null,state:c.mode==='off'&&formal.mode!=='active'?'off':r?'ready':(await this.retrieval.model('reviewer')).selection?'model_unavailable':'model_unconfigured',embedding_state:e?await this.retrieval.vectorAvailable()?'available':'vector_unavailable':'model_unconfigured',recent:recent.slice(0,10),next_cursor:recent.length>10?(recent[9] as {generation_id:string}).generation_id:null,summary,active_supported:true};
 }
 async save(agent:string,input:{version:number;mode:string;formal_mode?:string;retrieval_version?:number;consent?:boolean;fingerprint?:string|null;daily_requests?:number;daily_tokens?:number;output_policy?:string}){
  if(!input||!Number.isInteger(input.version)||input.version<0||!['off','shadow'].includes(input.mode)||input.formal_mode!==undefined&&!['classic','v1'].includes(input.formal_mode))fail('召回设置无效');
  await this.db.transaction(async db=>{
   await db.execute(sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`);await this.retrieval.assertAgent(agent,db);
   const old=await this.config(agent,db);if(old.version!==input.version)throw new AppError('version_conflict',{message:'设置已变化，请重新读取后保存'});
   if(input.formal_mode!==undefined){
    const previous=await this.retrieval.config(agent,db);
    if(input.retrieval_version!==previous.version)throw new AppError('version_conflict',{message:'召回方式已变化，请重新读取'});
    await db.execute(sql`INSERT INTO memory_retrieval_config_v2(agent_id,mode) VALUES(${agent},${input.formal_mode==='v1'?'active':'off'}) ON CONFLICT(agent_id) DO UPDATE SET mode=excluded.mode,version=memory_retrieval_config_v2.version+1,updated_at=now()`);
   }
   // Legacy consent/limits are retained as historical configuration, never used as permission.
   await db.execute(sql`INSERT INTO memory_reviewer_config_v1(agent_id,mode) VALUES(${agent},${input.mode}) ON CONFLICT(agent_id) DO UPDATE SET mode=excluded.mode,version=memory_reviewer_config_v1.version+1,updated_at=now()`);
  });
  for(const row of (await this.db.execute<{generation_id:string}>(sql`SELECT generation_id FROM memory_reviewer_run_v1 WHERE agent_id=${agent} AND status='running'`)).rows){if(input.mode==='off'&&(await this.retrieval.config(agent)).mode!=='active')this.cancel(row.generation_id);}
  return this.view(agent);
 }
 async permitted(agent:string,_expected?:ReviewerConfig,db:DbClient=this.db){
  const c=await this.config(agent,db),formal=await this.retrieval.config(agent,db),r=await this.retrieval.resolved('reviewer',db);
  await this.retrieval.assertAgent(agent,db);
  if((await new ManagedMemoryService(db).settings(agent)).memory!=='managed')throw new ReviewerError('reviewer_memory_disabled');
  if(c.mode!=='shadow'&&formal.mode!=='active')throw new ReviewerError('reviewer_disabled');
  if(!r)throw new ReviewerError((await this.retrieval.model('reviewer',db)).selection?'reviewer_model_unavailable':'reviewer_model_unconfigured');
  return{c,r};
 }
 /** Compatibility/test helper. Live retrieval uses scorePagedCorpus and never collects bodies here. */
 async corpus(agent:string,signal?:AbortSignal):Promise<Candidate[]>{const out:Candidate[]=[];for await(const page of recallCandidatePages(this.db,agent,signal))out.push(...page);return out;}
 async validate(id:string,agent:string,epoch:string|null,lease:string,signal:AbortSignal,expectedSourceKey?:string){
  if(signal.aborted)throw new ReviewerError('reviewer_cancelled');
  const rows=await this.db.execute<{execution_mode:ReviewerExecutionMode}>(sql`SELECT r.execution_mode FROM memory_reviewer_run_v1 r JOIN generation g ON g.id=r.generation_id JOIN conversation c ON c.id=g.conversation_id AND c.agent_id=g.agent_id JOIN ai_actor a ON a.id=g.agent_id WHERE r.generation_id=${id} AND r.agent_id=${agent} AND r.status='running' AND r.lease_token=${lease} AND c.deleted_at IS NULL AND c.internal_task_id IS NULL AND a.status='active' AND (r.execution_mode='shadow' AND g.status='completed' OR r.execution_mode='active' AND g.status IN ('pending','running') AND c.current_epoch_id IS NOT DISTINCT FROM ${epoch}) AND g.status IN ('pending','running','completed') AND NOT EXISTS(SELECT 1 FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=g.id AND l.direction='input' AND l.is_trigger AND (m.deleted_at IS NOT NULL OR m.hidden OR coalesce(m.edited_at>g.created_at,false)))`);
  if(!rows.rows.length)throw new ReviewerError('reviewer_source_changed',{source_reason:'lease_generation_or_active_epoch_changed'});
  const proof=await reviewerSourceProof(this.db,id,agent,rows.rows[0]!.execution_mode);
  if(expectedSourceKey&&proof.sourceKey!==expectedSourceKey)throw new ReviewerError('reviewer_source_changed',{source_reason:'frozen_proof_changed'});
 }
 async run(id:string,agent:string,expected:ReviewerConfig,lease:string,signal:AbortSignal){
  const started=Date.now(),allowed=await this.permitted(agent,expected);
  const job=(await this.db.execute<{source_snapshot:Awaited<ReturnType<typeof shadowSource>>|null;execution_mode:ReviewerExecutionMode}>(sql`SELECT source_snapshot,execution_mode FROM memory_reviewer_run_v1 WHERE generation_id=${id} AND lease_token=${lease}`)).rows[0];
  if(!job)throw new ReviewerError('reviewer_cancelled');
  const source = job.source_snapshot ?? await shadowSource(this.db, id, agent, job.execution_mode);
  const cutoffAt = source.cutoffAt ?? (source.g.created_at ? new Date(source.g.created_at).toISOString() : undefined);
  const cutoff = cutoffAt || id ? { asOf: cutoffAt, excludeGenerationId: id, allowHistoricalReconstruction: job.execution_mode === 'shadow' } : undefined;
  const scopeWithCutoff = {
   ...source.scope,
   ...(cutoff ? { cutoff: { asOf: cutoffAt, excludeGenerationId: id } } : {}),
  };
  // Source is frozen once. Subsequent messages/selections elsewhere do not change this job.
  if (!job.source_snapshot) await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET source_snapshot=${JSON.stringify({ ...source, cutoffAt, scope: scopeWithCutoff })}::jsonb WHERE generation_id=${id} AND lease_token=${lease} AND source_snapshot IS NULL`);
  const validate = () => this.validate(id, agent, source.g.epoch, lease, signal, source.sourceKey);
  const progress = async (stage: string, extra: Record<string, unknown> = {}) => { await validate(); await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET metrics=metrics||${JSON.stringify({ stage, ...extra })}::jsonb,updated_at=now() WHERE generation_id=${id} AND lease_token=${lease}`); };
  await progress('vector');
  const vector = await currentVector(this, id, agent, expected, lease, source, [], signal);
  await progress('scoring', { vector_status: vector.status, vector_reason: vector.reason });
  const checkpoint = (await this.db.execute<{ private_evidence: { candidates_ready?: boolean; corpus_count?: number; delivered_count?: number; cutoff_excluded?: number; skipped_same_epoch?: number; diagnostics?: Record<string, unknown> } }>(sql`SELECT private_evidence FROM memory_reviewer_run_v1 WHERE generation_id=${id}`)).rows[0]?.private_evidence;
  const scored = checkpoint?.candidates_ready
   ? { candidates: (await this.db.execute<{ metadata: CandidateEvidence }>(sql`SELECT metadata FROM memory_reviewer_candidate_v1 WHERE generation_id=${id} ORDER BY (metadata->>'custom_rank')::int,source_id`)).rows.map(r => r.metadata), corpusCount: checkpoint.corpus_count ?? 0, delivered: checkpoint.delivered_count ?? 0, cutoffExcluded: checkpoint.cutoff_excluded ?? 0, skippedSameEpoch: checkpoint.skipped_same_epoch ?? 0, diagnostics: checkpoint.diagnostics }
   : await scorePagedCorpus(this.db, agent, scopeWithCutoff, source.query, vector.evidence, { keywordIds: source.g.frozen_ids, vectorIds: [] }, signal);
  await validate();
  const base = {
   context_modified: false,
   comparison: job.execution_mode === 'active' ? 'pre_generation_active' : 'post_generation_shadow',
   vector_evidence: vector.status,
   vector_reason: vector.reason,
   vector_indexed: vector.indexed,
   vector_total: scored.corpusCount,
   retrieval_diagnostics: 'diagnostics' in scored ? scored.diagnostics : null,
   embedding_input_tokens: vector.input_tokens,
   candidate_count: scored.candidates.length,
   delivered_count: scored.delivered,
   cutoff_excluded: scored.cutoffExcluded ?? 0,
   skipped_same_epoch: scored.skippedSameEpoch ?? 0,
   partial_source_evidence: source.partialSourceEvidence ?? false,
   skipped_history_count: source.skippedHistoryCount ?? 0,
   reviewer_selected_count: 0,
   effective_recall_units: 0,
   simulated_injected_count: 0,
   included_dependencies: 0,
   selected_count: 0,
   actual_cost: null,
  };
  for (let offset = 0; offset < scored.candidates.length; offset += 128) {
   const rows = scored.candidates.slice(offset, offset + 128).map(c => ({ generation_id: id, source_id: c.id, kind: c.kind, metadata: c }));
   await this.db.execute(sql`INSERT INTO memory_reviewer_candidate_v1 SELECT generation_id,source_id,kind,metadata FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) x(generation_id text,source_id text,kind text,metadata jsonb) ON CONFLICT(generation_id,source_id) DO UPDATE SET metadata=excluded.metadata`);
  }
  const evidence = { schema_version: 2, candidates_ready: true, corpus_count: scored.corpusCount, delivered_count: scored.delivered, cutoff_excluded: scored.cutoffExcluded ?? 0, skipped_same_epoch: scored.skippedSameEpoch ?? 0, diagnostics: scored.diagnostics, source_key: source.sourceKey, query_hash: digest(source.query.current), vector_status: vector.status, vector_reason: vector.reason, candidates: [] as CandidateEvidence[], selected_ids: [] as string[] };
  await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET private_evidence=${JSON.stringify(evidence)}::jsonb WHERE generation_id=${id} AND lease_token=${lease}`);
  if (!scored.candidates.length) return { ...base, reason: 'no_candidates', total_duration_ms: Date.now() - started };
  const model = await new ProviderModelRepository(this.db).findByConnectionAndModel(allowed.r.connection.id, allowed.r.model.selection!.model);
  const budget = resolveContextBudget({ runtimeType: allowed.r.connection.provider, baseUrl: allowed.r.base, model: allowed.r.model.selection!.model, contextLength: model?.contextLength, params: {}, capabilities: {}, tools: [] });
  const input: ReviewInput = { agentId: agent, querySourceKey: source.sourceKey, currentUserText: source.query.current, auxiliary: source.query.auxiliary, fingerprint: allowed.r.fingerprint, policyVersion: REVIEWER_POLICY_VERSION, candidates: scored.candidates.map(c => ({ id: c.id, kind: c.kind, title: c.title, excerpt: c.excerpt, version: c.version, appendEpoch: c.append_epoch, contentHash: c.content_hash, occurredAt: c.occurred_at, keywords: c.keywords, excerptMode: String(c.mode ?? 'legacy_prefix'), truncated: c.truncated !== false })) };
  const frozenBudget = (await this.db.execute<{ reviewer_budget: { fingerprint: string; input_tokens: number } | null }>(sql`SELECT reviewer_budget FROM memory_reviewer_run_v1 WHERE generation_id=${id}`)).rows[0]?.reviewer_budget;
  if (frozenBudget && frozenBudget.fingerprint !== allowed.r.fingerprint) throw new ReviewerError('reviewer_model_changed');
  if (!frozenBudget) await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET reviewer_budget=${JSON.stringify({ fingerprint: allowed.r.fingerprint, input_tokens: budget.inputTokens })}::jsonb WHERE generation_id=${id} AND lease_token=${lease}`);
  const batches = reviewBatches(input, frozenBudget?.input_tokens ?? budget.inputTokens), selected = new Set<string>();
  const byId = new Map(scored.candidates.map(c => [c.id, c]));
  let sent = 0, inputTokens = 0, outputTokens = 0, knownInput = false, knownOutput = false, cost = 0, knownCost = false, currency: string | null = null, last: ReviewResult | undefined, reasoning = 0, visible = 0, knownReasoning = false, knownVisible = false, characters = 0, batchesCompleted = 0;
  const executeReview = async (n: number, batch: ReviewInput) => {
   const inputHash = digest(batch), old = (await this.db.execute<{ status: string; input_hash: string; selected_ids: string[]; metrics: ReviewResult }>(sql`SELECT status,input_hash,selected_ids,metrics FROM memory_reviewer_batch_v1 WHERE generation_id=${id} AND batch_no=${n}`)).rows[0];
   let out: ReviewResult;
   if (old?.status === 'completed') { out = { ...old.metrics, selected_ids: old.selected_ids.filter(cid => batch.candidates.some(c => c.id === cid)) }; }
   else {
    if (old) throw new ReviewerError('reviewer_batch_uncertain_no_retry');
    await this.db.execute(sql`INSERT INTO memory_reviewer_batch_v1(generation_id,batch_no,input_hash) VALUES(${id},${n},${inputHash})`);
    try {
     out = await this.runner(batch, signal, async (tokens, output) => {
      await validate(); await this.permitted(agent, expected);
      const sentRow = await this.db.execute(sql`UPDATE memory_reviewer_batch_v1 SET status='running',outbound_started_at=now(),updated_at=now() WHERE generation_id=${id} AND batch_no=${n} AND status='queued' AND outbound_started_at IS NULL RETURNING batch_no`);
      if (!sentRow.rows.length) throw new ReviewerError('reviewer_outbound_already_started');
      await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET outbound_started_at=coalesce(outbound_started_at,now()) WHERE generation_id=${id} AND lease_token=${lease}`);
      await this.db.execute(sql`INSERT INTO memory_reviewer_usage_v1(agent_id,day,requests,reserved_tokens,reserved_output) VALUES(${agent},(now() AT TIME ZONE 'UTC')::date,1,${tokens},${output}) ON CONFLICT(agent_id,day) DO UPDATE SET requests=memory_reviewer_usage_v1.requests+1,reserved_tokens=memory_reviewer_usage_v1.reserved_tokens+excluded.reserved_tokens,reserved_output=memory_reviewer_usage_v1.reserved_output+excluded.reserved_output`);
     });
     parseReview(JSON.stringify({ selected_ids: out.selected_ids }), batch.candidates.map(c => c.id));
     await this.db.execute(sql`UPDATE memory_reviewer_batch_v1 SET status='completed',selected_ids=${JSON.stringify(out.selected_ids)}::jsonb,metrics=${JSON.stringify(out)}::jsonb,updated_at=now() WHERE generation_id=${id} AND batch_no=${n} AND status='running'`);
    } catch (err) {
     if (err instanceof ReviewerError && DETERMINISTIC_BATCH_ERRORS.has(err.code)) {
      await this.db.execute(sql`UPDATE memory_reviewer_batch_v1 SET status='failed',metrics=coalesce(metrics,'{}'::jsonb)||${JSON.stringify({ error: err.code })}::jsonb,updated_at=now() WHERE generation_id=${id} AND batch_no=${n} AND status IN ('queued','running')`);
     } else {
      await this.db.execute(sql`UPDATE memory_reviewer_batch_v1 SET status='failed',updated_at=now() WHERE generation_id=${id} AND batch_no=${n} AND status='queued' AND outbound_started_at IS NULL`);
     }
     throw err;
    }
   }
   return out;
  };
  for (let n = 0; n < batches.length; n++) {
   await progress('reviewing', { ...base, batch_count: batches.length, batches_completed: batchesCompleted, sent_count: sent });
   // Candidate-local edits/deletions skip that record, not every unrelated candidate.
   const batch = { ...batches[n]!, candidates: [] as ReviewInput['candidates'] };
   const stamps = await recallCandidateStamps(this.db, agent, batches[n]!.candidates.map(c => c.id), cutoff);
   for (const c of batches[n]!.candidates) {
    const live = stamps.get(c.id), meta = byId.get(c.id);
    const expectedLive = meta?.observed_live_version ?? c.version;
    if (live && live.version === c.version && live.append_epoch === c.appendEpoch && (live.live_version ?? live.version) === expectedLive) batch.candidates.push(c);
   }
   if (!batch.candidates.length) continue;
   const out = await executeReview(n, batch);
   batchesCompleted++;
   sent += batch.candidates.length; last = out; characters += out.outputMetrics?.body_characters ?? 0;
   if (out.outputMetrics?.reasoning_tokens !== undefined && out.outputMetrics.reasoning_tokens !== null) { knownReasoning = true; reasoning += out.outputMetrics.reasoning_tokens; }
   if (out.outputMetrics?.visible_output_tokens !== undefined && out.outputMetrics.visible_output_tokens !== null) { knownVisible = true; visible += out.outputMetrics.visible_output_tokens; }
   for (const x of out.selected_ids) selected.add(x);
   if (out.inputTokens !== null) { knownInput = true; inputTokens += out.inputTokens; } if (out.outputTokens !== null) { knownOutput = true; outputTokens += out.outputTokens; }
   if (out.costAmount !== undefined && out.costAmount !== null) { knownCost = true; cost += out.costAmount; currency = out.currency ?? currency; }
  }
  let globalReview = 'not_needed';
  if (batches.length > 1 && selected.size > 1) {
   const finalInput = { ...input, candidates: input.candidates.filter(c => selected.has(c.id)) };
   if (reviewBatches(finalInput, frozenBudget?.input_tokens ?? budget.inputTokens).length === 1) {
    await progress('final_review', { ...base, batch_count: batches.length, batches_completed: batchesCompleted, sent_count: sent });
    const stamps = await recallCandidateStamps(this.db, agent, finalInput.candidates.map(c => c.id), cutoff);
    finalInput.candidates = finalInput.candidates.filter(c => {
     const live = stamps.get(c.id), meta = byId.get(c.id);
     const expectedLive = meta?.observed_live_version ?? c.version;
     return live?.version === c.version && live.append_epoch === c.appendEpoch && (live.live_version ?? live.version) === expectedLive;
    });
    if (finalInput.candidates.length) {
     const out = await executeReview(batches.length, finalInput);
     batchesCompleted++;
     selected.clear(); for (const cid of out.selected_ids) selected.add(cid); last = out;
     if (out.inputTokens !== null) { knownInput = true; inputTokens += out.inputTokens; } if (out.outputTokens !== null) { knownOutput = true; outputTokens += out.outputTokens; }
     if (out.outputMetrics?.reasoning_tokens !== undefined && out.outputMetrics.reasoning_tokens !== null) { knownReasoning = true; reasoning += out.outputMetrics.reasoning_tokens; } if (out.outputMetrics?.visible_output_tokens !== undefined && out.outputMetrics.visible_output_tokens !== null) { knownVisible = true; visible += out.outputMetrics.visible_output_tokens; } characters += out.outputMetrics?.body_characters ?? 0;
     if (out.costAmount !== undefined && out.costAmount !== null) { knownCost = true; cost += out.costAmount; currency = out.currency ?? currency; }
     globalReview = 'completed';
    }
   } else globalReview = 'selected_set_exceeds_reviewer_window';
  }
  const selectedBeforeValidation = selected.size;
  const verifiedSelectedIds: string[] = [];
  for (const cid of selected) {
   const meta = byId.get(cid), live = await recallCandidate(this.db, agent, cid, cutoff);
   const expectedLive = meta?.observed_live_version ?? meta?.version;
   if (!meta || !live || meta.version !== live.version || meta.content_hash !== live.contentHash || (live.observedLiveVersion ?? live.version) !== expectedLive) continue;
   verifiedSelectedIds.push(cid);
  }
  const locallyChanged = selectedBeforeValidation - verifiedSelectedIds.length;
  // Preserve scorer priority when ordering beyond 4 units unless caller ordered them sequentially.
  verifiedSelectedIds.sort((a, b) => (byId.get(a)?.custom_rank ?? Number.MAX_SAFE_INTEGER) - (byId.get(b)?.custom_rank ?? Number.MAX_SAFE_INTEGER));
  const bundled = await bundleAndCapRecallUnits({
   orderedIds: verifiedSelectedIds,
   byId,
   epochDeliveredIds: new Set(source.scope.epochDeliveredIds ?? []),
   maxUnits: MAX_RECALL_UNITS,
   resolvePerson: async (personId) => {
    const existing = byId.get(personId);
    const p = await recallCandidate(this.db, agent, personId, cutoff);
    if (!p || p.kind !== 'social_person') return null;
    if (existing) {
     const expectedLive = existing.observed_live_version ?? existing.version;
     if (existing.version !== p.version || existing.content_hash !== p.contentHash || (p.observedLiveVersion ?? p.version) !== expectedLive) return null;
     return existing;
    }
    return { id: p.id, kind: p.kind, title: p.title, excerpt: '', version: p.version, append_epoch: p.appendEpoch, observed_live_version: p.observedLiveVersion ?? p.version, content_hash: p.contentHash, section: p.section, person_id: p.personId, bm25_rank: null, vector_rank: null, score: 0, features: { E0: 0, B0: 0, E1: 0, B1: 0, D: 0, N: 0, T: 0 }, reasons: [] };
   },
  });
  evidence.selected_ids = bundled.selectedIds;
  evidence.candidates = bundled.candidates;
  await validate(); await this.permitted(agent, expected); await this.db.execute(sql`UPDATE memory_reviewer_run_v1 SET private_evidence=${JSON.stringify(evidence)}::jsonb WHERE generation_id=${id} AND lease_token=${lease} AND status='running'`);
  return {
   ...base,
   reason: bundled.effectiveUnits ? 'selected' : 'empty',
   global_review: globalReview,
   reviewer_selected_count: selectedBeforeValidation,
   effective_recall_units: bundled.effectiveUnits,
   simulated_injected_count: bundled.effectiveUnits,
   included_dependencies: bundled.includedDependencies,
   skipped_same_epoch: (scored.skippedSameEpoch ?? 0) + bundled.skippedSameEpoch,
   locally_changed_count: locallyChanged,
   reasoning_tokens: knownReasoning ? reasoning : null,
   visible_output_tokens: knownVisible ? visible : null,
   body_characters: characters,
   selected_count: bundled.effectiveUnits,
   sent_count: sent,
   batch_count: batches.length,
   batches_completed: batchesCompleted,
   batches_failed: 0,
   batches_uncertain: 0,
   input_tokens: knownInput ? inputTokens : null,
   output_tokens: knownOutput ? outputTokens : null,
   finish_reason: last?.finishReason ?? null,
   output_limit: 0,
   output_budget_source: 'provider-default',
   actual_cost: knownCost ? cost : null,
   currency,
   total_duration_ms: Date.now() - started,
  };
 }
 cancel(key:string){this.controllers.get(key)?.abort();}
 bindController(key:string,c:AbortController){this.controllers.set(key,c);}
 unbindController(key:string){this.controllers.delete(key);}
}
