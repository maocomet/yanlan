import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import http from "node:http";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { makeConnectedServer } from "../ui/diary/serve.mjs";

function loadViewportModule() {
  const listeners = new Map();
  const docListeners = new Map();
  const styleProps = new Map();
  const rootDataset = {};
  const scrollCalls = [];
  const win = {
    innerWidth: 390,
    innerHeight: 844,
    scrollY: 0,
    visualViewport: {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
      addEventListener() {},
    },
    addEventListener(name, fn) {
      listeners.set(name, [...(listeners.get(name) || []), fn]);
    },
    scrollTo(x, y) {
      scrollCalls.push([x, y]);
      win.scrollY = y;
    },
  };
  const doc = {
    activeElement: null,
    visibilityState: "visible",
    documentElement: {
      clientHeight: 844,
      dataset: rootDataset,
      style: {
        setProperty(k, v) {
          styleProps.set(k, v);
        },
        getProperty(k) {
          return styleProps.get(k);
        },
      },
    },
    addEventListener(name, fn) {
      docListeners.set(name, [...(docListeners.get(name) || []), fn]);
    },
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    setTimeout,
    clearTimeout,
    Number,
    Math,
    Set,
    String,
    Boolean,
    Object,
  });
  return readFile("ui/diary/viewport.js", "utf8").then((src) => {
    vm.runInContext(src, ctx);
    return { api: win.YanlanViewport, win, doc, styleProps, rootDataset, scrollCalls };
  });
}

function loadPetModule(rev = "") {
  const win = {};
  const doc = {
    currentScript: rev ? { src: `/composer-pet.js?rev=${rev}` } : null,
    hidden: false,
    documentElement: { dataset: {} },
    addEventListener() {},
  };
  const ctx = vm.createContext({
    window: win,
    document: doc,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setTimeout,
    clearTimeout,
    Math,
    Number,
    String,
    Object,
  });
  return readFile("ui/diary/composer-pet.js", "utf8").then((src) => {
    vm.runInContext(src, ctx);
    return win.YanlanComposerPet;
  });
}

function makeFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    now: () => now,
    count: () => tasks.size,
    setTimer(fn, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= target && (!earliest || task.at < earliest.at)) {
            earliest = { id, ...task };
          }
        }
        if (!earliest) break;
        now = earliest.at;
        tasks.delete(earliest.id);
        earliest.fn();
      }
      now = target;
    },
  };
}

