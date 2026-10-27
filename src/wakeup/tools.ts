import { sql } from "drizzle-orm";
import type { Database } from "../db/db.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { RuntimeToolDeclaration } from "../runtime/types.js";
export const WAKEUP_DECIDE: RuntimeToolDeclaration = {
  name: "wakeup_decide",
  tool_kind: "builtin",
  description:
    "Only during a Yanlan background wakeup: explicitly choose send (then write your normal message) or silent (no visible message). This decision is immutable. Unavailable during ordinary user-requested chat.",
  parameters: {
    type: "object",
    properties: { action: { type: "string", enum: ["send", "silent"] } },
    required: ["action"],
    additionalProperties: false,
  },
};
export function registerWakeupTool(registry: ToolRegistry, db: Database) {
  registry.registerBuiltin("wakeup_decide", async (req, ctx) => {
    const a = req.arguments as Record<string, unknown>;
    const fail = {
      status: "failed" as const,
      error: { code: "tool_error", message: "唤醒决定无效或当前执行未获授权" },
    };
    if (
      !a ||
      typeof a !== "object" ||
      Object.keys(a).length !== 1 ||
      !["send", "silent"].includes(String(a.action)) ||
      ctx.signal?.aborted
    )
      return fail;
    return db.transaction(async (tx) => {
      const r = (
        await tx.execute<{
          id: string;
          decision: string | null;
          generation_id: string;
        }>(
          sql`SELECT r.id,r.decision,r.generation_id FROM wakeup_run_v1 r JOIN generation g ON g.id=r.generation_id JOIN tool_call t ON t.generation_id=g.id WHERE t.id=${ctx.toolCallId} AND t.tool_name='wakeup_decide' AND g.agent_id=${ctx.agentId ?? ""} AND g.runtime_snapshot->'wakeup'->>'runId'=r.id AND g.status IN ('pending','running','streaming') AND r.status='running' AND NOT r.cancel_requested AND r.outbound_started_at IS NOT NULL AND r.lease_until>now() FOR UPDATE OF r`,
        )
      ).rows[0];
      if (!r || (r.decision && r.decision !== a.action)) return fail;
      await tx.execute(
        sql`UPDATE wakeup_run_v1 SET decision=${a.action as string} WHERE id=${r.id}`,
      );
      if (a.action === "send")
        await tx.execute(
          sql`UPDATE message SET hidden=false WHERE source_event->>'wakeup_run_id'=${r.id}`,
        );
      return { status: "completed" as const, result: { action: a.action } };
    });
  });
}
