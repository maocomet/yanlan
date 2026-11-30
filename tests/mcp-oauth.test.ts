/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe,expect,it,vi } from 'vitest';
import { McpOAuthService } from '../src/mcp/oauth.js';
import { InMemorySecretStore } from '../src/secret/SecretStore.js';
import { toMcpServerDto } from '../src/routes/dto.js';

const key=Buffer.alloc(32,7).toString('base64');
function harness(){
 const row:any={id:'s1',name:'ombre-brain',description:null,url:'https://brain.example/mcp',transport:'streamable-http',authType:'oauth',authTokenRef:null,authTokenCiphertext:null,status:'disconnected',enabled:1,createdAt:new Date(0),updatedAt:new Date(0)};
 const repo={findById:vi.fn(async()=>row),update:vi.fn(async(_id:string,p:any)=>Object.assign(row,p))};
 const requests:{url:string;body:string}[]=[];
 const fetchImpl=vi.fn(async(input:any,init:any={})=>{const url=String(input);requests.push({url,body:String(init.body??'')});if(url.includes('oauth-protected-resource'))return new Response(JSON.stringify({resource:row.url,authorization_servers:['https://brain.example']}),{status:200});if(url.endsWith('oauth-authorization-server'))return new Response(JSON.stringify({issuer:'https://brain.example',authorization_endpoint:'https://brain.example/authorize',token_endpoint:'https://brain.example/token',registration_endpoint:'https://brain.example/register',code_challenge_methods_supported:['S256']}),{status:200});if(url.endsWith('/register'))return new Response(JSON.stringify({client_id:'public-client'}),{status:201});if(url.endsWith('/token'))return new Response(JSON.stringify({access_token:'secret-access',refresh_token:'secret-refresh',token_type:'Bearer',expires_in:3600}),{status:200});throw new Error('unexpected');}) as any;
 return{row,repo,requests,service:new McpOAuthService(repo as any,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],fetchImpl)};
}

