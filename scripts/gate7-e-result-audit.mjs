import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import pg from '/opt/yanlan/releases/gate7-r3-staging/node_modules/pg/lib/index.js';

const unit=execFileSync('systemctl',['cat','yanlan-gate7-staging.service'],{encoding:'utf8'});
const databaseUrl=unit.match(/DATABASE_URL=([^\s"']+)/u)?.[1];
if(!databaseUrl)throw new Error('db_unavailable');
const pool=new pg.Pool({connectionString:databaseUrl});
const candidates=await pool.query(`select g.id,g.runtime_snapshot,g.status generation_status,c.id conversation_id,
 r.session_mode,r.status run_status,b.status binding_status,b.active_generation_id,
 tc.tool_name,tc.tool_kind,tc.mcp_server_id,tc.arguments,tc.result,tc.status tool_status
 from generation g join ai_actor a on a.id=g.agent_id join conversation c on c.id=g.conversation_id
 join cc_generation_run r on r.generation_id=g.id left join cc_session_binding b on b.conversation_id=c.id
 join tool_call tc on tc.generation_id=g.id
 where a.slug like 'r37e-%' and g.created_at>now()-interval '2 hours' and tc.tool_name='yanlan_test_echo'
 order by g.created_at desc`);
if(candidates.rowCount!==1)throw new Error('candidate_not_unique');
const row=candidates.rows[0];
const events=await pool.query('select event_type,payload from generation_event where generation_id=$1 order by seq',[row.id]);
const outputs=await pool.query(`select m.content from generation_message_link l join message m on m.id=l.message_id
 where l.generation_id=$1 and l.direction='output'`,[row.id]);
const tools=Array.isArray(row.runtime_snapshot?.tools)?row.runtime_snapshot.tools:[];
const echo=tools.find((tool)=>tool?.name==='yanlan_test_echo');
const names=tools.map((tool)=>tool?.name).sort();
const types=events.rows.map((event)=>event.event_type);
const started=types.indexOf('tool.started'),completed=types.indexOf('tool.completed');
const terminal=types.filter((type)=>['generation.completed','generation.error','generation.aborted'].includes(type));
const toolResultEvent=events.rows.find((event)=>event.event_type==='tool.completed');
const expectedResult={content:[{type:'text',text:'MCP_OK'}],isError:false};
const summary={
  candidateUnique:true,
  snapshotExact:isDeepStrictEqual(names,['list_avatar_gallery','set_my_avatar','yanlan_test_echo']),
  snapshotEchoOwnership:typeof echo?.mcp_server_id==='string'&&echo.mcp_server_id.length>0,
  toolCallOwnershipClearedByCleanup:row.mcp_server_id===null,
  snapshotEchoSchema:isDeepStrictEqual(echo?.parameters,{type:'object',properties:{text:{type:'string',const:'MCP_PROBE'}},required:['text'],additionalProperties:false})&&echo?.read_only_hint===true,
  generationCompleted:row.generation_status==='completed',runNewCompleted:row.session_mode==='new'&&row.run_status==='completed',
  bindingIdle:row.binding_status==='idle'&&row.active_generation_id===null,
  toolCallExact:row.tool_name==='yanlan_test_echo'&&row.tool_kind==='mcp'&&row.tool_status==='completed'&&isDeepStrictEqual(row.arguments,{text:'MCP_PROBE'}),
  toolResultExact:isDeepStrictEqual(row.result,expectedResult),
  eventResultExact:isDeepStrictEqual(toolResultEvent?.payload?.result,expectedResult),
  toolOrder:started>=0&&completed>started,
  terminalExact:isDeepStrictEqual(terminal,['generation.completed']),
  outputExact:outputs.rowCount===1&&outputs.rows[0].content==='MCP_OK',
  otherToolEvents:events.rows.filter((event)=>event.event_type.startsWith('tool.')&&!['tool.started','tool.completed'].includes(event.event_type)).length,
};
await pool.end();
process.stdout.write(`${JSON.stringify(summary)}\n`);
