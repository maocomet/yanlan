import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import type { EmbeddingSelection } from '../memory-retrieval/embedding.js';
import { parseIntQuery } from '../routes/dto.js';
import { requireSession } from '../routes/session-guard.js';
import { STICKER_MAX_UPLOAD_BYTES } from './mime.js';
import type { StickerService } from './service.js';

const STICKER_CONTENT_CSP =
  "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; frame-ancestors 'self'";

export function registerStickerRoutes(app: FastifyInstance, service: StickerService): void {
  function setPrivateHeaders(reply: { header: (k: string, v: string) => unknown }) {
    reply.header('cache-control', 'private, no-store');
    reply.header('vary', 'Cookie');
  }

  app.get('/api/v1/stickers', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);
    const query = req.query as { limit?: string; cursor?: string };
    return service.list(session.userId, {
      limit: parseIntQuery(query.limit, 120),
      cursor: query.cursor,
    });
  });

  app.post('/api/v1/stickers', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);

    if (typeof (req as { isMultipart?: () => boolean }).isMultipart === 'function' && req.isMultipart()) {
      const part = await req.file();
      if (!part) {
        throw new AppError('validation_error', {
          message: 'missing sticker file part',
          userMessage: '请选择要上传的表情图片',
        });
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of part.file) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > STICKER_MAX_UPLOAD_BYTES) {
          throw new AppError('validation_error', {
            message: 'sticker file exceeds 4 MiB',
            userMessage: '表情文件超过 4 MiB 上限，请缩小后重试',
          });
        }
        chunks.push(buf);
      }
      const fields = part.fields as Record<string, { value?: unknown } | undefined>;
      const nameField = typeof fields?.name?.value === 'string' ? fields.name.value : '';
      const sticker = await service.upload(session.userId, {
        buffer: Buffer.concat(chunks),
        mimeType: part.mimetype,
        originalName: part.filename,
        name: nameField,
      });
      reply.code(201);
      return { sticker };
    }

    const body = (req.body ?? {}) as {
      data_base64?: string;
      mime_type?: string;
      original_name?: string;
      name?: string;
      items?: Array<{
        data_base64?: string;
        mime_type?: string;
        original_name?: string;
        name?: string;
      }>;
    };
    if (Array.isArray(body.items)) {
      if (body.items.length === 0 || body.items.length > 24) {
        throw new AppError('validation_error', {
          message: 'items must contain between 1 and 24 stickers',
          userMessage: '单次最多批量上传 24 个表情包',
        });
      }
      const stickers = [];
      const errors = [];
      for (const item of body.items) {
        try {
          const s = await service.upload(session.userId, {
            dataBase64: item.data_base64,
            mimeType: item.mime_type,
            originalName: item.original_name,
            name: item.name,
          });
          stickers.push(s);
        } catch (err) {
          errors.push({
            original_name: item.original_name || 'sticker',
            message: err instanceof Error ? err.message : '上传失败',
          });
        }
      }
      if (stickers.length === 0 && errors.length > 0) {
        throw new AppError('validation_error', {
          message: errors[0]!.message,
          userMessage: errors[0]!.message,
        });
      }
      reply.code(201);
      return { sticker: stickers[0] ?? null, stickers, errors };
    }
    const sticker = await service.upload(session.userId, {
      dataBase64: body.data_base64,
      mimeType: body.mime_type,
      originalName: body.original_name,
      name: body.name,
    });
    reply.code(201);
    return { sticker, stickers: [sticker] };
  });

  app.get('/api/v1/stickers/:id/content', async (req, reply) => {
    const session = requireSession(req);
    const { id } = req.params as { id: string };
    const { bytes, mimeType, sha256 } = await service.readContent(session.userId, id);

    const etag = `"${sha256}"`;
    reply.header('cache-control', 'private, no-store');
    reply.header('vary', 'Cookie');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', STICKER_CONTENT_CSP);
    reply.header('etag', etag);

    const ext =
      {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/svg+xml': 'svg',
      }[mimeType] || 'bin';
    reply.header('content-disposition', `inline; filename="sticker.${ext}"`);
    reply.header(
      'content-type',
      mimeType === 'image/svg+xml' ? 'image/svg+xml; charset=utf-8' : mimeType,
    );

    const ifNoneMatch = req.headers['if-none-match'];
    if (
      typeof ifNoneMatch === 'string' &&
      ifNoneMatch
        .split(',')
        .some((v) => v.trim().replace(/^W\//, '') === etag || v.trim() === '*')
    ) {
      return reply.code(304).send();
    }

    return reply.code(200).send(bytes);
  });

  app.patch('/api/v1/stickers/:id', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { name?: unknown; version?: unknown };
    if (typeof body.name !== 'string') {
      throw new AppError('validation_error', {
        message: 'sticker name must be a string',
        userMessage: '请提供有效的表情名称',
      });
    }
    if (
      body.version !== undefined &&
      (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 1)
    ) {
      throw new AppError('validation_error', {
        message: 'invalid version',
        userMessage: '表情版本号无效',
      });
    }
    const sticker = await service.rename(
      session.userId,
      id,
      body.name,
      body.version as number | undefined,
    );
    return { sticker };
  });

  app.delete('/api/v1/stickers/:id', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);
    const { id } = req.params as { id: string };
    return service.remove(session.userId, id);
  });

  app.get('/api/v1/function-models/stickers', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);
    return service.modelView(session.userId);
  });

  app.put('/api/v1/function-models/stickers', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);
    const body = req.body as { selection: EmbeddingSelection | null; version: number } | undefined;
    if (
      !body ||
      typeof body !== 'object' ||
      !Number.isInteger(body.version) ||
      body.version < 0 ||
      (body.selection !== null && typeof body.selection !== 'object')
    ) {
      throw new AppError('validation_error', {
        message: 'invalid sticker embedding model configuration',
        userMessage: '表情包 Embedding 模型配置无效',
      });
    }
    return service.saveModel(session.userId, body.selection, body.version);
  });

  app.post('/api/v1/function-models/stickers/reindex', async (req, reply) => {
    const session = requireSession(req);
    setPrivateHeaders(reply);
    return service.reindex(session.userId);
  });
}
