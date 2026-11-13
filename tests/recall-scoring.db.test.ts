import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { ManagedMemoryService } from '../src/managed-memory/service.js';
import { ActorRepository } from '../src/repository/index.js';
import { digest, projection, fuse } from '../src/memory-retrieval/projection.js';
import { runRecallScoringExperiment } from '../src/memory-retrieval/scoring-experiment/experiment.js';
import type { Candidate, ExperimentInput } from '../src/memory-retrieval/scoring-experiment/types.js';
import { candidate, NOW, scope } from './fixtures/recall-scoring.js';
let t: TestDb, service: ManagedMemoryService, agent: string;
beforeAll(async()=>{
 t=await createTestDb(resolveTestDatabaseUrl()!);
 await t.pool.query('CREATE EXTENSION IF NOT EXISTS vector');
 await t.pool.query(readFileSync('ops/memory-vector/provision.sql','utf8'));
 service=new ManagedMemoryService(t.db);
});
afterAll(async()=>t.pool.end());
beforeEach(async()=>{
 await t.truncateAll();agent=(await new ActorRepository(t.db).create({slug:'fictional-bm25',name:'虚构影子伙伴'})).id;
 await service.saveSettings(agent,{memory:'managed',tools:{}});
});
const create=async(title:string,content:string,keywords=['草莓蛋糕'])=>service.mutate(agent,'create',{section:'DAILY',title,content,keywords,read_policy:'RECALL'}) as Promise<{id:string;version:number}>;
/** TEST ONLY adapter: projections from a fresh database full of fictional records, before legacy top20. */
async function pool():Promise<Candidate[]> {
 const rows=(await t.db.execute<{id:string}>(sql`SELECT id FROM managed_memory WHERE agent_id=${agent} AND read_policy='RECALL' AND deleted_at IS NULL AND lifecycle_state='active' ORDER BY id`)).rows;
 const result:Candidate[]=[];
 for(const row of rows){const p=await projection(t.db,agent,row.id);if(!p)continue;
  const rendered=await service.recall({agentId:agent,conversationId:'fictional',triggerText:'fictional-no-match',modeConfig:{},toolDeclarations:[],includeAlways:false},{query:'fictional-no-match',vectorIds:[p.id]});
  const payload=rendered.items.find(i=>i.id===p.id)!;expect(payload.memoryVersion).toBe(p.version);
  result.push(candidate(p.id,p.title,p.text.slice([p.title,p.keywords.join('、'),''].join('\n').length),{agentId:agent,keywords:p.keywords,version:p.version,appendEpoch:p.append_epoch,deliveryContent:payload.content}));
  expect(result.at(-1)!.contentHash).toBe(p.hash);
 }
 return result;
}
async function input(query='草莓蛋糕'):Promise<ExperimentInput>{
 const legacy=await service.recall({agentId:agent,conversationId:'fictional-not-a-real-chat',triggerText:query,modeConfig:{},toolDeclarations:[]},{query,vectorIds:[]});
 return {recallScoringExperiment:{enabled:true},scope:{...scope(),agentId:agent},query:{current:query,sourceKey:scope().sourceKey},corpus:await pool(),now:NOW,dictionary:['草莓蛋糕'],legacy:{keywordIds:legacy.items.filter(i=>i.policy==='RECALL').map(i=>i.id),vectorIds:[]}};
}
function completed(i:ExperimentInput){const r=runRecallScoringExperiment(i);expect(r.status).toBe('completed');if(r.status!=='completed')throw Error('fixture');return r.result;}
it('searches the complete authorized database projection before the real legacy top20 and leaves snapshots unchanged',async()=>{
 for(let n=0;n<25;n++)await create('虚构泛匹配'+n,'草莓种植，与蛋糕无关');
 const wanted=await create('草莓蛋糕偏好','明确喜欢草莓蛋糕，虚构数据');
 const i=await input(),before=structuredClone(i),r=completed(i);
 expect(i.legacy.keywordIds).toHaveLength(20);expect(i.legacy.keywordIds).not.toContain(wanted.id);
 expect(r.bm25RRF[0]).toBe(wanted.id);expect(r.legacyRRF).toEqual(fuse(i.legacy.keywordIds,[],12));expect(i).toEqual(before);
});
it('current append epoch and legacy clear filter are identical to production projection; old append remains in history only',async()=>{
 const mem=await create('追加测试','初始正文');
 await t.pool.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) VALUES($1,$2,$3,0)',['fictional-old-append',mem.id,'旧追加草莓蛋糕']);
 const before=await input();expect(before.corpus[0]!.body).toContain('旧追加');
 // Isolated historical-data fixture: ordinary RECALL clear is intentionally forbidden today.
 await t.pool.query("INSERT INTO memory_mutation_v03(id,agent_id,memory_id,action,before_state) VALUES($1,$2,$3,'clear','{}')",['fictional-legacy-clear',agent,mem.id]);
 expect((await pool())[0]!.body).not.toContain('旧追加');
 await t.pool.query('UPDATE managed_memory SET append_epoch=append_epoch+1,version=version+1,content=$1 WHERE id=$2',['新正文草莓蛋糕',mem.id]);
 await t.pool.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) SELECT $1,id,$2,append_epoch FROM managed_memory WHERE id=$3',['fictional-new-append','新追加草莓蛋糕',mem.id]);
 const after=await input();expect(after.corpus[0]!.body).not.toContain('旧追加');expect(after.corpus[0]!.body).toContain('新追加');expect(after.corpus[0]!.appendEpoch).toBeGreaterThan(0);
 const current=after.corpus[0]!;before.corpus[0]!.live={version:current.version,appendEpoch:current.appendEpoch,contentHash:current.contentHash};expect(completed(before).customV1).toEqual([]);
 expect((await t.pool.query('SELECT count(*)::int n FROM memory_append_v03 WHERE memory_id=$1',[mem.id])).rows[0].n).toBe(2);
});
it('revalidation after concurrent CAS update/soft deletion rejects stale data without any scoring write',async()=>{
 const mem=await create('偏好','草莓蛋糕');const frozen=await input();
 const tx=await t.pool.connect();try{await tx.query('BEGIN');await tx.query('UPDATE managed_memory SET content=$1,version=version+1 WHERE id=$2',['并发修改后的草莓蛋糕',mem.id]);await tx.query('COMMIT');}finally{tx.release();}
 const fresh=(await pool())[0]!;frozen.corpus[0]!.live={version:fresh.version,appendEpoch:fresh.appendEpoch,contentHash:fresh.contentHash};
 expect(completed(frozen).rejected[0]!.reasons).toContain('stale_version');
 const next=await input();await service.mutate(agent,'delete',{id:mem.id,expected_version:fresh.version});
 next.corpus[0]!.deleted=true;expect(completed(next).customV1).toEqual([]);expect(await pool()).toEqual([]);
});
it('isolates agents, ALWAYS/MANUAL, superseded records and revoked authorization before corpus statistics',async()=>{
 const other=(await new ActorRepository(t.db).create({slug:'fictional-bm25-other',name:'另一虚构伙伴'})).id;
 await service.saveSettings(other,{memory:'managed',tools:{}});
 await service.mutate(other,'create',{section:'DAILY',title:'不得跨伙伴',content:'草莓蛋糕',keywords:['草莓蛋糕'],read_policy:'RECALL'});
 await create('当前授权','草莓蛋糕');
 for(const policy of ['ALWAYS','MANUAL'])await service.mutate(agent,'create',{section:'DAILY',title:'非自动候选'+policy,content:'草莓蛋糕',read_policy:policy});
 const old=await create('已取代','草莓蛋糕');await t.pool.query("UPDATE managed_memory SET lifecycle_state='superseded' WHERE id=$1",[old.id]);
 const i=await input();expect(i.corpus).toHaveLength(1);i.corpus[0]!.authorized=false;expect(completed(i).bm25RRF).toEqual([]);
 expect((await t.pool.query('SELECT count(*)::int n FROM managed_memory WHERE agent_id=$1',[other])).rows[0].n).toBeGreaterThan(0);
});
it('disabled and unavailable shadow leave real recall content, ALWAYS, budget and appends exactly unchanged',async()=>{
 await create('虚构偏好','草莓蛋糕');const request={agentId:agent,conversationId:'fictional',triggerText:'草莓蛋糕',modeConfig:{},toolDeclarations:[]};
 const before=await service.recall(request),i=await input();i.tokenizer=()=>{throw Error('unavailable');};expect(runRecallScoringExperiment(i).status).toBe('failed');
 i.recallScoringExperiment={enabled:false};expect(runRecallScoringExperiment(i).status).toBe('disabled');
 const after=await service.recall(request);expect(after.items).toEqual(before.items);expect(after.promptSections).toEqual(before.promptSections);expect(after.budget).toEqual(before.budget);
});

it('deduplicates the real frozen append payload including canonical labels, not just raw projection text',async()=>{
 const mem=await create('虚构追加送达','草莓蛋糕');
 await t.pool.query('INSERT INTO memory_append_v03(id,memory_id,content,append_epoch) VALUES($1,$2,$3,0)',['fictional-sent-append',mem.id,'已读补充草莓蛋糕']);
 const i=await input(),c=i.corpus[0]!;expect(c.deliveryContent).toContain('[追加');expect(c.deliveryContent).not.toBe(c.body);
 i.scope.nativeReferences=[{id:c.id,contentHash:digest(c.deliveryContent),memoryVersion:c.version,generationId:'fictional-completed',createdAt:NOW}];
 expect(completed(i).rejected).toContainEqual({id:c.id,reasons:['delivered']});
});
