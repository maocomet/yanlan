import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
const root='/home/codexdev/workspaces/yanlan-ops-artifacts/memory-acceptance-20261021';
const manifest=JSON.parse(await readFile(root+'/manifest.json','utf8'));
const credentials=JSON.parse(await readFile(root+'/private/credentials.json','utf8'));
const base=process.env.ACCEPTANCE_ORIGIN;
if(!base||!/^https:\/\/[a-z-]+\.trycloudflare\.com$/.test(base))throw Error('Explicit temporary acceptance origin required');
const checks=[];
async function request(route,options={}){return fetch(base+'/api/v1'+route,{redirect:'error',...options,headers:{'content-type':'application/json',...options.headers}});}
const login=await request('/auth/login',{method:'POST',body:JSON.stringify({username:credentials.username,password:credentials.password})});assert.equal(login.status,200);
const cookie=login.headers.get('set-cookie').split(';')[0];assert.match(login.headers.get('set-cookie'),/HttpOnly/);assert.match(login.headers.get('set-cookie'),/Secure/);checks.push('Real login with Secure HttpOnly session');
async function get(route){const r=await request(route,{headers:{cookie}});assert.equal(r.status,200);return r.json();}
const snapshot=gid=>`/conversations/${manifest.conversation_id}/generations/${gid}/memory-snapshot`;
const first=await get(snapshot(manifest.old_generation));const second=await get(snapshot(manifest.new_generation));
assert.match(JSON.stringify(first),/柠檬茶 V1/);assert.match(JSON.stringify(first),/蓝色贝壳 V1/);assert.doesNotMatch(JSON.stringify(first),/薄荷茶 V2|金色贝壳 V2/);
assert.match(JSON.stringify(second),/薄荷茶 V2/);assert.match(JSON.stringify(second),/金色贝壳 V2/);checks.push('First generation frozen V1; second frozen V2');
const current=await get(`/agents/${manifest.agent_id}/memories/${manifest.profile_id}`);assert.match(current.memory.content,/薄荷茶 V2/);checks.push('Current database differs from frozen V1');
const privateResponse=await request(snapshot(manifest.old_generation),{headers:{cookie}});assert.match(privateResponse.headers.get('cache-control'),/no-store/);
assert.equal((await request(snapshot(manifest.old_generation))).status,401);
assert.equal((await request(snapshot(manifest.old_generation),{headers:{cookie:'yanlan_session=invalid-fixture'}})).status,401);
assert.equal((await request(snapshot(manifest.old_generation).replace(manifest.conversation_id,manifest.off_conversation),{headers:{cookie}})).status,404);checks.push('Anonymous, invalid session and wrong conversation denied');
const publicSnapshot=await get('/generations/'+manifest.old_generation);assert.doesNotMatch(JSON.stringify(publicSnapshot),/柠檬茶 V1|蓝色贝壳 V1/);checks.push('Public generation snapshot remains redacted');
assert.equal((await request('/__test/status',{headers:{cookie}})).status,404);
const csrf=await request(`/agents/${manifest.agent_id}/memories/clear`,{method:'POST',headers:{cookie,origin:'https://untrusted.example'},body:JSON.stringify({id:manifest.profile_id,expected_version:current.memory.version})});assert.equal(csrf.status,403);checks.push('Test administration route absent; cross-origin write denied');
const history=await get(`/agents/${manifest.agent_id}/memories/${manifest.profile_id}/history?limit=3`);assert.equal(history.items.length,3);assert.ok(history.next_cursor);checks.push('Real retained history with pagination');
const proposals=await get(`/agents/${manifest.agent_id}/memory-proposals`);assert.ok(proposals.proposals.some(p=>p.id===manifest.proposal_id));checks.push('User opinion confirmation proposal preserved for human testing');
await request('/auth/logout',{method:'POST',headers:{cookie},body:'{}'});
await writeFile(root+'/public-smoke.json',JSON.stringify({base,build:manifest.build,checks,passed:checks.length,private_bodies_logged:false},null,2),{mode:0o600});
console.log(JSON.stringify({passed:checks.length,checks}));
