import { PassThrough } from "node:stream";
import { mkdtemp, stat, rm } from "node:fs/promises";
import { AttachmentStorage } from "../src/attachment/storage.js";
import { describe, it, expect } from "vitest";
import { validatePdfSource, UnixPdfRenderer } from "../src/artifacts/pdf.js";
import {
  ARTIFACT_TOOLS,
  artifactAuditArguments,
} from "../src/artifacts/tools.js";
import { computeConflictedToolNames } from "../src/tools/tool-set.js";
import { ArtifactService } from "../src/artifacts/service.js";
import { toolboxPlan } from "../src/toolbox/core.js";
describe("artifact source is data, never an executable or external resource", () => {
  it("rejects path/header/bidi tricks, overlong UTF-8 names and format spoofing before any filesystem or database access", async () => {
    const service = new ArtifactService(
      null as never,
      null as never,
      { available: async () => false, render: async () => Buffer.alloc(0) },
      1,
    );
    for (const filename of [
      "../secret.txt",
      "/root/test.txt",
      "a\\b.txt",
      "x\r\n.txt",
      "x\u202e.txt",
      " .txt",
      "cat.pdf",
      "x".repeat(180) + ".txt",
      "猫".repeat(80) + ".txt",
    ])
      await expect(
        service.begin({ toolCallId: "fictional" }, { format: "txt", filename }),
      ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      service.begin(
        { toolCallId: "fictional" },
        { format: "html", filename: "cat.html" },
      ),
    ).rejects.toMatchObject({ code: "validation_error" });
  });
  it.each([
    "<script>alert(1)</script>",
    '<meta http-equiv="refresh" content="0;url=https://example.com">',
    '<p onclick="alert(1)">x</p>',
    '<img src="https://example.com/a">',
    '<iframe src="file:///etc/passwd"></iframe>',
    '<a href="https://example.com">link</a>',
    '<style>@import "https://example.com/a";</style>',
    "<style>p{background:url(file:///etc/passwd)}</style>",
    "<style>p{background:u/**/rl(https://example.com)}</style>",
    "<style>p{background: url(&#x68;ttps://example.com)}</style>",
    '<svg><use href="file:///root/secrets"/></svg>',
    "<style>@font-face{src:url(data:font/ttf;base64,abc)}</style>",
    '<!DOCTYPE html PUBLIC "file:///etc/passwd"><p>x</p>',
    "<div>".repeat(42) + "text" + "</div>".repeat(42),
    "<svg>" + '<circle r="1"/>'.repeat(4001) + "</svg>",
  ])(
    "rejects malicious source without echoing private content (%#)",
    (source) => {
      expect(() => validatePdfSource(source)).toThrow();
      try {
        validatePdfSource(source);
      } catch (e) {
        expect(String(e)).not.toContain(source);
      }
    },
  );
  it("permits custom style, page layout and primitive inline SVG, without a fixed template", () => {
    expect(() =>
      validatePdfSource(
        '<!doctype html><html><head><meta charset="UTF-8"><style>@page{size:A4;margin:20mm}body{background:#faf5e8}.page{break-before:page}</style></head><body><h1>中文</h1><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><path d="M0 0L10 10" stroke="#abc"/></svg></body></html>',
      ),
    ).not.toThrow();
  });
  it("no unsafe renderer fallback, JSON schemas expose only supported params and toolbox preserves private grant version", async () => {
    expect(await new UnixPdfRenderer().available()).toBe(false);
    await expect(
      new UnixPdfRenderer().render("<p>x</p>", "A4"),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(
      computeConflictedToolNames([
        {
          cachedTools: [
            { name: "artifact_begin", inputSchema: { type: "object" } },
          ],
        },
      ]).has("artifact_begin"),
    ).toBe(true);
    for (const t of ARTIFACT_TOOLS)
      expect(t.parameters).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
    const tools = ARTIFACT_TOOLS.map((x) => ({
      ...x,
      artifact_grant_version: 17,
    }));
    const plan = toolboxPlan(
      tools,
      Object.fromEntries(tools.map((x) => [x.name, true])),
    );
    expect(
      plan
        .flatMap((t) => t.toolbox_catalog ?? [t])
        .filter((t) => t.name.startsWith("artifact_"))
        .every((t) => t.artifact_grant_version === 17),
    ).toBe(true);
  });
  it("redacts UTF-8 source including nested toolbox arguments, retains hash and byte count", () => {
    const content = "NOT_FOR_LOGS 私人源文";
    const redacted = artifactAuditArguments("toolbox_tool", {
      action: "execute",
      tool_id: "artifact_append",
      arguments: { draft_id: "fixture", sequence: 1, content },
    });
    expect(JSON.stringify(redacted)).not.toContain(content);
    expect(redacted).toMatchObject({
      arguments: { content_ref: { size_bytes: Buffer.byteLength(content) } },
    });
  });
});

it("private artifact staging is mode 0600 while the write is still in progress", async () => {
  const directory = await mkdtemp("/tmp/yanlan-artifact-mode-"),
    storage = new AttachmentStorage(directory),
    key = AttachmentStorage.generateStorageKey(),
    input = new PassThrough();
  const writing = storage.writeTempFromStream(key, input, 1024, true);
  try {
    input.write("fictional");
    await expect
      .poll(async () => (await stat(storage.tempPathFor(key))).mode & 0o777)
      .toBe(0o600);
    input.end(" file");
    expect((await writing).bytes).toBe(14);
  } finally {
    input.destroy();
    await writing.catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});
