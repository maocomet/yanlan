import assert from "node:assert/strict";
export async function exerciseUi2(page, context, origin, screenshotDir) {
  const api = async (method, path, data) => {
    const response = await context.request.fetch(origin + "/api/v1" + path, {
      method,
      data,
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()}`);
    return response.json();
  };
  await page.evaluate(() => {
    for (const id of ["scr-chat", "scr-settings"]) closeScreen(id);
  });
  const provider = (
    await api("GET", "/provider-connections")
  ).provider_connections.find((p) => p.provider === "openai-compatible");
  await api("POST", `/provider-connections/${provider.id}/models/manual`, {
    model: "fictional-ui2",
    supports_tools: true,
  });
  const agents = [];
  for (const slug of ["ui2-contact-a", "ui2-contact-b"]) {
    const { agent } = await api("POST", "/agents", { slug, name: slug });
    await api("PUT", `/agents/${agent.id}/runtime`, {
      runtime_type: "openai-compatible",
      provider_connection_id: provider.id,
      model: "fictional-ui2",
      params: { temperature: 0.6, stream: true },
      capabilities: { tools: true },
    });
    await api("POST", `/agents/${agent.id}/configuration/complete`, {});
    agents.push(agent);
  }
  const [a, b] = agents;
  const base = `/agents/${a.id}`;
  const servers = [];
  for (const path of ["ui2-a", "ui2-b"]) {
    const { mcp_server: s } = await api("POST", "/mcp-servers", {
      name: path,
      url: "https://fixture.example/" + path,
      transport: "streamable-http",
      auth_type: "none",
      enabled: true,
    });
    await api("POST", `/mcp-servers/${s.id}/tools/refresh`, {});
    servers.push(s);
  }
  await page.evaluate(() => YanlanV03Host.reload());
  await page.locator(".tab-item[data-tab=contacts]").click();
  assert.equal(await page.locator("#tab-main>.topbar").isVisible(), false);
  assert.equal(await page.locator("#tab-main>.search-wrap").isVisible(), false);
  const row = page.locator(`[data-contact-id="${a.id}"]`);
  await row.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.locator(".contact-editor");
  await editor.locator("[data-route=prompt]").waitFor();
  const updateRequests = await page.evaluate(() => {
    window.__ui2UpdateRequests = 0;
    YanlanGate6.showWaitingWorker({
      postMessage: () => {
        window.__ui2UpdateRequests++;
      },
    });
    document.getElementById("updatePwaBtn").click();
    return window.__ui2UpdateRequests;
  });
  assert.equal(updateRequests, 0, "PWA update cannot discard contact edits");
  assert.deepEqual(
    await editor
      .locator("[data-route]")
      .evaluateAll((els) => els.map((el) => el.dataset.route)),
    ["prompt", "memory", "local", "mcp", "other"],
  );
  await editor.locator(".contact-identity summary").click();
  await editor.locator("[name=name]").fill("独立联系人甲");
  await editor.locator("[name=avatar]").fill("🌙");
  await editor.getByRole("button", { name: "保存名称与表情" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  await editor.locator("[data-route=prompt]").click();
  await editor.locator("[name=prompt]").fill("只属于甲的虚构提示词");
  await editor.getByRole("button", { name: "保存提示词" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  assert.equal(
    (await api("GET", base)).profile.system_prompt,
    "只属于甲的虚构提示词",
  );
  assert.notEqual(
    (await api("GET", `/agents/${b.id}`)).profile.system_prompt,
    "只属于甲的虚构提示词",
  );
  await editor.locator("[data-back]").click();
  await editor.locator("[data-route=memory]").click();
  await editor.locator("[name=enabled]").check();
  await editor.getByRole("button", { name: "保存记忆设置" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  assert.equal(
    (await api("GET", base + "/settings")).settings.memory,
    "managed",
  );
  assert.equal(
    (await api("GET", `/agents/${b.id}/settings`)).settings.memory,
    "off",
  );
  const fixed = (await api("GET", base + "/memories")).memories;
  assert.equal(fixed.filter((m) => m.fixed_slot).length, 3);
  assert.ok(
    fixed.some((m) => m.keywords.includes("__yanlan_intimacy_preferences")),
  );
  await editor.locator("[data-back]").click();
  await editor.locator("[data-route=local]").click();
  await editor.locator("[data-tool=list_avatar_gallery]").uncheck();
  await editor.locator("[data-tool=set_my_avatar]").check();
  await editor.getByRole("button", { name: "保存本地工具" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  assert.equal(
    (await api("GET", base + "/settings")).settings.tools.list_avatar_gallery,
    false,
  );
  assert.equal(
    (await api("GET", base + "/settings")).settings.tools.set_my_avatar,
    true,
  );
  await editor.locator("[data-back]").click();
  await editor.locator("[data-route=mcp]").click();
  for (const server of servers) {
    await editor.locator(`[data-server="${server.id}"] summary`).click();
    await editor.locator(`[data-server-toggle="${server.id}"]`).check();
  }
  await editor.locator("[data-tool=fixture_a_read]").uncheck();
  await editor.locator("[data-tool=fixture_a_write]").check();
  await editor.locator("[data-tool=fixture_b_read]").check();
  await editor.getByRole("button", { name: "保存MCP 授权" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  const effective = async () =>
    (await api("GET", base + "/tool-catalog")).tools
      .filter((t) => t.kind === "mcp" && t.effective)
      .map((t) => t.name)
      .sort();
  assert.deepEqual(await effective(), ["fixture_a_write", "fixture_b_read"]);
  await editor.locator(`[data-server="${servers[0].id}"] summary`).click();
  await editor.locator(`[data-server-toggle="${servers[0].id}"]`).uncheck();
  await editor.getByRole("button", { name: "保存MCP 授权" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  assert.deepEqual(await effective(), ["fixture_b_read"]);
  assert.equal(
    (await api("GET", base + "/settings")).settings.tools.fixture_a_write,
    true,
  );
  await editor.locator(`[data-server="${servers[0].id}"] summary`).click();
  await editor.locator(`[data-server-toggle="${servers[0].id}"]`).check();
  assert.equal(
    await editor.locator("[data-tool=fixture_a_read]").isChecked(),
    false,
  );
  assert.equal(
    await editor.locator("[data-tool=fixture_a_write]").isChecked(),
    true,
  );
  await editor.getByRole("button", { name: "保存MCP 授权" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  assert.deepEqual(await effective(), ["fixture_a_write", "fixture_b_read"]);
  assert.equal(
    (await api("GET", `/agents/${b.id}/mcp-links`)).mcp_links.length,
    0,
  );
  assert.ok(
    (await api("GET", "/mcp-servers")).mcp_servers
      .filter((s) => servers.some((x) => x.id === s.id))
      .every((s) => s.enabled),
  );
  await page.screenshot({
    path: `${screenshotDir}/ui2-mcp-permissions.png`,
    fullPage: true,
  });
  await editor.locator("[data-back]").click();
  await editor.locator("[data-route=other]").click();
  await editor.locator("[name=tagline]").fill("独立简介");
  await editor.locator("[name=temperature]").fill("0.7");
  await editor.getByRole("button", { name: "保存其他设置" }).click();
  await editor.locator("[data-status]").filter({ hasText: "已保存" }).waitFor();
  assert.equal((await api("GET", base)).runtime_config.params.temperature, 0.7);
  assert.equal(
    (await api("GET", base)).profile.system_prompt,
    "只属于甲的虚构提示词",
  );
  await editor.locator("[data-back]").click();
  await page.screenshot({
    path: `${screenshotDir}/ui2-contact-settings.png`,
    fullPage: true,
  });
  await editor.locator("[data-route=memory]").click();
  await editor.locator("[data-world]").click();
  const scene = page.locator(".memory-scene");
  await scene.locator("[data-zone=stars]").waitFor();
  await page.screenshot({
    path: `${screenshotDir}/ui2-memory-world.png`,
    fullPage: true,
  });
  await scene.locator("[data-zone=stars] span").click();
  await scene.locator("[data-slot=INTIMACY_PROFILE]").click();
  const card = page.locator(".memory-card-mask");
  await card.locator(".memory-text").dblclick();
  await card.locator("[name=content]").fill("独立的虚构亲密偏好");
  await card.getByRole("button", { name: "保存", exact: true }).click();
  await card
    .locator(".memory-text")
    .filter({ hasText: "独立的虚构亲密偏好" })
    .waitFor();
  await card.locator("[data-close]").click();
  await scene.locator("[data-new]").click();
  await card.locator("[name=section]").selectOption("INTIMACY");
  await card.locator("[name=title]").fill("一次虚构亲密");
  await card.locator("[name=content]").fill("具体的一次事件");
  await card.locator("[name=keywords]").fill("灯塔");
  await card.getByRole("button", { name: "保存记忆", exact: true }).click();
  await card.waitFor({ state: "detached" });
  await scene
    .getByRole("button", { name: "一次虚构亲密", exact: true })
    .click();
  await card.locator("[data-policy]").click();
  await card.locator("[data-policy]").filter({ hasText: "RECALL" }).waitFor();
  await card.locator("[data-policy]").click();
  await card.locator("[data-policy]").filter({ hasText: "ALWAYS" }).waitFor();
  const saved = (await api("GET", base + "/memories")).memories;
  const episode = saved.find((m) => m.title === "一次虚构亲密");
  assert.equal(episode.read_policy, "ALWAYS");
  assert.equal(episode.fixed_slot, null);
  assert.equal(
    saved.find((m) => m.keywords.includes("__yanlan_intimacy_preferences"))
      .content,
    "独立的虚构亲密偏好",
  );
  assert.notEqual(
    episode.id,
    saved.find((m) => m.keywords.includes("__yanlan_intimacy_preferences")).id,
  );
  await card.locator("[data-policy]").click();
  await card.locator("[data-policy]").filter({ hasText: "MANUAL" }).waitFor();
  await card.locator("[data-close]").click();
  await page.screenshot({
    path: `${screenshotDir}/ui2-stars.png`,
    fullPage: true,
  });
  await scene.locator("[data-back]").click();
  await scene.locator("[data-zone=sky] span").click();
  await scene.locator("[data-new]").click();
  await card.locator("[name=section]").selectOption("AI_OPINIONS");
  await card.locator("[name=title]").fill("虚构观点");
  await card.locator("[name=content]").fill("旧观点");
  await card.getByRole("button", { name: "保存记忆", exact: true }).click();
  await card.waitFor({ state: "detached" });
  await scene.getByRole("button", { name: "虚构观点", exact: true }).click();
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  await card.locator("[name=content]").fill("新观点");
  await card.locator("[name=reason]").fill("虚构测试中获得新信息");
  await card.getByRole("button", { name: "保存", exact: true }).click();
  await card.locator(".memory-text").filter({ hasText: "新观点" }).waitFor();
  await card.locator("[data-close]").click();
  await scene.locator("[data-back]").click();
  await scene.locator("[data-zone=sea] span").click();
  await scene.locator("[data-new]").click();
  await card.locator("[name=name]").fill("虚构朋友");
  await card.locator("[name=aliases]").fill("灯塔");
  await card.getByRole("button", { name: "保存人物" }).click();
  await card.waitFor({ state: "detached" });
  await scene.getByRole("button", { name: "虚构朋友", exact: true }).click();
  await card.locator("[data-tab=events]").click();
  await card.locator("[data-new-event]").click();
  await card.locator("[name=title]").fill("虚构见面");
  await card.locator("[name=content]").fill("一次虚构会面");
  await card.locator("[name=keywords]").fill("会面");
  await card.getByRole("button", { name: "保存事件" }).click();
  await card.waitFor({ state: "detached" });
  await scene.getByRole("button", { name: "虚构朋友", exact: true }).click();
  await card.locator("[data-tab=events]").click();
  await card.getByRole("button", { name: /虚构见面/ }).waitFor();
  await card.locator("[data-close]").click();
  await page.screenshot({
    path: `${screenshotDir}/ui2-ocean.png`,
    fullPage: true,
  });
  assert.equal(
    (await api("POST", `/agents/${b.id}/social/person_search`, {})).result
      .length,
    0,
  );
  await scene.locator("[data-back]").click();
  await scene.locator("[data-back]").click();
  await editor.locator("[data-back]").click();
  await editor.locator("[data-back]").click();
  for (const viewport of [
    { width: 320, height: 568 },
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    const boxes = await row.evaluate((el) => {
      const a = el.querySelector(".contact-info").getBoundingClientRect(),
        b = el.querySelector(".contact-edit").getBoundingClientRect();
      return {
        end: a.right,
        start: b.left,
        width: document.documentElement.scrollWidth,
        viewport: innerWidth,
      };
    });
    assert.ok(boxes.end <= boxes.start);
    assert.ok(boxes.width <= boxes.viewport);
  }
  let releaseRead, readStarted;
  const readGate = new Promise((resolve) => {
      releaseRead = resolve;
    }),
    started = new Promise((resolve) => {
      readStarted = resolve;
    });
  const oldReadUrl = origin + "/api/v1/agents/" + a.id;
  await page.route(oldReadUrl, async (route) => {
    readStarted();
    await readGate;
    await route.continue();
  });
  await page.evaluate((id) => {
    void YanlanContacts.open(id);
  }, a.id);
  await started;
  await page.evaluate((id) => YanlanContacts.open(id), b.id);
  releaseRead();
  await page.waitForTimeout(200);
  assert.equal(
    await editor.locator(".contact-identity h2").textContent(),
    b.name,
    "late read for A does not replace B",
  );
  await page.unroute(oldReadUrl);
  await editor.locator("[data-back]").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: `${screenshotDir}/ui2-contacts.png`,
    fullPage: true,
  });
  await page.locator("#openSettingsDirect").click();
  await page.getByRole("button", { name: "添加 API 提供商" }).click();
  const custom = page.locator("#customProviderSettings");
  await custom.locator("[data-provider] [name=name]").fill("虚构新增 Provider");
  await custom
    .locator("[data-provider] [name=url]")
    .fill("https://fixture.example/ui2-api");
  await custom
    .locator("[data-provider] [name=key]")
    .fill("synthetic-ui2-provider-key");
  await custom.getByRole("button", { name: "加密保存连接" }).click();
  await custom.getByText("虚构新增 Provider", { exact: true }).waitFor();
  assert.equal(
    await custom.locator("[data-provider] [name=key]").inputValue(),
    "",
  );
  assert.equal(await custom.locator("[data-provider]").isVisible(), false);
  assert.ok(
    (await api("GET", "/provider-connections")).provider_connections.some(
      (p) => p.name === "虚构新增 Provider",
    ),
  );
  await page.screenshot({
    path: `${screenshotDir}/ui2-provider-settings.png`,
    fullPage: true,
  });
  await page.evaluate(() => closeScreen("scr-settings"));
  console.log(
    "PASS UI2 actual contact navigation/profile/prompt, independent memory/local/MCP grants, retained server selection, three fixed profiles plus independent intimacy preference, star/sky/ocean CRUD, opinion reasons, Provider placement and mobile widths",
  );
}
