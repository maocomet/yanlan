import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { makeConnectedServer } from "./serve.mjs";

test("only versioned public assets receive immutable cache; private requests stay network-only", async () => {
  const backend = http.createServer((req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end('{"error":{"code":"session_invalid"}}');
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const server = makeConnectedServer({backendPort:backend.address().port});
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const root = await fetch(base + "/");
    assert.match(root.headers.get("cache-control"), /no-store/);
    const html = await root.text();
    const diagnostic = await (await fetch(base + "/connection-check")).text();
    assert.doesNotMatch(diagnostic,/__ASSET_REVISION__/);
    assert.match(diagnostic,/connection-check-v2\.js\?rev=/);
    assert.match(html, /data-boot-status/);
    const script = html.match(/<script src="(\/live\.js\?rev=[^"]+)" defer>/)?.[1];
    assert.ok(script);
    const first = await fetch(base + script);
    assert.match(first.headers.get("cache-control"), /max-age=31536000, immutable/);
    assert.doesNotMatch(first.headers.get("cache-control"), /no-transform/);
    const etag = first.headers.get("etag");
    assert.ok(etag);
    const again = await fetch(base + script, {headers:{"if-none-match":etag}});
    assert.equal(again.status,304);
    assert.equal((await again.arrayBuffer()).byteLength,0);
    const plain = await fetch(base + "/live.js");
    assert.match(plain.headers.get("cache-control"), /must-revalidate/);
    const wrong = await fetch(base + "/live.js?rev=old-release");
    assert.doesNotMatch(wrong.headers.get("cache-control"), /immutable/);
    const cssURL = html.match(/href="(\/fonts\/400\.css\?rev=[^"]+)"/)?.[1];
    assert.ok(cssURL);
    const css = await (await fetch(base + cssURL)).text();
    assert.match(css,/\.woff2\?rev=/);
    const revision = new URL(script,base).search;
    const worker = await fetch(base + "/pwa/sw.js" + revision);
    assert.match(worker.headers.get("cache-control"), /no-store/);
    for (const path of ["/api/v1/agents", "/api/v1/avatar-assets/private/content", "/api/v1/attachments/private/content", "/api/v1/generations/private/events"]) {
      const denied = await fetch(base + path + revision,{headers:{"if-none-match":etag}});
      assert.equal(denied.status,401);
      assert.match(denied.headers.get("cache-control"), /no-store/);
      assert.equal(denied.headers.get("etag"),null);
    }
  } finally {
    server.closeAllConnections(); backend.closeAllConnections();
    await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>backend.close(r))]);
  }
});
