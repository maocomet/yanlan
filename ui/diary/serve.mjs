import http from "node:http";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.dirname(fileURLToPath(import.meta.url)),
  repo = path.resolve(root, "../.."),
  demo = path.join(repo, "prototypes/diary-v1");
export const vendor = new Set([
  "richtext.js",
  "paper-stream.js",
  "reply-usage.js",
  "relationship-stars.js",
  "star-save.js",
  "memory-layout.js",
  "memory-sky-layout.js",
  "memory-sky-graph.js",
  "memory-sky-layout-worker.js",
  "vendor/markdown-it/markdown-it.min.js",
  "vendor/markdown-it/markdown-it-task-lists.min.js",
  "vendor/dompurify/purify.min.js",
  "vendor/highlight/highlight.min.js",
  "vendor/highlight/github.min.css",
  "vendor/katex/katex.min.js",
  "vendor/katex/katex.min.css",
  "vendor/katex/contrib/mhchem.min.js",
  "vendor/katex/contrib/auto-render.min.js",
]);

export const petAssets = new Set([
  "/pets/codex/idle-static.png",
  "/pets/codex/waving.gif",
  "/pets/codex/jumping.gif",
  "/pets/codex/running.gif",
  "/pets/codex/running-left.gif",
  "/pets/codex/running-right.gif",
  "/pets/codex/failed.gif",
  "/pets/codex/waiting.gif",
  "/pets/codex/review.gif",
  "/pets/clawd/clawd.svg",
  "/pets/clawd/Clawd-Waving.gif",
  "/pets/clawd/Clawd-Jumping.gif",
  "/pets/clawd/Clawd-JumpingHappy.gif",
  "/pets/clawd/Clawd-Dancing.gif",
  "/pets/clawd/Clawd-Lurking.gif",
  "/pets/clawd/Clawd-RacingCar.gif",
]);
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const artifactSandboxCsp =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const artifactSandboxPermissionsPolicy =
  "accelerometer=(), autoplay=(), camera=(), clipboard-read=(), clipboard-write=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), publickey-credentials-get=(), screen-wake-lock=(), serial=(), usb=(), web-share=(), xr-spatial-tracking=()";
const artifactSandboxHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"><title>HTML Artifact Sandbox</title></head><body style="margin:0;background:#fff"><script>
(function(){
  "use strict";
  if (window.parent === window || "androidBridge" in window) {
    document.body.textContent = "Isolated sandbox frame only.";
    return;
  }
  var mounted = false;
  function onMessage(e) {
    if (mounted) return;
    if (!e || e.source !== window.parent) return;
    var data = e.data;
    if (!data || typeof data !== "object" || data.type !== "yanlan-artifact-mount" || typeof data.html !== "string") return;
    mounted = true;
    window.removeEventListener("message", onMessage);
    document.open();
    document.write(data.html);
    document.close();
  }
  window.addEventListener("message", onMessage);
})();
</script></body></html>`;
// Frozen releases use their Git SHA; development servers get a fresh identity.
const assetVersion = /^[a-f0-9]{40}$/.test(path.basename(repo))
  ? path.basename(repo) : String(Date.now());
export function makeConnectedServer({ backendPort = 4503 } = {}) {
  if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535)
    throw new Error("invalid loopback port");
  let probeWindow = 0, probeCount = 0;
  return http.createServer(async (req, res) => {
    const headers = {
      "cache-control": "no-store, no-transform",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": csp,
    };
    let name;
    try {
      name = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    } catch {
      res.writeHead(400, headers);
      res.end();
      return;
    }
    if (name.startsWith("/api/v1/")) {
      const limit = name === "/api/v1/attachments" && req.method === "POST" ? 65 * 1024 * 1024 : 32 * 1024 * 1024;
      let rejected = false;
      const tooLarge = () => {
        rejected = true;
        if (!res.headersSent) {
          res.writeHead(413, { ...headers, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: { code: "payload_too_large", user_message: `上传请求超过代理上限 ${Math.floor(limit / 1024 / 1024)} MiB，请缩小文件` } }));
        }
      };
      if (Number(req.headers["content-length"]) > limit) { tooLarge();req.resume();return; }
      const forward = { host: req.headers.host };
      for (const key of [
        "authorization",
        "cookie",
        "content-type",
        "content-length",
        "accept",
        "user-agent",
        "origin",
        "sec-fetch-site",
        "idempotency-key",
        "if-match",
        "last-event-id",
        "range",
      ])
        if (req.headers[key] !== undefined) forward[key] = req.headers[key];
      const upstream = http.request(
        {
          hostname: "127.0.0.1",
          port: backendPort,
          path: req.url,
          method: req.method,
          headers: forward,
        },
        (reply) => {
          if (rejected) { reply.resume();return; }
          res.writeHead(reply.statusCode, { ...reply.headers, ...headers });
          res.flushHeaders();
          reply.pipe(res);
          reply.on("error", () => res.destroy());
        },
      );
      upstream.on("error", () => {
        if (rejected) return;
        if (!res.headersSent) {
          res.writeHead(502, {
            "content-type": "application/json",
            ...headers,
          });
          res.end(
            JSON.stringify({
              error: {
                code: "backend_unavailable",
                user_message: "CC 验收后端暂时不可用，请稍后重试",
              },
            }),
          );
        } else res.destroy();
      });
      req.on("aborted", () => upstream.destroy());
      res.on("close", () => upstream.destroy());
      let size = 0;
      req.on("data", (data) => {
        size += data.length;
        if (size > limit && !rejected) {
          tooLarge();req.unpipe(upstream);upstream.destroy();req.resume();
        }
      });
      req.pipe(upstream);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, headers);
      res.end();
      return;
    }
    if (name === "/connection-probe") {
      // Public health metadata only. Never extend this CORS policy to /api/v1/*.
      const origin = req.headers.origin;
      const allowed = ["https://yanlan.maomao.im", "https://dish-fall-mixed-proc.trycloudflare.com"].includes(origin);
      const probeHeaders = { ...headers, "content-type": "application/json", vary: "Origin",
        ...(allowed ? { "access-control-allow-origin": origin, "timing-allow-origin": origin } : {}),
      };
      const id = new URL(req.url, "http://localhost").searchParams.get("id") || "";
      if (!/^[a-f0-9]{24}$/.test(id)) {
        res.writeHead(400, probeHeaders);res.end('{"error":"invalid_probe_id"}');return;
      }
      const now = Date.now();
      if (now - probeWindow > 60000) {probeWindow=now;probeCount=0;}
      if (++probeCount > 120) {
        res.writeHead(429, probeHeaders);res.end('{"error":"probe_rate_limit"}');return;
      }
      const started = performance.now();
      console.log(JSON.stringify({type:"yanlan_connection_probe",id,phase:"received"}));
      res.once("finish",()=>console.log(JSON.stringify({type:"yanlan_connection_probe",id,phase:"sent",ms:Math.round(performance.now()-started)})));
      res.writeHead(200, probeHeaders);
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({probe_id:id,revision:assetVersion,server_ms:Math.round(performance.now()-started)}));
      return;
    }
    if (name === "/healthz") {
      res.writeHead(200, { "content-type": "application/json", ...headers });
      res.end(
        JSON.stringify({
          frontend: "diary-live",
          backend: "cc-preview",
          production_entry_switched: false,
        }),
      );
      return;
    }
    if (["/connection-check", "/connection-check-v2", "/connection-check-v3"].includes(name)) {
      const pair = name === "/connection-check-v3";
      let html = (await readFile(path.join(root, "connection-check.html"), "utf8"))
        .replaceAll("__ASSET_REVISION__", assetVersion);
      if (pair) html = html.replace("/connection-check-v2.js", "/connection-pair-v3.js");
      res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8",
        ...(pair ? {"content-security-policy": csp.replace("connect-src 'self'", "connect-src 'self' https://yanlan.maomao.im https://dish-fall-mixed-proc.trycloudflare.com")} : {}),
      });
      if(process.env.YANLAN_READ_ONLY==='1')html=html.replace('<body','<body data-read-only="true"').replace(/(<body[^>]*>)/,'$1<aside role="status" style="position:fixed;z-index:10000;top:0;left:0;right:0;padding:8px;background:#f4ead7;color:#51493d;text-align:center;font-size:12px">安全只读降级 · 聊天与记忆已保留，暂不能发送或修改</aside>');
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }
    if (name === "/diagnostics-offline") {
      res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" });
      res.end(await readFile(path.join(root,"diagnostics-offline.html"),"utf8"));return;
    }
    if (name === "/html-artifact-sandbox" || name === "/html-artifact-sandbox.html") {
      res.writeHead(200, {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": artifactSandboxCsp,
        "permissions-policy": artifactSandboxPermissionsPolicy,
      });
      res.end(req.method === "HEAD" ? undefined : artifactSandboxHtml);
      return;
    }
    let file;
    if (name === "/" || name === "/index.html") {
      let html = await readFile(path.join(demo, "index.html"), "utf8");
      const splash = await readFile(path.join(root, "splash.html"), "utf8");
      html = html
        .replace('<body>', '<body data-connected="true">' + splash)
        .replace(/<div class="prototype-note">[\s\S]*?<\/div>/, "")
        .replace('href="room.svg"', 'href="/pwa/icon.svg"')
        .replace('</head>', '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/pwa/icon-192.png"><script src="/pwa/install.js" defer></script></head>')
        .replace(
          '<link rel="stylesheet" href="style.css" />',
          '<link rel="stylesheet" href="style.css"><link rel="stylesheet" href="/memory.css"><link rel="stylesheet" href="/live.css"><link rel="stylesheet" href="/voice.css"><link rel="stylesheet" href="/voice-input.css"><link rel="stylesheet" href="/stickers.css"><link rel="stylesheet" href="/call.css"><link rel="stylesheet" href="/html-artifact.css"><link rel="stylesheet" href="/diagnostics.css"><link rel="stylesheet" href="/splash.css"><link rel="stylesheet" href="/skills.css"><link rel="stylesheet" href="/reading.css"><link rel="stylesheet" href="/rotation.css"><link rel="stylesheet" href="/wakeup.css"><link rel="stylesheet" href="/settings.css"><link rel="stylesheet" href="/composer-pet.css"><script src="/splash.js" defer></script>',
        )
        .replace(
          '<script src="app.js"></script>',
          '<script src="/theme.js"></script><script src="/viewport.js"></script><script src="/composer-pet.js"></script><script src="/status.js"></script><script src="/new-messages.js"></script><script src="/diagnostics.js"></script><script src="/voice.js"></script><script src="/voice-input.js"></script><script src="/stickers.js"></script><script src="/call.js"></script><script src="/html-artifact.js"></script><script src="/live.js"></script><script src="/resources.js"></script><script src="/settings.js"></script><script src="/skills.js"></script><script src="/reading.js"></script><script src="/shared/memory-layout.js"></script><script src="/shared/memory-sky-layout.js"></script><script src="/shared/memory-sky-graph.js"></script><script src="/memory-checks.js"></script><script src="/rotation.js"></script><script src="/wakeup.js"></script><script src="/usage.js"></script><script src="/last-turn.js"></script><script src="/recall-panels.js"></script><script src="/shared/relationship-stars.js"></script><script src="/shared/star-save.js"></script><script src="/memory.js"></script><script src="app.js"></script>',
        );
      html = html
        .replace('<div id="app"></div>', '<a href="/?style=paper" id="theme-recovery">恢复原版手绘</a><div id="app"><main class="page boot-page" aria-busy="true"><p data-boot-status role="status">正在打开檐岚…</p></main></div>')
        .replace(/<script\s+src="([^"]+)"[^>]*><\/script>/g,
          (_, url) => `<script src="${url}?rev=${assetVersion}" defer></script>`)
        .replace(/(<link rel="stylesheet" href=")([^"]+)(")/g,
          (_, before, url, after) => `${before}${url}?rev=${assetVersion}${after}`);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...headers,
      });
      if(process.env.YANLAN_READ_ONLY==='1')html=html.replace('<body','<body data-read-only="true"').replace(/(<body[^>]*>)/,'$1<aside role="status" style="position:fixed;z-index:10000;top:0;left:0;right:0;padding:8px;background:#f4ead7;color:#51493d;text-align:center;font-size:12px">安全只读降级 · 聊天与记忆已保留，暂不能发送或修改</aside>');
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }
    if(name === "/call-vad-worker.js")headers["content-security-policy"]="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
    if (["ort.wasm.min.js","ort-wasm-simd-threaded.mjs","ort-wasm-simd-threaded.wasm","silero_vad_v5.onnx"].some(f => name === "/call-vad-v1/"+f))
      file = path.join(repo,"ui/vendor",name.slice(1));
    else if (name === "/manifest.webmanifest")
      file = path.join(root, "pwa/manifest.webmanifest");
    else if (name === "/connection-check-v2.js")
      file = path.join(root, "connection-check.js");
    else if (["/pwa/install.js", "/pwa/sw.js", "/pwa/icon.svg", "/pwa/icon-192.png", "/pwa/icon-512.png"].includes(name))
      file = path.join(root, name.slice(1));
    else if (
      [
        "/live.js",
        "/viewport.js",
        "/composer-pet.js",
        "/composer-pet.css",
        "/skills.js",
        "/voice.js",
        "/voice-input.js",
        "/voice-input.css",
        "/stickers.js",
        "/stickers.css",
        "/call.js",
        "/call-vad-worker.js",
        "/call.css",
        "/html-artifact.js",
        "/html-artifact.css",
        "/voice.css",
        "/reading.js",
        "/reading.css",
        "/rotation.js",
        "/wakeup.js",
        "/wakeup.css",
        "/settings.js",
        "/status.js",
        "/new-messages.js",
        "/settings.css",
        "/rotation.css",
        "/skills.css",
        "/splash.js",
        "/splash.css",
        "/diagnostics.js",
        "/diagnostics.css",
        "/diagnostics-offline.js",
        "/connection-check.js",
        "/connection-pair-v3.js",
        "/theme.js",
        "/live.css",
        "/resources.js",
        "/memory-checks.js",
        "/memory.css",
        "/usage.js",
        "/last-turn.js",
        "/recall-panels.js",
      ].includes(name)
    )
      file = path.join(root, name.slice(1));
    else if (
      [
        "/app.js",
        "/style.css",
        "/pencil-switch.js",
        "/room.svg",
        "/vendor/rough-notation.js",
      ].includes(name)
    )
      file = path.join(demo, name.slice(1));
    else if (petAssets.has(name))
      file = path.join(root, name.slice(1));
    else if (name === "/spark-pet.js")
      file = path.join(repo, "ui/spark-demo/dist-pet/spark-pet.js");
    else if (name === "/memory.js")
      file = path.join(repo, "ui/memory-scene.js");
    else if (
      name.startsWith("/shared/") &&
      (vendor.has(name.slice(8)) ||
        /^\/shared\/vendor\/katex\/fonts\/KaTeX_[a-zA-Z0-9_-]+\.(woff2?|ttf)$/.test(
          name,
        ))
    )
      file = path.join(repo, "ui", name.slice(8));
    else if (/^\/fonts\/(400\.css|files\/[a-zA-Z0-9-]+\.woff2)$/.test(name))
      file = path.join(repo, "ui/vendor/fonts/lxgw-wenkai", name.slice(7));
    else if (name.startsWith('/physics/' + assetVersion + '/') &&
      /^\/physics\/[a-f0-9]+\/[a-zA-Z0-9_-]+\.(js|css|png|txt)$/.test(name))
      file = path.join(root, "physics-assets", path.basename(name));
    if (!file) {
      res.writeHead(404, headers);
      res.end();
      return;
    }
    try {
      let data = await readFile(file);
      if (name === "/fonts/400.css" || name === "/shared/vendor/katex/katex.min.css")
        data = Buffer.from(data.toString("utf8").replace(/url\((['"]?)([^)'"\s]+\.(?:woff2?|ttf))\1\)/g,
          (_, quote, url) => `url(${quote}${url}?rev=${assetVersion}${quote})`));
      // Only the public, fixed-path assets above reach here. HTML and /api/v1/*
      // retain no-store; never cache authenticated avatars, attachments or SSE.
      const worker = name === "/pwa/sw.js";
      if (worker) data = Buffer.from(data.toString("utf8").replaceAll("__DIAGNOSTIC_REV__", assetVersion));
      const versioned = name.startsWith("/physics/") || new URL(req.url, "http://localhost").searchParams.get("rev") === assetVersion;
      const etag = '"' + createHash("sha256").update(data).digest("hex") + '"';
      const assetHeaders = { ...headers,
        "cache-control": worker ? "no-store, no-transform"
          : versioned ? "public, max-age=31536000, immutable"
          : "public, max-age=0, must-revalidate",
        etag,
      };
      if (!worker && req.headers["if-none-match"]?.split(",").some((v) => v.trim().replace(/^W\//, "") === etag || v.trim() === "*")) {
        res.writeHead(304, assetHeaders);
        res.end();
        return;
      }
      const type =
        {
          ".wasm":"application/wasm",
          ".mjs":"text/javascript; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".svg": "image/svg+xml",
          ".png": "image/png",
          ".gif": "image/gif",
          ".webp": "image/webp",
          ".webmanifest": "application/manifest+json",
          ".woff2": "font/woff2",
          ".woff": "font/woff",
          ".ttf": "font/ttf",
        }[path.extname(file)] || "application/octet-stream";
      res.writeHead(200, { "content-type": type, ...assetHeaders,
        ...(name === "/pwa/sw.js" ? { "service-worker-allowed": "/" } : {}),
      });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch {
      res.writeHead(404, headers);
      res.end();
    }
  });
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  makeConnectedServer().listen(4518, "127.0.0.1", () =>
    process.stdout.write(
      "Yanlan diary connected frontend ready on loopback:4518\n",
    ),
  );
