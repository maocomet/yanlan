import { describe, expect, it, vi } from 'vitest';
import {
  AvatarToolApprovalService,
  BridgeGenerationRegistry,
  PrivateToolRuntimeService,
  type AvatarApprovalAudit,
} from '../src/mcp-bridge/index.js';
import { ToolRegistry, UnifiedToolExecutor } from '../src/tools/index.js';

const G = '01K00000000000000000000401';
const A = '01K00000000000000000000402';
const U = '01K00000000000000000000403';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(overrides: {
  now?: () => Date;
  avatarStatus?: () => string;
  audit?: (record: AvatarApprovalAudit) => Promise<void>;
} = {}) {
  const registry = new BridgeGenerationRegistry();
  const abort = new AbortController();
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const audits: AvatarApprovalAudit[] = [];
  const handlers = { list: vi.fn(async () => ({ status: 'completed' as const, result: { avatar_assets: [] } })), set: vi.fn(async () => ({ status: 'completed' as const, result: { ok: true } })) };
  const tools = new ToolRegistry();
  tools.registerBuiltin('list_avatar_gallery', handlers.list);
  tools.registerBuiltin('set_my_avatar', handlers.set);
  registry.register({
    generationId: G, agentId: A,
    tools: [
      { name: 'list_avatar_gallery', read_only_hint: true },
      { name: 'set_my_avatar', read_only_hint: false },
      { name: 'other_write', read_only_hint: false },
    ],
    executor: new UnifiedToolExecutor({ registry: tools }),
    sink: async (type, payload) => { events.push({ type, payload: payload as Record<string, unknown> }); },
    signal: abort.signal,
  });
  const approvals = new AvatarToolApprovalService({
    registry, now: overrides.now, ttlMs: 1_000,
    getPrimaryUserId: async () => U,
    findAvatar: async (id) => id === 'asset_1' ? { id, originalName: 'cat.png', status: overrides.avatarStatus?.() ?? 'active' } : undefined,
    audit: async (record) => { audits.push(record); await overrides.audit?.(record); },
  });
  const service = new PrivateToolRuntimeService({ registry, requireWriteApproval:true, approvals });
  return { registry, abort, events, audits, handlers, approvals, service };
}

async function pending(h: ReturnType<typeof harness>) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (h.approvals.listPending(U).length > 0) {
      return h.events.filter((event) => event.type === 'tool.approval_required').at(-1)?.payload;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('approval did not become pending');
}

