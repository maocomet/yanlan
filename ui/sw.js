'use strict';

const SHELL_VERSION = 'yanlan-app-shell-v0.3.4';
const CACHE_PREFIX = 'yanlan-app-shell-';
const VERSION = '0.3.4';
const APP_SHELL = [
  '/app/constellation.css?v=0.3.4',
  '/app/constellation.js?v=0.3.4',
  '/app/manage.js?v=0.3.4',
  '/app/contacts.js?v=0.3.4',
  '/app/memory-scene.js?v=0.3.4',
  '/app/providers.js?v=0.3.4',
  `/app/?v=${VERSION}`,
  `/app/app.js?v=${VERSION}`,
  `/app/gate75.js?v=${VERSION}`,
  `/app/richtext.js?v=${VERSION}`,
  `/app/vendor/lucide/lucide.min.js?v=${VERSION}`,
  `/app/vendor/markdown-it/markdown-it.min.js?v=${VERSION}`,
  `/app/vendor/markdown-it/markdown-it-task-lists.min.js?v=${VERSION}`,
  `/app/vendor/dompurify/purify.min.js?v=${VERSION}`,
  `/app/vendor/highlight/highlight.min.js?v=${VERSION}`,
  `/app/vendor/highlight/github.min.css?v=${VERSION}`,
  `/app/vendor/fonts/lxgw-wenkai/400.css?v=${VERSION}`,
  `/app/vendor/fonts/ma-shan-zheng/400.css?v=${VERSION}`,
  `/app/vendor/fonts/zcool-kuaile/400.css?v=${VERSION}`,
  `/app/vendor/katex/katex.min.js?v=${VERSION}`,
  `/app/vendor/katex/katex.min.css?v=${VERSION}`,
  `/app/vendor/katex/contrib/mhchem.min.js?v=${VERSION}`,
  `/app/vendor/katex/contrib/auto-render.min.js?v=${VERSION}`,
  `/app/icons/icon-192.png?v=${VERSION}`,
  `/app/icons/icon-512.png?v=${VERSION}`,
];
const SHELL_URLS = new Set(APP_SHELL.map((url) => new URL(url, self.location.origin).href));

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_VERSION).then((cache) => cache.addAll(APP_SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== SHELL_VERSION).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate' && url.pathname.startsWith('/app/')) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (!response.ok) throw new Error(`navigation failed: ${response.status}`);
        return response;
      } catch {
        const cache = await caches.open(SHELL_VERSION);
        return (await cache.match(`/app/?v=${VERSION}`)) || Response.error();
      }
    })());
    return;
  }

  if (!SHELL_URLS.has(request.url)) return;
  event.respondWith(caches.open(SHELL_VERSION).then(async (cache) => (await cache.match(request)) || fetch(request)));
});
