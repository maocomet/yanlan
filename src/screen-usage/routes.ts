import type { FastifyInstance } from 'fastify';
import { extractBearerToken } from '../auth/authenticator.js';
import { AppError } from '../errors/AppError.js';
import { requireSession } from '../routes/session-guard.js';
import type { ScreenUsageService } from './service.js';

export function registerScreenUsageRoutes(app: FastifyInstance, service: ScreenUsageService) {
  const base = '/api/v1/android-screen-usage';

  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith(base)) {
      reply.header('Cache-Control', 'private, no-store');
      reply.header('Vary', 'Cookie');
    }
    return payload;
  });

  app.get(base + '/device', async (req) => {
    const session = requireSession(req);
    const q = req.query as { installation_id?: string } | undefined;
    return service.getDeviceStatus(session, q?.installation_id);
  });

  app.put(base + '/device', async (req) => {
    const session = requireSession(req);
    return service.registerDevice(session, req.body);
  });

  app.delete(base + '/device', async (req) => {
    const session = requireSession(req);
    const q = req.query as { installation_id?: string; device_id?: string } | undefined;
    const body = (req.body ?? {}) as { installation_id?: string; device_id?: string };
    const identifier =
      q?.device_id ?? q?.installation_id ?? body.device_id ?? body.installation_id ?? '';
    return service.disableDevice(session, identifier);
  });

  // Narrow background-sync credential; only updates daily screen usage snapshots for its bound device.
  app.post(base + '/sync', async (req) => {
    const secret = extractBearerToken(req.headers.authorization);
    if (!secret) {
      throw new AppError('session_invalid', { message: 'Screen usage sync rejected' });
    }
    return service.syncBySecret(secret, req.body);
  });

  // Narrow background revocation credential; clears remote usage snapshots when offline disable reconnects.
  app.post(base + '/revoke', async (req) => {
    const secret = extractBearerToken(req.headers.authorization);
    const body = (req.body ?? {}) as { device_id?: string };
    if (!secret || typeof body.device_id !== 'string') {
      throw new AppError('session_invalid', { message: 'Screen usage revocation rejected' });
    }
    return service.revokeBySecret(secret, body.device_id);
  });
}
