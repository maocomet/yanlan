import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors/AppError.js';
import { hashRequestBody, type IdempotencyService } from '../idempotency/index.js';
import { AuditLogRepository } from '../repository/index.js';
import type { GlobalEventBus } from '../sse/global-bus.js';
import type { AttachmentService } from '../attachment/index.js';
import type { AttachmentLimits } from '../attachment/types.js';
import { toAttachmentDto } from './dto.js';

export interface AttachmentRouteDeps {
  service: AttachmentService;
  auditRepo: AuditLogRepository;
  /** Gate 3b：上传幂等（multipart 的 req.body 不可哈希，路由手工接入 IdempotencyService）。 */
  idempotencyService?: IdempotencyService;
  limits: AttachmentLimits;
  /** v0.2 Gate 6 §8.4：附件上传/删除 → `sync.updated` SSE 失效通知（可选注入）。 */
  syncNotifier?: GlobalEventBus;
}

/**
 * 附件 API（v0.2 Gate 3b §4.3；数据面来自 AttachmentService / AttachmentStorage，路由层负责
 * 用户级鉴权边界、DTO 脱敏、Range、幂等、Content-Disposition）：
 * - POST /api/v1/attachments：multipart 单文件 → 201 元数据；上传完成 ≠ 已绑消息；
 *   幂等（Idempotency-Key 重试不重复生成资源，冲突 409）；
 * - GET /api/v1/attachments/:id：200 元数据 + 处理状态 + 可用派生物（不含字节/storage_key）；
 * - GET /api/v1/attachments/:id/content：鉴权后返回字节；Range 合法 206、非法/多 Range 416；
 *   HEAD 与 Content-Length 正确；`nosniff` + RFC 5987 Content-Disposition（中文文件名）；
 * - GET /api/v1/attachments/:id/thumbnail：可选缩略图；未生成 → 404 thumbnail_not_available（明确状态）；
 * - DELETE /api/v1/attachments/:id：未引用物理删（204）；被消息/Generation 引用软删（200 + status=deleted）；
 *   已删幂等 204；不存在 → 404 attachment_not_found。
 * 鉴权：全端点走全局 Bearer 认证；`attachment_asset` 无 owner FK，越权语义 = 不存在/不可访问 → 404
 * （单用户应用；Gate 0 D3 决策）。soft-deleted 附件的历史字节仍可读（历史会话展示）。
 */
