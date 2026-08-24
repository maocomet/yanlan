import { Writable } from 'node:stream';
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config/types.js';
import type { SseFrame } from '../src/events/types.js';
import type { EventTransport } from '../src/sse/EventTransport.js';
import { DeltaCoalescer, SseEventTransport, StreamEventWriter } from '../src/sse/index.js';
import { GenerationEventRepository, type GenerationRow } from '../src/repository/index.js';
import { buildApp } from '../src/server/app.js';
import { countRows, createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';

const url = resolveTestDatabaseUrl();
const runIfDb = url !== undefined ? describe : describe.skip;

const AUTH = { authorization: 'Bearer test-token' };

function testConfig(partial: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 4000,
    nodeEnv: 'test',
    logLevel: 'silent',
    logRedact: true,
    maxRequestBodyBytes: 1024 * 1024,
    authToken: 'test-token',
    ...partial,
  };
}

class CaptureTransport implements EventTransport {
  frames: SseFrame[] = [];
  closed = false;
  send(frame: SseFrame): void {
    this.frames.push(frame);
  }
  close(): void {
    this.closed = true;
  }
}

function parseSse(body: string): Array<{ id?: string; event: string; data: string }> {
  const out: Array<{ id?: string; event: string; data: string }> = [];
  for (const block of body.split('\n\n')) {
    const frame: { id?: string; event: string; data: string } = { event: '', data: '' };
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) frame.id = line.slice(4);
      else if (line.startsWith('event: ')) frame.event = line.slice(7);
      else if (line.startsWith('data: ')) frame.data = line.slice(6);
    }
    if (frame.event !== '') out.push(frame);
  }
  return out;
}

function iso(): string {
  return new Date().toISOString();
}

