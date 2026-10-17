import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { makeServer } from "./serve.mjs";
import { mkdir } from "node:fs/promises";
const server = makeServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.YANLAN_TEST_BROWSER ||
    "/tmp/yanlan-v03-browsers/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell",
});
const errors = [],
  checks = [];
const check = (name, ok) => {
  assert.ok(ok, name);
  checks.push(name);
  console.log("PASS", name);
};
await mkdir(new URL("./screenshots/", import.meta.url), { recursive: true });
try {
  const health = await fetch(base + "/healthz");
  check(
    "standalone health and no backend",
    (await health.json()).backend_connected === false,
  );
  const denied = await fetch(base + "/../../package.json");
  check("server refuses non-prototype files", denied.status === 404);
  const sharedDenied = await fetch(base + "/shared/config/load.js");
  check(
    "shared assets remain explicitly restricted",
    sharedDenied.status === 404,
  );
  const write = await fetch(base + "/app.js", {
    method: "POST",
    body: "fixture",
  });
  check("server refuses write requests", write.status === 405);
  const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    }),
    page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (r.url().includes("/api/") || !r.url().startsWith(base))
      errors.push("Unexpected outbound: " + r.url());
  });
  page.on("dialog", (d) => d.accept());
  const click = async (action) =>
    page.locator(`#app [data-action="${action}"]`).first().click();
  const nav = async (destination) => {
    if (!(await page.locator(".home-carousel").count())) await click("home");
    if (destination === "home") return;
    const id = destination === "sessions" ? "chat" : destination;
    const shortcut = page.locator(`[data-shortcut="${id}"]:not([data-clone])`);
    await page.locator(".home-carousel").evaluate((el, id) => {
      const b = el.querySelector(`[data-shortcut="${id}"]:not([data-clone])`);
      el.scrollTo({
        left:
          ([...el.querySelectorAll("button")].indexOf(b) * el.clientWidth) / 3,
        behavior: "instant",
      });
    }, id);
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-shortcut="${id}"]:not([data-clone])`)
          ?.getAttribute("aria-current") === "true",
      id,
    );
    await page.waitForTimeout(270);
    await shortcut.click();
    await page.waitForURL(`**/#${destination}`);
  };
  await page.goto(base);
  await page.evaluate(() => document.fonts.ready);
  check(
    "opens directly in last chat",
    await page.locator(".conversation").isVisible(),
  );
  check(
    "chat header is 50px",
    Math.abs((await page.locator(".chat-header").boundingBox()).height - 50) <
      1,
  );
  check(
    "header has no avatar or subtitle",
    (await page.locator(".chat-header .avatar,.chat-header small").count()) ===
      0,
  );
  check(
    "assistant names are not repeated beside avatars",
    (await page.locator(".message-head small").count()) === 0,
  );
  check(
    "header name is physically centered",
    await page.locator(".chat-header h1").evaluate((el) => {
      const a = el.getBoundingClientRect(),
        b = el.closest("header").getBoundingClientRect();
      return Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2) < 1;
    }),
  );
  check(
    "AI body is 16px with compact paragraphs",
    await page
      .locator(".message.assistant .message-text")
      .first()
      .evaluate((el) => {
        const css = getComputedStyle(el),
          p = el.querySelector("p");
        return (
          css.fontSize === "16px" &&
          Number.parseFloat(css.lineHeight) <= 28.8 &&
          Number.parseFloat(getComputedStyle(p).marginBottom) <= 2
        );
      }),
  );
  check(
    "composer has no top divider or rectangle",
    await page.locator(".composer").evaluate((el) => {
      const css = getComputedStyle(el),
        input = getComputedStyle(el.querySelector("textarea"));
      return (
        css.borderTopWidth === "0px" &&
        input.borderTopWidth === "0px" &&
        input.borderLeftWidth === "0px" &&
        input.borderRightWidth === "0px"
      );
    }),
  );
  check(
    "only composer bottom stroke is present",
    await page
      .locator(".composer form")
      .evaluate((el) =>
        getComputedStyle(el, "::after").backgroundImage.includes("svg"),
      ),
  );
  check(
    "user bubble corners are soft",
    await page
      .locator(".message.user .message-text")
      .first()
      .evaluate((el) => {
        const c = getComputedStyle(el);
        return (
          Number.parseFloat(c.borderTopLeftRadius) >= 18 &&
          Number.parseFloat(c.borderTopRightRadius) >= 18 &&
          Number.parseFloat(c.borderBottomRightRadius) >= 18 &&
          c.borderTopWidth === "0px"
        );
      }),
  );
  const field = page.getByLabel("消息", { exact: true });
  const oneLine = (await field.boundingBox()).height;
  await field.fill("第一行\n第二行\n第三行\n第四行");
  check(
    "composer grows with multiline input",
    (await field.boundingBox()).height > oneLine + 40,
  );
  await field.fill("");
  check(
    "same existing safe Markdown renderer is used",
    await page.evaluate(() => YanlanRichText.versions.markdownIt === "14.1.0"),
  );
  const markdownChecks = await page.evaluate(() => {
    const fixture = document.createElement("div");
    fixture.className = "message-text";
    document.querySelector(".messages").append(fixture);
    YanlanRichText.renderInto(
      fixture,
      "第一段\n普通换行\n\n**第二段**\n\n```js\nconst sky = 1;\n```\n\n$E=mc^2$\n\n<script>window.__unsafe=true</script>",
    );
    const result = {
      paragraphs: fixture.querySelectorAll("p").length,
      bold: !!fixture.querySelector("strong"),
      code: !!fixture.querySelector("pre code"),
      math: !!fixture.querySelector(".katex"),
      safe: !fixture.querySelector("script") && !window.__unsafe,
      gap: Number.parseFloat(
        getComputedStyle(fixture.querySelector("p")).marginBottom,
      ),
    };
    fixture.remove();
    return result;
  });
  check(
    "Markdown, code, math and safe fallback work",
    markdownChecks.paragraphs >= 2 &&
      markdownChecks.bold &&
      markdownChecks.code &&
      markdownChecks.math &&
      markdownChecks.safe &&
      markdownChecks.gap <= 2,
  );
  check(
    "no permanent bottom tabs",
    (await page.locator(".tab-bar").count()) === 0,
  );
  check(
    "thought entry is at reply top right",
    await page
      .locator(".thought-trigger")
      .first()
      .evaluate((el) => {
        const a = el.getBoundingClientRect(),
          r = el.closest("article").getBoundingClientRect();
        return Math.abs(a.right - r.right) < 2;
      }),
  );
  await page.locator("[data-action=thought]").first().click();
  check(
    "thought uses 300ms accordion animation",
    await page
      .locator(".thought-shell")
      .first()
      .evaluate((el) =>
        el.getAnimations().some((a) => a.effect.getTiming().duration === 300),
      ),
  );
  await page.waitForTimeout(330);
  check(
    "thought has no colored border",
    await page
      .locator(".thought")
      .first()
      .evaluate((el) => {
        const s = getComputedStyle(el);
        return s.borderLeftWidth === "0px" && s.borderTopWidth === "0px";
      }),
  );
  const thoughtBefore = (
    await page.locator(".thought-shell").first().boundingBox()
  ).height;
  await page
    .locator(".thought")
    .first()
    .evaluate((el) =>
      el.append(
        document.createTextNode("\n" + "公开摘要流式更新测试。".repeat(12)),
      ),
    );
  check(
    "expanded thought accommodates new content",
    (await page.locator(".thought-shell").first().boundingBox()).height >
      thoughtBefore,
  );
  check(
    "public summary expands",
    await page.locator(".thought").first().isVisible(),
  );
  await page.locator("[data-action=thought]").first().click();
  await page.locator(".thought").first().waitFor({ state: "hidden" });
  check(
    "public summary collapses",
    !(await page.locator(".thought").first().isVisible()),
  );
  const trigger = page.locator("[data-action=thought]").first();
  await trigger.click();
  await trigger.click();
  await trigger.click();
  await page.waitForTimeout(350);
  check(
    "rapid thought toggles end in matching state",
    (await page.locator(".thought-shell").first().isVisible()) &&
      (await trigger.getAttribute("aria-expanded")) === "true",
  );
  await trigger.click();
  await page.locator(".thought-shell").first().waitFor({ state: "hidden" });
  const spark = page.locator("#floatingSpark");
  const initialSpark = await spark.boundingBox();
  await page.evaluate(
    () => (document.getElementById("notice").textContent = ""),
  );
  await page.mouse.move(initialSpark.x + 24, initialSpark.y + 24);
  await page.mouse.down();
  await page.mouse.move(80, 170, { steps: 8 });
  await page.mouse.up();
  const movedSpark = await spark.boundingBox();
  check("Spark drags on chat", Math.abs(initialSpark.x - movedSpark.x) > 50);
  check(
    "drag does not trigger interaction",
    (await page.locator("#notice").innerText()) === "",
  );
  await click("sessions");
  check(
    "sessions has no duplicate intro",
    (await page.locator(".page-intro").count()) === 0,
  );
  await click("archived");
  check(
    "underline follows archived tab",
    (await page.locator("[data-annotate]").innerText()) === "已归档",
  );
  await click("recent");
  check(
    "underline follows recent tab",
    (await page.locator("[data-annotate]").innerText()) === "最近",
  );
  await page.locator("[data-action=conversation-actions][data-id=c1]").click();
  check(
    "conversation management is retained",
    (await page.locator("dialog [data-action=rename]").isVisible()) &&
      (await page.locator("dialog [data-action=archive]").isVisible()),
  );
  await page.locator("[data-close]").click();
  await page.locator("dialog").waitFor({ state: "hidden" });

  check(
    "same Spark position across pages",
    Math.abs((await spark.boundingBox()).x - movedSpark.x) < 1,
  );
  await page.locator("[data-action=open-chat][data-id=c1]").click();
  await page.reload();
  check(
    "Spark position survives reload",
    Math.abs((await spark.boundingBox()).x - movedSpark.x) < 1,
  );
  await spark.focus();
  await page.keyboard.press("ArrowRight");
  check(
    "keyboard moves Spark",
    Math.abs((await spark.boundingBox()).x - movedSpark.x - 8) < 1,
  );
  await page.getByLabel("与 Spark 互动").click();
  check(
    "Spark click has no toast",
    (await page.locator("#notice").innerText()) === "",
  );
  check(
    "Spark uses Claude orange",
    await spark.evaluate(
      (el) => getComputedStyle(el).color === "rgb(217, 119, 87)",
    ),
  );

  check(
    "reuses existing Spark pet",
    (await page.locator(".spark svg").count()) > 0,
  );
  await page.getByLabel("消息", { exact: true }).fill("这是虚构的原型测试");
  await click("send");
  await page.getByLabel("停止生成", { exact: true }).waitFor();
  await page
    .locator(".message.assistant")
    .last()
    .locator(".thought-trigger")
    .click();
  await page.waitForTimeout(330);
  check(
    "streamed answer uses the same Markdown paragraph layout",
    await page
      .locator(".message.assistant")
      .last()
      .locator(".message-text")
      .evaluate(
        (el) =>
          !!el.querySelector("p") && getComputedStyle(el).fontSize === "16px",
      ),
  );

  await page.getByLabel("停止生成", { exact: true }).click();
  check(
    "stopping preserves expanded public summary",
    (await page
      .locator(".message.assistant")
      .last()
      .locator(".thought-trigger")
      .getAttribute("aria-expanded")) === "true" &&
      (await page
        .locator(".message.assistant")
        .last()
        .locator(".thought-shell")
        .isVisible()),
  );
  check(
    "stop halts simulated generation",
    await page.getByLabel("发送消息", { exact: true }).isVisible(),
  );
  const text = await page.locator(".message-text").last().innerText();
  await page.waitForTimeout(350);
  check(
    "no further chunks after stop",
    (await page.locator(".message-text").last().innerText()) === text,
  );
  await page.getByLabel("消息", { exact: true }).fill("没有丢失的示例草稿");
  await click("sessions");
  await page.locator("[data-action=open-chat][data-id=c1]").click();
  check(
    "draft preserved through navigation",
    (await page.getByLabel("消息", { exact: true }).inputValue()) ===
      "没有丢失的示例草稿",
  );
  await page.waitForFunction(
    () => getComputedStyle(document.getElementById("notice")).opacity === "0",
  );
  await page.screenshot({
    path: new URL("./screenshots/phone-chat.png", import.meta.url).pathname,
  });
  await nav("partners");
  check(
    "partner list has one title and no back/menu",
    (await page.locator("h1").count()) === 1 &&
      (await page
        .locator("header [data-action=back],header [data-action=menu]")
        .count()) === 0,
  );
  const mode = page.getByRole("slider", { name: "伙伴与群聊切换" });
  const slide = async (fraction) => {
    const r = await mode.boundingBox(),
      d = await page
        .locator(".mode-track")
        .evaluate(
          (el) => el.clientWidth - el.querySelector("button").offsetWidth - 10,
        );
    await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      r.x + r.width / 2 + d * fraction,
      r.y + r.height / 2,
      { steps: 8 },
    );
    await page.mouse.up();
    await page.waitForTimeout(270);
  };
  await slide(0.85);
  check(
    "partial drag returns without switching",
    (await mode.getAttribute("aria-valuenow")) === "0" &&
      (await page.locator("header h1").innerText()) === "伙伴",
  );
  await slide(1.05);
  check(
    "full drag enters empty group page",
    (await page.locator("header h1").innerText()) === "群聊" &&
      (await page.locator(".partner-content").innerHTML()) === "",
  );
  await page.screenshot({
    path: new URL("./screenshots/phone-group.png", import.meta.url).pathname,
  });
  await nav("home");
  await nav("partners");
  check(
    "group selection survives navigation",
    (await page.locator("header h1").innerText()) === "群聊",
  );
  await mode.focus();
  await page.keyboard.press("Home");
  await page.waitForTimeout(270);
  check(
    "keyboard endpoint returns to partners",
    await page.locator("[data-action=create-partner]").isVisible(),
  );
  await mode.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  check(
    "keyboard partial motion cancels",
    (await mode.getAttribute("aria-valuenow")) === "0",
  );
  const cancelBox = await mode.boundingBox();
  await page.mouse.move(cancelBox.x + 20, cancelBox.y + 20);
  await page.mouse.down();
  await page.mouse.move(cancelBox.x + 80, cancelBox.y + 20);
  await mode.dispatchEvent("pointercancel", { pointerId: 1 });
  await page.mouse.up();
  check(
    "cancel restores endpoint",
    (await mode.getAttribute("aria-valuenow")) === "0",
  );
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    check(
      "partner controls fit " + width,
      await page.locator(".mode-control").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.left >= 0 &&
          r.right <= innerWidth &&
          r.bottom <= innerHeight &&
          document.documentElement.scrollWidth <= innerWidth
        );
      }),
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: new URL("./screenshots/phone-partners.png", import.meta.url).pathname,
  });
  await page.locator("[data-action=partner][data-id=p1]").first().click();
  await page.screenshot({
    path: new URL("./screenshots/phone-partner.png", import.meta.url).pathname,
  });
  await click("prompt");
  await page.locator("[name=prompt]").fill("只属于檐岚的虚构提示词");
  await page.getByRole("button", { name: "保存提示词", exact: true }).click();
  check(
    "partner prompt saves",
    (await page.locator(".saved").innerText()) === "已保存到原型",
  );
  await click("back");
  await page.waitForURL("**/#partner");
  await click("tools");
  await page.locator("[name=s1-write]").check();
  await page.locator("[name=s1-on]").uncheck();
  check(
    "server off disables children",
    await page.locator("[name=s1-write]").isDisabled(),
  );
  check(
    "toggle auto-saved",
    (await page.locator(".switch-save-status").allTextContents()).includes(
      "已保存",
    ),
  );
  await click("back");
  await page.waitForURL("**/#partner");
  await click("tools");
  check(
    "disabled server retains selection",
    await page.locator("[name=s1-write]").isChecked(),
  );
  await page.locator("[name=s1-on]").check();
  check(
    "server re-enable restores selection",
    (await page.locator("[name=s1-write]").isChecked()) &&
      !(await page.locator("[name=s1-write]").isDisabled()),
  );
  check(
    "toggle auto-saved",
    (await page.locator(".switch-save-status").allTextContents()).includes(
      "已保存",
    ),
  );
  await page.locator("[name=s2-on]").check();
  await page.locator("[name=s2-write]").check();
  await page.locator("[name=s1-on]").uncheck();
  check(
    "multiple MCP grants remain independent",
    (await page.locator("[name=s2-write]").isEnabled()) &&
      (await page.locator("[name=s2-write]").isChecked()),
  );
  check(
    "partner tool autosave stays isolated",
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("yanlan.diary.prototype.v1"));
      return (
        s.partners[0].servers.s2.on &&
        !s.partners[1].servers.s2.on &&
        !s.partners[1].servers.s1.on
      );
    }),
  );
  await page.locator("[name=s1-on]").check();
  await page.screenshot({
    path: new URL("./screenshots/phone-tools.png", import.meta.url).pathname,
  });
  await nav("partners");
  await page.locator("[data-action=partner][data-id=p2]").first().click();
  await click("prompt");
  check(
    "second partner isolated",
    (await page.locator("[name=prompt]").inputValue()) !==
      "只属于檐岚的虚构提示词",
  );
  await nav("partners");
  await page.locator("[data-action=partner][data-id=p1]").first().click();
  await click("memory");
  const memorySwitch = page.getByRole("switch", { name: "启用 檐岚 的记忆" });
  await memorySwitch.uncheck();
  check(
    "memory switch persists only current partner",
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("yanlan.diary.prototype.v1"));
      return !s.partners[0].memory && s.partners[1].memory === false;
    }),
  );
  await memorySwitch.check();
  check(
    "memory has reusable pencil skin and no save button",
    (await page.locator("[data-form=memory] .pencil-switch").count()) === 1 &&
      (await page.locator("[data-form=memory] button").count()) === 0,
  );
  await page.screenshot({
    path: new URL("./screenshots/phone-memory.png", import.meta.url).pathname,
  });
  await page.locator("[data-action=zone][data-id=stars]").click();
  await page.locator("[data-action=memory-card][data-id=m4]").click();
  await page.locator("[data-action=edit-memory]").click();
  await page.locator("dialog [name=text]").fill("独立的亲密偏好示例");
  await page.getByRole("button", { name: "保存记忆", exact: true }).click();
  check(
    "big star independent entry",
    (await page.locator("dialog .plain-text").innerText()) ===
      "独立的亲密偏好示例",
  );
  await page.locator("[data-close]").click();
  await page.locator("[data-action=memory-card][data-id=m5]").click();
  check(
    "episode not overwritten",
    (await page.locator("dialog .plain-text").innerText()).includes(
      "一个示例事件",
    ),
  );
  await page.locator("[data-action=policy]").click();
  check(
    "manual to recall stored",
    (await page.locator(".policy").getAttribute("data-policy")) === "RECALL",
  );
  await page.locator("[data-close]").click();
  await nav("settings");
  check(
    "settings removes appearance and duplicate intro",
    (await page.locator(".page-intro,[data-action=appearance]").count()) === 0,
  );

  await click("providers");
  await click("new-provider");
  await page.locator("dialog [name=name]").fill("虚构新连接");
  await page.getByRole("button", { name: "添加示例连接" }).click();
  await page.getByText("虚构新连接", { exact: true }).waitFor();
  check(
    "custom provider appended",
    (await page.locator(".row-body strong").last().innerText()) ===
      "虚构新连接",
  );
  await nav("settings");
  await click("servers");
  await page.locator("[data-action=server][data-id=s1]").click();
  const oldServerName = await page
    .locator("[data-form=server] [name=name]")
    .inputValue();
  await page.locator("[data-form=server] [name=name]").fill("尚未保存的名称");
  await page.getByRole("switch", { name: "全局启用" }).uncheck();
  check(
    "global toggle saves only itself",
    await page.evaluate((old) => {
      const s = JSON.parse(localStorage.getItem("yanlan.diary.prototype.v1"))
        .servers[0];
      return s.name === old && !s.enabled;
    }, oldServerName),
  );
  await page.getByRole("switch", { name: "全局启用" }).check();
  page.removeAllListeners("dialog");
  page.once("dialog", (d) => d.dismiss());
  await page.getByRole("switch", { name: "全局启用" }).click();
  check(
    "cancel global disable restores switch",
    await page.getByRole("switch", { name: "全局启用" }).isChecked(),
  );
  page.on("dialog", (d) => d.accept());

  await page.locator("[data-form=server] [name=name]").fill(oldServerName);
  await click("add-header");
  check(
    "multiple header rows",
    (await page.locator(".header-pair").count()) === 2,
  );
  await page
    .locator("[name=header-value]")
    .first()
    .fill("FICTIONAL-VALUE-NOT-A-SECRET");
  await page.getByRole("button", { name: "保存示例连接" }).click();
  check(
    "credential cleared",
    (await page.locator("[name=header-value]").first().inputValue()) === "",
  );
  check(
    "credential not in storage",
    !(
      await page.evaluate(() =>
        localStorage.getItem("yanlan.diary.prototype.v1"),
      )
    ).includes("FICTIONAL-VALUE"),
  );
  await nav("home");
  check(
    "home has no header",
    (await page.locator(".home").count()) === 1 &&
      (await page.locator(".topbar").count()) === 0,
  );
  check(
    "home old content removed",
    (await page.locator(".home-bottom,.resume,.bookmark").count()) === 0,
  );
  check(
    "usage is explicitly a demo",
    (await page.locator(".home-time").innerText()).includes("时长示例"),
  );
  check(
    "four destinations and inert cat",
    (await page.locator(".home-shortcut:not([data-clone])").count()) === 5,
  );
  const carousel = page.locator(".home-carousel");
  await carousel.evaluate((el) =>
    el.scrollTo({ left: el.clientWidth / 3, behavior: "instant" }),
  );
  await page.waitForFunction(
    () =>
      document
        .querySelector("[data-shortcut=chat]")
        .getAttribute("aria-current") === "true",
  );
  check(
    "exactly three shortcut slots",
    await carousel.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return (
        [...el.querySelectorAll("button")].filter((b) => {
          const x = b.getBoundingClientRect();
          return x.left >= r.left - 1 && x.right <= r.right + 1;
        }).length === 3
      );
    }),
  );
  check(
    "center is darker",
    await page
      .locator("[data-shortcut=chat]")
      .evaluate(
        (el) =>
          getComputedStyle(el).color !==
          getComputedStyle(el.previousElementSibling).color,
      ),
  );
  await page.locator("[data-action=shortcut-next]").click();
  await page.waitForFunction(
    () =>
      document
        .querySelector("[data-shortcut=appearance]:not([data-clone])")
        .getAttribute("aria-current") === "true",
  );
  await page.waitForTimeout(270);
  await page.locator("[data-shortcut=appearance]:not([data-clone])").click();
  check(
    "center shortcut navigates",
    await page.locator("[data-form=appearance]").isVisible(),
  );
  check(
    "appearance has home and no back",
    (await page.locator("header [data-action=home]").count()) === 1 &&
      (await page.locator("header [data-action=back]").count()) === 0,
  );
  const reduced = page.getByRole("switch", { name: "减少动态效果" });
  await reduced.focus();
  await page.keyboard.press("Space");
  check(
    "native keyboard switch auto-saves",
    (await reduced.isChecked()) &&
      (await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("yanlan.diary.prototype.v1")).reduced,
      )),
  );
  await page.keyboard.press("Enter");
  check("Enter switches off", !(await reduced.isChecked()));
  check(
    "toggle-only form has no save button",
    (await page.locator("[data-form=appearance] button").count()) === 0,
  );
  await nav("home");
  await page
    .locator(".home-carousel")
    .evaluate((el) =>
      el.scrollTo({ left: (5 * el.clientWidth) / 3, behavior: "instant" }),
    );
  await page.waitForFunction(
    () =>
      document
        .querySelector("[data-shortcut=coming]")
        .getAttribute("aria-current") === "true",
  );
  await page.locator("[data-shortcut=coming]").evaluate((el) => el.click());
  check("cat is an inert preview", await page.locator(".home").isVisible());
  const positionAtHome = await spark.boundingBox();
  check(
    "Spark remains global on home",
    Math.abs(positionAtHome.x - (movedSpark.x + 8)) < 1,
  );
  await page.screenshot({
    path: new URL("./screenshots/phone-home.png", import.meta.url).pathname,
  });
  check(
    "real Rough Notation annotation",
    (await page.locator("svg.rough-annotation").count()) > 0,
  );
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    check(
      "no horizontal overflow " + width,
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await page.waitForTimeout(350);
  check(
    "annotation stays under heading after resize",
    await page.locator("[data-annotate]").evaluate((e) => {
      const line = e.nextElementSibling
          .querySelector("path")
          .getBoundingClientRect(),
        box = e.getBoundingClientRect();
      return (
        Math.abs(line.left - box.left) < 8 &&
        Math.abs(line.right - box.right) < 8 &&
        Math.abs(line.top - box.bottom) < 10
      );
    }),
  );
  check(
    "Spark clamped after resize",
    await spark.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.left >= 0 &&
        r.top >= 28 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight
      );
    }),
  );
  await page.screenshot({
    path: new URL("./screenshots/desktop-home.png", import.meta.url).pathname,
  });
  await nav("sessions");
  await page.locator("[data-action=open-chat][data-id=c1]").click();
  await page.screenshot({
    path: new URL("./screenshots/desktop-chat.png", import.meta.url).pathname,
  });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    check(
      "chat controls fit viewport " + width,
      await page.evaluate(() => {
        const send = document.querySelector(".send").getBoundingClientRect();
        const composer = document
          .querySelector(".composer")
          .getBoundingClientRect();
        return (
          send.right <= innerWidth &&
          send.left >= 0 &&
          composer.bottom <= innerHeight + 1 &&
          document.documentElement.scrollWidth <= innerWidth
        );
      }),
    );
  }
  await page.reload();
  check(
    "reload resumes last conversation",
    await page.locator(".conversation").isVisible(),
  );
  check(
    "draft survives reload",
    (await page.getByLabel("消息", { exact: true }).inputValue()) ===
      "没有丢失的示例草稿",
  );
  await context.close();
  const rc = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  const rp = await rc.newPage();
  rp.setDefaultTimeout(12000);
  await rp.goto(base);
  await rp.locator("[data-action=attach]").click();
  check(
    "reduced motion disables sheet animation",
    (await rp
      .locator("dialog")
      .evaluate(
        (el) =>
          getComputedStyle(el.querySelector(".sheet-surface")).animationName,
      )) === "none",
  );
  await rp.keyboard.press("Escape");
  await rp.locator("dialog").waitFor({ state: "hidden" });
  check(
    "native dialog restores keyboard focus",
    await rp
      .locator("[data-action=attach]")
      .evaluate((el) => el === document.activeElement),
  );
  await rc.close();
  const touchContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const touchPage = await touchContext.newPage();
  touchPage.setDefaultTimeout(12000);
  touchPage.on("pageerror", (e) => errors.push(e.message));
  await touchPage.goto(base);
  await touchPage.locator("[data-action=attach]").tap();
  check(
    "Spark is in modal top layer",
    (await touchPage.locator("dialog #floatingSpark").count()) === 1,
  );
  const touchSpark = touchPage.locator("#floatingSpark");
  await touchPage.waitForTimeout(260);
  const sb = await touchSpark.boundingBox();
  const cdp = await touchContext.newCDPSession(touchPage);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: sb.x + 24, y: sb.y + 24 }],
  });
  for (let step = 1; step <= 8; step++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        {
          x: sb.x + 24 + ((110 - sb.x - 24) * step) / 8,
          y: sb.y + 24 + ((150 - sb.y - 24) * step) / 8,
        },
      ],
    });
    await touchPage.waitForTimeout(18);
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  check(
    "touch can move Spark inside modal",
    Math.abs((await touchSpark.boundingBox()).x - sb.x) > 50,
  );
  await touchPage.locator("dialog [data-close]").tap();
  await touchPage.locator("dialog").waitFor({ state: "hidden" });
  await touchPage.locator("header [data-action=home]").tap();
  await touchPage.waitForURL("**/#home");
  const tc = touchPage.locator(".home-carousel");
  const box = await tc.boundingBox();
  const before = await touchPage
    .locator(".home-shortcut.selected")
    .getAttribute("data-shortcut");
  const tx = box.x + box.width * 0.72,
    ty = box.y + box.height * 0.45;
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: tx, y: ty }],
  });
  for (let step = 1; step <= 8; step++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: tx - step * 13, y: ty }],
    });
    await touchPage.waitForTimeout(18);
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await touchPage.waitForTimeout(450);
  check(
    "native touch swipe selects another icon",
    (await touchPage
      .locator(".home-shortcut.selected")
      .getAttribute("data-shortcut")) !== before,
  );
  await tc.evaluate((el) => el.scrollTo({ left: 0, behavior: "instant" }));
  await touchPage.waitForFunction(
    () =>
      document
        .querySelector("[data-shortcut=coming]:not([data-clone])")
        ?.getAttribute("aria-current") === "true",
  );
  check(
    "carousel wraps at boundary",
    await tc.evaluate(
      (el) => Math.abs(el.scrollLeft - (5 * el.clientWidth) / 3) < 2,
    ),
  );
  await tc.evaluate((el) =>
    el.scrollTo({ left: el.clientWidth, behavior: "instant" }),
  );
  await touchPage.waitForFunction(
    () =>
      document
        .querySelector("[data-shortcut=partners]")
        .getAttribute("aria-current") === "true",
  );
  await touchPage.waitForTimeout(270);
  await touchPage.locator("[data-shortcut=partners]").tap();
  const touchMode = touchPage.getByRole("slider"),
    mb = await touchMode.boundingBox();
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: mb.x + 23, y: mb.y + 23 }],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: mb.x + 250, y: mb.y + 23 }],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  check(
    "touch endpoint enters group page",
    (await touchPage.locator("header h1").innerText()) === "群聊",
  );
  await touchContext.close();
  check("no page errors or backend calls", errors.length === 0);
  console.log(
    JSON.stringify({ passed: checks.length, checks, errors }, null, 2),
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
