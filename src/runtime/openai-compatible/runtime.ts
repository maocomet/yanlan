import { OpenRouterRuntime } from "../openrouter/runtime.js";
import type { OpenRouterSnapshotInput } from "../openrouter/runtime.js";
import {
  normalizePublicBaseUrl,
  publicProviderFetch,
} from "../../network/public-fetch.js";
import { ChatRuntimeError } from "../errors.js";

/** Reuse the tested OpenAI wire/tool loop, with separate identity and a DNS-pinned public-only transport. */
export async function createCompatibleRuntime(
  snapshot: OpenRouterSnapshotInput,
  resolveKey: (ref: string) => Promise<string>,
): Promise<OpenRouterRuntime> {
  if (!snapshot.key_ref)
    throw new ChatRuntimeError(
      "runtime_unavailable",
      "自定义 Provider 未配置凭据",
    );
  const baseUrl = normalizePublicBaseUrl(snapshot.base_url);
  const apiKey = await resolveKey(snapshot.key_ref);
  return new OpenRouterRuntime({
    apiKey,
    baseUrl,
    model: snapshot.model,
    params: Object.fromEntries(
      Object.entries(snapshot.params ?? {}).filter(
        ([key]) =>
          key !== "include_usage" && key !== "cache" && key !== "memory_recall",
      ),
    ),
    runtimeIdentity: "openai-compatible",
    fetchImpl: compatibleFetch(publicProviderFetch, snapshot.params?.stream !== false),
    streamIncludeUsage: snapshot.params?.include_usage === true,
  });
}

/** Non-streaming endpoints use the same event/tool loop; only the wire response is adapted. */
export function compatibleFetch(upstream: typeof fetch, streaming: boolean): typeof fetch {
 if(streaming)return upstream;
 return async(input,init)=>{
  const body=JSON.parse(String(init?.body??'{}')) as Record<string,unknown>;body.stream=false;delete body.stream_options;
  const response=await upstream(input,{...init,body:JSON.stringify(body)});
  if(!response.ok)return response;
  const data=await response.json() as {id?:string;choices?:Array<{index?:number;message?:Record<string,unknown>;finish_reason?:string}>;usage?:unknown};
  init?.signal?.throwIfAborted();
  if(!Array.isArray(data.choices)||!data.choices.length)throw new ChatRuntimeError('invalid_runtime_response','兼容服务未返回 choices');
  const chunks=data.choices.map((choice,index)=>({id:data.id,choices:[{index:choice.index??index,delta:{...choice.message,tool_calls:Array.isArray(choice.message?.tool_calls)?choice.message.tool_calls.map((call,i)=>({...call,index:i})):undefined},finish_reason:choice.finish_reason??'stop'}]}));
  if(data.usage)chunks.push({id:data.id,choices:[],usage:data.usage} as unknown as typeof chunks[number]);
  return new Response(chunks.map(chunk=>'data: '+JSON.stringify(chunk)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 };
}
