import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(root, "../..");
const sharedAssets = new Set([
  "/shared/richtext.js",
  "/shared/paper-stream.js",
  "/shared/reply-usage.js",
  "/shared/vendor/markdown-it/markdown-it.min.js",
  "/shared/vendor/markdown-it/markdown-it-task-lists.min.js",
  "/shared/vendor/dompurify/purify.min.js",
  "/shared/vendor/highlight/highlight.min.js",
  "/shared/vendor/highlight/github.min.css",
  "/shared/vendor/katex/katex.min.js",
  "/shared/vendor/katex/katex.min.css",
  "/shared/vendor/katex/contrib/mhchem.min.js",
  "/shared/vendor/katex/contrib/auto-render.min.js",
]);

export function makeServer() {
  return http.createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return;
    }
    let name;
    try {
      name = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    let file;
    if (name === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        '{"prototype":"diary-v1","data":"fictional","backend_connected":false}',
      );
      return;
    }
    if (name === "/spark-pet.js")
      file = path.join(repo, "ui/spark-demo/dist-pet/spark-pet.js");
    else if (
      sharedAssets.has(name) ||
      /^\/shared\/vendor\/katex\/fonts\/KaTeX_[a-zA-Z0-9_-]+\.(woff2?|ttf)$/.test(
        name,
      )
    )
      file = path.join(repo, "ui", name.slice("/shared/".length));
    else if (/^\/fonts\/(400\.css|files\/[a-zA-Z0-9-]+\.woff2)$/.test(name))
      file = path.join(repo, "ui/vendor/fonts/lxgw-wenkai", name.slice(7));
    else if (
      [
        "/",
        "/index.html",
        "/style.css",
        "/app.js",
        "/pencil-switch.js",
        "/room.svg",
        "/vendor/rough-notation.js",
      ].includes(name)
    )
      file = path.join(root, name === "/" ? "index.html" : name.slice(1));
    else {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const bytes = await readFile(file);
      const type =
        {
          ".html": "text/html; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".svg": "image/svg+xml",
          ".woff2": "font/woff2",
          ".woff": "font/woff",
          ".ttf": "font/ttf",
        }[path.extname(file)] || "application/octet-stream";
      res.writeHead(200, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : bytes);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  makeServer().listen(Number(process.env.PORT || 4517), "127.0.0.1", () =>
    process.stdout.write("Yanlan diary prototype ready on loopback\n"),
  );
}
