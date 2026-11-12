import { RuntimeConfigRepository } from "../repository/runtime-config.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Readable } from "node:stream";
import { open, chmod, access } from "node:fs/promises";
import { constants } from "node:fs";
import { sql } from "drizzle-orm";
import type { Database, DbClient } from "../db/db.js";
import { AppError } from "../errors/AppError.js";
import { ulid } from "../types/ulid.js";
import { AttachmentStorage } from "../attachment/storage.js";
import {
  AttachmentAssetRepository,
  UserAccountRepository,
} from "../repository/index.js";
import { toAttachmentSummaryDto } from "../routes/dto.js";
import type { ToolHandlerContext } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { RuntimeToolDeclaration } from "../runtime/types.js";
import {
  ARTIFACT_NAMES,
  ARTIFACT_TOOLS,
  artifactAuditArguments,
} from "./tools.js";
import { ARTIFACT_OUTPUT_LIMIT, type PdfRenderer } from "./pdf.js";
const active = ["pending", "running", "streaming"];
function deny(message = "文件创造授权、生成或草稿状态已变化"): never {
  throw new AppError("invalid_state", { message, userMessage: message });
}
function bad(message: string): never {
  throw new AppError("validation_error", { message, userMessage: message });
}
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : bad("参数必须为对象");
const digest = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
interface Draft extends Record<string, unknown> {
  id: string;
  generation_id: string;
  agent_id: string;
  owner_user_id: string;
  grant_version: number;
  format: string;
  filename: string;
  title: string;
  page_size: string;
  status: string;
  source_bytes: number;
  next_sequence: number;
  asset_id: string | null;
  storage_key: string;
  finalize_token: string | null;
}
export class ArtifactService {
  constructor(
    readonly db: Database,
    readonly storage: AttachmentStorage,
    readonly renderer: PdfRenderer,
    readonly totalBytes: number,
    private readonly readOnly = false,
    private readonly notify?: () => void,
  ) {}
  async authorize(user: string, agent: string, db: DbClient = this.db) {
    if (
      (await new UserAccountRepository(db).getPrimary())?.id !== user ||
      !(
        await db.execute(
          sql`SELECT id FROM ai_actor WHERE id=${agent} AND status='active'`,
        )
      ).rows.length
    )
      throw new AppError("not_found", { message: "资料不可访问" });
  }
  async grant(agent: string, db: DbClient = this.db) {
    return (
      (
        await db.execute<{
          enabled: boolean;
          version: number;
        }>(
          sql`SELECT enabled,version FROM artifact_grant_v1 WHERE agent_id=${agent}`,
        )
      ).rows[0] ?? { enabled: false, version: 0 }
    );
  }
  async state(agent: string) {
    const grant = await this.grant(agent),
      runtime = await new RuntimeConfigRepository(this.db).findByAgent(agent);
    const capabilities = runtime?.capabilities as Record<string, unknown> | undefined;
    const writable = await access(
      this.storage.resolvePath("."),
      constants.W_OK,
    ).then(
      () => true,
      () => false,
    );
    return {
      ...grant,
      available:
        !this.readOnly && writable && capabilities?.tools === true,
      reason: this.readOnly
        ? "只读模式"
        : capabilities?.tools !== true
          ? "当前模型未声明支持工具调用"
          : !writable
            ? "附件储存暂不可用"
            : "",
      formats: { md: true, txt: true, pdf: await this.renderer.available() },
    };
  }
  async save(user: string, agent: string, input: unknown) {
    const a = obj(input);
    if (
      Object.keys(a).some((k) => !["enabled", "version"].includes(k)) ||
      typeof a.enabled !== "boolean" ||
      !Number.isInteger(a.version)
    )
      bad("授权参数无效");
    if (this.readOnly) deny("只读模式");
    await this.db.transaction(async (db) => {
      await this.authorize(user, agent, db);
      await db.execute(
        sql`SELECT id FROM ai_actor WHERE id=${agent} FOR UPDATE`,
      );
      const old = await this.grant(agent, db);
      if (old.version !== a.version)
        throw new AppError("version_conflict", {
          message: "授权已变化，请刷新",
        });
      await db.execute(
        sql`INSERT INTO artifact_grant_v1(agent_id,enabled) VALUES(${agent},${a.enabled}) ON CONFLICT(agent_id) DO UPDATE SET enabled=excluded.enabled,version=artifact_grant_v1.version+1,updated_at=now()`,
      );
    });
    this.notify?.();
    return this.state(agent);
  }
  async declarations(agent: string): Promise<RuntimeToolDeclaration[]> {
    const g = await this.grant(agent);
    return g.enabled && !this.readOnly
      ? ARTIFACT_TOOLS.map((t) => ({ ...t, artifact_grant_version: g.version }))
      : [];
  }
  private async context(
    db: DbClient,
    ctx: ToolHandlerContext,
    name: string,
    expected: unknown,
  ) {
    if (this.readOnly || ctx.signal?.aborted || !ctx.agentId) deny();
    // Serialize with grant changes and Generation abort; order is agent -> generation -> draft -> user.
    await db.execute(
      sql`SELECT id FROM ai_actor WHERE id=${ctx.agentId} AND status='active' FOR SHARE`,
    );
    const row = (
      await db.execute<{
        generation_id: string;
        conversation_id: string;
        runtime_snapshot: Record<string, unknown>;
        arguments: unknown;
        status: string;
      }>(
        sql`SELECT t.generation_id,g.conversation_id,g.runtime_snapshot,t.arguments,g.status FROM tool_call t JOIN generation g ON g.id=t.generation_id JOIN conversation c ON c.id=g.conversation_id JOIN ai_actor a ON a.id=c.agent_id WHERE t.id=${ctx.toolCallId} AND t.tool_name=${name} AND t.status='running' AND g.agent_id=${ctx.agentId} AND c.agent_id=${ctx.agentId} AND c.internal_task_id IS NULL AND c.deleted_at IS NULL AND a.status='active' AND EXISTS (SELECT 1 FROM generation_message_link i JOIN message m ON m.id=i.message_id WHERE i.generation_id=g.id AND i.direction='input' AND i.is_trigger AND m.role='user' AND m.author_kind='user' AND m.deleted_at IS NULL AND NOT m.hidden) FOR UPDATE OF g FOR SHARE OF c`,
      )
    ).rows[0];
    if (
      !row ||
      !active.includes(row.status) ||
      !isDeepStrictEqual(
        artifactAuditArguments(name, row.arguments),
        artifactAuditArguments(name, expected),
      )
    )
      deny();
    const snap = row.runtime_snapshot;
    if (snap.wakeup || snap.reading || snap.maintenance_task_id)
      deny("后台任务暂不允许创造文件");
    if (
      (snap.capabilities as Record<string, unknown> | undefined)?.tools !== true
    )
      deny("当前模型未声明支持工具调用");
    const current = await this.grant(ctx.agentId, db),
      tools = (snap.tools ?? []) as RuntimeToolDeclaration[];
    const frozen = tools
      .flatMap((t) => [t, ...(t.toolbox_catalog ?? [])])
      .find((t) => t.name === name);
    if (
      !current.enabled ||
      !frozen ||
      frozen.artifact_grant_version !== current.version
    )
      deny("文件创造已关闭或授权版本已变化");
    const owner = (await new UserAccountRepository(db).getPrimary())?.id;
    if (!owner) deny();
    return { ...row, owner, grant: current };
  }
  private async draft(
    db: DbClient,
    ctx: ToolHandlerContext,
    name: string,
    args: Record<string, unknown>,
  ) {
    const id = args.draft_id;
    if (typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))
      bad("草稿编号无效");
    const auth = await this.context(db, ctx, name, args);
    const d = (
      await db.execute<Draft>(
        sql`SELECT * FROM artifact_draft_v1 WHERE id=${id} AND generation_id=${auth.generation_id} AND agent_id=${ctx.agentId!} AND owner_user_id=${auth.owner} AND expires_at>now() FOR UPDATE`,
      )
    ).rows[0];
    if (!d || d.grant_version !== auth.grant.version) deny();
    return { d, auth };
  }
  async begin(ctx: ToolHandlerContext, value: unknown) {
    const a = obj(value),
      format = String(a.format);
    if (
      !["pdf", "md", "txt"].includes(format) ||
      typeof a.filename !== "string" ||
      a.filename.length > 180 ||
      Buffer.byteLength(a.filename) > 240 ||
      !a.filename.trim() ||
      /[\\/\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|^\./.test(
        a.filename,
      ) ||
      (typeof a.title !== "undefined" &&
        (typeof a.title !== "string" || a.title.length > 160)) ||
      (a.page_size !== undefined &&
        !["A4", "A5", "Letter"].includes(String(a.page_size))) ||
      Object.keys(a).some(
        (k) => !["format", "filename", "title", "page_size"].includes(k),
      )
    )
      bad("文件格式或名称无效");
    const filename = a.filename.trim();
    if (
      filename.startsWith(".") ||
      !filename.toLowerCase().endsWith("." + format)
    )
      bad("文件扩展名必须与格式一致");
    if (format === "pdf" && !(await this.renderer.available()))
      deny("PDF 安全渲染服务不可用；可创建 Markdown 或 TXT");
    return this.db.transaction(async (db) => {
      const auth = await this.context(db, ctx, "artifact_begin", a);
      const prior = (
        await db.execute<Draft>(
          sql`SELECT * FROM artifact_draft_v1 WHERE generation_id=${auth.generation_id} AND filename=${filename}`,
        )
      ).rows[0];
      if (prior) {
        if (
          prior.format !== format ||
          prior.grant_version !== auth.grant.version ||
          !["draft", "ready"].includes(prior.status)
        )
          deny();
        return {
          draft_id: prior.id,
          format,
          status: prior.status,
          next_sequence: prior.next_sequence,
        };
      }
      if (
        Number(
          (
            await db.execute(
              sql`SELECT count(*)::int n FROM artifact_draft_v1 WHERE generation_id=${auth.generation_id}`,
            )
          ).rows[0]?.n,
        ) >= 4
      )
        bad("每次回复最多创造 4 个文件");
      await new UserAccountRepository(db).lockById(auth.owner);
      if (
        Number(
          (
            await db.execute(
              sql`SELECT count(*)::int n FROM artifact_draft_v1 WHERE owner_user_id=${auth.owner} AND status IN ('draft','rendering')`,
            )
          ).rows[0]?.n,
        ) >= 16
      )
        bad("待处理文件过多，请稍后重试");
      const id = ulid();
      await db.execute(
        sql`INSERT INTO artifact_draft_v1(id,generation_id,agent_id,owner_user_id,grant_version,format,filename,title,page_size,storage_key) VALUES(${id},${auth.generation_id},${ctx.agentId!},${auth.owner},${auth.grant.version},${format},${filename},${(a.title as string) ?? ""},${(a.page_size as string) ?? "A4"},${AttachmentStorage.generateStorageKey()})`,
      );
      return {
        draft_id: id,
        format,
        status: "draft",
        next_sequence: 0,
        remaining_bytes: 524288,
      };
    });
  }
  async append(ctx: ToolHandlerContext, value: unknown) {
    const a = obj(value);
    if (
      typeof a.content !== "string" ||
      !a.content ||
      Buffer.byteLength(a.content) > 8192 ||
      !Number.isInteger(a.sequence) ||
      Number(a.sequence) < 0 ||
      Number(a.sequence) > 255 ||
      a.content.includes("\0") ||
      Buffer.from(a.content).toString("utf8") !== a.content ||
      Object.keys(a).some(
        (k) => !["draft_id", "content", "sequence"].includes(k),
      )
    )
      bad("每段最多 8192 UTF-8 字节，sequence 必须从 0 递增");
    const content = a.content,
      hash = digest(content),
      bytes = Buffer.byteLength(content);
    return this.db.transaction(async (db) => {
      const { d } = await this.draft(db, ctx, "artifact_append", a);
      const prior = (
        await db.execute<{
          sha256: string;
        }>(
          sql`SELECT sha256 FROM artifact_chunk_v1 WHERE draft_id=${d.id} AND sequence=${Number(a.sequence)}`,
        )
      ).rows[0];
      if (prior) {
        if (prior.sha256 !== hash)
          throw new AppError("version_conflict", {
            message: "相同分段序号对应不同内容",
          });
        return {
          draft_id: d.id,
          status: d.status,
          next_sequence: d.next_sequence,
          remaining_bytes: 524288 - d.source_bytes,
        };
      }
      if (d.status !== "draft") deny();
      if (d.next_sequence !== a.sequence || d.source_bytes + bytes > 524288)
        bad("分段顺序或文件源码大小超限");
      await db.execute(
        sql`INSERT INTO artifact_chunk_v1 VALUES(${d.id},${Number(a.sequence)},${content},${hash})`,
      );
      await db.execute(
        sql`UPDATE artifact_draft_v1 SET next_sequence=next_sequence+1,source_bytes=source_bytes+${bytes} WHERE id=${d.id}`,
      );
      return {
        draft_id: d.id,
        status: "draft",
        next_sequence: d.next_sequence + 1,
        remaining_bytes: 524288 - d.source_bytes - bytes,
      };
    });
  }
  async finalize(ctx: ToolHandlerContext, value: unknown) {
    const a = obj(value);
    if (Object.keys(a).some((k) => k !== "draft_id")) bad("参数无效");
    const token = ulid();
    const work = await this.db.transaction(async (db) => {
      const { d, auth } = await this.draft(db, ctx, "artifact_finalize", a);
      if (d.status === "ready") {
        const asset =
          d.asset_id &&
          (await new AttachmentAssetRepository(db).findReadyByIdAndOwner(
            d.asset_id,
            auth.owner,
          ));
        if (!asset) deny();
        return {
          ready: {
            format: d.format,
            attachment_id: asset.id,
            filename: asset.originalName,
            ...toAttachmentSummaryDto(asset),
          },
        };
      }
      if (d.status !== "draft" || !d.source_bytes)
        deny("草稿为空或正在处理；请稍后核对原草稿，不要重复创建");
      await new UserAccountRepository(db).lockById(auth.owner);
      const reserved =
        d.format === "pdf" ? ARTIFACT_OUTPUT_LIMIT : d.source_bytes;
      const assets = new AttachmentAssetRepository(db);
      if (
        (await assets.sumQuotaSizeBytes(auth.owner)) + reserved >
        this.totalBytes
      )
        bad("附件总储存空间不足");
      const assetId = ulid();
      await assets.create({
        id: assetId,
        ownerUserId: auth.owner,
        storageKey: d.storage_key,
        originalName: d.filename,
        mimeType:
          d.format === "pdf"
            ? "application/pdf"
            : d.format === "md"
              ? "text/markdown; charset=utf-8"
              : "text/plain; charset=utf-8",
        kind: d.format === "pdf" ? "pdf" : "document",
        sizeBytes: reserved,
        sha256: "pending",
        status: "processing",
        metadata: { artifact: true, format: d.format, draft_id: d.id },
      });
      await db.execute(
        sql`UPDATE artifact_draft_v1 SET status='rendering',asset_id=${assetId},finalize_token=${token},lease_until=now()+interval '45 seconds' WHERE id=${d.id}`,
      );
      const chunks = (
        await db.execute<{
          content: string;
        }>(
          sql`SELECT content FROM artifact_chunk_v1 WHERE draft_id=${d.id} ORDER BY sequence`,
        )
      ).rows;
      return {
        d: { ...d, asset_id: assetId },
        source: chunks.map((c) => c.content).join(""),
      };
    });
    if (work.ready) return work.ready;
    const d = work.d!;
    try {
      const bytes =
        d.format === "pdf"
          ? await this.renderer.render(work.source!, d.page_size, ctx.signal)
          : Buffer.from(work.source!, "utf8");
      if (
        !bytes.length ||
        bytes.length > ARTIFACT_OUTPUT_LIMIT ||
        ctx.signal?.aborted
      )
        deny("文件生成失败或已取消");
      const result = await this.db.transaction(async (db) => {
        const { d: current } = await this.draft(
          db,
          ctx,
          "artifact_finalize",
          a,
        );
        if (
          current.status !== "rendering" ||
          current.finalize_token !== token ||
          ctx.signal?.aborted
        )
          deny();
        await new UserAccountRepository(db).lockById(d.owner_user_id);
        if (
          current.asset_id !== d.asset_id ||
          !(
            await db.execute(
              sql`SELECT id FROM attachment_asset WHERE id=${d.asset_id!} AND status='processing' FOR UPDATE`,
            )
          ).rows.length
        )
          deny("文件发布状态已变化");
        const stats = await this.storage.writeTempFromStream(
          d.storage_key,
          Readable.from([bytes]),
          ARTIFACT_OUTPUT_LIMIT,
          true,
        );
        await chmod(this.storage.tempPathFor(d.storage_key), 0o600);
        const fd = await open(this.storage.tempPathFor(d.storage_key), "r");
        try {
          await fd.sync();
        } finally {
          await fd.close();
        }
        if (ctx.signal?.aborted) deny();
        await this.storage.commitTemp(d.storage_key);
        const parent = await open(this.storage.resolvePath("."), "r");
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
        if (ctx.signal?.aborted) deny();
        await db.execute(
          sql`UPDATE attachment_asset SET status='ready',size_bytes=${stats.bytes},sha256=${stats.sha256} WHERE id=${d.asset_id!} AND status='processing'`,
        );
        await db.execute(
          sql`INSERT INTO generation_attachment_link(id,generation_id,attachment_id,direction,snapshot,created_at) VALUES(${ulid()},${d.generation_id},${d.asset_id!},'output',${JSON.stringify({ artifact: true, format: d.format, sha256: stats.sha256, size_bytes: stats.bytes })}::jsonb,now()) ON CONFLICT DO NOTHING`,
        );
        await db.execute(
          sql`UPDATE artifact_draft_v1 SET status='ready',lease_until=NULL,finalize_token=NULL WHERE id=${d.id}`,
        );
        await db.execute(
          sql`UPDATE artifact_chunk_v1 SET content='' WHERE draft_id=${d.id}`,
        );
        return toAttachmentSummaryDto(
          (await new AttachmentAssetRepository(db).findById(d.asset_id!))!,
        );
      });
      this.notify?.();
      return {
        format: d.format,
        attachment_id: result.id,
        filename: result.original_name,
        ...result,
      };
    } catch (error) {
      // Deletion may cascade the draft while the isolated renderer is running.
      // Reconcile its orphan reservation too; cleanup markers survive process failure.
      await this.failDraft(d.id, token).catch(() => undefined);
      await this.cleanupUnboundAsset(d.asset_id!, true).catch(() => undefined);
      throw error instanceof AppError
        ? error
        : new AppError("invalid_state", {
            message: "文件未发布：渲染、储存或事务失败；请核对原草稿",
            userMessage: "文件未发布：渲染、储存或事务失败；请核对原草稿",
          });
    }
  }
  private async failDraft(id: string, token?: string, status = "failed") {
    const row = await this.db.transaction(async (db) => {
      const d = (
        await db.execute<Draft>(
          sql`SELECT * FROM artifact_draft_v1 WHERE id=${id} FOR UPDATE`,
        )
      ).rows[0];
      if (!d || d.status === "ready" || (token && d.finalize_token !== token))
        return null;
      const terminal = d.status === "aborted" ? "aborted" : status;
      await db.execute(
        sql`UPDATE artifact_draft_v1 SET status=${terminal},lease_until=NULL WHERE id=${id}`,
      );
      if (d.asset_id)
        await db.execute(
          sql`UPDATE attachment_asset SET status='failed',metadata=metadata||'{"artifact_cleanup_pending":true}'::jsonb WHERE id=${d.asset_id} AND status='processing'`,
        );
      await db.execute(sql`DELETE FROM artifact_chunk_v1 WHERE draft_id=${id}`);
      return d;
    });
    if (row) {
      await this.storage.removeTemp(row.storage_key);
      await this.storage.deleteFile(row.storage_key);
      if (row.asset_id)
        await this.db.execute(
          sql`UPDATE attachment_asset SET metadata=metadata-'artifact_cleanup_pending' WHERE id=${row.asset_id} AND status='failed'`,
        );
      await this.db.execute(
        sql`UPDATE artifact_draft_v1 SET cleaned_at=now() WHERE id=${row.id} AND status IN ('failed','aborted')`,
      );
    }
  }
  async abort(ctx: ToolHandlerContext, value: unknown) {
    const a = obj(value);
    if (Object.keys(a).some((k) => k !== "draft_id")) bad("参数无效");
    const id = await this.db.transaction(async (db) => {
      const { d } = await this.draft(db, ctx, "artifact_abort", a);
      if (d.status === "ready") deny("已发布文件不可通过草稿工具删除");
      // Retire under the same Generation/draft locks as publication, before physical cleanup.
      await db.execute(
        sql`UPDATE artifact_draft_v1 SET status='aborted',lease_until=NULL WHERE id=${d.id}`,
      );
      if (d.asset_id)
        await db.execute(
          sql`UPDATE attachment_asset SET status='failed',metadata=metadata||'{"artifact_cleanup_pending":true}'::jsonb WHERE id=${d.asset_id} AND status='processing'`,
        );
      await db.execute(
        sql`DELETE FROM artifact_chunk_v1 WHERE draft_id=${d.id}`,
      );
      return d.id;
    });
    await this.failDraft(id, undefined, "aborted");
    return { draft_id: id, status: "aborted" };
  }
  private async cleanupUnboundAsset(id: string, immediate = false) {
    const row = await this.db.transaction(async (db) => {
      const orphan = (
        await db.execute<{ id: string; storage_key: string }>(
          sql`SELECT a.id,a.storage_key FROM attachment_asset a WHERE a.id=${id} AND a.metadata->>'artifact'='true' AND (a.status='processing' AND (${immediate} OR a.created_at<now()-interval '45 seconds') OR a.status='failed' AND a.metadata->>'artifact_cleanup_pending'='true') AND NOT EXISTS(SELECT 1 FROM artifact_draft_v1 d WHERE d.asset_id=a.id) AND NOT EXISTS(SELECT 1 FROM generation_attachment_link l WHERE l.attachment_id=a.id) AND NOT EXISTS(SELECT 1 FROM message_attachment m WHERE m.attachment_id=a.id) FOR UPDATE OF a`,
        )
      ).rows[0];
      if (!orphan) return null;
      await db.execute(
        sql`UPDATE attachment_asset SET status='failed',metadata=metadata||'{"artifact_cleanup_pending":true}'::jsonb WHERE id=${id}`,
      );
      return orphan;
    });
    if (row) {
      await this.storage.removeTemp(row.storage_key);
      await this.storage.deleteFile(row.storage_key);
      await this.db.execute(
        sql`UPDATE attachment_asset SET metadata=metadata-'artifact_cleanup_pending' WHERE id=${id} AND status='failed'`,
      );
    }
  }
  async cleanup() {
    const rows = (
      await this.db.execute<{
        id: string;
      }>(
        sql`SELECT d.id FROM artifact_draft_v1 d JOIN generation g ON g.id=d.generation_id WHERE (d.status IN ('draft','rendering') AND (d.expires_at<now() OR d.status='rendering' AND d.lease_until<now() OR g.status IN ('failed','aborted','completed'))) OR (d.status IN ('failed','aborted') AND d.cleaned_at IS NULL) ORDER BY d.created_at,d.id LIMIT 100`,
      )
    ).rows;
    let failed = 0;
    for (const d of rows) {
      try {
        await this.failDraft(d.id);
      } catch {
        failed++;
      }
    }
    const orphans = (
      await this.db.execute<{ id: string }>(
        sql`SELECT a.id FROM attachment_asset a WHERE a.metadata->>'artifact'='true' AND (a.status='processing' AND a.created_at<now()-interval '45 seconds' OR a.status='failed' AND a.metadata->>'artifact_cleanup_pending'='true') AND NOT EXISTS(SELECT 1 FROM artifact_draft_v1 d WHERE d.asset_id=a.id) ORDER BY a.created_at,a.id LIMIT 100`,
      )
    ).rows;
    for (const asset of orphans) {
      try {
        await this.cleanupUnboundAsset(asset.id);
      } catch {
        failed++;
      }
    }
    if (failed)
      throw new AppError("invalid_state", { message: "文件草稿清理待重试" });
    return rows.length;
  }
  register(registry: ToolRegistry) {
    for (const name of ARTIFACT_NAMES)
      registry.registerBuiltin(name, async (req, ctx) => {
        try {
          const result = await this[
            {
              artifact_begin: "begin",
              artifact_append: "append",
              artifact_finalize: "finalize",
              artifact_abort: "abort",
            }[name] as "begin"
          ](ctx, req.arguments);
          return { status: "completed", result };
        } catch (e) {
          const detail=e instanceof AppError?e.technicalDetails:undefined;
          const diagnostic=detail&&['pdf_invalid_css','pdf_invalid_source','pdf_render_limit','pdf_sandbox_required','pdf_render_failed','render_timeout','renderer_busy','pdf_renderer_unavailable'].includes(String(detail.reason))?{stage:detail.stage==='source_validation'?'source_validation':'pdf_render',reason:String(detail.reason)}:undefined;
          return {
            status: "failed",
            ...(diagnostic?{result:diagnostic}:{}),
            error: {
              code: "tool_error",
              message:
                e instanceof AppError
                  ? (e.userMessage ?? e.message)
                  : "文件创造暂不可用",
            },
          };
        }
      });
  }
}
/** Called in the existing Generation completion transaction; no synthetic user/assistant messages. */
export async function linkFinalArtifacts(db: DbClient, generation: string) {
  const rows = (
    await db.execute<{
      id: string;
    }>(
      sql`SELECT l.message_id id FROM generation_message_link l JOIN message m ON m.id=l.message_id WHERE l.generation_id=${generation} AND l.direction='output' AND m.role='assistant' AND m.status='complete' AND NOT m.hidden AND m.deleted_at IS NULL ORDER BY l.seq_in_generation DESC LIMIT 1`,
    )
  ).rows;
  const target = rows[0]?.id;
  if (!target) return;
  const assets = (
    await db.execute<{
      attachment_id: string;
    }>(
      sql`SELECT a.id attachment_id FROM generation_attachment_link l JOIN attachment_asset a ON a.id=l.attachment_id WHERE l.generation_id=${generation} AND l.direction='output' AND a.status='ready' AND a.metadata->>'artifact'='true' ORDER BY a.created_at,a.id`,
    )
  ).rows;
  let ordinal = Number(
    (
      await db.execute(
        sql`SELECT coalesce(max(ordinal),-1)+1 n FROM message_attachment WHERE message_id=${target}`,
      )
    ).rows[0]?.n ?? 0,
  );
  for (const a of assets)
    await db.execute(
      sql`INSERT INTO message_attachment(id,message_id,attachment_id,ordinal,role,created_at) VALUES(${ulid()},${target},${a.attachment_id},${ordinal++},'assistant',now()) ON CONFLICT DO NOTHING`,
    );
}