describe('Gate 7.5 narrow avatar approval bridge', () => {
  it('lets the explicitly read-only gallery call pass through without approval', async () => {
    await expect(harness().service.call({ generationId: G, agentId: A, externalToolCallId: 'read-1', toolName: 'list_avatar_gallery', arguments: {} }))
      .resolves.toMatchObject({ status: 'completed' });
  });

  it('holds set_my_avatar, emits a safe request, then executes exactly once after allow_once', async () => {
    const h = harness();
    const call = h.service.call({ generationId: G, agentId: A, externalToolCallId: 'set-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    const event = await pending(h);
    expect(event).toMatchObject({ generation_id: G, agent_id: A, tool_name: 'set_my_avatar', avatar: { avatar_asset_id: 'asset_1', original_name: 'cat.png' } });
    expect(JSON.stringify(event)).not.toMatch(/prompt|secret|token|arguments_hash/iu);
    const approval = h.approvals.listPending(U, G)[0]!;
    await expect(h.approvals.decide(U, approval.id, 'allow_once')).resolves.toMatchObject({ status: 'approved' });
    await expect(call).resolves.toMatchObject({ status: 'completed' });
    await expect(h.service.call({ generationId: G, agentId: A, externalToolCallId: 'set-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } })).resolves.toMatchObject({ status: 'completed' });
    expect(h.handlers.set).toHaveBeenCalledTimes(1);
    expect(h.audits.map((row) => row.action)).toEqual(['requested', 'approved', 'executed']);
    expect(h.audits[0]?.argumentsHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('denies, expires, aborts, disconnects, and restart-invalidates without execution', async () => {
    let clock = Date.parse('2026-09-11T00:00:00Z');
    const h = harness({ now: () => new Date(clock) });
    const denied = h.service.call({ generationId: G, agentId: A, externalToolCallId: 'deny-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    await pending(h); const denyId = h.approvals.listPending(U)[0]!.id;
    await h.approvals.decide(U, denyId, 'deny');
    await expect(denied).rejects.toMatchObject({ code: 'approval_denied' });

    const expired = h.service.call({ generationId: G, agentId: A, externalToolCallId: 'expire-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    await pending(h); clock += 1_001; h.approvals.expireDue();
    await expect(expired).rejects.toMatchObject({ code: 'approval_expired' });

    const aborted = h.service.call({ generationId: G, agentId: A, externalToolCallId: 'abort-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    await pending(h); h.abort.abort();
    await expect(aborted).rejects.toMatchObject({ code: 'approval_unavailable' });
    expect(h.handlers.set).not.toHaveBeenCalled();

    const fresh = harness();
    const requestAbort = new AbortController();
    const disconnected = fresh.service.call({ generationId: G, agentId: A, externalToolCallId: 'disconnect-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' }, signal: requestAbort.signal });
    await pending(fresh); requestAbort.abort();
    await expect(disconnected).rejects.toMatchObject({ code: 'approval_unavailable' });
    const oldId = String(fresh.events.at(-1)!.payload.approval_id);
    fresh.approvals.shutdown();
    const restarted = harness();
    expect(() => restarted.approvals.get(U, oldId)).toThrowError(expect.objectContaining({ code: 'approval_not_found' }));
  });

  it('rejects wrong user, changed/deleted target, replay, concurrent approval, and changed call identity', async () => {
    let status = 'active';
    const entered = deferred(); const release = deferred();
    const h = harness({ avatarStatus: () => status, audit: async (record) => { if (record.action === 'approved') { entered.resolve(); await release.promise; } } });
    const call = h.service.call({ generationId: G, agentId: A, externalToolCallId: 'race-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    await pending(h); const id = h.approvals.listPending(U)[0]!.id;
    expect(() => h.approvals.get('wrong-user', id)).toThrowError(expect.objectContaining({ code: 'approval_not_found' }));
    const first = h.approvals.decide(U, id, 'allow_once'); await entered.promise;
    await expect(h.approvals.decide(U, id, 'allow_once')).rejects.toMatchObject({ code: 'approval_conflict' });
    release.resolve(); await first; await call;
    await expect(h.approvals.decide(U, id, 'allow_once')).rejects.toMatchObject({ code: 'approval_conflict' });
    expect(() => h.service.call({ generationId: G, agentId: A, externalToolCallId: 'race-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'other' } }))
      .toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }));

    const h2 = harness({ avatarStatus: () => status });
    const unavailable = h2.service.call({ generationId: G, agentId: A, externalToolCallId: 'deleted-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    await pending(h2); status = 'deleted';
    await expect(h2.approvals.decide(U, h2.approvals.listPending(U)[0]!.id, 'allow_once')).rejects.toMatchObject({ code: 'approval_target_unavailable' });
    h2.abort.abort(); await expect(unavailable).rejects.toMatchObject({ code: 'approval_unavailable' });
  });

  it('keeps every other write-capable tool fail-closed and rolls a failed decision audit back to pending', async () => {
    const h = harness();
    expect(() => h.service.call({ generationId: G, agentId: A, externalToolCallId: 'other-1', toolName: 'other_write', arguments: {} }))
      .toThrowError(expect.objectContaining({ code: 'approval_required' }));

    let fail = true;
    const h2 = harness({ audit: async (record) => { if (record.action === 'approved' && fail) throw new Error('injected audit failure'); } });
    const call = h2.service.call({ generationId: G, agentId: A, externalToolCallId: 'audit-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } });
    await pending(h2); const id = h2.approvals.listPending(U)[0]!.id;
    await expect(h2.approvals.decide(U, id, 'allow_once')).rejects.toMatchObject({ code: 'approval_unavailable', status: 500 });
    expect(h2.approvals.get(U, id).status).toBe('pending'); expect(h2.handlers.set).not.toHaveBeenCalled();
    fail = false; await h2.approvals.decide(U, id, 'allow_once'); await call;
    expect(h2.handlers.set).toHaveBeenCalledTimes(1);
  });

  it('rejects argument widening and wrong generation or Agent before creating approval', async () => {
    const h = harness();
    await expect(h.service.call({ generationId: G, agentId: A, externalToolCallId: 'wide-1', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1', agent_id: 'other' } }))
      .rejects.toMatchObject({ code: 'validation_error' });
    expect(() => h.service.call({ generationId: G, agentId: '01K00000000000000000000999', externalToolCallId: 'wrong-a', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } }))
      .toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(() => h.service.call({ generationId: '01K00000000000000000000998', agentId: A, externalToolCallId: 'wrong-g', toolName: 'set_my_avatar', arguments: { avatar_asset_id: 'asset_1' } }))
      .toThrowError(expect.objectContaining({ code: 'generation_not_active' }));
  });
});
