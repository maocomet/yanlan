import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { makeReviewServer } from "./serve.mjs";
const server = makeReviewServer({ backendPort: 1 });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ headless: true });
const checked = [];
const check = (name, ok) => {
  assert.ok(ok, name);
  checked.push(name);
  console.log("PASS", name);
};
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch:true, isMobile:true });
  const touch=await page.context().newCDPSession(page);
  async function swipe(x1,y,x2) {
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:x1,y}]});
    for(let i=1;i<=12;i++) await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x1+(x2-x1)*i/12,y}]});
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const base = "http://127.0.0.1:" + server.address().port;
  await page.goto(base + "/review/", { waitUntil: "networkidle" });
  await page.locator("[data-demo=sea]").click();
  await page.locator(".relationship-stars:not([inert])").waitFor();
  check(
    "starts on AI scatter with twelve real mock records",
    (await page.locator(".relationship-stars:not([inert]) .relationship-person").count()) === 12 &&
      (await page.locator(".relationship-stars:not([inert])").getAttribute("data-owner")) ===
        "ASSISTANT",
  );
  check(
    "no labelled nodes, trees, edges or owner/list controls",
    (await page
      .locator(".relationship-stars:not([inert]) .relationship-person")
      .allTextContents()
      .then((x) => x.every((v) => v === ""))) &&
      (await page.locator(".ocean-nav,.ocean-graph line").count()) === 0,
  );
  const positions = await page
    .locator(".relationship-stars:not([inert]) .relationship-person")
    .evaluateAll((nodes) =>
      nodes.map((n) => {
        const b = n.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height };
      }),
    );
  check(
    "44px hit targets do not overlap",
    positions.every(
      (a, i) =>
        a.w >= 44 &&
        a.h >= 44 &&
        positions.every(
          (b, j) =>
            i === j || Math.abs(a.x - b.x) >= 44 || Math.abs(a.y - b.y) >= 44,
        ),
    ),
  );
  check('ocean uses the default paper background',await page.locator('.relationship-stars:not([inert])').evaluate(n=>getComputedStyle(n).backgroundImage)==='none');
  const viewport=page.locator('.ocean-carousel');const area=await viewport.boundingBox();
  await page.mouse.move(area.x+40,area.y+area.height*.6);await page.mouse.down();await page.mouse.move(area.x+40+area.width*.4,area.y+area.height*.6,{steps:12});
  check('halfway drag shows both complete moving star pages',await page.evaluate(()=>{const v=document.querySelector('.ocean-carousel').getBoundingClientRect(),a=document.querySelector('[data-owner=ASSISTANT]').getBoundingClientRect(),b=document.querySelector('[data-owner=USER]').getBoundingClientRect();return a.left>v.left&&b.right>v.left&&a.left<v.right;}));
  await page.screenshot({path:'/tmp/yanlan-ocean-half-swipe.png'});
  await page.mouse.up();await page.waitForTimeout(360);
  check('less than half returns to the current page',await page.locator('.relationship-stars:not([inert])').getAttribute('data-owner')==='ASSISTANT');
  await page.mouse.move(area.x+40,area.y+area.height*.6);await page.mouse.down();await page.mouse.move(area.x+40+area.width*.6,area.y+area.height*.6,{steps:16});await page.mouse.up();await page.waitForTimeout(360);
  check('more than half commits the next star page',await page.locator('.relationship-stars:not([inert])').getAttribute('data-owner')==='USER');
  await page.locator('.relationship-stars:not([inert])').focus();await page.keyboard.press('ArrowLeft');await page.waitForTimeout(360);
  await page.screenshot({ path: "/tmp/yanlan-paper-ocean-ai.png" });
  const star = page.locator(".relationship-stars:not([inert]) .relationship-person").first();
  await star.click();
  await page.locator(".memory-card--person").waitFor();
  check(
    "person name centered without close or tabs",
    (await page
      .locator(".memory-card--person [data-close],.person-tabs")
      .count()) === 0 &&
      (await page.locator(".memory-card--person h2").innerText()) ===
        "示例人物 1",
  );
  const view = page.locator("[data-person-view]");
  let personBox=await view.boundingBox();
  await swipe(personBox.x+35,personBox.y+45,personBox.x+145);
  check('real touch right swipe opens only the selected persons events',await page.locator('.ocean-event').count()===1 && (await view.innerText()).includes('一起交换书签'));
  personBox=await view.boundingBox();
  await swipe(personBox.x+145,personBox.y+30,personBox.x+35);
  check('real touch left swipe restores person profile',(await view.innerText()).includes('第一印象'));
  await view.focus();
  await page.keyboard.press("ArrowRight");
  check(
    "person card can reach events by equivalent keyboard swipe",
    (await page.locator(".ocean-event").count()) === 1,
  );
  await page.keyboard.press("ArrowLeft");
  check(
    "profile survives event navigation",
    (await view.innerText()).includes("第一印象"),
  );
  await page.locator(".memory-card-mask").click({ position: { x: 4, y: 4 } });
  check(
    "outside closes person card",
    (await page.locator(".memory-card-mask").count()) === 0,
  );
  const graph = page.locator(".relationship-stars:not([inert])");
  await graph.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(350);
  check(
    "right gesture switches to cat perspective",
    (await graph.getAttribute("data-owner")) === "USER" &&
      (await page.locator(".relationship-stars:not([inert]) .relationship-person").count()) === 8,
  );
  const color = await page
    .locator(".relationship-stars:not([inert]) .relationship-center")
    .evaluate((n) => getComputedStyle(n).fill);
  check("cat center is matcha", color === "rgb(167, 188, 153)");
  await page.screenshot({ path: "/tmp/yanlan-paper-ocean-cat.png" });
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator("[data-demo=stars]").click();
  await page.locator("[data-slot=AI_PROFILE]").click();
  await page.locator(".memory-text").waitFor();
  check(
    "fixed memory card shows only text without title/actions",
    (await page
      .locator(".memory-card--plain header,.memory-card-actions")
      .count()) === 0,
  );
  const card = page.locator(".memory-card--plain");
  const dimensions = await card.boundingBox();
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--chat-font", "38px"),
  );
  check(
    "memory text follows appearance while card size stays fixed",
    (await page
      .locator(".memory-text")
      .evaluate((n) => getComputedStyle(n).fontSize)) === "38px" &&
      Math.abs((await card.boundingBox()).height - dimensions.height) < 1,
  );
  await page.locator(".memory-text").dblclick();
  await page
    .locator(".anchor-editor textarea")
    .fill("完整拉动之后才保存的虚构文字。");
  check(
    "no ordinary save/append/menu button on fixed editor",
    (await page.locator(".anchor-editor button").count()) === 0,
  );
  let box = await page.locator(".star-save").boundingBox();
  await page.mouse.move(box.x + box.width - 1, box.y + 22);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 22, { steps: 8 });
  check(
    "partial gesture lights progress",
    (await page.locator(".save-star.lit").count()) >= 1,
  );
  await page.mouse.up();
  check(
    "partial drag never writes",
    (await page.evaluate(() => window.YanlanPaperMock.writes.length)) === 0,
  );
  box = await page.locator(".star-save").boundingBox();
  await page.mouse.move(box.x + box.width - 1, box.y + 22);
  await page.mouse.down();
  await page.mouse.move(box.x, box.y + 22, { steps: 16 });
  await page.mouse.up();
  await page.waitForFunction(() => window.YanlanPaperMock.writes.length === 1);
  check(
    "complete right-to-left drag saves once",
    (await page.locator(".memory-text").innerText()) ===
      "完整拉动之后才保存的虚构文字。",
  );
  await page.locator(".memory-card-mask").click({ position: { x: 4, y: 4 } });
  check(
    "outside closes fixed memory card",
    (await page.locator(".memory-card-mask").count()) === 0,
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  // Isolate renderer invariants without a model or fake typing timer.
  check(
    "incremental Markdown keeps old paragraph DOM and escapes HTML",
    await page.evaluate(() => {
      const el = document.querySelector(".message-text");
      const render = window.YanlanPaperStream.render;
      render(el, "第一段\n\n第二段", false);
      const old = el.firstElementChild;
      render(
        el,
        "第一段\n\n第二段继续 **加粗**\n\n<script>alert(1)</script>",
        true,
      );
      return (
        el.firstElementChild === old &&
        old.getAnimations().length === 0 &&
        !el.querySelector("script") &&
        el.textContent.includes("继续")
      );
    }),
  );
  check(
    "open and completed code fences remain readable",
    await page.evaluate(() => {
      const el = document.querySelector(".message-text"),
        render = window.YanlanPaperStream.render;
      render(el, "```js\nconst x=1;", true);
      const first = el.textContent.includes("const x=1;");
      render(el, "```js\nconst x=1;\n```\n\n结束", true);
      return (
        first &&
        el.querySelector("code")?.textContent.includes("const x=1;") &&
        el.textContent.includes("结束")
      );
    }),
  );
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator("[data-demo=sea]").click();
    check(
      "star scene fits " + width,
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
  await page.evaluate(()=>document.documentElement.style.setProperty('--chat-font','16px'));
  for(const slot of ['AI_PROFILE','USER_PROFILE','ANNIVERSARIES','INTIMACY_PROFILE']) {
    await page.locator('[data-demo=stars]').click();
    await page.locator(`[data-slot=${slot}]`).click();
    await page.locator('.memory-text').dblclick();
    const text='触摸保存验证 '+slot;
    await page.locator('.anchor-editor textarea').fill(text);
    await page.locator('.star-save').scrollIntoViewIfNeeded();
    const b=await page.locator('.star-save').boundingBox();
    const before=await page.evaluate(()=>window.YanlanPaperMock.writes.length);
    await swipe(b.x+b.width-9,b.y+22,b.x+12);
    await page.waitForFunction(n=>window.YanlanPaperMock.writes.length===n+1,before);
    check('touch saves and reloads '+slot,(await page.locator('.memory-text').innerText())===text);
    await page.keyboard.press('Escape');await page.keyboard.press('Escape');
  }
  await page.locator('[data-demo=stars]').click();
  await page.locator('.memory-scene > header [data-back]').click();
  check('memory back closes directly without river portal',await page.locator('.memory-scene,.memory-portal').count()===0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("[data-demo=sea]").click();
  check(
    "reduced motion stops star animation",
    (await page
      .locator(".relationship-stars:not([inert]) .relationship-center")
      .evaluate((n) => getComputedStyle(n).animationName)) === "none",
  );
  check("no browser errors", errors.length === 0);
  console.log(
    JSON.stringify(
      { passed: checked.length, checks: checked, errors },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
