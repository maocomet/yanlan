import type { ExternalUsage } from "../external/protocol.js";
export interface PublicContextUsage {input_tokens:number;output_tokens:number;source:'claude-message-usage'}
/** One public assistant/message_start usage, NEVER aggregate result.usage. Missing cache counters stay unknown. */
export function publicContextUsage(raw:unknown):PublicContextUsage|undefined{
 if(!raw||typeof raw!=='object')return;const u=raw as Record<string,unknown>,keys=['input_tokens','cache_read_input_tokens','cache_creation_input_tokens','output_tokens'];
 if(keys.some(k=>!Number.isSafeInteger(u[k])||Number(u[k])<0))return;
 const input=Number(u.input_tokens)+Number(u.cache_read_input_tokens)+Number(u.cache_creation_input_tokens);
 if(!Number.isSafeInteger(input)||input<=0)return;return{input_tokens:input,output_tokens:Number(u.output_tokens),source:'claude-message-usage'};
}
/** Read only publicly emitted CLI result usage; never inspect private session files. */
export function publicResultUsage(raw: unknown): ExternalUsage | undefined {
  if (!raw || typeof raw !== "object") return;
  const input = raw as Record<string, unknown>;
  const count = (x: unknown) =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : null;
  const inputTokens = count(input.input_tokens),
    outputTokens = count(input.output_tokens),
    cacheRead = count(input.cache_read_input_tokens),
    cacheCreation = count(input.cache_creation_input_tokens);
  // Anthropic's input_tokens excludes both cached categories. Show comparable
  // total input, derived only when all three official counters are available.
  const sum = inputTokens !== null && cacheRead !== null && cacheCreation !== null
    ? inputTokens + cacheRead + cacheCreation : null;
  const totalInput = sum !== null && Number.isSafeInteger(sum) ? sum : null;
  if (inputTokens === null && outputTokens === null && cacheRead === null)
    return;
  return {
    input_tokens: totalInput ?? inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheRead,
    accuracy: "official",
    ...(totalInput !== null ? {derived_fields:["input_tokens"]} : {}),
  };
}
