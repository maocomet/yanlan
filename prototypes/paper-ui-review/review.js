/* Fictional, in-memory only contract. Never imported by the connected frontend. */
(() => {
  const anchors = [
    ["AI_PROFILE", "AI 档案"],
    ["USER_PROFILE", "猫猫档案"],
    ["ANNIVERSARIES", "纪念日"],
    [null, "亲密偏好"],
  ].map(([fixed_slot, title], i) => ({
    id: "mock-anchor-" + i,
    agent_id: "mock-agent",
    fixed_slot,
    title,
    content: [
      "我叫檐岚，喜欢安静地陪你看云。",
      "这是虚构资料，喜欢抹茶与小猫。",
      "六月十七日，一起看过窗边的月亮。",
      "喜欢先问一声，再轻轻靠近。",
    ][i],
    keywords: i === 3 ? ["__yanlan_intimacy_preferences"] : [],
    read_policy: "ALWAYS",
    type: "NORMAL",
    section: "PROFILE",
    appends: [],
    revisions: [],
  }));
  const people = Array.from({ length: 20 }, (_, i) => ({
    id: "mock-person-" + i,
    owner: i < 12 ? "ASSISTANT" : "USER",
    data: {
      name: "示例人物 " + (i + 1),
      aliases: [],
      first_impression: "在虚构的阅读分享会上认识。",
      opinion: "愿意耐心听人说话。",
      met_how: "读书会",
      contact: "",
    },
    events: [
      {
        id: "mock-event-" + i,
        title: "一起交换书签",
        content: "一个用于演示的午后，聊了聊喜欢的书。",
      },
    ],
  }));
  const mock = {
    anchors,
    people,
    writes: [],
    async api(path, options = {}) {
      if (path.endsWith("/settings"))
        return { settings: { memory: "managed", tools: {} } };
      if (path.endsWith("/memories/anchors")) return { memories: anchors };
      if (path.includes("/memories?")) return { memories: [] };
      if (path.endsWith("/social/person_search")) return { result: people };
      if (path.endsWith("/social/person_get"))
        return { result: people.find((p) => p.id === options.body.id) };
      if (path.endsWith("/memories/update")) {
        const m = anchors.find((m) => m.id === options.body.id);
        Object.assign(m, options.body);
        mock.writes.push(structuredClone(options.body));
        return { memory: m };
      }
      if (path.includes("/memories/"))
        return { memory: anchors.find((m) => m.id === path.split("/").at(-1)) };
      throw new Error("此独立 Demo 暂不演示这项写入");
    },
  };
  window.YanlanPaperMock = mock;
  window.YanlanV03Host = {
    api: mock.api,
    agents: () => [{ id: "mock-agent", name: "檐岚" }],
    goHome: () => window.YanlanMemoryScene.clearPrivateState(),
  };
  document
    .querySelectorAll("[data-demo]")
    .forEach(
      (b) =>
        (b.onclick = () =>
          window.YanlanMemoryScene.open("mock-agent", {
            zone: b.dataset.demo,
          })),
    );
  const thought = document.querySelector(".thought"),
    body = document.querySelector(".message-text"),
    shell = document.querySelector(".thought-shell"),
    indicator = document.querySelector(".ink-status");
  let timer = null,
    index = 0,
    text = "",
    reason = "";
  const chunks = [
    ["r", "这是一段公开摘要示例，"],
    ["r", "只在接口提供时显示。\n\n"],
    ["t", "猫猫，今天也慢慢来。\n\n"],
    ["t", "这里有 **逐渐出现的墨迹**，"],
    ["r", "正文和摘要可以独立追加。"],
    ["t", "和一段代码：\n\n```js\n"],
    ["t", 'console.log("hello");\n'],
    ["t", "```\n\n纸页仍然安静。"],
  ];
  document.querySelector("[data-stream]").onclick = () => {
    clearInterval(timer);
    index = 0;
    text = "";
    reason = "";
    body.textContent = "";
    thought.textContent = "";
    indicator.hidden = false;
    timer = setInterval(() => {
      const next = chunks[index++];
      if (!next) {
        clearInterval(timer);
        indicator.hidden = true;
        return;
      }
      if (next[0] === "r") {
        reason += next[1];
        window.YanlanPaperStream.render(thought, reason, true);
      } else {
        text += next[1];
        window.YanlanPaperStream.render(body, text, true);
      }
    }, 500);
  };
  document.querySelector("[data-stop]").onclick = () => {
    clearInterval(timer);
    indicator.hidden = true;
  };
  document.querySelector("[data-thought]").onclick = (e) => {
    const open = e.currentTarget.getAttribute("aria-expanded") !== "true";
    e.currentTarget.setAttribute("aria-expanded", String(open));
    shell.hidden = false;
    const from = shell.getBoundingClientRect().height,
      to = open ? thought.getBoundingClientRect().height : 0;
    const animation = shell.animate(
      [
        { height: from + "px", opacity: open ? 0 : 1 },
        { height: to + "px", opacity: open ? 1 : 0 },
      ],
      { duration: 300 },
    );
    animation.finished
      .then(() => {
        shell.hidden = !open;
        shell.style.height = open ? "auto" : "0px";
        shell.style.opacity = open ? "1" : "0";
      })
      .catch(() => {});
  };
})();
