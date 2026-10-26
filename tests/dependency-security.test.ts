import {it,expect} from 'vitest';
import Fastify from 'fastify';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

it('patched Fastify preserves the schema-coerced primitive and enforces deny-all schemas and header dependencies',async()=>{
 const app=Fastify();
 app.post('/primitive',{schema:{body:{type:'integer',minimum:1,maximum:10}}},async req=>({kind:typeof req.body,value:req.body}));
 app.post('/denied',{schema:{body:false}},async()=>({unexpected:true}));
 app.get('/headers',{schema:{headers:{type:'object',properties:{'X-Admin':{type:'string'},'X-Admin-Token':{type:'string'}},dependencies:{'X-Admin':['X-Admin-Token']}}}},async()=>({allowed:true}));
 try{
  const primitive=await app.inject({method:'POST',url:'/primitive',headers:{'content-type':'application/json'},payload:'"10"'});
  expect(primitive.statusCode).toBe(200);expect(primitive.json()).toEqual({kind:'number',value:10});
  expect((await app.inject({method:'POST',url:'/denied',payload:{}})).statusCode).toBe(400);
  expect((await app.inject({url:'/headers',headers:{'x-admin':'yes'}})).statusCode).toBe(400);
  expect((await app.inject({url:'/headers',headers:{'x-admin':'yes','x-admin-token':'fictional'}})).statusCode).toBe(200);
 }finally{await app.close();}
});
it('malformed public requests cannot dispatch into a protected sibling fallback',async()=>{
 const app=Fastify();let privateCalls=0;
 app.register(async child=>{child.get('/ok',async()=>({public:true}));},{prefix:'/public'});
 app.register(async child=>{child.setNotFoundHandler({preHandler:async(_req,reply)=>{reply.code(401).send({denied:true});}},async()=>{privateCalls++;return {privateFixture:'not exposed'};});},{prefix:'/private'});
 try{
  for(const method of ['GET','POST','TRACE'] as const){const response=await app.inject({method,url:'/public/%ZZ'});expect(response.statusCode).toBe(400);expect(response.body).not.toContain('not exposed');}
  expect(privateCalls).toBe(0);
 }finally{await app.close();}
});
it('both real AJV and serialization URI resolver majors reject malformed IPv6 and preserve relative paths',()=>{
 const req=createRequire(import.meta.url),compiler=createRequire(req.resolve('@fastify/ajv-compiler'));
 const ajv=createRequire(compiler.resolve('ajv'));
 for(const uri of [compiler('fast-uri'),ajv('fast-uri')]){
  expect(uri.parse('http://[::not-valid]/private').error).toBeTruthy();
  expect(uri.normalize('../x')).toBe('../x');
  expect(uri.parse('%6Aavascript:alert(1)').scheme).not.toBe('javascript');
 }
});
it('Tinypool ignores inherited worker and per-run module options in an isolated child process',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'yanlan-pool-security-'));
 try{
  const good=join(dir,'good.mjs'),other=join(dir,'other.mjs');
  await writeFile(good,"export default () => ({module:'expected',inherited:process.env.YANLAN_FICTIONAL_INHERITED||null,args:process.execArgv});");
  await writeFile(other,"export default () => ({module:'wrong'});");
  const req=createRequire(import.meta.url);
  const script=`import Tinypool from ${JSON.stringify(req.resolve('tinypool'))};
   Object.prototype.env={YANLAN_FICTIONAL_INHERITED:'must-not-propagate'};
   Object.prototype.execArgv=['--no-warnings'];
   const pool=new Tinypool({filename:${JSON.stringify(good)},minThreads:1,maxThreads:1});
   Object.prototype.filename=${JSON.stringify(other)};
   try{console.log(JSON.stringify(await pool.run({},{})));}finally{delete Object.prototype.env;delete Object.prototype.execArgv;delete Object.prototype.filename;await pool.destroy();}`;
  const entry=join(dir,'probe.mjs');await writeFile(entry,script);
  const output=execFileSync(process.execPath,[entry],{encoding:'utf8',timeout:15000});
  expect(JSON.parse(output.trim())).toEqual({module:'expected',inherited:null,args:[]});
 }finally{await rm(dir,{recursive:true,force:true});}
});
