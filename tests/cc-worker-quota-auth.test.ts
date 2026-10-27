import{it,expect}from'vitest';
import{mkdtemp,writeFile,chmod,rm,symlink,rename}from'node:fs/promises';
import{readQuotaAuthorization}from'../src/cc-worker/quota-auth.js';
import{QuotaEndpointClient,parseQuota}from'../src/cc-worker/quota.js';
it('private separate credential is read afresh; expired, wrong scope, broad mode and links are denied',async()=>{
 const dir=await mkdtemp('/tmp/yanlan-quota-test-');await chmod(dir,0o700);const path=dir+'/auth.json',now=new Date('2026-10-26T00:00Z');
 const put=async(token:string,extra={})=>writeFile(path,JSON.stringify({claudeAiOauth:{accessToken:token,expiresAt:now.getTime()+3600000,scopes:['user:profile'],...extra}}),{mode:0o600});
 try{await put('fictional-one');expect(await readQuotaAuthorization(path,now)).toBe('fictional-one');await put('fictional-two');expect(await readQuotaAuthorization(path,now)).toBe('fictional-two');await put('expired',{expiresAt:now.getTime()});expect(await readQuotaAuthorization(path,now)).toBeUndefined();await put('wrong-scope',{scopes:['user:inference']});expect(await readQuotaAuthorization(path,now)).toBeUndefined();await put('private');await chmod(path,0o644);expect(await readQuotaAuthorization(path,now)).toBeUndefined();await chmod(path,0o600);await symlink(path,dir+'/link');expect(await readQuotaAuthorization(dir+'/link',now)).toBeUndefined();await chmod(dir,0o755);expect(await readQuotaAuthorization(path,now)).toBeUndefined();}finally{await rm(dir,{recursive:true,force:true});}
});
it('absent quota authorization never sends chat credentials upstream and model-specific real windows survive',async()=>{
 let called=false;const client=new QuotaEndpointClient({enabled:true,endpoint:'https://example.test/usage',authorization:'chat-secret-must-not-fallback',authorizationProvider:async()=>undefined,fetchImpl:async()=>{called=true;throw Error('unexpected');}});
 expect((await client.load()).reason).toBe('quota_reauthentication_required');expect(called).toBe(false);
 const result=parseQuota({five_hour:{utilization:12.5},seven_day:{utilization:40},seven_day_opus:{utilization:60},seven_day_sonnet:null});expect(result.windows.map(w=>w.kind)).toEqual(['five_hour','seven_day','seven_day_opus']);expect(result.windows[0]?.usedPercentage).toBe(12.5);
});
it('account-pinned independent credential supports atomic renewal and denies a different or missing identity',async()=>{
 const dir=await mkdtemp('/tmp/yanlan-quota-pin-');await chmod(dir,0o700);
 const path=dir+'/.credentials.json',now=new Date('2026-10-26T00:00Z');
 const auth=(token:string)=>JSON.stringify({claudeAiOauth:{accessToken:token,expiresAt:now.getTime()+3600000,scopes:['user:profile']}});
 try{
  await writeFile(path,auth('fictional-old'),{mode:0o600});
  expect(await readQuotaAuthorization(path,now,'fictional-account')).toBeUndefined();
  await writeFile(dir+'/.claude.json',JSON.stringify({oauthAccount:{accountUuid:'fictional-account'}}),{mode:0o600});
  expect(await readQuotaAuthorization(path,now,'fictional-account')).toBe('fictional-old');
  await writeFile(dir+'/renewed',auth('fictional-renewed'),{mode:0o600});await rename(dir+'/renewed',path);
  expect(await readQuotaAuthorization(path,now,'fictional-account')).toBe('fictional-renewed');
  expect(await readQuotaAuthorization(path,now,'different-account')).toBeUndefined();
  await chmod(dir+'/.claude.json',0o644);expect(await readQuotaAuthorization(path,now,'fictional-account')).toBeUndefined();
 }finally{await rm(dir,{recursive:true,force:true});}
});
