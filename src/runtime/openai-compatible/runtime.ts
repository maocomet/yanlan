import { OpenRouterRuntime } from '../openrouter/runtime.js';
import type { OpenRouterSnapshotInput } from '../openrouter/runtime.js';
import { normalizePublicBaseUrl, publicProviderFetch } from '../../network/public-fetch.js';
import { ChatRuntimeError } from '../errors.js';

/** Reuse the tested OpenAI wire/tool loop, with separate identity and a DNS-pinned public-only transport. */
export async function createCompatibleRuntime(snapshot:OpenRouterSnapshotInput,resolveKey:(ref:string)=>Promise<string>):Promise<OpenRouterRuntime> {
  if(!snapshot.key_ref)throw new ChatRuntimeError('runtime_unavailable','自定义 Provider 未配置凭据');
  const baseUrl=normalizePublicBaseUrl(snapshot.base_url);const apiKey=await resolveKey(snapshot.key_ref);
  return new OpenRouterRuntime({apiKey,baseUrl,model:snapshot.model,params:Object.fromEntries(Object.entries(snapshot.params??{}).filter(([key])=>key!=='include_usage'&&key!=='cache'&&key!=='memory_recall')),runtimeIdentity:'openai-compatible',fetchImpl:publicProviderFetch,streamIncludeUsage:snapshot.params?.include_usage===true});
}
