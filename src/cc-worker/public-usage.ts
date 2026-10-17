import type { ExternalUsage } from "../external/protocol.js";
/** Read only publicly emitted CLI result usage; never inspect private session files. */
export function publicResultUsage(raw: unknown): ExternalUsage | undefined {
  if (!raw || typeof raw !== "object") return;
  const input = raw as Record<string, unknown>;
  const count = (x: unknown) =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : null;
  const inputTokens = count(input.input_tokens),
    outputTokens = count(input.output_tokens),
    cacheRead = count(input.cache_read_input_tokens);
  if (inputTokens === null && outputTokens === null && cacheRead === null)
    return;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheRead,
    accuracy: "official",
  };
}