test("YanlanViewport handles resizes-content, resizes-visual, duplicate events, missing visualViewport, zoom and focus-retained close", async () => {
  const { api } = await loadViewportModule();
  const { computeViewportMetrics } = api;

  // 1. Initial portrait baseline
  const m0 = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 844,
    docClientHeight: 844,
    visualViewport: {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
      addEventListener() {},
    },
    baselines: { portrait: 0, landscape: 0 },
    editableFocused: false,
  });
  assert.equal(m0.height, 844);
  assert.equal(m0.offsetTop, 0);
  assert.equal(m0.bottomOcclusion, 0);
  assert.equal(m0.keyboardOpen, false);
  assert.equal(m0.baselineHeight, 844);

  // 2. interactive-widget=resizes-content: browser shrunk layout & visualViewport together -> zero double-subtraction
  const mContent = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 520,
    docClientHeight: 520,
    visualViewport: { width: 390, height: 520, offsetLeft: 0, offsetTop: 0, scale: 1 },
    baselines: m0.baselines,
    editableFocused: true,
  });
  assert.equal(mContent.height, 520);
  assert.equal(mContent.offsetTop, 0);
  assert.equal(mContent.bottomOcclusion, 0);
  assert.equal(mContent.keyboardOpen, true);
  assert.equal(mContent.baselines.portrait, 844);

  // 3. resizes-visual fallback with offsetTop pan -> keeps top offset and reports exact visual height
  const mVisual = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 844,
    docClientHeight: 844,
    visualViewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 95, scale: 1 },
    baselines: m0.baselines,
    editableFocused: true,
  });
  assert.equal(mVisual.height, 500);
  assert.equal(mVisual.offsetTop, 95);
  assert.equal(mVisual.bottomOcclusion, 249);
  assert.equal(mVisual.keyboardOpen, true);

  // 4. Duplicate event produces identical geometry
  const mVisualDup = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 844,
    docClientHeight: 844,
    visualViewport: { width: 390, height: 500, offsetLeft: 0, offsetTop: 95, scale: 1 },
    baselines: mVisual.baselines,
    editableFocused: true,
  });
  assert.deepEqual(mVisualDup, mVisual);

  // 5. Keyboard dismissed via Back button while textarea STILL has focus -> full height restored immediately
  const mClosedFocused = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 844,
    docClientHeight: 844,
    visualViewport: {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
      addEventListener() {},
    },
    baselines: mVisual.baselines,
    editableFocused: true,
  });
  assert.equal(mClosedFocused.height, 844);
  assert.equal(mClosedFocused.offsetTop, 0);
  assert.equal(mClosedFocused.bottomOcclusion, 0);
  assert.equal(mClosedFocused.keyboardOpen, false);

  // 6. Missing visualViewport degrades gracefully to innerHeight
  const mFallback = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 560,
    docClientHeight: 560,
    visualViewport: null,
    baselines: m0.baselines,
    editableFocused: true,
  });
  assert.equal(mFallback.height, 560);
  assert.equal(mFallback.offsetTop, 0);
  assert.equal(mFallback.keyboardOpen, true);

  // 7. Pinch-zoom ignores visualViewport shrink so composer does not float mid-screen
  const mZoom = computeViewportMetrics({
    innerWidth: 390,
    innerHeight: 844,
    docClientHeight: 844,
    visualViewport: { width: 260, height: 560, offsetLeft: 20, offsetTop: 40, scale: 1.5 },
    baselines: m0.baselines,
    editableFocused: false,
  });
  assert.equal(mZoom.zoomed, true);
  assert.equal(mZoom.height, 844);
  assert.equal(mZoom.offsetTop, 0);
  assert.equal(mZoom.keyboardOpen, false);

  // 8. Orientation switch portrait -> landscape establishes independent landscape baseline
  const mLandscape = computeViewportMetrics({
    innerWidth: 844,
    innerHeight: 390,
    docClientHeight: 390,
    visualViewport: { width: 844, height: 390, offsetLeft: 0, offsetTop: 0, scale: 1 },
    baselines: m0.baselines,
    editableFocused: false,
  });
  assert.equal(mLandscape.orientation, "landscape");
  assert.equal(mLandscape.keyboardOpen, false);
  assert.equal(mLandscape.baselines.portrait, 844);
  assert.equal(mLandscape.baselines.landscape, 390);
});

test("YanlanViewport live sync updates CSS vars cleanly and scrolls chat back to y=0", async () => {
  const { api, win, doc, styleProps, rootDataset, scrollCalls } = await loadViewportModule();
  api.setPage("chat");
  assert.equal(rootDataset.page, "chat");
  assert.equal(styleProps.get("--app-vh"), "844px");
  assert.equal(styleProps.get("--app-vtop"), "0px");

  doc.activeElement = { tagName: "TEXTAREA", disabled: false, readOnly: false };
  win.visualViewport.height = 510;
  win.visualViewport.offsetTop = 60;
  win.scrollY = 42;
  const s1 = api.sync("test");
  assert.equal(s1.keyboardOpen, true);
  assert.equal(styleProps.get("--app-vh"), "510px");
  assert.equal(styleProps.get("--app-vtop"), "60px");
  assert.equal(rootDataset.keyboardOpen, "true");
  assert.equal(scrollCalls.length, 1);

  win.visualViewport.height = 844;
  win.visualViewport.offsetTop = 0;
  const s2 = api.sync("test");
  assert.equal(s2.keyboardOpen, false);
  assert.equal(styleProps.get("--app-vh"), "844px");
  assert.equal(styleProps.get("--app-vtop"), "0px");
  assert.equal(rootDataset.keyboardOpen, "false");
});

