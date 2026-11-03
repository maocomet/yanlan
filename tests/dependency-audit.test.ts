import {it,expect} from 'vitest';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import {join,resolve,delimiter} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';

it('release audit retains moderate developer findings and rejects production, critical and invalid scan results',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'yanlan-audit-gate-'));
 try{
  const bin=join(dir,'bin');await mkdir(bin);
  await writeFile(join(bin,'npm'),`#!/usr/bin/env node
   const report=JSON.parse(process.env.YANLAN_FICTIONAL_AUDIT_REPORT);
   process.stdout.write(JSON.stringify(process.argv.includes('--omit=dev')?report.production:report.all));process.exit(report.exit||0);`,{mode:0o700});
  const clean={metadata:{vulnerabilities:{total:0,high:0,critical:0,moderate:0}},vulnerabilities:{}};
  const moderate={metadata:{vulnerabilities:{total:6,high:0,critical:0,moderate:6}},vulnerabilities:{fixture:{severity:'moderate'}}};
  const run=(production:unknown,all:unknown)=>spawnSync(process.execPath,[resolve('scripts/audit-release.mjs'),join(dir,'evidence')],{encoding:'utf8',env:{...process.env,PATH:bin+delimiter+process.env.PATH,YANLAN_FICTIONAL_AUDIT_REPORT:JSON.stringify({production,all,exit:1})}});
  const allowed=run(clean,moderate);expect(allowed.status,allowed.stderr).toBe(0);expect(JSON.parse(allowed.stdout).all.moderate).toBe(6);
  expect(JSON.parse(await readFile(join(dir,'evidence','audit-all.json'),'utf8')).vulnerabilities.fixture.severity).toBe('moderate');
  expect(run({...clean,metadata:{vulnerabilities:{total:1,high:1,critical:0}}},moderate).status).not.toBe(0);
  expect(run(clean,{...clean,metadata:{vulnerabilities:{total:1,high:0,critical:1}}}).status).not.toBe(0);
  const unavailable=run({error:{code:'E503'}},moderate);expect(unavailable.status).not.toBe(0);expect(unavailable.stderr).toContain('Audit response invalid');
 }finally{await rm(dir,{recursive:true,force:true});}
});
