import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { makeConnectedServer } from "../ui/diary/serve.mjs";

async function loadRichTextContext() {
  const ctx = {};
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.self = ctx;
  class MockElement {
    constructor() {
      this.innerHTML = "";
      this.textContent = "";
      this.classList = { remove() {}, add() {} };
    }
    querySelectorAll() {
      return [];
    }
  }
  ctx.Element = MockElement;
  ctx.DOMPurify = { sanitize: (html) => html };
  vm.runInNewContext(await readFile("ui/vendor/markdown-it/markdown-it.min.js", "utf8"), ctx);
  vm.runInNewContext(await readFile("ui/richtext.js", "utf8"), ctx);
  return { ctx, MockElement };
}

test("YanlanRichText records closed/unclosed html fences and preserves raw bytes", async () => {
  const { ctx, MockElement } = await loadRichTextContext();
  const el = new MockElement();
  const rawHtml = "<div>\n  <span>中文 &amp; <b>保留</b></span>\n</div>\n";
  const md = [
    "前文",
    "```html",
    rawHtml.trimEnd(),
    "```",
    "````markdown",
    "```html",
    "<p>nested</p>",
    "```",
    "````",
    "```python",
    "print(1)",
    "```",
    "```html",
    "<p>unclosed",
  ].join("\n");

  const res = ctx.YanlanRichText.renderInto(el, md, { skipMath: true });
  assert.equal(res.ok, true);
  const fences = ctx.YanlanRichText.getHtmlFences(el);
  assert.equal(fences.length, 2);
  assert.equal(fences[0].closed, true);
  assert.equal(fences[0].raw, rawHtml);
  assert.equal(fences[1].closed, false);
  assert.equal(fences[1].raw, "<p>unclosed");
  assert.match(el.innerHTML, /data-code-lang="html"/);
  assert.match(el.innerHTML, /data-code-lang="python"/);
});

test("YanlanHtmlArtifact helpers extract safe titles, filenames, and qualification", async () => {
  const ctx = {};
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.document = { getElementById: () => null };
  vm.runInNewContext(await readFile("ui/diary/html-artifact.js", "utf8"), ctx);
  const api = ctx.YanlanHtmlArtifact;

  assert.equal(api.extractTitle("<title>  春日 笔记 &amp; 卡片 </title><p>hi</p>"), "春日 笔记 & 卡片");
  assert.equal(api.extractTitle("<div>no title</div>"), "HTML 作品");
  assert.equal(api.extractTitle("<p>hi</p>", 'html title="自定义作品"'), "自定义作品");

  assert.equal(api.buildSafeFilename("春日小卡片", 0), "春日小卡片.html");
  assert.equal(api.buildSafeFilename("../../etc/passwd:bad*name?", 0), "etc-passwd-bad-name.html");
  assert.equal(api.buildSafeFilename("HTML 作品", 0), "html-artifact.html");
  assert.equal(api.buildSafeFilename("HTML 作品", 2), "html-artifact-3.html");

  assert.equal(api.isQualifiedHtml("<p>hello</p>"), true);
  assert.equal(api.isQualifiedHtml("<!doctype html><html></html>"), true);
  assert.equal(api.isQualifiedHtml("纯文本说明，不含标签"), false);
  assert.equal(api.isQualifiedHtml("   \n  "), false);
  assert.match(api.PREVIEW_CSP, /script-src 'unsafe-inline'/);
  assert.match(api.PREVIEW_CSP, /connect-src 'none'/);
  assert.match(api.PREVIEW_CSP, /default-src 'none'/);
});

test("serve.mjs serves html-artifact & sticker assets with strict unchanged parent CSP and isolated sandbox CSP", async () => {
  const server = makeConnectedServer({ backendPort: 4503 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const index = await fetch(base + "/");
    assert.equal(index.status, 200);
    assert.equal(
      index.headers.get("content-security-policy"),
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    const html = await index.text();
    assert.match(html, /\/html-artifact\.css\?rev=/);
    assert.match(html, /\/html-artifact\.js\?rev=/);
    assert.match(html, /\/stickers\.css\?rev=/);
    assert.match(html, /\/stickers\.js\?rev=/);

    const sandboxRes = await fetch(base + "/html-artifact-sandbox");
    assert.equal(sandboxRes.status, 200);
    const sandboxCsp = sandboxRes.headers.get("content-security-policy") || "";
    assert.match(sandboxCsp, /sandbox allow-scripts/);
    assert.match(sandboxCsp, /default-src 'none'/);
    assert.match(sandboxCsp, /script-src 'unsafe-inline'/);
    assert.match(sandboxCsp, /connect-src 'none'/);
    assert.match(sandboxCsp, /frame-ancestors 'self'/);

    const jsRes = await fetch(base + "/html-artifact.js");
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") || "", /text\/javascript/);

    const cssRes = await fetch(base + "/html-artifact.css");
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") || "", /text\/css/);

    const stickerJsRes = await fetch(base + "/stickers.js");
    assert.equal(stickerJsRes.status, 200);
    assert.match(stickerJsRes.headers.get("content-type") || "", /text\/javascript/);

    const stickerCssRes = await fetch(base + "/stickers.css");
    assert.equal(stickerCssRes.status, 200);
    assert.match(stickerCssRes.headers.get("content-type") || "", /text\/css/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
