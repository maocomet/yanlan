import http from 'node:http';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';

/** Minimal fetch-compatible transport for `http+unix://<encoded-absolute-socket>/path`. */
export const unixSocketFetch: typeof fetch = async (input, init = {}) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const prefix = 'http+unix://';
  if (!raw.startsWith(prefix)) throw new TypeError('unix fetch requires http+unix URL');
  const slash = raw.indexOf('/', prefix.length);
  if (slash < 0) throw new TypeError('unix URL missing request path');
  const socketPath = decodeURIComponent(raw.slice(prefix.length, slash));
  if (!isAbsolute(socketPath) || socketPath.includes('\u0000')) throw new TypeError('invalid Unix socket path');
  const path = raw.slice(slash);
  const headers = new Headers(init.headers);
  const body = typeof init.body === 'string' || Buffer.isBuffer(init.body) ? init.body : undefined;
  return new Promise<Response>((resolve, reject) => {
    const request = http.request({ socketPath, path, method: init.method ?? 'GET', headers: Object.fromEntries(headers) }, (response) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
        else if (value !== undefined) responseHeaders.set(name, String(value));
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream, {
        status: response.statusCode ?? 500,
        statusText: response.statusMessage,
        headers: responseHeaders,
      }));
    });
    request.once('error', reject);
    const signal = init.signal;
    const onAbort = (): void => { request.destroy(new DOMException('Aborted', 'AbortError')); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    request.once('close', () => signal?.removeEventListener('abort', onAbort));
    if (body !== undefined) request.write(body);
    request.end();
  });
};
