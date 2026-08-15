import { describe, it, expect } from 'vitest';
import { InMemoryAuditLog } from '../src/audit/index.js';

describe('4.2 AuditLog 基础接口 / 内存桩', () => {
  it('写入后字段完整（actor/action/target_type/target_id/before/after/request_id/id/created_at）', async () => {
    const log = new InMemoryAuditLog();
    const entry = await log.log({
      actor: 'user',
      action: 'message.edit',
      targetType: 'message',
      targetId: 'msg_1',
      before: { content: 'old' },
      after: { content: 'new' },
      requestId: 'req_1',
    });
    expect(entry.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(entry.actor).toBe('user');
    expect(entry.action).toBe('message.edit');
    expect(entry.targetType).toBe('message');
    expect(entry.targetId).toBe('msg_1');
    expect(entry.before).toEqual({ content: 'old' });
    expect(entry.after).toEqual({ content: 'new' });
    expect(entry.requestId).toBe('req_1');
    expect(Number.isNaN(Date.parse(entry.createdAt))).toBe(false);

    const listed = await log.list();
    expect(listed).toHaveLength(1);
  });

  it('before/after 脱敏：含 secret 的变更内容不落明文', async () => {
    const log = new InMemoryAuditLog();
    await log.log({
      actor: 'system',
      action: 'config.change',
      targetType: 'provider_connection',
      targetId: 'openrouter',
      before: { api_key: 'sk-live-abc123', provider: 'openrouter' },
      after: { api_key: 'sk-live-new456', provider: 'openrouter', model: 'gpt-4o' },
    });
    const [entry] = await log.list();
    expect(entry?.before).toEqual({ api_key: '***', provider: 'openrouter' });
    expect(entry?.after).toEqual({ api_key: '***', provider: 'openrouter', model: 'gpt-4o' });
    const raw = JSON.stringify(await log.list());
    expect(raw).not.toContain('sk-live-abc123');
    expect(raw).not.toContain('sk-live-new456');
  });

  it('actor_agent_id / ip 可选字段透传；clear 可清空', async () => {
    const log = new InMemoryAuditLog();
    await log.log({
      actor: 'ai',
      actorAgentId: 'agent_1',
      action: 'avatar.set',
      targetType: 'agent_avatar_state',
      targetId: 'state_1',
      ip: '127.0.0.1',
    });
    const [entry] = await log.list();
    expect(entry?.actorAgentId).toBe('agent_1');
    expect(entry?.ip).toBe('127.0.0.1');
    await log.clear();
    expect(await log.list()).toHaveLength(0);
  });
});
