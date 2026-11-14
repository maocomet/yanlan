import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { makeServer } from "./serve.mjs";

const demoDir = path.dirname(fileURLToPath(import.meta.url));
const reportDir = path.resolve(demoDir, "..");
const shotDir = path.join(reportDir, "screenshots");
await mkdir(shotDir, { recursive: true });

const server = makeServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const browserCandidates = [
  process.env.YANLAN_TEST_BROWSER,
  "/home/codexdev/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
  "/tmp/yanlan-v03-browsers/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
].filter(Boolean);

let browser = null;
for (const exe of browserCandidates) {
  try {
    browser = await chromium.launch({ headless: true, executablePath: exe });
    break;
  } catch {
    /* try next */
  }
}
if (!browser) browser = await chromium.launch({ headless: true });

const checks = [];
const perfMetrics = {};
const check = (name, ok, detail = "") => {
  assert.ok(ok, detail ? `${name}: ${detail}` : name);
  checks.push({ name, detail });
  console.log("PASS", name, detail ? `(${detail})` : "");
};

async function waitForSettled(page) {
  await page.waitForFunction(
    () => document.body.dataset.settled === "true",
    null,
    { timeout: 5000 },
  );
  await page.evaluate(async () => {
    const titles = window.SkyDemoFixtures.get(25).memories.map((m) => m.title);
    for (const t of titles) {
      await document.fonts?.load?.(`12px "LXGW WenKai"`, t);
    }
    await document.fonts?.ready;
    // Force a clean canvas re-render after all subset glyphs are loaded
    window.__skyDemo.graph();
    window.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(80);
}

try {
  // 1. Server isolation & security checks
  const health = await (await fetch(`${base}/healthz`)).json();
  check(
    "server healthz reports standalone fictional prototype",
    health.backend_connected === false && health.data === "fictional",
  );
  const deniedPkg = await fetch(`${base}/../../../package.json`);
  check("server blocks path traversal outside prototype", deniedPkg.status === 404);
  const deniedPost = await fetch(`${base}/app.js`, { method: "POST", body: "x" });
  check("server rejects non-GET/HEAD requests", deniedPost.status === 405);

  // 2. Multi-viewport screenshots & layout checks (360 / 390 / 430 / 1024)
  for (const [w, h] of [
    [360, 780],
    [390, 844],
    [430, 932],
    [1024, 768],
  ]) {
    const context = await browser.newContext({
      viewport: { width: w, height: h },
      deviceScaleFactor: 2,
      hasTouch: w < 720,
      isMobile: w < 720,
    });
    const page = await context.newPage();
    const externalRequests = [];
    const pageErrors = [];
    page.on("request", (req) => {
      if (!req.url().startsWith(base) && !req.url().startsWith("data:"))
        externalRequests.push(req.url());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${base}/?n=25`);
    await waitForSettled(page);

    const overflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      scrollH: document.documentElement.scrollHeight,
      clientH: document.documentElement.clientHeight,
      nodes: window.__skyDemo.graph().nodes,
      links: window.__skyDemo.graph().links,
      drawnEdges: window.__skyDemo.graph().drawnEdges,
      hasLegacyPager: !!document.querySelector(".memory-star-navigation"),
    }));
    check(
      `viewport ${w}x${h} has no horizontal or vertical overflow`,
      overflow.scrollW <= overflow.clientW && overflow.scrollH <= overflow.clientH,
      `${overflow.scrollW}x${overflow.scrollH}`,
    );
    check(
      `viewport ${w}x${h} renders all 25 nodes on one continuous canvas without pagination`,
      overflow.nodes === 25 &&
        overflow.drawnEdges === overflow.links &&
        !overflow.hasLegacyPager,
      `nodes=${overflow.nodes}, edges=${overflow.drawnEdges}`,
    );
    check(
      `viewport ${w}x${h} makes zero external requests and zero page errors`,
      externalRequests.length === 0 && pageErrors.length === 0,
    );

    await page.screenshot({ path: path.join(shotDir, `sky-${w}.png`) });
    await context.close();
  }

  // 3. Detailed 390px interactions: highlight, card, drag vs tap, pinch zoom, wheel, keyboard, reduced-motion
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto(`${base}/?n=25`);
    await waitForSettled(page);

    // 3a. Deterministic reopen check
    const pos1 = await page.evaluate(() => window.__skyDemo.graph().positions());
    await page.reload();
    await waitForSettled(page);
    const pos2 = await page.evaluate(() => ({
      pos: window.__skyDemo.graph().positions(),
      source: window.__skyDemo.layoutSource(),
    }));
    check(
      "reopening same dataset keeps deterministic identical coordinates (cache + seed)",
      JSON.stringify(pos1) === JSON.stringify(pos2.pos) && pos2.source === "cache",
    );

    // 3b. Verify only real fixture links are drawn
    const edgeCheck = await page.evaluate(() => {
      const g = window.__skyDemo.graph();
      const rels = window.__skyDemo.relations();
      return { drawn: g.drawnEdges, relCount: rels.length };
    });
    check(
      "only explicit fixture relations are drawn (no proximity-inferred edges)",
      edgeCheck.drawn === edgeCheck.relCount && edgeCheck.drawn === 20,
      `drawn=${edgeCheck.drawn}, fixtureRelations=${edgeCheck.relCount}`,
    );

    // 3c. Highlight screenshot on 390px (hover / active node highlights neighbours & edges)
    const p4 = await page.evaluate(() => {
      window.__skyDemo.graph();
      return window.__skyDemo.graph().screenOf("sky-004");
    });
    await page.evaluate((pt) => {
      const c = document.querySelector(".sky-graph-canvas");
      c.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 99,
          pointerType: "mouse",
          clientX: pt.x,
          clientY: pt.y,
        }),
      );
    }, p4);
    await page.waitForTimeout(80);
    await page.screenshot({ path: path.join(shotDir, "sky-390-highlight.png") });

    // 3d. Drag gesture must pan and NOT open memory card even when starting on a node
    const camBeforeDrag = await page.evaluate(() => window.__skyDemo.graph().camera);
    await page.evaluate((pt) => {
      const c = document.querySelector(".sky-graph-canvas");
      const fire = (type, x, y) =>
        c.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 1,
            pointerType: "touch",
            isPrimary: true,
            clientX: x,
            clientY: y,
            button: 0,
          }),
        );
      fire("pointerdown", pt.x, pt.y);
      fire("pointermove", pt.x + 16, pt.y + 10);
      fire("pointermove", pt.x + 48, pt.y + 32);
      fire("pointerup", pt.x + 48, pt.y + 32);
    }, p4);
    const afterDrag = await page.evaluate(() => ({
      cam: window.__skyDemo.graph().camera,
      cardOpen: !!document.querySelector(".sky-sheet"),
    }));
    const dragDist = Math.hypot(
      afterDrag.cam.tx - camBeforeDrag.tx,
      afterDrag.cam.ty - camBeforeDrag.ty,
    );
    check(
      "single-finger drag pans canvas and does not accidentally open memory card",
      !afterDrag.cardOpen && dragDist > 20,
      `cardOpen=${afterDrag.cardOpen}, dragDist=${dragDist.toFixed(1)}, p4=${JSON.stringify(p4)}`,
    );

    // 3e. Reset / fit-to-view button restores full-graph framing
    await page.click("[data-fit]");
    await page.waitForTimeout(260);
    const afterFit = await page.evaluate(() => window.__skyDemo.graph().camera);
    check(
      "fit-to-view button restores initial camera framing",
      Math.abs(afterFit.tx - camBeforeDrag.tx) < 1 &&
        Math.abs(afterFit.ty - camBeforeDrag.ty) < 1,
    );

    // 3f. Two-finger pinch zoom via synthetic PointerEvents
    const beforePinchK = afterFit.k;
    await page.evaluate(() => {
      const c = document.querySelector(".sky-graph-canvas");
      const r = c.getBoundingClientRect();
      const cx = r.left + r.width / 2,
        cy = r.top + r.height / 2;
      const ev = (type, id, x, y) =>
        c.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: id,
            pointerType: "touch",
            isPrimary: id === 1,
            clientX: x,
            clientY: y,
             button: 0,
          }),
        );
      ev("pointerdown", 1, cx - 30, cy);
      ev("pointerdown", 2, cx + 30, cy);
      ev("pointermove", 1, cx - 75, cy);
      ev("pointermove", 2, cx + 75, cy);
      ev("pointerup", 2, cx + 75, cy);
      ev("pointerup", 1, cx - 75, cy);
    });
    const afterPinch = await page.evaluate(() => ({
      k: window.__skyDemo.graph().camera.k,
      cardOpen: !!document.querySelector(".sky-sheet"),
    }));
    check(
      "two-finger pinch zooms canvas smoothly and lifting fingers never triggers a tap",
      afterPinch.k > beforePinchK * 1.4 && !afterPinch.cardOpen,
      `k: ${beforePinchK.toFixed(2)} -> ${afterPinch.k.toFixed(2)}`,
    );

    // Reset view before tapping node to open card
    await page.click("[data-fit]");
    await page.waitForTimeout(260);

    // 3g. Single tap on node immediately opens paper memory card (Option A)
    const targetPt = await page.evaluate(() => window.__skyDemo.graph().screenOf("sky-006"));
    const camBeforeOpen = await page.evaluate(() => window.__skyDemo.graph().camera);
    await page.touchscreen.tap(targetPt.x, targetPt.y);
    await page.waitForSelector(".sky-sheet.is-on");
    await page.waitForTimeout(260);

    const cardState = await page.evaluate(() => {
      const sheet = document.querySelector(".sky-sheet");
      const title = sheet?.querySelector("[data-card-title]")?.textContent;
      const g = window.__skyDemo.graph();
      const scroll = sheet?.querySelector("[data-sheet-scroll]");
      return {
        title,
        selected: g.selected,
        k: g.camera.k,
        hasEdit: !!sheet?.querySelector("[data-edit]"),
        hasAppend: !!sheet?.querySelector("[data-append]"),
        hasPolicy: sheet?.querySelectorAll('input[name="policy"]').length === 3,
        hasRelations: !!sheet?.querySelector('[data-fold="relations"]'),
        hasHistory: !!sheet?.querySelector('[data-fold="history"]'),
        hasOrganize: !!sheet?.querySelector('[data-fold="organize"]'),
        hasDelete: !!sheet?.querySelector("[data-delete]"),
        scrollOverflow: scroll ? scroll.scrollHeight >= scroll.clientHeight : false,
      };
    });
    check(
      "tapping a dot immediately opens the memory card with all required sections and preserves zoom",
      cardState.title === "植物照顾宜少量多次" &&
        cardState.selected === "sky-006" &&
        Math.abs(cardState.k - camBeforeOpen.k) < 0.001 &&
        cardState.hasEdit &&
        cardState.hasAppend &&
        cardState.hasPolicy &&
        cardState.hasRelations &&
        cardState.hasHistory &&
        cardState.hasOrganize &&
        cardState.hasDelete,
    );

    await page.screenshot({ path: path.join(shotDir, "sky-390-card.png") });

    // Also capture a screenshot with legacy entry mapping badges enabled for review
    await page.evaluate(() => (document.body.dataset.legacy = "on"));
    await page.screenshot({ path: path.join(shotDir, "sky-390-card-legacy-map.png") });
    await page.evaluate(() => (document.body.dataset.legacy = "off"));

    // 3h. Verify demo mode feedback (no fake save) and Escape key close + camera/focus restore
    await page.click('label:has(input[name="policy"][value="ALWAYS"])');
    const statusText = await page.textContent("[data-status]");
    check(
      "card controls clearly report demo mode without faking persistence",
      statusText.includes("演示模式：没有保存"),
    );

    await page.keyboard.press("Escape");
    await page.waitForTimeout(240);
    const afterClose = await page.evaluate(() => ({
      sheet: !!document.querySelector(".sky-sheet"),
      selected: window.__skyDemo.graph().selected,
      cam: window.__skyDemo.graph().camera,
      activeTag: document.activeElement?.className,
    }));
    check(
      "closing card with Escape restores previous camera position and returns focus to canvas",
      !afterClose.sheet &&
        afterClose.selected === null &&
        Math.abs(afterClose.cam.tx - camBeforeOpen.tx) < 1 &&
        Math.abs(afterClose.cam.ty - camBeforeOpen.ty) < 1 &&
        afterClose.activeTag.includes("sky-graph-canvas"),
    );

    // 3i. Keyboard navigation on canvas (Arrow keys + Enter)
    await page.keyboard.press("ArrowRight");
    const focusedAfterArrow = await page.evaluate(() => window.__skyDemo.graph().focused);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".sky-sheet.is-on");
    const openedByEnter = await page.evaluate(() => window.__skyDemo.graph().selected);
    check(
      "keyboard Arrow + Enter focuses a star dot and opens its memory card",
      !!focusedAfterArrow && openedByEnter === focusedAfterArrow,
    );
    await page.keyboard.press("Escape");
    await page.waitForTimeout(220);

    // 3j. Incremental layout when adding 1 node keeps existing nodes fixed
    const beforeAddPos = await page.evaluate(() => window.__skyDemo.graph().positions());
    await page.click("[data-demo] summary");
    await page.click("[data-add-node]");
    const afterAddPos = await page.evaluate(() => window.__skyDemo.graph().positions());
    const unchangedCount = Object.keys(beforeAddPos).filter(
      (id) =>
        beforeAddPos[id][0] === afterAddPos[id][0] &&
        beforeAddPos[id][1] === afterAddPos[id][1],
    ).length;
    check(
      "adding a node only relaxes locally and keeps all 25 existing nodes at identical coordinates",
      unchangedCount === 25 && Object.keys(afterAddPos).length === 26,
    );

    await context.close();
  }

  // 4. Reduced motion verification
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await page.goto(`${base}/?n=25`);
    const immediate = await page.evaluate(() => ({
      animating: window.__skyDemo.graph().animating,
      reducedAttr: document.body.dataset.reduced,
    }));
    check(
      "prefers-reduced-motion skips entry spread animation immediately",
      immediate.animating === false && immediate.reducedAttr === "true",
    );
    await context.close();
  }

  // 5. Dense graph stress tests & screenshots (100 and 300 nodes)
  for (const n of [100, 300]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await page.goto(`${base}/?n=${n}`);
    await waitForSettled(page);

    const metrics = await page.evaluate(async () => {
      const layoutMs = window.__skyDemo.layoutMs();
      const g = window.__skyDemo.graph();
      g.resetStats();
      const c = document.querySelector(".sky-graph-canvas");
      const r = c.getBoundingClientRect();
      // Perform 15 pan/zoom steps to measure frame render cost
      for (let i = 0; i < 15; i++) {
        c.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
            deltaY: i % 2 === 0 ? -40 : 35,
          }),
        );
        await new Promise((res) => requestAnimationFrame(res));
      }
      const after = window.__skyDemo.graph();
      const samples = after.stats.samples;
      const avgMs =
        samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length);
      return {
        nodes: after.nodes,
        links: after.links,
        drawnEdges: after.drawnEdges,
        layoutMs: Math.round(layoutMs * 100) / 100,
        avgRenderMs: Math.round(avgMs * 100) / 100,
        maxRenderMs: Math.round(after.stats.maxMs * 100) / 100,
      };
    });
    perfMetrics[n] = metrics;
    check(
      `stress test n=${n} renders all nodes & edges without dropping or paging`,
      metrics.nodes === n && metrics.drawnEdges === metrics.links,
      `layout=${metrics.layoutMs}ms, avgFrame=${metrics.avgRenderMs}ms, maxFrame=${metrics.maxRenderMs}ms`,
    );

    // Reset to fit view and take screenshot
    await page.click("[data-fit]");
    await page.waitForTimeout(260);
    await page.screenshot({ path: path.join(shotDir, `sky-${n}-nodes-390.png`) });
    await context.close();
  }

  await writeFile(
    path.join(reportDir, "verification-metrics.json"),
    JSON.stringify({ timestamp: new Date().toISOString(), checks, perfMetrics }, null, 2),
  );
  console.log("ALL CHECKS PASSED:", checks.length);
} finally {
  await browser.close();
  server.close();
}
