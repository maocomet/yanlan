import { constants as fsConstants, createReadStream } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const MIME_TYPES = new Map<string, string>([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.ttf', 'font/ttf'],
  ['.webmanifest', 'application/manifest+json'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

const TOP_LEVEL_FILES = new Set([
  'v6.html',
  'constellation.css',
  'constellation.js',
  'manage.js',
  'contacts.js',
  'memory-scene.js',
  'providers.js',
  'richtext.js',
  'app.js',
  'gate75.js',
  'manifest.webmanifest',
  'sw.js',
]);
const PUBLIC_DIRECTORIES = ['vendor/', 'spark-demo/dist-pet/', 'icons/'];

export interface AppUiRouteOptions {
  /** 测试可注入 fixture；生产缺省解析 release 根目录下的 ui。 */
  root?: string;
}

function defaultUiRoot(): string {
  // src/server/app-ui.ts 与 dist/server/app-ui.js 均距 release 根目录两级。
  return fileURLToPath(new URL('../../ui/', import.meta.url));
}

function rawAssetPath(req: FastifyRequest): string | undefined {
  // 不使用 URL.pathname：WHATWG URL 会先折叠 `%2e%2e`，使路由看不见原始穿越片段。
  const raw = req.originalUrl ?? req.raw.url ?? req.url;
  const pathname = raw.split(/[?#]/, 1)[0] ?? '';
  if (!pathname.startsWith('/app/')) return undefined;
  try {
    return decodeURIComponent(pathname.slice('/app/'.length));
  } catch {
    return undefined;
  }
}

function isPublishedAsset(path: string): boolean {
  if (path === '' || path.includes('\0') || path.includes('\\')) return false;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  if (!MIME_TYPES.has(extname(path).toLowerCase())) return false;
  if (segments.length === 1) return TOP_LEVEL_FILES.has(path);
  return PUBLIC_DIRECTORIES.some((prefix) => path.startsWith(prefix));
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

function cacheControlFor(path: string): string {
  if (path === 'sw.js') return 'no-cache';
  if (path === 'manifest.webmanifest' || path === 'v6.html') return 'no-store';
  return 'public, max-age=0, must-revalidate';
}

async function sendAsset(
  req: FastifyRequest,
  reply: FastifyReply,
  configuredRoot: string,
  requestedPath: string,
): Promise<FastifyReply> {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cache-Control', 'no-store');
  if (!isPublishedAsset(requestedPath)) return reply.code(404).send({ error: 'not found' });

  let root: string;
  let candidate: string;
  try {
    root = await realpath(configuredRoot);
    candidate = await realpath(resolve(root, ...requestedPath.split('/')));
    if (!isInside(root, candidate)) return reply.code(404).send({ error: 'not found' });
    const info = await stat(candidate);
    if (!info.isFile()) return reply.code(404).send({ error: 'not found' });
    await access(candidate, fsConstants.R_OK);
  } catch {
    return reply.code(404).send({ error: 'not found' });
  }

  const mime = MIME_TYPES.get(extname(requestedPath).toLowerCase());
  if (mime === undefined) return reply.code(404).send({ error: 'not found' });
  reply.type(mime);
  reply.header('Cache-Control', cacheControlFor(requestedPath));
  reply.header('X-Content-Type-Options', 'nosniff');
  if (requestedPath === 'sw.js') reply.header('Service-Worker-Allowed', '/app/');
  return reply.send(createReadStream(candidate));
}

/** Gate 6：Fastify 同源公开托管严格 allowlist 的 `/app/` 资源。 */
export function registerAppUiRoutes(app: FastifyInstance, options: AppUiRouteOptions = {}): void {
  const root = resolve(options.root ?? defaultUiRoot());

  app.get('/app', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
    return reply.redirect('/app/', 308);
  });
  app.get('/app/', async (req, reply) => sendAsset(req, reply, root, 'v6.html'));
  app.get('/app/*', async (req, reply) => {
    const path = rawAssetPath(req);
    if (path === undefined) return reply.code(404).send({ error: 'not found' });
    return sendAsset(req, reply, root, path);
  });
}
