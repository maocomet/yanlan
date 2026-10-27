const RESOURCE = new URL('https://brain.maomao.im/mcp');
const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 10_000;

function safeUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') throw new Error('unsafe_url');
  return url;
}

async function boundedJson(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, redirect:'manual', signal:controller.signal, headers:{ accept:'application/json', ...(init.headers ?? {}) } });
    if (response.status >= 300 && response.status < 400) throw new Error('redirect_rejected');
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('missing_body');
    const chunks=[];let size=0;
    for (;;) { const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_BYTES){await reader.cancel();throw new Error('response_too_large');}chunks.push(part.value); }
    const body=Buffer.concat(chunks.map((chunk)=>Buffer.from(chunk))).toString('utf8');
    return { response, json:JSON.parse(body) };
  } finally { clearTimeout(timer); }
}

function challengeMetadata(header) {
  const match=header?.match(/resource_metadata="([^"]+)"/iu);
  return match?.[1];
}

export async function discoverObOAuth() {
  const probe=await fetch(RESOURCE,{method:'POST',redirect:'manual',headers:{accept:'application/json, text/event-stream','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'yanlan-oauth-discovery',version:'1'}}})});
  const pointer=challengeMetadata(probe.headers.get('www-authenticate'));
  const resourceMetadataUrl=safeUrl(pointer ?? new URL(`/.well-known/oauth-protected-resource${RESOURCE.pathname}`,RESOURCE).href);
  if(resourceMetadataUrl.origin!==RESOURCE.origin)throw new Error('resource_metadata_cross_origin');
  const resourceResult=await boundedJson(resourceMetadataUrl);
  const metadata=resourceResult.json;
  if(typeof metadata!=='object'||metadata===null)throw new Error('invalid_resource_metadata');
  const resource=typeof metadata.resource==='string'?safeUrl(metadata.resource):undefined;
  const servers=Array.isArray(metadata.authorization_servers)?metadata.authorization_servers:[];
  if(servers.length!==1||typeof servers[0]!=='string')throw new Error('authorization_server_not_unique');
  const issuer=safeUrl(servers[0]);
  const authorizationMetadataUrl=new URL('/.well-known/oauth-authorization-server',issuer);
  const authorizationResult=await boundedJson(authorizationMetadataUrl);
  const auth=authorizationResult.json;
  if(typeof auth!=='object'||auth===null)throw new Error('invalid_authorization_metadata');
  const methods=Array.isArray(auth.token_endpoint_auth_methods_supported)?auth.token_endpoint_auth_methods_supported:[];
  const grants=Array.isArray(auth.grant_types_supported)?auth.grant_types_supported:[];
  const responses=Array.isArray(auth.response_types_supported)?auth.response_types_supported:[];
  const challenges=Array.isArray(auth.code_challenge_methods_supported)?auth.code_challenge_methods_supported:[];
  const scopes=Array.isArray(auth.scopes_supported)?auth.scopes_supported.filter((x)=>typeof x==='string'):[];
  const endpoint=(name)=>typeof auth[name]==='string'&&safeUrl(auth[name]).origin===issuer.origin;
  return {
    resource_status:probe.status,
    challenge_metadata:pointer!==undefined,
    resource_metadata_status:resourceResult.response.status,
    resource_match:resource?.href===RESOURCE.href,
    authorization_server_count:servers.length,
    authorization_server_same_origin:issuer.origin===RESOURCE.origin,
    authorization_metadata_status:authorizationResult.response.status,
    issuer_match:typeof auth.issuer==='string'&&safeUrl(auth.issuer).href===issuer.href,
    authorization_endpoint:endpoint('authorization_endpoint'),token_endpoint:endpoint('token_endpoint'),registration_endpoint:endpoint('registration_endpoint'),revocation_endpoint:endpoint('revocation_endpoint'),
    pkce_s256:challenges.includes('S256'),authorization_code:grants.length===0||grants.includes('authorization_code'),response_code:responses.includes('code'),
    token_auth_methods:methods.filter((x)=>['none','client_secret_basic','client_secret_post'].includes(x)).sort(),
    resource_parameter_required:true,scope_count:scopes.length,scopes_present:scopes.length>0,
  };
}

if(import.meta.url===`file://${process.argv[1]?.replaceAll('\\','/')}`){discoverObOAuth().then((summary)=>process.stdout.write(`${JSON.stringify(summary)}\n`)).catch((error)=>{const safe=error instanceof Error&&/^[a-z_]+$/u.test(error.message)?error.message:'discovery_failed';process.stdout.write(`${JSON.stringify({error:safe})}\n`);process.exitCode=1;});}