runIfDb('4.8 · SSE 基础设施（chat_backend_test）', () => {
  let t: TestDb;
  const fakeSlug = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 10)}`;

  beforeAll(async () => {
    t = await createTestDb(url!);
  });
  beforeEach(async () => {
    await t.truncateAll();
  });
  afterAll(async () => {
    await t?.pool.end();
  });

  /** 先建 Generation（事件随后 append，以便引用 gen.id）。 */
  async function seedGeneration(status: GenerationRow['status'], errorCode?: string): Promise<GenerationRow> {
    const { ActorRepository, ConversationRepository, GenerationRepository } = await import('../src/repository/index.js');
    const actor = await new ActorRepository(t.db).create({ slug: fakeSlug('actor'), name: 'Agent' });
    const conv = await new ConversationRepository(t.db).create({ agentId: actor.id });
    return new GenerationRepository(t.db).create({
      conversationId: conv.id,
      runtimeSnapshot: { runtime_type: 'openrouter', model: 'gpt-4o' },
      systemPromptSnapshot: 'sp',
      status,
      errorCode,
    });
  }

  async function appendEvents(gen: GenerationRow, events: Array<[number, string, unknown]>): Promise<void> {
    const eventRepo = new GenerationEventRepository(t.db);
    for (const [seq, eventType, payload] of events) {
      await eventRepo.append({ generationId: gen.id, seq, eventType, payload });
    }
  }

  /** 终态 fixture：started(1) → text.delta(2) → 终态(3)。 */
  function terminalFixture(gen: GenerationRow, terminalType: string, terminalPayload: unknown): Array<[number, string, unknown]> {
    return [
      [1, 'generation.started', { generation_id: gen.id, conversation_id: 'c', started_at: iso() }],
      [2, 'text.delta', { generation_id: gen.id, message_id: 'm1', delta: '你好' }],
      [3, terminalType, terminalPayload],
    ];
  }

  async function makeApp(pingMs = 30) {
    return buildApp({ config: testConfig({ nodeEnv: 'test' }), db: t.db, logger: false, ssePingIntervalMs: pingMs });
  }

  describe('帧格式（SseEventTransport）', () => {
    it('业务帧：id/event/data 三段；ping 帧无 id；close 关闭', () => {
      const chunks: string[] = [];
      const sink = new Writable({
        write(chunk: Buffer, _enc, cb) {
          chunks.push(chunk.toString('utf8'));
          cb();
        },
      });
      const transport = new SseEventTransport(sink);
      transport.send({ id: 1, event: 'generation.started', data: { generation_id: 'g1' } });
      transport.send({ event: 'ping', data: { t: 123 } });
      const out = chunks.join('');
      expect(out).toContain('id: 1\nevent: generation.started\ndata: {"generation_id":"g1"}\n\n');
      expect(out).toContain('event: ping\ndata: {"t":123}\n\n');
      expect(out).not.toContain('id: 123'); // ping 不带 id
      transport.close();
      expect(transport.closed).toBe(true);
    });
  });

  describe('StreamEventWriter（先持久化再 emit；seq 单调）', () => {
    it('write 落库与发送同步推进，seq 1→2→3 单调', async () => {
      const gen = await seedGeneration('running');
      const capture = new CaptureTransport();
      const writer = new StreamEventWriter(gen.id, {
        repo: new GenerationEventRepository(t.db),
        transport: capture,
      });
      await writer.write('generation.started', { generation_id: gen.id, conversation_id: 'c', started_at: iso() });
      await writer.write('text.delta', { generation_id: gen.id, message_id: 'm1', delta: '你' });
      await writer.write('message.completed', { generation_id: gen.id, message_id: 'm1', role: 'assistant', content: '你', seq: 1 });

      expect(capture.frames.map((f) => f.id)).toEqual([1, 2, 3]);
      const rows = await new GenerationEventRepository(t.db).listByGeneration(gen.id);
      expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
      expect(rows[0]!.eventType).toBe('generation.started');
      expect(rows[1]!.payload).toEqual({ generation_id: gen.id, message_id: 'm1', delta: '你' });
      expect(capture.frames[1]!.id).toBe(rows[1]!.seq); // 帧 id 与落库 seq 一致（先持久化再 emit）

      writer.sendPing(); // ping 不落库
      expect(capture.frames).toHaveLength(4);
      expect(await countRows(t.pool, 'generation_event')).toBe(3);
    });

    it('write 从 DB 当前 maxSeq 继续分配（seq 单调延续）', async () => {
      const gen = await seedGeneration('running');
      await appendEvents(gen, [[1, 'generation.started', { generation_id: gen.id, started_at: 't' }]]);
      const capture = new CaptureTransport();
      const writer = new StreamEventWriter(gen.id, { repo: new GenerationEventRepository(t.db), transport: capture });
      await writer.write('text.delta', { generation_id: gen.id, message_id: 'm1', delta: 'a' });
      expect(capture.frames.map((f) => f.id)).toEqual([2]); // 从 DB max=1 续分配 2
    });

    it('并发 appendNext（同一 generation）：两次都成功、seq 唯一且连续、无 UNIQUE 冲突', async () => {
      const gen = await seedGeneration('running');
      const repo = new GenerationEventRepository(t.db);
      const [r1, r2] = await Promise.all([
        repo.appendNext(gen.id, 'text.delta', { delta: 'a' }),
        repo.appendNext(gen.id, 'text.delta', { delta: 'b' }),
      ]);
      expect([r1.seq, r2.seq].sort((a, b) => a - b)).toEqual([1, 2]);
      const rows = await repo.listByGeneration(gen.id);
      expect(rows.map((r) => r.seq)).toEqual([1, 2]); // 连续、唯一
    });

    it('并发 appendNext：generation 不存在 → 明确失败（not_found）', async () => {
      const repo = new GenerationEventRepository(t.db);
      await expect(repo.appendNext('nonexistent-generation', 'text.delta', {})).rejects.toMatchObject({
        code: 'not_found',
      });
    });

    it('两个独立 StreamEventWriter 并发写同一 generation：都持久化+发送，frame.id == DB seq，seq 单调唯一', async () => {
      const gen = await seedGeneration('running');
      const repo = new GenerationEventRepository(t.db);
      const capA = new CaptureTransport();
      const capB = new CaptureTransport();
      const writerA = new StreamEventWriter(gen.id, { repo, transport: capA });
      const writerB = new StreamEventWriter(gen.id, { repo, transport: capB });

      const [frameA, frameB] = await Promise.all([
        writerA.write('text.delta', { generation_id: gen.id, message_id: 'm1', delta: 'A' }),
        writerB.write('text.delta', { generation_id: gen.id, message_id: 'm1', delta: 'B' }),
      ]);

      // 两边都发送了帧
      expect(capA.frames).toHaveLength(1);
      expect(capB.frames).toHaveLength(1);
      // 帧 id 即 DB 分配的 seq，且两者唯一
      const ids = [frameA.id, frameB.id].sort((a, b) => a - b);
      expect(ids).toEqual([1, 2]);
      // DB 实际落库 seq 与帧 id 一致
      const rows = await repo.listByGeneration(gen.id);
      expect(rows.map((r) => r.seq)).toEqual([1, 2]);
      const bySeq = new Map(rows.map((r) => [r.seq, r.payload]));
      expect(bySeq.get(frameA.id)).toEqual({ generation_id: gen.id, message_id: 'm1', delta: 'A' });
      expect(bySeq.get(frameB.id)).toEqual({ generation_id: gen.id, message_id: 'm1', delta: 'B' });
    });
  });

  describe('DeltaCoalescer（text.delta 短窗合并，不逐 token 落库）', () => {
    it('同 message_id 短窗内增量合并为一条 delta', async () => {
      const writes: Array<{ message_id: string; delta: string }> = [];
      let scheduled: (() => void) | null = null;
      const coalescer = new DeltaCoalescer({
        write: async (p) => {
          writes.push(p);
        },
        windowMs: 50,
        schedule: (fn) => {
          scheduled = fn;
          return setTimeout(fn, 1000) as unknown as NodeJS.Timeout;
        },
      });
      coalescer.append('m1', '你');
      coalescer.append('m1', '好');
      coalescer.append('m1', '，');
      expect(writes).toHaveLength(0); // 窗口未到，未落库
      scheduled!();
      await new Promise((r) => setTimeout(r, 5));
      expect(writes).toEqual([{ message_id: 'm1', delta: '你好，' }]);
    });

    it('flush（终态前）合并全部缓冲；不同 message_id 分别合并', async () => {
      const writes: Array<{ message_id: string; delta: string }> = [];
      const coalescer = new DeltaCoalescer({ write: async (p) => writes.push(p), windowMs: 1000 });
      coalescer.append('m1', 'A');
      coalescer.append('m1', 'B');
      coalescer.append('m2', 'X');
      await coalescer.flush();
      expect(writes).toEqual([
        { message_id: 'm1', delta: 'AB' },
        { message_id: 'm2', delta: 'X' },
      ]);
    });
  });

  describe('SSE 流路由（fixture generation / transport / replay）', () => {
    async function seedTerminal(status: GenerationRow['status'], terminalType: string, terminalPayload: unknown): Promise<GenerationRow> {
      const gen = await seedGeneration(status);
      await appendEvents(gen, terminalFixture(gen, terminalType, terminalPayload));
      return gen;
    }

    it('replay 全量：帧按 seq 升序、事件名正确、连接正常关闭', async () => {
      const gen = await seedTerminal('completed', 'generation.completed', {
        generation_id: '',
        status: 'completed',
        message_ids: ['m1'],
        finished_at: iso(),
      });
      const app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen.id}/stream`,
        headers: { ...AUTH, accept: 'text/event-stream' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      const frames = parseSse(res.body);
      expect(frames.map((f) => Number(f.id))).toEqual([1, 2, 3]);
      expect(frames.map((f) => f.event)).toEqual(['generation.started', 'text.delta', 'generation.completed']);
      expect(JSON.parse(frames[1]!.data)).toEqual({ generation_id: gen.id, message_id: 'm1', delta: '你好' });
      await app.close();
    });

    it('Last-Event-ID 重放：只补发 seq > n', async () => {
      const gen = await seedTerminal('completed', 'generation.completed', {
        generation_id: '',
        status: 'completed',
        message_ids: ['m1'],
        finished_at: iso(),
      });
      const app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen.id}/stream`,
        headers: { ...AUTH, 'last-event-id': '1' },
      });
      const frames = parseSse(res.body);
      expect(frames.map((f) => Number(f.id))).toEqual([2, 3]);
      expect(frames.map((f) => f.event)).toEqual(['text.delta', 'generation.completed']);
      await app.close();
    });

    it('?after_seq 续接：只返回 seq > n', async () => {
      const gen = await seedTerminal('completed', 'generation.completed', {
        generation_id: '',
        status: 'completed',
        message_ids: ['m1'],
        finished_at: iso(),
      });
      const app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen.id}/stream?after_seq=2`,
        headers: AUTH,
      });
      const frames = parseSse(res.body);
      expect(frames.map((f) => Number(f.id))).toEqual([3]);
      expect(frames[0]!.event).toBe('generation.completed');
      await app.close();
    });

    it('reconnect（断线重连）：断开后带 Last-Event-ID 只拿到更大 seq', async () => {
      const gen = await seedTerminal('completed', 'generation.completed', {
        generation_id: '',
        status: 'completed',
        message_ids: ['m1'],
        finished_at: iso(),
      });
      const app = await makeApp();
      const first = await app.inject({ method: 'GET', url: `/api/v1/generations/${gen.id}/stream`, headers: AUTH });
      expect(parseSse(first.body).map((f) => Number(f.id))).toEqual([1, 2, 3]);
      const reconnect = await app.inject({
        method: 'GET',
        url: `/api/v1/generations/${gen.id}/stream`,
        headers: { ...AUTH, 'last-event-id': '2' },
      });
      expect(parseSse(reconnect.body).map((f) => Number(f.id))).toEqual([3]);
      await app.close();
    });

    it('generation 隔离：不同 generation 各自只重放自身事件', async () => {
      const genA = await seedTerminal('completed', 'generation.completed', {
        generation_id: '', status: 'completed', message_ids: [], finished_at: iso(),
      });
      const genB = await seedTerminal('completed', 'generation.completed', {
        generation_id: '', status: 'completed', message_ids: [], finished_at: iso(),
      });
      const app = await makeApp();
      const resA = await app.inject({ method: 'GET', url: `/api/v1/generations/${genA.id}/stream`, headers: AUTH });
      const resB = await app.inject({ method: 'GET', url: `/api/v1/generations/${genB.id}/stream`, headers: AUTH });
      const framesA = parseSse(resA.body);
      const framesB = parseSse(resB.body);
      expect(framesA).toHaveLength(3);
      expect(framesB).toHaveLength(3);
      const aGen = JSON.parse(framesA[0]!.data).generation_id;
      const bGen = JSON.parse(framesB[0]!.data).generation_id;
      expect(aGen).toBe(genA.id);
      expect(bGen).toBe(genB.id);
      await app.close();
    });

    it('三终态：generation.completed / generation.aborted / generation.error 事件名', async () => {
      const cases: Array<[GenerationRow['status'], string]> = [
        ['completed', 'generation.completed'],
        ['aborted', 'generation.aborted'],
        ['failed', 'generation.error'],
      ];
      const app = await makeApp();
      for (const [status, terminalType] of cases) {
        const gen = await seedGeneration(status);
        const payload: Record<string, unknown> = {
          generation_id: gen.id,
          status: status === 'completed' ? 'completed' : status === 'aborted' ? 'aborted' : 'failed',
          finished_at: iso(),
        };
        if (status === 'completed') payload.message_ids = [];
        if (status === 'failed') payload.error = { code: 'provider_error', message: 'boom' };
        await appendEvents(gen, terminalFixture(gen, terminalType, payload));

        const res = await app.inject({ method: 'GET', url: `/api/v1/generations/${gen.id}/stream`, headers: AUTH });
        const frames = parseSse(res.body);
        const last = frames.at(-1)!;
        expect(last.event).toBe(terminalType);
        expect(JSON.parse(last.data).generation_id).toBe(gen.id);
      }
      await app.close();
    });

    it('Generation 不存在 → 404 not_found', async () => {
      const app = await makeApp();
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/generations/nonexistent/stream',
        headers: AUTH,
      });
      expect(res.statusCode).toBe(404);
      const body = res.json() as { error: { code: string } };
      expect(body.error.code).toBe('not_found');
      await app.close();
    });

    it('禁止实现正式 Generation API：POST /api/v1/conversations/:id/generations → 404', async () => {
      const app = await makeApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/conversations/c1/generations',
        headers: AUTH,
        payload: {},
      });
      expect(res.statusCode).toBe(404); // 路由未注册（4.8 只做 SSE 基础设施）
      await app.close();
    });
  });

  describe('ping 心跳（active Generation，真实 socket）', () => {
    it('生成中：先重放已落库事件，随后周期性收到 event: ping（无 id）', async () => {
      const gen = await seedGeneration('running');
      await appendEvents(gen, [[1, 'generation.started', { generation_id: gen.id, conversation_id: 'c', started_at: iso() }]]);
      const app = await makeApp(30); // 30ms 心跳（测试缩短；生产默认 15s）
      await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      expect(port).toBeGreaterThan(0);

      const body = await new Promise<string>((resolve) => {
        let buf = '';
        let settled = false;
        const done = (): void => {
          if (!settled) {
            settled = true;
            resolve(buf);
            req.destroy();
          }
        };
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: `/api/v1/generations/${gen.id}/stream`,
            headers: { ...AUTH, accept: 'text/event-stream' },
          },
          (res) => {
            res.on('data', (c: Buffer) => {
              buf += c.toString('utf8');
              if (buf.includes('event: ping')) done();
            });
            res.on('close', done);
            res.on('error', done);
          },
        );
        req.on('error', done);
        setTimeout(done, 2000); // 兜底
      });
      await app.close();

      const frames = parseSse(body);
      expect(frames[0]).toMatchObject({ id: '1', event: 'generation.started' });
      const pings = frames.filter((f) => f.event === 'ping');
      expect(pings.length).toBeGreaterThanOrEqual(1);
      expect(pings[0]!.id).toBeUndefined(); // ping 无 id
      expect(typeof JSON.parse(pings[0]!.data).t).toBe('number');
    });
  });
});
