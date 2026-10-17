import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { makeConnectedServer } from "../../ui/diary/serve.mjs";
const root = path.dirname(fileURLToPath(import.meta.url));
export function makeReviewServer({ backendPort = 4503 } = {}) {
  const connected = makeConnectedServer({ backendPort });
  const handler = connected.listeners("request")[0];
  return http.createServer(async (req, res) => {
    const name = new URL(req.url, "http://localhost").pathname;
    if (["/review/", "/review/review.js"].includes(name)) {
      try {
        const data = await readFile(
          path.join(root, name === "/review/" ? "index.html" : "review.js"),
        );
        res.writeHead(200, {
          "content-type": name.endsWith(".js")
            ? "text/javascript"
            : "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; frame-ancestors 'none'",
        });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end();
      }
    } else handler(req, res);
  });
}
if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url))
  makeReviewServer().listen(Number(process.env.PORT || 4526), "127.0.0.1", () =>
    console.log("Yanlan independent UI review on loopback"),
  );
