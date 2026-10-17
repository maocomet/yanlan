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
};
await mkdir(new URL("./screenshots/", import.meta.url), { recursive: true });
try {
  const health = await fetch(base+'/healthz');
  check('standalone health and no backend', (await health.json()).backend_connected === false);
  const denied = await fetch(base+'/../../package.json');
  check('server refuses non-prototype files', denied.status === 404);
  const write = await fetch(base+'/app.js', {method:'POST',body:'fixture'});
  check('server refuses write requests',write.status === 405);
  const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    }),
    page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (r.url().includes("/api/") || !r.url().startsWith(base))
      errors.push("Unexpected outbound: " + r.url());
  });
  page.on("dialog", (d) => d.accept());
  const click = async (action) =>
    page.locator(`#app [data-action="${action}"]`).first().click();
  const nav = async (destination) => {
    await click("menu");
    await page
      .locator(`dialog [data-action=nav][data-id="${destination}"]`)
      .click();
  };
  await page.goto(base);
  await page.evaluate(() => document.fonts.ready);
  check(
    "opens directly in last chat",
    await page.locator(".conversation").isVisible(),
  );
  check(
    "no permanent bottom tabs",
    (await page.locator(".tab-bar").count()) === 0,
  );
  await page.locator("[data-action=thought]").first().click();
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
  await page.getByLabel("与 Spark 互动").click();
  check(
    "reuses existing Spark pet",
    (await page.locator(".spark svg").count()) > 0,
  );
  await page.getByLabel("消息", { exact: true }).fill("这是虚构的原型测试");
  await click("send");
  await page.getByLabel("停止生成", { exact: true }).waitFor();
  await page.waitForTimeout(250);
  await page.getByLabel("停止生成", { exact: true }).click();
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
  await page.screenshot({
    path: new URL("./screenshots/phone-chat.png", import.meta.url).pathname,
  });
  await nav("partners");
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
  await page.getByRole("button", { name: "保存伙伴权限" }).click();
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
  await page.getByRole("button", { name: "保存伙伴权限" }).click();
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
  check('annotation stays under heading after resize', await page.locator('[data-annotate]').evaluate(e=>{
    const line=e.nextElementSibling.querySelector('path').getBoundingClientRect(),box=e.getBoundingClientRect();
    return Math.abs(line.left-box.left)<8&&Math.abs(line.right-box.right)<8&&Math.abs(line.top-box.bottom)<10;
  }));
  await page.screenshot({
    path: new URL("./screenshots/desktop-home.png", import.meta.url).pathname,
  });
  await nav("sessions");
  await page.locator("[data-action=open-chat][data-id=c1]").click();
  await page.screenshot({
    path: new URL("./screenshots/desktop-chat.png", import.meta.url).pathname,
  });
  for(const width of [320,390]) {
    await page.setViewportSize({width,height:844});
    check('chat controls fit viewport '+width,await page.evaluate(()=>{
      const send=document.querySelector('.send').getBoundingClientRect();
      const composer=document.querySelector('.composer').getBoundingClientRect();
      return send.right<=innerWidth&&send.left>=0&&composer.bottom<=innerHeight+1&&document.documentElement.scrollWidth<=innerWidth;
    }));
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
  await rp.goto(base);
  await rp.locator("[data-action=menu]").click();
  check(
    "reduced motion disables sheet animation",
    (await rp
      .locator("dialog")
      .evaluate((el) => getComputedStyle(el).animationName)) === "none",
  );
  await rp.keyboard.press("Escape");
  await rp.locator("dialog").waitFor({ state: "hidden" });
  check(
    "native dialog restores keyboard focus",
    await rp
      .locator("[data-action=menu]")
      .evaluate((el) => el === document.activeElement),
  );
  await rc.close();
  check("no page errors or backend calls", errors.length === 0);
  console.log(
    JSON.stringify({ passed: checks.length, checks, errors }, null, 2),
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