export function registerAttachmentRoutes(app: FastifyInstance, deps: AttachmentRouteDeps): void {
  app.post('/api/v1/attachments', async (req, reply) => {
    if (!req.isMultipart()) {
      throw new AppError('validation_error', { message: '需要 multipart/form-data 请求体' });
    }
    const part = await req.file();
    if (part === undefined) {
      throw new AppError('validation_error', { message: '缺少 file 字段（multipart 单文件）' });
    }

    // 手工幂等：multipart 的 req.body 不可哈希（流式），用 文件名+MIME+Content-Length 作请求指纹
    // （网络重试字节一致 → 指纹一致 → 重放；不同文件用同一 key → 指纹不同 → 409）。
    const rawKey = req.headers['idempotency-key'];
    const idemKey = typeof rawKey === 'string' && rawKey.trim() !== '' ? rawKey.trim() : undefined;
    const scope = `${req.method} ${req.url.split('?')[0] ?? req.url}`;
    const contentLength = Number(req.headers['content-length'] ?? 0);
    const requestHash =
      idemKey !== undefined
        ? hashRequestBody({ filename: part.filename, mimetype: part.mimetype, content_length: contentLength })
        : undefined;

    if (idemKey !== undefined) {
      if (deps.idempotencyService === undefined) {
        throw new AppError('internal_error', { message: 'idempotency 未装配' });
      }
      const result = await deps.idempotencyService.evaluate(scope, idemKey, requestHash!);
      if (result.kind === 'replay') {
        // 丢弃未消费的文件流（请求体剩余字节由 Fastify 连接层兜底清理）。
        part.file.destroy();
        reply.code(result.status);
        return result.snapshot ?? {};
      }
      if (result.kind === 'conflict') {
        part.file.destroy();
        throw new AppError('conflict', {
          message: 'Idempotency-Key 已用于不同请求体（request_hash 不一致）',
          userMessage: '幂等键冲突：同一 Idempotency-Key 使用了不同请求体',
        });
      }
    }

    try {
      const { asset } = await deps.service.uploadStream({
        filename: part.filename,
        declaredMime: part.mimetype,
        stream: part.file,
      });
      const derivatives = await deps.service.listDerivatives(asset.id);
      const body = { attachment: toAttachmentDto(asset, derivatives) };

      await deps.auditRepo.create({
        actor: 'user',
        action: 'attachment.upload',
        targetType: 'attachment_asset',
        targetId: asset.id,
        after: body.attachment,
        requestId: req.id,
        ip: req.ip,
      });

      if (idemKey !== undefined) {
        await deps.idempotencyService!.record({
          scope,
          key: idemKey,
          requestHash: requestHash!,
          resourceType: 'attachment',
          resourceId: asset.id,
          status: 201,
          snapshot: body,
        });
      }
      deps.syncNotifier?.bump();
      reply.code(201);
      return body;
    } catch (err) {
      // 上传失败：storage 已清理临时文件；此处 drain 剩余文件流（best-effort），继续抛错。
      part.file.resume();
      throw err;
    }
  });

  app.get('/api/v1/attachments/:id', async (req) => {
    const { id } = req.params as { id: string };
    const asset = await deps.service.findById(id);
    if (asset === undefined) {
      throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
    }
    const derivatives = await deps.service.listDerivatives(id);
    return { attachment: toAttachmentDto(asset, derivatives) };
  });

  app.get('/api/v1/attachments/:id/content', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rangeHeader = typeof req.headers['range'] === 'string' ? req.headers['range'] : undefined;

    const info = await deps.service.stat(id);
    if (info === 'not_found') {
      throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
    }
    const { asset, size } = info;

    reply.header('accept-ranges', 'bytes');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'private, max-age=3600');
    reply.type(asset.mimeType);
    reply.header('content-disposition', contentDisposition(asset.originalName, asset.kind));

    if (rangeHeader === undefined) {
      const r = await deps.service.openContent(id, { start: 0, end: Math.max(0, size - 1) });
      if (r === 'not_found') {
        throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
      }
      reply.header('content-length', String(r.size));
      return r.stream;
    }

    const parsed = parseRange(rangeHeader, size);
    if (parsed.kind === 'unsatisfiable') {
      reply.header('content-range', `bytes */${size}`);
      throw new AppError('range_not_satisfiable', {
        message: `Range 不满足（资源 ${size} 字节，多 Range 明确拒绝）`,
      });
    }
    const r = await deps.service.openContent(id, { start: parsed.start, end: parsed.end });
    if (r === 'not_found') {
      throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
    }
    reply.code(206);
    reply.header('content-range', `bytes ${parsed.start}-${parsed.end}/${size}`);
    reply.header('content-length', String(parsed.end - parsed.start + 1));
    return r.stream;
  });

  app.get('/api/v1/attachments/:id/thumbnail', async (req, reply) => {
    const { id } = req.params as { id: string };
    const asset = await deps.service.findById(id);
    if (asset === undefined) {
      throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
    }
    const derivatives = await deps.service.listDerivatives(id);
    const thumbnail = derivatives.find((d) => d.kind === 'thumbnail' && d.status === 'ready' && d.storageKey !== null);
    if (thumbnail === undefined) {
      // 未生成缩略图 → 明确状态（区别于资源不存在）；Gate 3b 未实现缩略图生成。
      throw new AppError('thumbnail_not_available', {
        message: `thumbnail 尚未生成：${id}`,
        userMessage: '该附件暂无缩略图',
      });
    }
    const info = await deps.service.stat(id);
    if (info === 'not_found') {
      throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
    }
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'private, max-age=3600');
    reply.type('image/jpeg');
    reply.header('content-disposition', contentDisposition(`thumbnail-${asset.originalName}`, 'image'));
    const r = await deps.service.openContent(id, { start: 0, end: Math.max(0, info.size - 1) });
    if (r === 'not_found') {
      throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
    }
    reply.header('content-length', String(r.size));
    return r.stream;
  });

  app.delete('/api/v1/attachments/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await deps.service.delete(id);
    switch (result.status) {
      case 'not_found':
        throw new AppError('attachment_not_found', { message: `attachment not found: ${id}` });
      case 'already_deleted':
        // 幂等：已删返回 204（历史保留）。
        reply.code(204);
        return reply.send();
      case 'deleted': {
        // 未引用物理删：行 + 文件回收。
        await deps.auditRepo.create({
          actor: 'user',
          action: 'attachment.delete',
          targetType: 'attachment_asset',
          targetId: id,
          requestId: req.id,
          ip: req.ip,
        });
        deps.syncNotifier?.bump();
        reply.code(204);
        return reply.send();
      }
      case 'soft_deleted': {
        // 被消息/Generation 引用 → 只软删（历史快照可审计，文件保留）。返回 200 + 资源（status=deleted）。
        const derivatives = await deps.service.listDerivatives(id);
        await deps.auditRepo.create({
          actor: 'user',
          action: 'attachment.soft_delete',
          targetType: 'attachment_asset',
          targetId: id,
          after: toAttachmentDto(result.asset, derivatives),
          requestId: req.id,
          ip: req.ip,
        });
        deps.syncNotifier?.bump();
        reply.code(200);
        return { attachment: toAttachmentDto(result.asset, derivatives) };
      }
    }
  });
}

