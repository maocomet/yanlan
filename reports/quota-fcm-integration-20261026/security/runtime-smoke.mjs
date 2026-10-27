// Build first. This copies only compiled code and package metadata into a private
// temporary directory, installs production dependencies, and performs local injection.
import assert from 'node:assert/strict';
import {mkdtemp,cp,copyFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const root=await mkdtemp(join(tmpdir(),'yanlan-production-only-'));
try{
 for(const file of ['package.json','package-lock.json'])await copyFile(file,join(root,file));
 await cp('dist',join(root,'dist'),{recursive:true});
 execFileSync('npm',['ci','--omit=dev','--ignore-scripts'],{cwd:root,stdio:'pipe',timeout:120000});
 const tree=JSON.parse(execFileSync('npm',['ls','--omit=dev','--all','--json'],{cwd:root,encoding:'utf8',timeout:30000}));
 const walk=d=>{for(const [name,v] of Object.entries(d.dependencies||{})){assert.ok(!['vitest','tinypool','@vitest/mocker','drizzle-kit'].includes(name));walk(v);}};walk(tree);
 const script=`import assert from 'node:assert/strict';import {buildApp} from './dist/server/app.js';import{loadConfig}from'./dist/config/load.js';
 const app=buildApp({config:loadConfig({NODE_ENV:'test',AUTH_TOKEN:'fictional-production-smoke-only',LOG_LEVEL:'silent'}),logger:false});
 try{assert.equal((await app.inject('/healthz')).statusCode,200);assert.equal((await app.inject('/api/v1/agents')).statusCode,401);console.log('PASS production-only boot, local health and unauthorized API; no dev tools, DB, model calls or real secrets');}finally{await app.close();}`;
 const {writeFile}=await import('node:fs/promises');await writeFile(join(root,'probe.mjs'),script);
 process.stdout.write(execFileSync(process.execPath,[join(root,'probe.mjs')],{cwd:root,encoding:'utf8',timeout:30000}));
 // Ensure the install did not rewrite the reviewed lock file.
 assert.equal(await readFile('package-lock.json','utf8'),await readFile(join(root,'package-lock.json'),'utf8'));
}finally{await rm(root,{recursive:true,force:true});}
