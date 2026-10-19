/* Only a public diagnostic fallback is cached. No chats, API, attachments or credentials. */
const CACHE = "yanlan-diagnostics-fallback-__DIAGNOSTIC_REV__";
const FILES = ["/diagnostics-offline", "/diagnostics.js", "/diagnostics.css", "/diagnostics-offline.js"];
self.addEventListener("install", event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(FILES.map(url => new Request(url, { credentials: "omit", cache: "reload" })));
  await self.skipWaiting();
})()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith("yanlan-diagnostics-fallback-") && key !== CACHE) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener("fetch", event => {
  const u = new URL(event.request.url);
  if (u.origin !== self.location.origin || event.request.method !== "GET") return;
  // Deliberately never intercept /api/*: SSE, Last-Event-ID, abort and uploads stay intact.
  const navigation = event.request.mode === "navigate" && ["/", "/index.html", "/diagnostics-offline"].includes(u.pathname);
  if (!navigation && !FILES.includes(u.pathname)) return;
  event.respondWith(fetch(event.request).catch(async () => {
    const cache = await caches.open(CACHE);
    const saved = await cache.match(navigation ? "/diagnostics-offline" : u.pathname);
    if (saved) return saved;
    return Response.error();
  }));
});
