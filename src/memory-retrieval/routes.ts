import type{FastifyInstance}from'fastify';
import{requireSession}from'../routes/session-guard.js';
import{MemoryRetrievalService,fail,type Purpose}from'./service.js';
import {EmbeddingError,type EmbeddingSelection}from'./embedding.js';
import {AppError}from'../errors/AppError.js';
export function registerMemoryRetrievalRoutes(app:FastifyInstance,s:MemoryRetrievalService){
 async function auth(req:Parameters<typeof requireSession>[0],reply:{header:(key:string,value:string)=>unknown},agent?:string){await s.authorize(requireSession(req).userId,agent);reply.header('cache-control','private, no-store');reply.header('vary','Cookie');}
 app.get('/api/v1/function-models/memory',async(req,reply)=>{await auth(req,reply);return s.modelsView();});
 app.put('/api/v1/function-models/memory/:purpose',async(req,reply)=>{await auth(req,reply);const purpose=(req.params as{purpose:Purpose}).purpose;if(!['embedding','inspector','reviewer'].includes(purpose))fail('模型用途无效');const b=req.body as{selection:EmbeddingSelection|null;version:number};if(!b||!Number.isInteger(b.version)||b.version<0||b.selection!==null&&typeof b.selection!=='object')fail('模型配置无效');return s.saveModel(purpose,b.selection,b.version);});
 app.post('/api/v1/function-models/memory/verify',async(req,reply)=>{await auth(req,reply);try{return await s.verify((req.body as{confirm?:boolean})?.confirm===true);}catch(e){if(e instanceof EmbeddingError)throw new AppError('provider_error',{message:e.code,userMessage:'Embedding 校验未通过：'+e.code});throw e;}});
 const base='/api/v1/agents/:agentId/memory-retrieval';
 app.get(base,async(req,reply)=>{const a=(req.params as{agentId:string}).agentId;await auth(req,reply,a);return s.view(a);});
 app.put(base,async(req,reply)=>{const a=(req.params as{agentId:string}).agentId;await auth(req,reply,a);const raw=req.body as Parameters<typeof s.save>[1]&{embedding_protocol?:unknown};
 if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('检索设置无效');
 const {embedding_protocol,...settings}=raw;
 if(embedding_protocol!==undefined&&embedding_protocol!==2||embedding_protocol!==2&&(raw.consents?.index===true||raw.consents?.query===true))fail('Embedding 独立授权协议已更新，请刷新页面、核对接收方后重新保存；旧客户端仅可撤销授权');
 return s.save(a,settings);});
 app.post(base+'/reindex',async(req,reply)=>{const a=(req.params as{agentId:string}).agentId;await auth(req,reply,a);return s.reindex(a,String((req.body as{cursor?:string})?.cursor??''));});
 app.delete(base+'/index',async(req,reply)=>{const a=(req.params as{agentId:string}).agentId;await auth(req,reply,a);const c=await s.config(a);if(c.mode!=='off')fail('请先关闭检索再清理向量');return s.erase(a);});
}