test("YanlanComposerPet state machine: static idle, 3-6s wait, 25% stay idle, all actions bounded, instant poke & rapid clicks, visibility/reduced-motion/destroy", async () => {
  const petMod = await loadPetModule("abc123");
  const { PET_CATALOG, createStateMachine } = petMod;

  // 1. Every action on both Codex and Clawd completes cleanly back to idle with single timer chain
  for (const charId of ["codex", "clawd"]) {
    const actions = PET_CATALOG[charId].actions;
    for (let idx = 0; idx < actions.length; idx++) {
      const ft = makeFakeTimers();
      const states = [];
      let randStep = 0;
      const randSeq = [
        0.0, // initial 3000ms idle delay
        0.5, // >= 0.25 -> pick action
        (idx + 0.01) / actions.length, // pick exact action[idx]
        0.5, // next idle wait after action
      ];
      const sm = createStateMachine({
        character: charId,
        random: () => randSeq[randStep++] ?? 0.5,
        setTimer: ft.setTimer,
        clearTimer: ft.clearTimer,
        onState: (s) => states.push(s),
      });
      sm.start();
      assert.equal(states.at(-1).phase, "idle");
      assert.equal(states.at(-1).src, `${PET_CATALOG[charId].idle}?rev=abc123`);
      assert.equal(ft.count(), 1);

      ft.advance(2999);
      assert.equal(states.at(-1).phase, "idle", `${charId} stays idle before 3000ms`);
      ft.advance(1);
      assert.equal(states.at(-1).phase, "action", `${charId}:${actions[idx].id} triggers at 3000ms`);
      assert.equal(states.at(-1).actionId, actions[idx].id);
      assert.equal(ft.count(), 1);

      ft.advance(actions[idx].durationMs - 1);
      assert.equal(states.at(-1).phase, "action", `${charId}:${actions[idx].id} still running before durationMs`);
      ft.advance(1);
      assert.equal(states.at(-1).phase, "idle", `${charId}:${actions[idx].id} returns to idle after ${actions[idx].durationMs}ms`);
      sm.destroy();
      assert.equal(ft.count(), 0);
    }
  }

  // 2. 25% stay-idle probability + avoid consecutive auto-repeat
  {
    const ft = makeFakeTimers();
    const states = [];
    let randStep = 0;
    const randSeq = [
      0.5, // idle wait 4500ms
      0.1, // < 0.25 -> stay idle
      0.5, // next idle wait 4500ms
      0.8, // >= 0.25 -> play action
      0.0, // first action
      0.0, // after action, idle wait 3000ms
      0.8, // >= 0.25 -> play action
      0.0, // index 0 of filtered pool (must NOT repeat first action!)
    ];
    const sm = createStateMachine({
      character: "codex",
      random: () => randSeq[randStep++] ?? 0.5,
      setTimer: ft.setTimer,
      clearTimer: ft.clearTimer,
      onState: (s) => states.push(s),
    });
    sm.start();
    ft.advance(4500);
    assert.equal(states.at(-1).phase, "idle", "25% branch stays idle");
    assert.equal(ft.count(), 1);
    ft.advance(4500);
    const firstAction = states.at(-1).actionId;
    assert.equal(states.at(-1).phase, "action");
    const firstDur = PET_CATALOG.codex.actions.find((a) => a.id === firstAction).durationMs;
    ft.advance(firstDur);
    assert.equal(states.at(-1).phase, "idle");
    ft.advance(3000);
    const secondAction = states.at(-1).actionId;
    assert.equal(states.at(-1).phase, "action");
    assert.notEqual(secondAction, firstAction, "auto action avoids repeating the immediately previous action");
    sm.destroy();
  }

  // 3. Immediate poke interrupts active action, avoids repeating current action, rapid multi-click keeps only last chain
  {
    const ft = makeFakeTimers();
    const states = [];
    const sm = createStateMachine({
      character: "clawd",
      random: () => 0.0,
      setTimer: ft.setTimer,
      clearTimer: ft.clearTimer,
      onState: (s) => states.push(s),
    });
    sm.start();
    assert.equal(sm.poke(), true);
    const a1 = states.at(-1).actionId;
    assert.equal(states.at(-1).phase, "action");
    assert.equal(ft.count(), 1);

    ft.advance(400);
    assert.equal(sm.poke(), true);
    const a2 = states.at(-1).actionId;
    assert.notEqual(a2, a1, "poke immediately switches away from current action");

    // Rapid third poke immediately
    assert.equal(sm.poke(), true);
    const a3 = states.at(-1).actionId;
    assert.notEqual(a3, a2);
    assert.equal(ft.count(), 1, "single timer chain after rapid pokes");

    const dur3 = PET_CATALOG.clawd.actions.find((a) => a.id === a3).durationMs;
    ft.advance(dur3 - 1);
    assert.equal(states.at(-1).actionId, a3, "prior aborted timers cannot end final click early");
    ft.advance(1);
    assert.equal(states.at(-1).phase, "idle");
    sm.destroy();
  }

  // 4. Character switch, hidden visibility, reduced motion, error recovery, and stale generation safety
  {
    const ft = makeFakeTimers();
    const states = [];
    let hidden = false;
    let reduced = false;
    const sm = createStateMachine({
      character: "codex",
      random: () => 0.5,
      setTimer: ft.setTimer,
      clearTimer: ft.clearTimer,
      isHidden: () => hidden,
      isReducedMotion: () => reduced,
      onState: (s) => states.push(s),
    });
    sm.start();
    sm.poke();
    assert.equal(states.at(-1).phase, "action");

    // Character switch resets immediately to new character static idle
    assert.equal(sm.setCharacter("clawd"), true);
    assert.equal(states.at(-1).character, "clawd");
    assert.equal(states.at(-1).phase, "idle");
    assert.equal(states.at(-1).src, "/pets/clawd/clawd.svg?rev=abc123");

    // Visibility hidden clears timers and returns to idle; visible restarts idle wait
    sm.poke();
    assert.equal(states.at(-1).phase, "action");
    hidden = true;
    sm.handleVisibilityChange(true);
    assert.equal(states.at(-1).phase, "idle");
    assert.equal(ft.count(), 0);
    assert.equal(sm.poke(), false);

    hidden = false;
    sm.handleVisibilityChange(false);
    assert.equal(states.at(-1).phase, "idle");
    assert.equal(ft.count(), 1);

    // Reduced motion keeps static idle with no auto timer
    reduced = true;
    sm.handleReducedMotionChange();
    assert.equal(states.at(-1).phase, "idle");
    assert.equal(ft.count(), 0);
    assert.equal(sm.poke(), false);
    assert.equal(states.at(-1).phase, "idle");

    // Asset error fallback
    reduced = false;
    sm.handleReducedMotionChange();
    sm.poke();
    const broken = states.at(-1).actionId;
    sm.handleAssetError(broken);
    assert.equal(states.at(-1).phase, "idle");
    sm.handleAssetError("idle");
    assert.equal(states.at(-1).phase, "error");
    sm.destroy();
  }
});

