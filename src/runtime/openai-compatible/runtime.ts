import type {RetryPolicy} from '../retry.js';
import{responsesFetch}from'./responses.js';
import{chatTransport}from'../chat-transport.js';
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
  retry?: RetryPolicy,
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
    ...((snapshot as OpenRouterSnapshotInput & {request_purpose?:string}).request_purpose==='recall-reviewer-shadow'?{connectTimeoutMs:0}:{}),
    retry,
    baseUrl,
    model: snapshot.model,
    params: Object.fromEntries(
      Object.entries(snapshot.params ?? {}).filter(
        ([key]) =>
          key !== "include_usage" && key !== "cache" && key !== "memory_recall",
      ),
    ),
    runtimeIdentity: "openai-compatible",
    fetchImpl: snapshot.params?.api_mode==='responses'?responsesFetch(publicProviderFetch):publicProviderFetch,
    streamIncludeUsage: snapshot.params?.include_usage === true,
  });
}

/** Non-streaming endpoints use the same event/tool loop; only the wire response is adapted. */
export function compatibleFetch(upstream:typeof fetch,streaming:boolean):typeof fetch {return chatTransport(upstream,{stream:streaming});}
