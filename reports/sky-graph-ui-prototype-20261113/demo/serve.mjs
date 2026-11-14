import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(root, "../../..");

const DEMO_FILES = new Set([
  "/",
  "/index.html",
  "/sky-graph-standalone.html",
  "/sky-graph.css",
  "/fixtures.js",
  "/layout.js",
  "/graph.js",
  "/card.js",
  "/app.js",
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
    if (name === "/healthz") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          prototype: "sky-graph-ui-prototype-20261113",
          data: "fictional",
          backend_connected: false,
        }),
      );
      return;
    }
    let file = null;
    if (DEMO_FILES.has(name)) {
      file = path.join(root, name === "/" ? "index.html" : name.slice(1));
    } else if (
      /^\/(?:ui\/vendor\/)?fonts\/(?:lxgw-wenkai\/)?(400\.css|files\/[a-zA-Z0-9-]+\.woff2)$/.test(
        name,
      )
    ) {
      const rel = name.replace(/^\/(?:ui\/vendor\/)?fonts\/(?:lxgw-wenkai\/)?/, "");
      file = path.join(repo, "ui/vendor/fonts/lxgw-wenkai", rel);
    } else {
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
          ".woff2": "font/woff2",
        }[path.extname(file)] || "application/octet-stream";
      const scriptSrc =
        name === "/sky-graph-standalone.html" ? "'self' 'unsafe-inline'" : "'self'";
      res.writeHead(200, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": `default-src 'self'; script-src ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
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
  const port = Number(process.env.PORT || 4529);
  makeServer().listen(port, "127.0.0.1", () =>
    process.stdout.write(
      `Yanlan sky-graph prototype ready at http://127.0.0.1:${port}/\n`,
    ),
  );
}