/** Range 解析结果：合法单区间 / 不满足（含多 Range 明确策略——拒绝）。 */
type ParseRangeResult =
  | { kind: 'satisfiable'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * 解析 `Range: bytes=` 头部。
 * - `0-0` / `0-` / `-1`（末字节）/ `-N`（后缀）/ `start-end` 均支持；
 * - 起始 >= size、start > end、空 spec、单位错误、**多 Range（逗号分隔）** → unsatisfiable（416，
 *   多 Range 明确策略：不拼装 multipart/byteranges，直接拒绝并文档化）；
 * - end 越界（>= size）→ 钳到 size-1（RFC 7233 §3.1 语义：满足可用部分）。
 */
export function parseRange(header: string, size: number): ParseRangeResult {
  if (!header.startsWith('bytes=')) return { kind: 'unsatisfiable' };
  const spec = header.slice('bytes='.length).trim();
  if (spec === '' || spec.includes(',')) return { kind: 'unsatisfiable' };
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (m === null) return { kind: 'unsatisfiable' };
  const startStr = m[1] ?? '';
  const endStr = m[2] ?? '';
  if (startStr === '' && endStr === '') return { kind: 'unsatisfiable' };

  if (startStr === '') {
    // 后缀范围 `-N`：最后 N 字节；`-0` → unsatisfiable（RFC 7233）。
    const suffix = Number(endStr);
    if (suffix === 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, size - suffix);
    return { kind: 'satisfiable', start, end: size - 1 };
  }

  const start = Number(startStr);
  if (start >= size) return { kind: 'unsatisfiable' };
  let end: number;
  if (endStr === '') {
    end = size - 1;
  } else {
    end = Number(endStr);
    if (end < start) return { kind: 'unsatisfiable' };
    if (end >= size) end = size - 1;
  }
  return { kind: 'satisfiable', start, end };
}

/**
 * RFC 5987 Content-Disposition（中文文件名正确处理）：
 * `filename="<ASCII 兜底>"` + `filename*=UTF-8''<percent-encoded>`。
 * 图片 inline（浏览器直接渲染），其余 attachment（下载）。
 */
export function contentDisposition(originalName: string, kind: string): string {
  const disposition = kind === 'image' ? 'inline' : 'attachment';
  const asciiFallback =
    originalName
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .trim()
      .slice(0, 100) || 'attachment';
  const encoded = encodeRFC5987(originalName);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** RFC 5987 attr-char 编码：encodeURIComponent 后把 `!'()*` 也 percent-encode。 */
function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
