/** Public tunnel transport probe. Fictional rows only; never invokes a runtime. */
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {createRequire} from 'node:module';
const release=process.env.YANLAN_RELEASE_DIR;
assert.ok(release?.startsWith('/opt/yanlan-v03/releases/'));
const origin=process.env.YANLAN_VERIFY_ORIGIN;
assert.equal(origin,'https://dish-fall-mixed-proc.trycloudflare.com');
const pg=createRequire(release+'/package.json')('pg');
const {createDb}=await import(release+'/dist/db/db.js');
const repo=await import(release+'/dist/repository/index.js');
const {ulid}=await import(release+'/dist/types/ulid.js');
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const db=createDb(pool),sessionId=ulid(),cookie=randomBytes(32).toString('base64url');
let actorId,conversationId,generationId;
const checks=[];
async function page(after=0,authenticated=true){
 const r=await fetch(origin+`/api/v1/generations/${generationId}/events?after_seq=${after}`,{headers:authenticated?{cookie:'yanlan_session='+cookie}:{},signal:AbortSignal.timeout(15000)});
 if(!authenticated){assert.equal(r.status,401);return;}
 assert.equal(r.status,200);
 assert.ok(r.headers.get('cache-control')?.includes('no-store'));
 return r.json();
}
try{
 assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'yanlan_v03_preview_test');
 const user=(await pool.query('SELECT id FROM user_account ORDER BY created_at LIMIT 1')).rows[0];
 assert.ok(user);
 await pool.query("INSERT INTO device_session(id,user_id,token_hash,label,created_at,last_seen_at,expires_at) VALUES($1,$2,$3,'temporary fictional public event probe',now(),now(),now()+interval '5 minutes')",[sessionId,user.id,createHash('sha256').update(cookie).digest('hex')]);
 actorId=(await new repo.ActorRepository(db).create({slug:'fictional-event-probe-'+ulid(),name:'temporary fictional event probe'})).id;
 conversationId=(await new repo.ConversationRepository(db).create({agentId:actorId})).id;
 const generations=new repo.GenerationRepository(db),events=new repo.GenerationEventRepository(db);
 generationId=(await generations.create({conversationId,runtimeSnapshot:{runtime_type:'deepseek'},systemPromptSnapshot:'',status:'running'})).id;
 const recovery=await fetch(origin+`/api/v1/conversations/${conversationId}/generation-state`,{headers:{cookie:'yanlan_session='+cookie},signal:AbortSignal.timeout(15000)});
 assert.equal(recovery.status,200);
 assert.deepEqual((await recovery.json()).active_generation,{generation_id:generationId,status:'running'});
 checks.push('public_external_generation_discovery_without_model_request');
 await page(0,false);checks.push('public_endpoint_requires_authentication');
 await events.appendNext(generationId,'reasoning.delta',{delta:'fictional public summary'});
 let p=await page();assert.equal(p.status,'running');assert.deepEqual(p.events.map(e=>e.seq),[1]);assert.equal(p.events[0].type,'reasoning.delta');
 checks.push('public_reasoning_event_received_before_completion');
 await events.appendNext(generationId,'text.delta',{delta:'fictional body'});
 p=await page(1);assert.equal(p.status,'running');assert.deepEqual(p.events.map(e=>e.seq),[2]);assert.equal(p.events[0].type,'text.delta');
 checks.push('public_next_body_event_received_before_completion_without_duplicate');
 await generations.updateStatus(generationId,'completed',{finishedAt:new Date()});
 await events.appendNext(generationId,'generation.completed',{generation_id:generationId,status:'completed',message_ids:[]});
 p=await page(2);assert.equal(p.status,'completed');assert.deepEqual(p.events.map(e=>e.seq),[3]);
 checks.push('public_terminal_event_received_with_cursor');
}catch(error){console.error(error instanceof assert.AssertionError?error.message:'Public event probe failed without displaying response or credentials');process.exitCode=1;
}finally{
 if(generationId)await pool.query('DELETE FROM generation WHERE id=$1',[generationId]);
 if(conversationId)await pool.query('DELETE FROM conversation WHERE id=$1',[conversationId]);
 if(actorId)await pool.query('DELETE FROM ai_actor WHERE id=$1',[actorId]);
 await pool.query('DELETE FROM device_session WHERE id=$1',[sessionId]);
 await pool.end();
}
if(!process.exitCode)console.log(JSON.stringify({checks,fictional_data_cleaned:true,model_requests:0,private_content_read:false}));