describe('MCP OAuth service',()=>{
 it('preserves an explicitly configured administrator origin restriction before network access',async()=>{
  const h=harness(),fetchImpl=vi.fn();
  const service=new McpOAuthService(h.repo as any,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://different.example'],fetchImpl as any);
  await expect(service.start('s1','u1')).rejects.toThrow(/allowlist/u);
  expect(fetchImpl).not.toHaveBeenCalled();
 });
 it('uses PKCE S256, resource binding and one-time state without leaking verifier',async()=>{const h=harness(),start=await h.service.start('s1','u1');const u=new URL(start.authorizationUrl);expect(u.searchParams.get('code_challenge_method')).toBe('S256');expect(u.searchParams.get('resource')).toBe(h.row.url);expect(u.searchParams.get('code_verifier')).toBeNull();const state=u.searchParams.get('state')!;await h.service.callback({state,code:'one-time-code'});await expect(h.service.callback({state,code:'again'})).rejects.toThrow(/state/u);expect(JSON.stringify(await h.service.status(h.row))).not.toContain('secret-access');});
 it('rejects cross-origin authorization servers',async()=>{const h=harness();h.service=new McpOAuthService(h.repo as any,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],vi.fn(async()=>new Response(JSON.stringify({resource:h.row.url,authorization_servers:['https://evil.example']}),{status:200})) as any);await expect(h.service.start('s1','u1')).rejects.toThrow(/allowlist/u);});
 it('rejects expired and wrong state before token exchange',async()=>{
  const h=harness();let now=0;h.service=new McpOAuthService(h.repo as any,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],(h.service as any).fetchImpl,()=>now);
  const start=await h.service.start('s1','u1'),state=new URL(start.authorizationUrl).searchParams.get('state')!;
  await expect(h.service.callback({state:'wrong',code:'c'})).rejects.toThrow(/state/u);
  now=10*60_000+1;
  await expect(h.service.callback({state,code:'c'})).rejects.toThrow(/state/u);
 });
 it('invalidates every older state for the server on a new start',async()=>{
  const h=harness(),a=await h.service.start('s1','u1'),b=await h.service.start('s1','u2');
  await expect(h.service.callback({state:new URL(a.authorizationUrl).searchParams.get('state')!,code:'old'})).rejects.toThrow(/state/u);
  await expect(h.service.callback({state:new URL(b.authorizationUrl).searchParams.get('state')!,code:'new'})).resolves.toMatchObject({serverId:'s1'});
 });
 it('revoke, disable, auth change and delete invalidate or reject old callbacks',async()=>{
  for(const change of ['revoke','disable','auth','delete'] as const){
   const h=harness(),start=await h.service.start('s1','u1'),state=new URL(start.authorizationUrl).searchParams.get('state')!;
   if(change==='revoke')await h.service.revoke('s1');
   else if(change==='disable')h.row.enabled=0;
   else if(change==='auth')h.row.authType='none';
   else h.repo.findById.mockResolvedValue(undefined);
   await expect(h.service.callback({state,code:'must-not-persist'})).rejects.toBeInstanceOf(Error);
   expect(h.row.authTokenRef).toBeNull();
  }
 });
 it('fails closed when a metadata response exceeds the body limit',async()=>{
  const h=harness();
  h.service=new McpOAuthService(h.repo as any,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],vi.fn(async()=>new Response(`{"padding":"${'x'.repeat(70_000)}"}`,{status:200})) as any);
  await expect(h.service.start('s1','u1')).rejects.toMatchObject({code:'provider_unconfigured'});
 });
 it('single-flights refresh and rotates encrypted bundle',async()=>{const h=harness(),start=await h.service.start('s1','u1'),state=new URL(start.authorizationUrl).searchParams.get('state')!;await h.service.callback({state,code:'c'});const ciphertext=h.row.authTokenCiphertext.toString('utf8');const bundle=JSON.parse(await new InMemorySecretStore(key).decrypt(ciphertext));bundle.expires_at=0;h.row.authTokenCiphertext=Buffer.from(await new InMemorySecretStore(key).encrypt(JSON.stringify(bundle)));const before=h.requests.filter(x=>x.url.endsWith('/token')).length;const [a,b]=await Promise.all([h.service.accessToken(h.row),h.service.accessToken(h.row)]);expect(a).toBe('secret-access');expect(b).toBe('secret-access');expect(h.requests.filter(x=>x.url.endsWith('/token')).length-before).toBe(1);});
 it('separates initial authorization from silent refresh rotation persistence',async()=>{
  const h=harness(),store=new InMemorySecretStore(key);
  const persister={authorized:vi.fn(async(_id:string,p:any)=>Object.assign(h.row,p)),rotated:vi.fn(async(_id:string,p:any)=>Object.assign(h.row,p)),revoked:vi.fn(),invalidGrant:vi.fn()};
  h.service=new McpOAuthService(h.repo as any,store,'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],(h.service as any).fetchImpl,Date.now,persister);
  const started=await h.service.start('s1','u1');await h.service.callback({state:new URL(started.authorizationUrl).searchParams.get('state')!,code:'c'});
  expect(persister.authorized).toHaveBeenCalledTimes(1);expect(persister.rotated).not.toHaveBeenCalled();
  const bundle=JSON.parse(await store.decrypt(h.row.authTokenCiphertext.toString('utf8')));bundle.expires_at=0;h.row.authTokenCiphertext=Buffer.from(await store.encrypt(JSON.stringify(bundle)));
  await Promise.all([h.service.accessToken(h.row),h.service.accessToken(h.row)]);
  expect(persister.rotated).toHaveBeenCalledTimes(1);expect(persister.authorized).toHaveBeenCalledTimes(1);
 });
 it('revoke removes only encrypted credential state',async()=>{const h=harness();await h.service.revoke('s1');expect(h.row).toMatchObject({authTokenRef:null,authTokenCiphertext:null,status:'disconnected'});});
 it('invalid_grant clears unusable credentials without exposing the provider body',async()=>{
  const h=harness(),start=await h.service.start('s1','u1'),state=new URL(start.authorizationUrl).searchParams.get('state')!;
  await h.service.callback({state,code:'c'});
  const store=new InMemorySecretStore(key),bundle=JSON.parse(await store.decrypt(h.row.authTokenCiphertext.toString('utf8')));bundle.expires_at=0;h.row.authTokenCiphertext=Buffer.from(await store.encrypt(JSON.stringify(bundle)));
  h.service=new McpOAuthService(h.repo as any,store,'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],vi.fn(async()=>new Response(JSON.stringify({error:'invalid_grant',error_description:'Bearer private-secret'}),{status:400})) as any);
  const error=await h.service.accessToken(h.row).catch((caught:unknown)=>caught);
  expect(String(error)).not.toContain('private-secret');
  expect(h.row).toMatchObject({authTokenRef:null,authTokenCiphertext:null,status:'error'});
 });
 it('MCP DTO never exposes token references or ciphertext',()=>{
  const h=harness();h.row.authTokenRef='mcp:sk_s1';h.row.authTokenCiphertext=Buffer.from('private-secret');
  const dto=toMcpServerDto(h.row);
  expect(dto).toMatchObject({needs_authorization:false,credential_available:true});
  expect(JSON.stringify(dto)).not.toMatch(/auth_token_ref|ciphertext|private-secret/u);
 });
 it('Gate 7.5 MCP DTO exposes only aggregate read-only eligibility',()=>{
  const h=harness();h.row.cachedTools={tools:[{name:'private-name',parameters:{type:'object'},read_only_hint:true}]};
  const dto=toMcpServerDto(h.row);expect(dto.read_only).toBe(true);expect(JSON.stringify(dto)).not.toContain('private-name');
  h.row.cachedTools={tools:[{name:'write',read_only_hint:false}]};expect(toMcpServerDto(h.row).read_only).toBe(false);
 });
});

