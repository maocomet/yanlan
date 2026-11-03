import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
const release = process.env.YANLAN_RELEASE_DIR;
assert.ok(release?.startsWith("/opt/yanlan-v03/"));
const pg = createRequire(release + "/package.json")("pg");
const { ulid } = await import(release + "/dist/types/ulid.js");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const cookie = randomBytes(32).toString("base64url"),
  hash = createHash("sha256").update(cookie).digest("hex"),
  sessionId = ulid();
const actors = [];
let attachmentId;
const result = { real_model_requests: 0, checks: [] };
function check(name, condition) {
  assert.ok(condition, name);
  result.checks.push(name);
}
async function call(method, path, body) {
  const response = await fetch("http://127.0.0.1:4503/api/v1" + path, {
    method,
    headers: {
      cookie: "yanlan_session=" + cookie,
      ...(body && !(body instanceof FormData)
        ? { "content-type": "application/json" }
        : {}),
    },
    body:
      body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
  };
}
function worker(path) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { socketPath: "/run/yanlan-v03/cc-worker.sock", path, method: "GET" },
      (response) => {
        let body = "";
        response.on("data", (c) => (body += c));
        response.on("end", () =>
          resolve({ status: response.statusCode, body: JSON.parse(body) }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
}
try {
  const metadata = await pool.query(
    "SELECT current_database() AS name,(SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS migrations,(SELECT count(*)::int FROM information_schema.tables WHERE table_schema='public') AS tables",
  );
  check(
    "dedicated_database_and_18_migrations",
    metadata.rows[0].name === "yanlan_v03_preview_test" &&
      metadata.rows[0].migrations === 18 &&
      metadata.rows[0].tables === 41,
  );
  const user = await pool.query("SELECT id FROM user_account");
  check(
    "existing_login_retained_without_reading_password",
    user.rows.length === 1,
  );
  await pool.query(
    "INSERT INTO device_session(id,user_id,token_hash,label,created_at,last_seen_at,expires_at) VALUES($1,$2,$3,'v03 temporary verification',now(),now(),now()+interval '10 minutes')",
    [sessionId, user.rows[0].id, hash],
  );
  for (const tag of ["a", "b"]) {
    const r = await call("POST", "/agents", {
      name: "虚构验收 " + tag,
      slug: "v03-probe-" + tag + "-" + Date.now(),
    });
    check("create_synthetic_assistant_" + tag, r.status === 201);
    actors.push(r.body.agent.id);
  }
  let r = await call("PUT", `/agents/${actors[0]}/settings`, {
    memory: "managed",
    tools: { memory_delete: false },
  });
  check("independent_settings_save", r.status === 200);
  r = await call("POST", `/agents/${actors[0]}/memories/create`, {
    title: "虚构环境探针",
    content: "Not private data; temporary verification only.",
    read_policy: "ALWAYS",
  });
  check("memory_create", r.status === 200);
  const id = r.body.memory.id;
  r = await call("GET", `/agents/${actors[1]}/memories/${id}`);
  check("cross_assistant_memory_denied", r.status === 404);
  r = await call("POST", `/agents/${actors[0]}/memories/update`, {
    id,
    content: "Temporary updated fixture.",
  });
  check("memory_update", r.status === 200);
  r = await call("POST", `/agents/${actors[0]}/memories/append`, {
    id,
    content: "Temporary append fixture.",
  });
  check("memory_append", r.status === 200);
  r = await call("GET", `/agents/${actors[1]}/settings`);
  check("other_assistant_unchanged", r.body.settings.memory === "off");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
    "base64",
  );
  const form = new FormData();
  form.append(
    "file",
    new Blob([bytes], { type: "image/png" }),
    "v03-fictional-probe.png",
  );
  r = await call("POST", "/attachments", form);
  check("attachment_upload", r.status === 201);
  attachmentId =
    r.body.attachment?.id ?? r.body.attachment_asset?.id ?? r.body.id;
  check("attachment_has_id", typeof attachmentId === "string");
  const download = await fetch(
    `http://127.0.0.1:4503/api/v1/attachments/${attachmentId}/content`,
    { headers: { cookie: "yanlan_session=" + cookie } },
  );
  check(
    "authenticated_attachment_bytes",
    download.status === 200 &&
      Buffer.from(await download.arrayBuffer()).equals(bytes),
  );
  const denied = await fetch(
    `http://127.0.0.1:4503/api/v1/attachments/${attachmentId}/content`,
  );
  check("attachment_unauthenticated_denied", denied.status === 401);
  const ready = await worker("/readyz");
  check(
    "worker_local_ready_without_model_request",
    ready.status === 200 && ready.body.status === "ok",
  );
  const models = await call("GET", "/claude-code/models");
  check(
    "exact_models_still_unverified",
    models.body.models.map((m) => m.id).join(",") ===
      "claude-sonnet-4-5-20250929,claude-sonnet-4-6" &&
      models.body.models.every((m) => m.availability === "unverified"),
  );
  for (const path of [
    "/etc/yanlan-v03/runtime.env",
    "/var/lib/yanlan-v03-cc/config",
  ]) {
    let readable = true;
    try {
      await access(path, constants.R_OK);
    } catch {
      readable = false;
    }
    check("backend_cannot_read_" + path, readable === false);
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(
    "Preview verification failed: " +
      (error instanceof assert.AssertionError
        ? error.message
        : "local verification step failed"),
  );
  process.exitCode = 1;
} finally {
  if (attachmentId) {
    const deleted = await call("DELETE", "/attachments/" + attachmentId);
    if (![200, 204].includes(deleted.status)) {
      console.error("Own synthetic attachment cleanup needs attention");
      process.exitCode = 1;
    }
  }
  if (actors.length) {
    await pool.query("BEGIN");
    try {
      for (const table of ["memory_append_v03", "memory_revision_v03"])
        await pool.query(
          `DELETE FROM ${table} WHERE memory_id IN (SELECT id FROM managed_memory WHERE agent_id=ANY($1::text[]))`,
          [actors],
        );
      for (const table of ["memory_mutation_v03", "managed_memory"])
        await pool.query(
          `DELETE FROM ${table} WHERE agent_id=ANY($1::text[])`,
          [actors],
        );
      await pool.query("DELETE FROM ai_actor WHERE id=ANY($1::text[])", [
        actors,
      ]);
      await pool.query("COMMIT");
    } catch {
      await pool.query("ROLLBACK");
      console.error("Own synthetic assistant cleanup needs attention");
      process.exitCode = 1;
    }
  }
  await pool.query("DELETE FROM device_session WHERE id=$1 AND token_hash=$2", [
    sessionId,
    hash,
  ]);
  await pool.end();
}
