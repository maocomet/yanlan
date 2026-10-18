/* Network-only: never cache chats, attachments, API responses or credentials. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
/* A deliberately empty fetch listener leaves the browser's networking intact,
   including SSE, uploads, cancellation and offline errors. */
self.addEventListener("fetch", () => {});