test("live.js defaults composerPet to codex, persists segmented changes via CAS merge, and rolls back on failure", async () => {
  let preferences = { version: 1, data: { diary_v1: { fontSize: 18 }, external_setting: "keep" } };
  let failWrite = false;
  const writes = [];
  const storage = new Map();
  const response = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const window = {
    addEventListener() {},
    YanlanDiaryUsage: class {
      start() {}
      stop() {}
      label() {
        return "";
      }
    },
    YanlanLastTurnUI: class {
      constructor() {
        this.busy = new Set();
      }
      bind() {}
      clear() {}
    },
  };
  const document = {
    body: { dataset: {} },
    documentElement: { dataset: {} },
    visibilityState: "visible",
    addEventListener() {},
    querySelector() {
      return null;
    },
  };
  const context = vm.createContext({
    window,
    document,
    Headers,
    FormData,
    AbortSignal,
    Response,
    URL,
    encodeURIComponent,
    console,
    setInterval() {
      return 0;
    },
    setTimeout,
    clearTimeout,
    MutationObserver: class {
      observe() {}
    },
    sessionStorage: {
      getItem: (k) => storage.get(k) || null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k),
    },
    fetch: async (urlPath, opts) => {
      if (urlPath === "/api/v1/me/preferences") {
        if (opts?.method === "PUT") {
          if (failWrite) throw new TypeError("offline");
          const body = JSON.parse(opts.body);
          writes.push(body);
          assert.equal(body.merge, true);
          assert.equal(body.version, preferences.version);
          preferences = {
            version: preferences.version + 1,
            data: {
              ...preferences.data,
              diary_v1: { ...preferences.data.diary_v1, ...body.data.diary_v1 },
            },
          };
        }
        return response({ preferences });
      }
      return response({
        authenticated: true,
        agents: [],
        provider_connections: [],
        external_runtimes: [],
        mcp_servers: [],
        avatar_assets: [],
        avatar: null,
      });
    },
  });
  vm.runInContext(await readFile("ui/diary/live.js", "utf8"), context);
  const live = window.YanlanDiaryLive;
  const notices = [];
  let applied = 0;
  live.attach({
    applyAppearance() {
      applied += 1;
    },
    route: () => ({ page: "appearance" }),
    notice: (msg) => notices.push(msg),
    render() {},
    setGeneration() {},
  });
  await live.bootstrap();
  assert.equal(live.state.composerPet, "codex", "missing composerPet defaults to codex");

  await live.composerPetChanged("clawd");
  assert.equal(live.state.composerPet, "clawd");
  assert.equal(preferences.data.diary_v1.composerPet, "clawd");
  assert.equal(preferences.data.diary_v1.fontSize, 18, "preserves existing appearance fields");
  assert.equal(preferences.data.external_setting, "keep");
  assert.equal(writes.length, 1);
  assert.ok(applied >= 1);

  failWrite = true;
  await live.composerPetChanged("codex");
  assert.equal(live.state.composerPet, "clawd", "rolls back to previous pet on save error");
  assert.ok(notices.length >= 1);
});

