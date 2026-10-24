import{safeCompletionDiagnostics,type CompletionDiagnostics}from'../runtime/completion-diagnostics.js';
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
type Entry={completion?:CompletionDiagnostics;id:string;time:number;kind:string;category:string;source:'backend';code:string;status?:number;databaseCode?:string;requestId?:string;generationId?:string;path?:string;method?:string};
/** Only machine metadata. Never retain exception messages, SQL, URLs, arguments or responses. */
export class DiagnosticErrors {
  private entries: {userId:string;event:Entry}[]=[];
  record(req:FastifyRequest,code:string,status:number,details?:unknown):void {
    try {
      const userId=currentUserId(req);if(!userId)return;
      const pg=code==='database_error' && details && typeof details==='object'?(details as {code?:unknown}).code:undefined;
      const event:Entry={id:randomUUID(),time:Date.now(),kind:'request.failed',category:'http',source:'backend',code:safeCode(code,'internal_error'),status,requestId:req.id,method:req.method};
      // Registered route templates only, never req.url or parameter values.
      if(req.routeOptions.url?.startsWith('/api/v1/'))event.path=req.routeOptions.url;
      if(typeof pg==='string' && /^[0-9A-Z]{5}$/.test(pg))event.databaseCode=pg;
      this.entries.push({userId,event});this.entries=this.entries.filter(e=>e.event.time>=Date.now()-WEEK).slice(-400);
    } catch { /* Diagnostic failure cannot affect an API response. */ }
  }
  register(app:FastifyInstance,db:Database):void {
    app.get('/api/v1/diagnostics/errors',async(req,reply)=>{
      const session=requireSession(req),owner=await new UserAccountRepository(db).getPrimary();
      if(owner?.id!==session.userId)throw new AppError('forbidden',{message:'owner required'});
      // Existing authoritative error metadata survives backend restarts. No private payload selected.
      const rows=await db.execute<{kind:string;id:string;generation_id:string;code:string|null;time:Date;diagnostic:unknown}>(sql`
        SELECT 'generation.failed' AS kind,id,id AS generation_id,error_code AS code,coalesce(finished_at,created_at) AS time,(SELECT e.payload->'completion_diagnostics' FROM generation_event e WHERE e.generation_id=g.id AND e.event_type='generation.error' ORDER BY e.seq DESC LIMIT 1) AS diagnostic
          FROM generation g WHERE status='failed' AND coalesce(finished_at,created_at)>now()-interval '7 days'
        UNION ALL SELECT CASE WHEN tool_kind='mcp' THEN 'mcp.failed' ELSE 'tool.failed' END AS kind,
          id,generation_id,error_code AS code,finished_at AS time,NULL::jsonb AS diagnostic FROM tool_call
          WHERE status='failed' AND finished_at>now()-interval '7 days'
        ORDER BY time DESC LIMIT 200`);
      const events:Entry[]=rows.rows.map(r=>({id:stableId(r.kind+':'+r.id),time:new Date(r.time).getTime(),kind:r.kind,
        category:r.kind==='generation.failed'?'generation':r.kind==='mcp.failed'?'mcp':'tool',
        ...(safeCompletionDiagnostics(r.diagnostic)?{completion:safeCompletionDiagnostics(r.diagnostic)}:{}),generationId:r.generation_id,source:'backend',code:safeCode(r.code,r.kind==='generation.failed'?'internal_error':r.kind==='mcp.failed'?'mcp_error':'tool_error')}));
      events.push(...this.entries.filter(e=>e.userId===session.userId && e.event.time>=Date.now()-WEEK).map(e=>e.event));
      reply.header('Cache-Control','private, no-store');
      return {events:events.sort((a,b)=>a.time-b.time).slice(-400),request_errors_since_backend_start:true};
    });
  }
}
