import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {requireSession} from '../routes/session-guard.js';
import {AppError} from '../errors/AppError.js';
import type {GlobalEventBus} from '../sse/global-bus.js';
import {githubPackage,type SkillFetch} from './github.js';
import {SKILL_LIMITS,unpackSkill,invalid} from './package.js';
import {SkillService} from './service.js';
const idParams={type:'object',required:['id'],properties:{id:{type:'string',minLength:1,maxLength:100}}};
const enabledBody={type:'object',required:['enabled'],additionalProperties:false,properties:{enabled:{type:'boolean'}}};
export function registerSkillRoutes(app:FastifyInstance,service:SkillService,opts:{sync?:GlobalEventBus;fetcher?:SkillFetch}={}):void{
 const auth=async(req:FastifyRequest,reply:FastifyReply)=>{const {userId}=requireSession(req);await service.authorize(userId);reply.header('Cache-Control','private, no-store').header('Pragma','no-cache');return userId;};
 app.get('/api/v1/skills',async(req,reply)=>({skills:await service.list(await auth(req,reply)),limits:SKILL_LIMITS}));
 app.get('/api/v1/skills/:id',{schema:{params:idParams}},async(req,reply)=>({skill:await service.get(await auth(req,reply),(req.params as {id:string}).id)}));
 app.get('/api/v1/skills/:id/resource',{schema:{params:idParams,querystring:{type:'object',required:['path'],additionalProperties:false,properties:{path:{type:'string',maxLength:512}}}}},async(req,reply)=>({text:await service.resource(await auth(req,reply),(req.params as {id:string}).id,(req.query as {path:string}).path)}));
 app.post('/api/v1/skills/import/github',{schema:{body:{type:'object',required:['url'],additionalProperties:false,properties:{url:{type:'string',maxLength:2000}}}}},async(req,reply)=>{
  const user=await auth(req,reply),{pkg,source}=await githubPackage((req.body as {url:string}).url,opts.fetcher);
  const result=await service.install(user,pkg,{type:'github',...source},req.id,req.ip);opts.sync?.bump();reply.code(result.duplicate?200:201);return result;
 });
 app.post('/api/v1/skills/import/upload',{bodyLimit:SKILL_LIMITS.upload+65536},async(req,reply)=>{
  const user=await auth(req,reply);
  if(!req.isMultipart())invalid('需要 multipart 单文件上传');
  const parts=req.parts({limits:{fileSize:SKILL_LIMITS.upload,files:1,fields:0,parts:1}}),first=await parts.next();
  if(first.done||first.value.type!=='file'||first.value.fieldname!=='file')invalid('请选择 SKILL.md 或 ZIP 文件');
  const part=first.value;let buffer:Buffer;
  try{buffer=await part.toBuffer();const extra=await parts.next();if(!extra.done)invalid('仅允许单个 Skill 文件');}
  catch{part.file.resume();throw new AppError('payload_too_large',{message:'Skill upload invalid or too large',userMessage:'上传不完整、含额外字段或超过 10 MiB 限制'});}
  if(part.file.truncated)throw new AppError('payload_too_large',{message:'Skill upload too large'});
  const pkg=await unpackSkill(buffer,part.filename),result=await service.install(user,pkg,{type:'upload'},req.id,req.ip);
  opts.sync?.bump();reply.code(result.duplicate?200:201);return result;
 });
 app.patch('/api/v1/skills/:id',{schema:{params:idParams,body:enabledBody}},async(req,reply)=>{
  await service.configure(await auth(req,reply),(req.params as {id:string}).id,(req.body as {enabled:boolean}).enabled,req.id,req.ip);opts.sync?.bump();return reply.code(204).send();
 });
 app.delete('/api/v1/skills/:id',{schema:{params:idParams}},async(req,reply)=>{
  await service.configure(await auth(req,reply),(req.params as {id:string}).id,'delete',req.id,req.ip);opts.sync?.bump();return reply.code(204).send();
 });
 app.get('/api/v1/agents/:agentId/skills',async(req,reply)=>({skills:await service.list(await auth(req,reply),(req.params as {agentId:string}).agentId)}));
 app.put('/api/v1/agents/:agentId/skills/:skillId',{schema:{body:enabledBody}},async(req,reply)=>{
  const p=req.params as {agentId:string;skillId:string};await service.grant(await auth(req,reply),p.agentId,p.skillId,(req.body as {enabled:boolean}).enabled,req.id,req.ip);opts.sync?.bump();return reply.code(204).send();
 });
}