it('allows a separately allowlisted authorization origin and still binds the resource and PKCE',async()=>{
 const h=harness();const fetchImpl=vi.fn(async(input:any)=>{const url=String(input);if(url.includes('oauth-protected-resource'))return new Response(JSON.stringify({resource:h.row.url,authorization_servers:['https://auth.example/tenant']}));if(url.includes('oauth-authorization-server'))return new Response(JSON.stringify({issuer:'https://auth.example/tenant',authorization_endpoint:'https://auth.example/authorize',token_endpoint:'https://auth.example/token',registration_endpoint:'https://auth.example/register',code_challenge_methods_supported:['S256']}));if(url.endsWith('/register'))return new Response(JSON.stringify({client_id:'fictional-public-client'}));throw new Error('unexpected');}) as any;
 const service=new McpOAuthService(h.repo as any,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example','https://auth.example'],fetchImpl);
 const started=await service.start('s1','u1');expect(new URL(started.authorizationUrl).origin).toBe('https://auth.example');expect(new URL(started.authorizationUrl).searchParams.get('resource')).toBe(h.row.url);
});
it('never returns an OAuth access token after the MCP resource URL changes',async()=>{const h=harness(),started=await h.service.start('s1','u1');await h.service.callback({state:new URL(started.authorizationUrl).searchParams.get('state')!,code:'fictional-code'});h.row.url='https://brain.example/other-resource';await expect(h.service.accessToken(h.row)).rejects.toThrow(/resource changed/);expect(await h.service.status(h.row)).toMatchObject({needsAuthorization:true,connected:false});});

it('allows idempotent duplicate HTML callback only within 60s for exact same code without extra token exchange, and rejects different code or expired window',async()=>{
 const h=harness();let now=1_000_000;
 const repo=h.repo as any;
 const svc=new McpOAuthService(repo,new InMemorySecretStore(key),'http://127.0.0.1:4400/api/v1/mcp-oauth/callback',['https://brain.example'],(h.service as any).fetchImpl,()=>now);
 const started=await svc.start('s1','u1');
 const state=new URL(started.authorizationUrl).searchParams.get('state')!;
 const tokenCallsBefore=h.requests.filter(x=>x.url.endsWith('/token')).length;
 await expect(svc.callback({state,code:'same-code'},{allowCompletedDuplicate:true})).resolves.toMatchObject({serverId:'s1'});
 expect(h.requests.filter(x=>x.url.endsWith('/token')).length-tokenCallsBefore).toBe(1);

 // Same code within 60s for HTML duplicate delivery resolves cleanly with 0 extra token calls.
 now+=500;
 await expect(svc.callback({state,code:'same-code'},{allowCompletedDuplicate:true})).resolves.toMatchObject({serverId:'s1',duplicateCompleted:true});
 expect(h.requests.filter(x=>x.url.endsWith('/token')).length-tokenCallsBefore).toBe(1);

 // Different code is rejected immediately even inside 60s window.
 await expect(svc.callback({state,code:'other-code'},{allowCompletedDuplicate:true})).rejects.toThrow(/state/u);

 // Past 60s duplicate window is rejected.
 now+=61_000;
 await expect(svc.callback({state,code:'same-code'},{allowCompletedDuplicate:true})).rejects.toThrow(/state/u);
});
