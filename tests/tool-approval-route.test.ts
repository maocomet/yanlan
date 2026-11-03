import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors/AppError.js';
import { AvatarToolApprovalService, BridgeGenerationRegistry } from '../src/mcp-bridge/index.js';
import { registerToolApprovalRoutes } from '../src/routes/tool-approval.js';
import { applyErrorHandler } from '../src/server/plugins/error-handler.js';
import { applyOriginCheck } from '../src/server/plugins/origin-check.js';

const G = '01K00000000000000000000501';
const A = '01K00000000000000000000502';
const U = '01K00000000000000000000503';
const open: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => { await Promise.all(open.splice(0).map((app) => app.close())); });

async function makeApp() {
  const app = Fastify({ logger: false }); open.push(app);
  applyErrorHandler(app); applyOriginCheck(app);
  app.decorateRequest('deviceSession', null);
  app.addHook('onRequest', async (req) => {
    if (req.headers.cookie === 'session=valid') {
      (req as unknown as { deviceSession: unknown }).deviceSession = { id: 'device', userId: U };
      return;
    }
    throw new AppError('session_invalid', { message: 'device session required' });
  });
  const registry = new BridgeGenerationRegistry(); const abort = new AbortController();
  const event = vi.fn(async () => undefined);
  registry.register({ generationId: G, agentId: A, tools: [{ name: 'set_my_avatar', read_only_hint: false }], executor: { execute: async () => ({ status: 'completed' }) }, sink: event, signal: abort.signal });
  const approvals = new AvatarToolApprovalService({
    registry, ttlMs: 5_000, getPrimaryUserId: async () => U,
    findAvatar: async (id) => ({ id, originalName: 'cat.png', status: 'active' }), audit: async () => undefined,
  });
  registerToolApprovalRoutes(app, { service: approvals }); await app.ready();
  const waiting = approvals.authorize({ generationId: G, agentId: A, externalToolCallId: 'call-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' }, fingerprint: 'fingerprint', declaration: registry.get(G)!.tools[0]! });
  await vi.waitFor(() => expect(approvals.listPending(U)).toHaveLength(1));
  return { app, approvals, waiting, abort };
}

describe('Gate 7.5 tool approval authenticated API', () => {
  it('requires a device session and rejects cross-origin writes', async () => {
    const { app, approvals, waiting, abort } = await makeApp(); const id = approvals.listPending(U)[0]!.id;
    expect((await app.inject({ method: 'GET', url: '/api/v1/tool-approvals' })).statusCode).toBe(401);
    const cross = await app.inject({ method: 'POST', url: `/api/v1/tool-approvals/${id}/decision`, headers: { cookie: 'session=valid', origin: 'https://evil.example', host: 'staging.example' }, payload: { decision: 'allow_once' } });
    expect(cross.statusCode).toBe(403);
    expect(approvals.get(U, id).status).toBe('pending'); abort.abort(); await expect(waiting).rejects.toMatchObject({ code: 'approval_unavailable' });
  });

  it('lists safe metadata and accepts exactly one same-origin decision', async () => {
    const { app, approvals, waiting } = await makeApp(); const id = approvals.listPending(U)[0]!.id;
    const list = await app.inject({ method: 'GET', url: `/api/v1/tool-approvals?generation_id=${G}`, headers: { cookie: 'session=valid' } });
    expect(list.statusCode).toBe(200); expect(list.json().approvals[0]).toMatchObject({ id, tool_name: 'set_my_avatar', avatar: { avatar_asset_id: 'asset_1' } });
    expect(JSON.stringify(list.json())).not.toMatch(/fingerprint|arguments_hash|secret|token|prompt/iu);
    const allowed = await app.inject({ method: 'POST', url: `/api/v1/tool-approvals/${id}/decision`, headers: { cookie: 'session=valid', origin: 'https://staging.example', host: 'staging.example' }, payload: { decision: 'allow_once' } });
    expect(allowed.statusCode).toBe(200); await expect(waiting).resolves.toBe(id);
    const replay = await app.inject({ method: 'POST', url: `/api/v1/tool-approvals/${id}/decision`, headers: { cookie: 'session=valid', origin: 'https://staging.example', host: 'staging.example' }, payload: { decision: 'allow_once' } });
    expect(replay.statusCode).toBe(409); expect(replay.json().error.code).toBe('approval_conflict');
  });

  it('rejects client attempts to replace decision fields', async () => {
    const { app, approvals, waiting, abort } = await makeApp(); const id = approvals.listPending(U)[0]!.id;
    const response = await app.inject({ method: 'POST', url: `/api/v1/tool-approvals/${id}/decision`, headers: { cookie: 'session=valid', origin: 'https://staging.example', host: 'staging.example' }, payload: { decision: 'allow_once', avatar_asset_id: 'other', tool_name: 'other' } });
    expect(response.statusCode).toBe(400); expect(approvals.get(U, id).status).toBe('pending'); abort.abort(); await expect(waiting).rejects.toMatchObject({ code: 'approval_unavailable' });
  });
});
