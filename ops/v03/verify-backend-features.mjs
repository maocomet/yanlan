/** Owned-preview smoke checks: temporary fictional rows only, no model requests. */
import assert from "node:assert/strict";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import http from "node:http";
const release = process.env.YANLAN_RELEASE_DIR;
assert.ok(release?.startsWith("/opt/yanlan-v03/releases/"));
const pg = createRequire(release + "/package.json")("pg");
const { createDb } = await import(release + "/dist/db/db.js");
const repo = await import(release + "/dist/repository/index.js");
const { ulid } = await import(release + "/dist/types/ulid.js");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = createDb(pool);
const sessionId = ulid(),
  cookie = randomBytes(32).toString("base64url");
const actors = [],
  conversations = [];
const checks = [];
function check(label, condition) {
  assert.ok(condition, label);
  checks.push(label);
}
async function call(method, path, body, authenticated = true) {
  const r = await fetch("http://127.0.0.1:4518/api/v1" + path, {
    method,
    headers: {
      ...(authenticated ? { cookie: "yanlan_session=" + cookie } : {}),
      ...(body
        ? {
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          }
        : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
}
function workerHealth() {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        socketPath: "/run/yanlan-v03/cc-worker.sock",
        path: "/healthz",
        headers: { authorization: "Bearer " + process.env.CC_SERVICE_TOKEN },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: JSON.parse(data) }),
        );
      },
    );
    r.on("error", reject);
    r.end();
  });
}
try {
  const meta = await pool.query(
    "SELECT current_database() AS name,(SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS migrations",
  );
  check(
    "dedicated_preview_database_with_20_migrations",
    meta.rows[0].name === "yanlan_v03_preview_test" &&
      meta.rows[0].migrations === 20,
  );
  const user = await pool.query(
    "SELECT id FROM user_account ORDER BY created_at LIMIT 1",
  );
  check("existing_login_account_preserved", user.rowCount === 1);
  await pool.query(
    "INSERT INTO device_session(id,user_id,token_hash,label,created_at,last_seen_at,expires_at) VALUES($1,$2,$3,'temporary backend-feature smoke check',now(),now(),now()+interval '5 minutes')",
    [
      sessionId,
      user.rows[0].id,
      createHash("sha256").update(cookie).digest("hex"),
    ],
  );
  let r = await call("GET", "/me/usage/today?timezone=Europe%2FBerlin");
  check(
    "authenticated_usage_through_real_frontend_proxy",
    r.status === 200 &&
      Number.isInteger(r.body.usage.seconds) &&
      r.body.usage.policy === "foreground-active-5m",
  );
  r = await call("GET", "/me/usage/today?timezone=UTC", undefined, false);
  check("usage_requires_authentication", r.status === 401);
  r = await call("GET", "/me/usage/today?timezone=not-a-timezone");
  check("invalid_timezone_rejected", r.status === 400);
  for (const suffix of ["a", "b"]) {
    const actor = await new repo.ActorRepository(db).create({
      slug: "features-smoke-" + suffix + "-" + Date.now(),
      name: "临时验收探针 " + suffix,
    });
    actors.push(actor.id);
  }
  // Synthetic metadata-only asset is never presented as an uploaded real image.
  const asset = await new repo.AvatarAssetRepository(db).create({
    storageKey: "temporary-smoke-" + randomUUID() + ".png",
    originalName: "fictional-smoke.png",
    mimeType: "image/png",
    sizeBytes: 33,
    width: 1,
    height: 1,
    checksumSha256: createHash("sha256").update(randomBytes(32)).digest("hex"),
  });
  try {
    r = await call("PUT", "/agents/" + actors[0] + "/avatar", {
      avatar_asset_id: asset.id,
    });
    check(
      "manual_partner_avatar_persists_through_real_process",
      r.status === 200 && r.body.avatar.avatar_asset_id === asset.id,
    );
    r = await call("GET", "/agents/" + actors[1] + "/avatar");
    check(
      "second_partner_avatar_isolated",
      r.status === 200 && r.body.avatar === null,
    );
    r = await call(
      "PUT",
      "/agents/" + actors[1] + "/avatar",
      { avatar_asset_id: asset.id },
      false,
    );
    check("manual_avatar_requires_authentication", r.status === 401);
    const history = await pool.query(
      "SELECT reason FROM agent_avatar_history WHERE agent_id=$1",
      [actors[0]],
    );
    check(
      "manual_avatar_change_audited",
      history.rows[0]?.reason === "user_selected",
    );
  } finally {
    await pool.query(
      "DELETE FROM agent_avatar_state WHERE agent_id=ANY($1::text[])",
      [actors],
    );
    await pool.query(
      "DELETE FROM agent_avatar_history WHERE agent_id=ANY($1::text[])",
      [actors],
    );
    await pool.query("DELETE FROM avatar_asset WHERE id=$1", [asset.id]);
  }
  for (const [i, type] of ["openai-compatible", "external"].entries()) {
    await new repo.RuntimeConfigRepository(db).create({
      agentId: actors[i],
      runtimeType: type,
      model: "fictional-no-model-call",
      params: {},
      capabilities: {},
    });
    const conv = await new repo.ConversationRepository(db).create({
      agentId: actors[i],
      title: "临时接口验收，无模型请求",
    });
    conversations.push(conv.id);
    const message = await new repo.MessageRepository(db).create({
      conversationId: conv.id,
      conversationSeq: 1,
      authorKind: "user",
      role: "user",
      content: "fictional smoke question",
    });
    r = await call("GET", "/conversations/" + conv.id + "/last-turn");
    check(
      type + "_last_turn_support_boundary",
      r.status === 200 && r.body.supported === (i === 0),
    );
    if (i === 0) {
      const generations = [];
      for (let n = 0; n < 2; n++) {
        const g = await new repo.GenerationRepository(db).create({
          conversationId: conv.id,
          agentId: actors[i],
          runtimeSnapshot: {
            runtime_type: type,
            model: "fictional-no-model-call",
          },
          systemPromptSnapshot: "",
          status: "completed",
          finishedAt: new Date(),
        });
        generations.push(g.id);
        await new repo.GenerationMessageLinkRepository(db).create({
          generationId: g.id,
          messageId: message.id,
          direction: "input",
          seqInGeneration: 1,
          isTrigger: true,
          roleSnapshot: "user",
          contentSnapshot: "fictional smoke question",
        });
      }
      r = await call(
        "POST",
        "/conversations/" + conv.id + "/last-turn/select",
        {
          message_id: message.id,
          generation_id: generations[0],
          expected_version: 0,
        },
      );
      check(
        "real_api_selects_synthetic_completed_version_without_model",
        r.status === 200 && r.body.selected_generation_id === generations[0],
      );
      r = await call("GET", "/conversations/" + conv.id + "/last-turn");
      check(
        "selected_version_survives_fresh_http_read",
        r.status === 200 &&
          r.body.selected_generation_id === generations[0] &&
          r.body.version === 1 &&
          r.body.versions.length === 2,
      );
      r = await call(
        "POST",
        "/conversations/" + conv.id + "/last-turn/select",
        {
          message_id: message.id,
          generation_id: generations[1],
          expected_version: 0,
        },
      );
      check("stale_version_rejected_in_real_process", r.status === 409);
    }
  }
  const worker = await workerHealth();
  check("yanlan_worker_health_without_model_call", worker.status === 200);
  console.log(
    JSON.stringify({ real_model_requests: 0, passed: checks.length, checks }),
  );
} finally {
  // Delete ONLY rows owned by this run. Never touch existing conversations/memories.
  for (const id of conversations) {
    await pool.query(
      "DELETE FROM chat_turn_selection WHERE message_id IN (SELECT id FROM message WHERE conversation_id=$1)",
      [id],
    );
    await pool.query("DELETE FROM generation WHERE conversation_id=$1", [id]);
    await pool.query("DELETE FROM conversation WHERE id=$1", [id]);
  }
  for (const id of actors)
    await pool.query("DELETE FROM ai_actor WHERE id=$1", [id]);
  await pool.query("DELETE FROM device_session WHERE id=$1", [sessionId]);
  await pool.end();
}
