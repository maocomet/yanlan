// Explicit release policy: no production advisories and no high/critical tooling
// advisories. Remaining moderate dev findings are reported, never filtered out.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
const output=process.argv[2];
const reports={};
for(const [scope,args] of [['production',['--omit=dev']],['all',[]]]){
 const run=spawnSync('npm',['audit','--package-lock-only',...args,'--json'],{encoding:'utf8',timeout:60000,maxBuffer:8*1024*1024});
 if(run.error||![0,1].includes(run.status))throw Error('Audit process unavailable: '+scope);
 const report=JSON.parse(run.stdout);
 if(report.error||!report.metadata?.vulnerabilities||!report.vulnerabilities)throw Error('Audit response invalid: '+scope);
 reports[scope]=report;
}
const summary={observed_at:new Date().toISOString(),lock_sha256:createHash('sha256').update(readFileSync('package-lock.json')).digest('hex'),production:reports.production.metadata.vulnerabilities,all:reports.all.metadata.vulnerabilities,policy:'production total=0; all high=0 and critical=0; moderate dev findings remain visible; not a zero-risk assertion'};
if(output){mkdirSync(output,{recursive:true});for(const [scope,report] of Object.entries(reports))writeFileSync(join(output,'audit-'+scope+'.json'),JSON.stringify(report,null,2)+'\n');writeFileSync(join(output,'audit-summary.json'),JSON.stringify(summary,null,2)+'\n');}
console.log(JSON.stringify(summary,null,2));
if(summary.production.total!==0||summary.all.high!==0||summary.all.critical!==0)throw Error('Dependency release policy failed; inspect full audit findings');
