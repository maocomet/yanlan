import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { requireSession } from '../routes/session-guard.js';
import { AppError } from '../errors/AppError.js';
import { BOOK_LIMITS } from './book.js';
import { ReadingService, integer, object, fail } from './service.js';
/** All book bytes, anchors, notes and task history stay behind existing session/CSRF guards. */
export function registerReadingRoutes(app: FastifyInstance, s: ReadingService) {
    const root = '/api/v1/reading';
    async function auth(req: FastifyRequest, reply: FastifyReply) { const user = requireSession(req).userId; await s.authorize(user); reply.header('cache-control', 'private, no-store').header('pragma', 'no-cache').header('vary', 'Cookie'); return user; }
    const id = (req: FastifyRequest) => (req.params as {
        id: string;
    }).id;
    app.get(root + '/library', async (req, reply) => ({ books: await s.library(await auth(req, reply)), enabled: s.enabled, limits: BOOK_LIMITS }));
    app.post(root + '/import', { bodyLimit: BOOK_LIMITS.upload + 65536 }, async (req, reply) => {
        const user = await auth(req, reply);
        s.writable();
        if (!req.isMultipart())
            fail('请选择 EPUB 或 TXT 文件');
        const parts = req.parts({ limits: { fileSize: BOOK_LIMITS.upload, files: 1, fields: 0, parts: 1 } }), first = await parts.next();
        if (first.done || first.value.type !== 'file' || first.value.fieldname !== 'file')
            fail('请选择单个书籍文件');
        const part = first.value;
        let bytes: Buffer;
        try {
            bytes = await part.toBuffer();
            if (!(await parts.next()).done || part.file.truncated)
                throw Error('upload');
        }
        catch {
            part.file.resume();
            throw new AppError('payload_too_large', { message: '书籍上传不完整或超过 16 MiB' });
        }
        const result = await s.import(user, bytes, part.filename);
        reply.code(result.duplicate ? 200 : 201);
        return result;
    });
    app.get(root + '/books/:id', async (req, reply) => s.page(await auth(req, reply), id(req), integer(Number((req.query as {
        after?: string;
    }).after ?? 0), 0, 30000)));
    app.get(root + '/books/:id/cover', async (req, reply) => {
        const user = await auth(req, reply);
        await s.assertBook(user, id(req));
        const row = (await s.db.execute(sql `SELECT cover_data,cover_mime FROM reading_book_v1 WHERE id=${id(req)} AND owner_id=${user}`)).rows[0];
        if (!row?.cover_data)
            fail('没有封面', 'not_found');
        return reply.header('x-content-type-options', 'nosniff').type(String(row.cover_mime)).send(row.cover_data);
    });
    app.get(root + '/books/:id/original', async (req, reply) => { const user = await auth(req, reply); await s.assertBook(user, id(req)); const row = (await s.db.execute(sql `SELECT original_data FROM reading_book_v1 WHERE id=${id(req)} AND owner_id=${user}`)).rows[0]!; return reply.header('x-content-type-options', 'nosniff').header('content-disposition', 'attachment; filename="book-original"').type('application/octet-stream').send(row.original_data); });
    app.put(root + '/books/:id/progress', async (req, reply) => s.saveProgress(await auth(req, reply), id(req), object(req.body)));
    app.get(root + '/books/:id/notes', async (req, reply) => ({ notes: await s.annotations(await auth(req, reply), id(req), 'human', String((req.query as {
            after?: string;
        }).after ?? '')) }));
    app.post(root + '/books/:id/notes', async (req, reply) => s.annotate(await auth(req, reply), id(req), object(req.body)));
    app.get(root + '/books/:id/grants', async (req, reply) => { const user = await auth(req, reply); await s.assertBook(user, id(req)); return { agents: (await s.db.execute(sql `SELECT id AS agent_id FROM ai_actor WHERE kind='ai' AND NOT EXISTS(SELECT 1 FROM sync_tombstone st WHERE st.entity_type='agent' AND st.entity_id=ai_actor.id)`)).rows.map(r => r.agent_id) }; });
    app.put(root + '/books/:id/grants/:agent', async (req, reply) => {
        const user = await auth(req, reply), enabled = object(req.body).enabled;
        if (typeof enabled !== 'boolean')
            fail('请选择允许或取消访问');
        return s.grant(user, id(req), (req.params as {
            agent: string;
        }).agent, enabled);
    });
    app.get(root + '/settings', async (req, reply) => s.settings(await auth(req, reply)));
    app.put(root + '/bindings/:id', async (req, reply) => s.bind(await auth(req, reply), id(req), object(req.body)));
    app.get(root + '/parent/:id', async (req, reply) => {
        const user = await auth(req, reply);
        if (!s.enabled)
            return { tasks: [] };
        return { tasks: (await s.db.execute(sql `SELECT t.id,t.room_id,t.status,b.title FROM reading_task_v1 t JOIN reading_room_v1 r ON r.id=t.room_id JOIN reading_book_v1 b ON b.id=r.book_id JOIN conversation c ON c.id=t.parent_conversation_id WHERE t.owner_id=${user} AND c.id=${id(req)} AND c.internal_task_id IS NULL AND c.deleted_at IS NULL AND t.status NOT IN ('delivered','cancelled') ORDER BY t.created_at DESC LIMIT 10`)).rows };
    });
    app.get(root + '/rooms', async (req, reply) => { const rows = await s.rooms(await auth(req, reply), String((req.query as {
        before?: string;
    }).before ?? '').slice(0, 160)); return { rooms: rows.slice(0, 50), next_cursor: rows.length > 50 ? rows[49]!.id : null }; });
    app.post(root + '/rooms', async (req, reply) => s.createRoom(await auth(req, reply), object(req.body)));
    app.post(root + '/tasks/:id/retry', async (req, reply) => s.retry(await auth(req, reply), id(req), object(req.body)));
    app.get(root + '/rooms/:id', async (req, reply) => { const user = await auth(req, reply), room = await s.room(user, id(req)); const tasks = (await s.db.execute(sql `SELECT t.id,t.agent_id,a.name,t.status,t.model_calls,t.max_calls,t.error_code,t.summary,t.parent_conversation_id,t.checkpoint->'failure' AS failure,(SELECT w.id FROM reading_work_v1 w WHERE w.task_id=t.id AND w.status='failed' ORDER BY w.created_at DESC LIMIT 1) AS failed_work_id FROM reading_task_v1 t LEFT JOIN ai_actor a ON a.id=t.agent_id WHERE t.room_id=${id(req)} AND t.owner_id=${user}`)).rows; return { room, tasks }; });
    app.get(root + '/rooms/:id/events', async (req, reply) => ({ events: await s.events(await auth(req, reply), id(req), integer(Number((req.query as {
            after?: string;
        }).after ?? 0), 0, 2147483647)) }));
    app.post(root + '/rooms/:id/send', async (req, reply) => s.send(await auth(req, reply), id(req), object(req.body)));
    app.post(root + '/rooms/:id/control', async (req, reply) => s.control(await auth(req, reply), id(req), String(object(req.body).action)));
}
