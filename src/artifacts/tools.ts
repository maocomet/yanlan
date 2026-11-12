import { createHash } from "node:crypto";
import type { RuntimeToolDeclaration } from "../runtime/types.js";
export const ARTIFACT_NAMES = [
  "artifact_begin",
  "artifact_append",
  "artifact_finalize",
  "artifact_abort",
] as const;
const id = { type: "string", pattern: "^[0-9A-HJKMNP-TV-Z]{26}$" };
const declare = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): RuntimeToolDeclaration => ({
  name,
  description,
  parameters: {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  },
  read_only_hint: false,
});
export const ARTIFACT_TOOLS = [
  declare(
    "artifact_begin",
    "创建可下载文件：PDF 设计/讲义/报告/信件/小纸条、Markdown 笔记、TXT 文本。Create/design a PDF, Markdown (.md), TXT (.txt) file. PDF uses your own HTML/CSS/inline SVG design, never a fixed template. Begin, append chunks, then finalize; do not invent download links. Only ordinary user-participating chats are allowed.",
    {
      format: { type: "string", enum: ["pdf", "md", "txt"] },
      filename: {
        type: "string",
        minLength: 1,
        maxLength: 180,
        description:
          "Download filename, not a path. Match the format extension; at most 180 characters / 240 UTF-8 bytes.",
      },
      title: { type: "string", maxLength: 160 },
      page_size: { type: "string", enum: ["A4", "A5", "Letter"] },
    },
    ["format", "filename"],
  ),
  declare(
    "artifact_append",
    "续写文件正文或 PDF 排版源码，支持安全 HTML、CSS <style>/style 属性和内联 SVG。Append content to an existing file draft. Start sequence at 0 and increment by 1; identical sequence/content is idempotent. Maximum 8192 UTF-8 bytes per call, 512 KiB per file. PDF: printable HTML/CSS/inline SVG only; UTF-8 meta is allowed, Chinese Noto font supplied; no scripts, links, URLs, external resources or embedded data. Tool results never contain source text.",
    {
      draft_id: id,
      sequence: { type: "integer", minimum: 0, maximum: 255 },
      content: { type: "string", minLength: 1, maxLength: 8192 },
    },
    ["draft_id", "sequence", "content"],
  ),
  declare(
    "artifact_finalize",
    "完成并发送可下载文件到当前聊天。Finalize/publish the existing PDF/MD/TXT draft as a real attachment. Returns only file metadata; same draft returns the same file. PDF rendering may be unavailable; never claim success if this fails. User downloads through the chat file card.",
    { draft_id: id },
    ["draft_id"],
  ),
  declare(
    "artifact_abort",
    "放弃未完成文件草稿/取消制作。Abort an unfinished file draft. Previously published files are preserved.",
    { draft_id: id },
    ["draft_id"],
  ),
];
/** Redact source before persistence/SSE. Execution still receives original in-memory arguments. */
export function artifactAuditArguments(name: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const a = value as Record<string, unknown>;
  if (name === "toolbox_tool" && a.tool_id === "artifact_append")
    return {
      ...a,
      arguments: artifactAuditArguments("artifact_append", a.arguments),
    };
  if (name !== "artifact_append" || typeof a.content !== "string") return value;
  return {
    draft_id: a.draft_id,
    sequence: a.sequence,
    content_ref: {
      sha256: createHash("sha256").update(a.content).digest("hex"),
      size_bytes: Buffer.byteLength(a.content),
    },
  };
}
