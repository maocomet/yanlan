import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(root, "../..");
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
    else if (/^\/fonts\/(400\.css|files\/[a-zA-Z0-9-]+\.woff2)$/.test(name))
      file = path.join(repo, "ui/vendor/fonts/lxgw-wenkai", name.slice(7));
    else if (
      [
        "/",
        "/index.html",
        "/style.css",
        "/app.js",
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
