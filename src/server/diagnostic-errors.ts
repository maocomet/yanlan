import{safeCompletionDiagnostics,type CompletionDiagnostics}from'../runtime/completion-diagnostics.js';
import{safeDiagnostic,type SafeDiagnostic}from'../errors/diagnostic.js';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '../db/db.js';
import { ERROR_CODES } from '../errors/codes.js';
import { AppError } from '../errors/AppError.js';
import { requireSession, currentUserId } from '../routes/session-guard.js';
import { UserAccountRepository } from '../repository/index.js';

const WEEK=7*86400000;
const safeCode=(value:unknown,fallback:string)=>typeof value==='string' && Object.hasOwn(ERROR_CODES,value)?value:fallback;
const stableId=(value:string)=>{const h=createHash('sha256').update(value).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;};
type Entry={diagnostic?:SafeDiagnostic;duration?:number;completion?:CompletionDiagnostics;id:string;time:number;kind:string;category:string;source:'backend';code:string;status?:number;databaseCode?:string;requestId?:string;taskId?:string;generationId?:string;path?:string;method?:string};
/** Only machine metadata. Never retain exception messages, SQL, URLs, arguments or responses. */
export class DiagnosticErrors {
  private entries: {userId:string;event:Entry}[]=[];
  private pending:{userId:string;event:Entry}[]=[];
  private db?:Database;
  private writing?:Promise<void>;
  private durable=true;
  async flush():Promise<void>{
    if(this.writing)return this.writing;
    const db=this.db;if(!db||!this.pending.length)return;
    this.writing=(async()=>{while(this.pending.length){
      const batch=this.pending.splice(0,32);
      try{await db.transaction(async tx=>{
        await tx.execute(sql`SET LOCAL statement_timeout='1000ms'`);await tx.execute(sql`SET LOCAL lock_timeout='250ms'`);
        const values=sql.join(batch.map(v=>sql`(${v.event.id},${v.userId},${new Date(v.event.time)},${JSON.stringify(v.event)}::jsonb)`),sql`, `);
        await tx.execute(sql`INSERT INTO diagnostic_error_v1(id,owner_id,created_at,event) VALUES ${values} ON CONFLICT(id) DO NOTHING`);
        for(const owner of new Set(batch.map(v=>v.userId)))await tx.execute(sql`DELETE FROM diagnostic_error_v1 WHERE owner_id=${owner} AND (created_at<now()-interval '7 days' OR id IN(SELECT id FROM diagnostic_error_v1 WHERE owner_id=${owner} ORDER BY created_at DESC,id DESC OFFSET 400))`);
      });this.durable=true;}catch{this.pending=[...batch,...this.pending].slice(-128);this.durable=false;break;}
    }})().finally(()=>{this.writing=undefined;});
    return this.writing;
  }
  record(req:FastifyRequest,code:string,status:number,details?:unknown,diagnostic?:SafeDiagnostic,duration?:number):void {
    try {
      const userId=currentUserId(req);if(!userId||req.routeOptions.url?.startsWith('/api/v1/diagnostics/'))return;
      const pg=code==='database_error' && details && typeof details==='object'?(details as {code?:unknown}).code:undefined;
      const event:Entry={id:randomUUID(),time:Date.now(),kind:'request.failed',category:'http',source:'backend',code:safeCode(code,'internal_error'),status,requestId:req.id,method:req.method};
      // Registered route templates only, never req.url or parameter values.
      if(req.routeOptions.url?.startsWith('/api/v1/'))event.path=req.routeOptions.url;
      const safe=safeDiagnostic(diagnostic);if(safe)event.diagnostic=safe;
      if(typeof duration==='number'&&Number.isFinite(duration)&&duration>=0)event.duration=Math.min(1e9,Math.round(duration!));
      if(typeof pg==='string' && /^[0-9A-Z]{5}$/.test(pg))event.databaseCode=pg;
      this.entries.push({userId,event});this.entries=this.entries.filter(e=>e.event.time>=Date.now()-WEEK).slice(-400);
      this.pending.push({userId,event});this.pending=this.pending.slice(-128);void this.flush();
    } catch { /* Diagnostic failure cannot affect an API response. */ }
  }
  register(app:FastifyInstance,db:Database):void {
    this.db=db;app.addHook('onClose',async()=>{await this.flush();});
    app.get('/api/v1/diagnostics/errors',async(req,reply)=>{
      const session=requireSession(req),owner=await new UserAccountRepository(db).getPrimary();
      if(owner?.id!==session.userId)throw new AppError('forbidden',{message:'owner required'});
      // Existing authoritative error metadata survives backend restarts. No private payload selected.
      await this.flush();
      const rows=await db.execute<{kind:string;id:string;generation_id:string;code:string|null;time:Date;diagnostic:unknown;safe_detail:unknown;task_id:string|null}>(sql`
        SELECT 'generation.failed' AS kind,id,id AS generation_id,error_code AS code,coalesce(finished_at,created_at) AS time,(SELECT e.payload->'completion_diagnostics' FROM generation_event e WHERE e.generation_id=g.id AND e.event_type='generation.error' ORDER BY e.seq DESC LIMIT 1) AS diagnostic,(SELECT e.payload->'diagnostic' FROM generation_event e WHERE e.generation_id=g.id AND e.event_type='generation.error' ORDER BY e.seq DESC LIMIT 1) AS safe_detail,NULL::text AS task_id
          FROM generation g WHERE status='failed' AND coalesce(finished_at,created_at)>now()-interval '7 days'
        UNION ALL SELECT CASE WHEN tool_kind='mcp' THEN 'mcp.failed' ELSE 'tool.failed' END AS kind,
          id,generation_id,error_code AS code,finished_at AS time,NULL::jsonb AS diagnostic,NULL::jsonb AS safe_detail,NULL::text AS task_id FROM tool_call
          WHERE status='failed' AND finished_at>now()-interval '7 days'
        UNION ALL SELECT 'rotation.failed' AS kind,t.id,NULL::text AS generation_id,t.error_code AS code,coalesce(t.finished_at,t.updated_at) AS time,NULL::jsonb AS diagnostic,
          (SELECT e.value->'diagnostic' FROM jsonb_array_elements(t.events) WITH ORDINALITY AS e(value,n) WHERE e.value->>'stage'='attempt_failed' ORDER BY e.n DESC LIMIT 1) AS safe_detail,t.id AS task_id FROM rotation_task_v1 t WHERE t.status='failed' AND coalesce(t.finished_at,t.updated_at)>now()-interval '7 days'
        ORDER BY time DESC LIMIT 200`).catch(()=>{this.durable=false;return{rows:[]};});
      const events:Entry[]=rows.rows.map(r=>({id:stableId(r.kind+':'+r.id),time:new Date(r.time).getTime(),kind:r.kind,
        category:r.kind==='rotation.failed'?'rotation':r.kind==='generation.failed'?'generation':r.kind==='mcp.failed'?'mcp':'tool',
        ...(safeDiagnostic(r.safe_detail)?{diagnostic:safeDiagnostic(r.safe_detail)}:{}),...(r.task_id?{taskId:r.task_id}:{}),...(safeCompletionDiagnostics(r.diagnostic)?{completion:safeCompletionDiagnostics(r.diagnostic)}:{}),generationId:r.generation_id,source:'backend',code:safeCode(r.code,r.kind==='generation.failed'?'internal_error':r.kind==='mcp.failed'?'mcp_error':'tool_error')}));
      try{
        await db.execute(sql`DELETE FROM diagnostic_error_v1 WHERE owner_id=${session.userId} AND created_at<now()-interval '7 days'`);
        const saved=await db.execute<{event:Entry}>(sql`SELECT event FROM diagnostic_error_v1 WHERE owner_id=${session.userId} AND created_at>now()-interval '7 days' ORDER BY created_at DESC,id DESC LIMIT 400`);
        for(const row of saved.rows){
          const e=row.event;if(!e||e.kind!=='request.failed'||!Object.hasOwn(ERROR_CODES,e.code))continue;
          // Rebuild a second whitelist even for persisted internal records.
          const v:Entry={id:e.id,time:e.time,kind:e.kind,category:'http',source:'backend',code:e.code};
          if(Number.isInteger(e.status)&&Number(e.status)>=400&&Number(e.status)<=599)v.status=e.status;
          if(typeof e.requestId==='string'&&/^[0-9A-HJKMNP-TV-Z]{26}$/.test(e.requestId))v.requestId=e.requestId;
          if(typeof e.path==='string'&&/^\/api\/v1\/[a-zA-Z0-9_:/-]+$/.test(e.path))v.path=e.path;
          if(['GET','POST','PUT','PATCH','DELETE','HEAD'].includes(e.method??''))v.method=e.method;
          if(typeof e.databaseCode==='string'&&/^[0-9A-Z]{5}$/.test(e.databaseCode))v.databaseCode=e.databaseCode;
          if(Number.isSafeInteger(e.duration)&&Number(e.duration)>=0)v.duration=e.duration;
          const diagnostic=safeDiagnostic(e.diagnostic);if(diagnostic)v.diagnostic=diagnostic;
          events.push(v);
        }
      }catch{this.durable=false;}
      events.push(...this.entries.filter(e=>e.userId===session.userId && e.event.time>=Date.now()-WEEK).map(e=>e.event));
      reply.header('Cache-Control','private, no-store');
      const unique=new Map<string,Entry>();for(const e of events)unique.set(e.requestId?'http:'+e.requestId:e.id,e);
      return {events:[...unique.values()].sort((a,b)=>a.time-b.time).slice(-400),request_errors_since_backend_start:!this.durable,request_error_storage:this.durable?'persistent':'memory-only'};
    });
  }
}