test("all 16 pet files exist as valid non-LFS binaries and serve.mjs serves them with immutable cache + viewport meta", async () => {
  const expectedFiles = [
    ["ui/diary/pets/codex/idle-static.png", "image/png"],
    ["ui/diary/pets/codex/waving.gif", "image/gif"],
    ["ui/diary/pets/codex/jumping.gif", "image/gif"],
    ["ui/diary/pets/codex/running.gif", "image/gif"],
    ["ui/diary/pets/codex/running-left.gif", "image/gif"],
    ["ui/diary/pets/codex/running-right.gif", "image/gif"],
    ["ui/diary/pets/codex/failed.gif", "image/gif"],
    ["ui/diary/pets/codex/waiting.gif", "image/gif"],
    ["ui/diary/pets/codex/review.gif", "image/gif"],
    ["ui/diary/pets/clawd/clawd.svg", "image/svg+xml"],
    ["ui/diary/pets/clawd/Clawd-Waving.gif", "image/gif"],
    ["ui/diary/pets/clawd/Clawd-Jumping.gif", "image/gif"],
    ["ui/diary/pets/clawd/Clawd-JumpingHappy.gif", "image/gif"],
    ["ui/diary/pets/clawd/Clawd-Dancing.gif", "image/gif"],
    ["ui/diary/pets/clawd/Clawd-Lurking.gif", "image/gif"],
    ["ui/diary/pets/clawd/Clawd-RacingCar.gif", "image/gif"],
  ];

  for (const [rel] of expectedFiles) {
    const info = await stat(rel);
    assert.ok(info.size > 0, `${rel} must be non-empty`);
    const buf = await readFile(rel);
    assert.equal(buf.subarray(0, 22).toString("utf8").startsWith("version https://git-lfs"), false);
    if (rel.endsWith(".png")) {
      assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.equal(buf.includes(Buffer.from("acTL")), false, "idle-static.png must not be APNG");
    } else if (rel.endsWith(".gif")) {
      assert.match(buf.subarray(0, 6).toString("ascii"), /^GIF8[79]a$/);
    } else if (rel.endsWith(".svg")) {
      assert.match(buf.toString("utf8"), /^<svg\b/);
    }
  }

  const backend = http.createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end('{"error":{"code":"session_invalid"}}');
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const server = makeConnectedServer({ backendPort: backend.address().port });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const html = await (await fetch(base + "/")).text();
    assert.match(html, /interactive-widget=resizes-content/);
    const petScript = html.match(/<script src="(\/composer-pet\.js\?rev=[^"]+)" defer>/)?.[1];
    const vpScript = html.match(/<script src="(\/viewport\.js\?rev=[^"]+)" defer>/)?.[1];
    const petCss = html.match(/<link rel="stylesheet" href="(\/composer-pet\.css\?rev=[^"]+)">/)?.[1];
    assert.ok(petScript && vpScript && petCss);
    const rev = new URL(petScript, base).search;

    for (const [rel, mime] of expectedFiles) {
      const urlPath = "/" + path.relative("ui/diary", rel).replace(/\\/g, "/");
      const res = await fetch(base + urlPath + rev);
      assert.equal(res.status, 200, urlPath);
      assert.equal(res.headers.get("content-type"), mime, urlPath);
      assert.match(res.headers.get("cache-control"), /max-age=31536000, immutable/);
      const body = Buffer.from(await res.arrayBuffer());
      assert.ok(body.length > 0, urlPath);
    }
  } finally {
    server.closeAllConnections();
    backend.closeAllConnections();
    await Promise.all([new Promise((r) => server.close(r)), new Promise((r) => backend.close(r))]);
  }
});
