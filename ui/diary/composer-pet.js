/* Independent Composer Pet decoration: Codex & Clawd bounded action state machine. */
(() => {
  "use strict";

  const IDLE_MIN_MS = 3000;
  const IDLE_MAX_MS = 6000;
  const STAY_IDLE_PROBABILITY = 0.25;

  const scriptSrc =
    typeof document !== "undefined"
      ? document.currentScript?.getAttribute?.("src") || document.currentScript?.src || ""
      : "";
  const revMatch = /[?&]rev=([^&#]+)/.exec(scriptSrc);
  const ASSET_REV_QUERY = revMatch ? `?rev=${revMatch[1]}` : "";

  const PET_CATALOG = Object.freeze({
    codex: Object.freeze({
      id: "codex",
      label: "Codex",
      idle: "/pets/codex/idle-static.png",
      actions: Object.freeze([
        Object.freeze({ id: "waving", file: "/pets/codex/waving.gif", durationMs: 2100 }),
        Object.freeze({ id: "jumping", file: "/pets/codex/jumping.gif", durationMs: 2520 }),
        Object.freeze({ id: "running", file: "/pets/codex/running.gif", durationMs: 2460 }),
        Object.freeze({ id: "running-left", file: "/pets/codex/running-left.gif", durationMs: 2120 }),
        Object.freeze({ id: "running-right", file: "/pets/codex/running-right.gif", durationMs: 2120 }),
        Object.freeze({ id: "failed", file: "/pets/codex/failed.gif", durationMs: 3660 }),
        Object.freeze({ id: "waiting", file: "/pets/codex/waiting.gif", durationMs: 3030 }),
        Object.freeze({ id: "review", file: "/pets/codex/review.gif", durationMs: 3090 }),
      ]),
    }),
    clawd: Object.freeze({
      id: "clawd",
      label: "Clawd",
      idle: "/pets/clawd/clawd.svg",
      actions: Object.freeze([
        Object.freeze({ id: "waving", file: "/pets/clawd/Clawd-Waving.gif", durationMs: 1410 }),
        Object.freeze({ id: "jumping", file: "/pets/clawd/Clawd-Jumping.gif", durationMs: 1760 }),
        Object.freeze({ id: "jumping-happy", file: "/pets/clawd/Clawd-JumpingHappy.gif", durationMs: 1760 }),
        Object.freeze({ id: "dancing", file: "/pets/clawd/Clawd-Dancing.gif", durationMs: 3330 }),
        Object.freeze({ id: "lurking", file: "/pets/clawd/Clawd-Lurking.gif", durationMs: 5580 }),
        Object.freeze({ id: "racing-car", file: "/pets/clawd/Clawd-RacingCar.gif", durationMs: 4010 }),
      ]),
    }),
  });

  function normalizeCharacter(value) {
    return value === "clawd" ? "clawd" : "codex";
  }

  function withRevision(path, revQuery = ASSET_REV_QUERY) {
    return revQuery ? `${path}${revQuery}` : path;
  }

  function createStateMachine(options = {}) {
    const random = typeof options.random === "function" ? options.random : Math.random;
    const setTimer = typeof options.setTimer === "function" ? options.setTimer : setTimeout;
    const clearTimer = typeof options.clearTimer === "function" ? options.clearTimer : clearTimeout;
    const isReducedMotion =
      typeof options.isReducedMotion === "function" ? options.isReducedMotion : () => false;
    const isHidden = typeof options.isHidden === "function" ? options.isHidden : () => false;
    const onState = typeof options.onState === "function" ? options.onState : () => {};
    const revQuery = typeof options.revQuery === "string" ? options.revQuery : ASSET_REV_QUERY;

    let character = normalizeCharacter(options.character);
    let phase = "idle";
    let actionId = "idle";
    let lastAutoActionId = "";
    let lastActionId = "";
    let generation = 0;
    let timer = null;
    let destroyed = false;
    let currentState = null;

    function cancelTimer() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    }

    function pickIdleDelayMs() {
      const span = IDLE_MAX_MS - IDLE_MIN_MS;
      const r = Math.min(0.999999, Math.max(0, Number(random()) || 0));
      return IDLE_MIN_MS + Math.round(r * span);
    }

    function pickAction(excludeId) {
      const actions = PET_CATALOG[character].actions;
      const pool = actions.filter((a) => a.id !== excludeId);
      const list = pool.length ? pool : actions;
      const r = Math.min(0.999999, Math.max(0, Number(random()) || 0));
      return list[Math.floor(r * list.length)];
    }

    function emit(nextPhase, nextActionId, filePath) {
      phase = nextPhase;
      actionId = nextActionId;
      currentState = {
        character,
        label: PET_CATALOG[character].label,
        phase: nextPhase,
        actionId: nextActionId,
        src: filePath ? withRevision(filePath, revQuery) : "",
        generation,
      };
      onState(currentState);
    }

    function scheduleIdleWait() {
      cancelTimer();
      if (destroyed || isHidden() || isReducedMotion()) return;
      const token = generation;
      timer = setTimer(() => {
        if (destroyed || token !== generation) return;
        timer = null;
        if (isHidden() || isReducedMotion()) return;
        const r = Number(random()) || 0;
        if (r < STAY_IDLE_PROBABILITY) {
          scheduleIdleWait();
          return;
        }
        const chosen = pickAction(lastAutoActionId);
        lastAutoActionId = chosen.id;
        playAction(chosen);
      }, pickIdleDelayMs());
    }

    function enterIdle({ schedule = true } = {}) {
      cancelTimer();
      if (destroyed) return;
      generation += 1;
      emit("idle", "idle", PET_CATALOG[character].idle);
      if (schedule) scheduleIdleWait();
    }

    function playAction(action) {
      if (destroyed || isHidden()) return;
      cancelTimer();
      generation += 1;
      const token = generation;
      lastActionId = action.id;
      emit("action", action.id, action.file);
      timer = setTimer(() => {
        if (destroyed || token !== generation) return;
        timer = null;
        enterIdle({ schedule: true });
      }, action.durationMs);
    }

    function start() {
      if (destroyed) return;
      lastAutoActionId = "";
      lastActionId = "";
      enterIdle({ schedule: true });
    }

    function setCharacter(next) {
      const normalized = normalizeCharacter(next);
      if (destroyed) return false;
      if (normalized === character && currentState && currentState.phase !== "error") {
        return false;
      }
      character = normalized;
      lastAutoActionId = "";
      lastActionId = "";
      enterIdle({ schedule: true });
      return true;
    }

    function poke() {
      if (destroyed || isHidden()) return false;
      if (isReducedMotion()) {
        enterIdle({ schedule: false });
        return false;
      }
      const exclude = phase === "action" ? actionId : lastActionId;
      const chosen = pickAction(exclude);
      playAction(chosen);
      return true;
    }

    function handleVisibilityChange(hidden) {
      if (destroyed) return;
      if (hidden) {
        enterIdle({ schedule: false });
      } else {
        enterIdle({ schedule: true });
      }
    }

    function handleReducedMotionChange() {
      if (destroyed) return;
      enterIdle({ schedule: !isReducedMotion() });
    }

    function handleAssetError(failedActionId) {
      if (destroyed) return;
      if (failedActionId && failedActionId !== "idle") {
        enterIdle({ schedule: true });
        return;
      }
      cancelTimer();
      generation += 1;
      emit("error", "error", "");
    }

    function destroy() {
      destroyed = true;
      cancelTimer();
      generation += 1;
    }

    return {
      start,
      setCharacter,
      poke,
      resetToIdle: () => enterIdle({ schedule: true }),
      handleVisibilityChange,
      handleReducedMotionChange,
      handleAssetError,
      destroy,
      getState: () => currentState,
    };
  }

  let active = null;
  let globalListenersBound = false;
  let reducedMedia = null;

  function checkReducedMotion() {
    const docReduced =
      typeof document !== "undefined" &&
      document.documentElement?.dataset?.reduced === "true";
    const mediaReduced =
      typeof matchMedia === "function" &&
      Boolean(matchMedia("(prefers-reduced-motion: reduce)").matches);
    return docReduced || mediaReduced;
  }

  function checkHidden() {
    return typeof document !== "undefined" && document.hidden === true;
  }

  function ensureGlobalListeners() {
    if (globalListenersBound || typeof document === "undefined") return;
    globalListenersBound = true;
    document.addEventListener("visibilitychange", () => {
      active?.machine.handleVisibilityChange(checkHidden());
    });
    if (typeof matchMedia === "function") {
      reducedMedia = matchMedia("(prefers-reduced-motion: reduce)");
      reducedMedia.addEventListener?.("change", () => {
        active?.machine.handleReducedMotionChange();
      });
    }
  }

  function renderPetElement(btn, stage, nextState) {
    if (!btn || !stage) return;
    btn.dataset.petCharacter = nextState.character;
    btn.dataset.petPhase = nextState.phase;
    btn.dataset.petAction = nextState.actionId;
    btn.setAttribute("aria-label", `戳一戳小宠物 ${nextState.label}`);
    if (nextState.phase === "error" || !nextState.src) {
      btn.hidden = true;
      stage.replaceChildren();
      return;
    }
    btn.hidden = false;
    const img = document.createElement("img");
    img.className = "composer-pet-img";
    img.alt = "";
    img.draggable = false;
    img.decoding = "async";
    img.addEventListener("error", () => {
      if (active?.btn === btn && active.machine.getState()?.generation === nextState.generation) {
        active.machine.handleAssetError(nextState.actionId);
      }
    });
    img.src = nextState.src;
    stage.replaceChildren(img);
  }

  function leave() {
    if (!active) return;
    active.machine.destroy();
    active.btn.remove();
    active = null;
  }

  function mount(root, options = {}) {
    if (typeof document === "undefined") return null;
    const form = root?.querySelector?.(".composer form") || document.querySelector(".composer form");
    if (!form) {
      leave();
      return null;
    }
    const cid = String(options.cid || "");
    const character = normalizeCharacter(options.character);

    if (active && active.form === form && active.cid === cid && active.btn.isConnected) {
      active.machine.setCharacter(character);
      return active.btn;
    }

    leave();
    ensureGlobalListeners();

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "composer-pet";
    btn.dataset.composerPet = "";
    const stage = document.createElement("span");
    stage.className = "composer-pet-stage";
    stage.setAttribute("aria-hidden", "true");
    btn.append(stage);

    btn.addEventListener("pointerdown", (event) => {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
    });
    btn.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
    });
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      active?.machine.poke();
    });

    const machine = createStateMachine({
      character,
      isReducedMotion: checkReducedMotion,
      isHidden: checkHidden,
      onState: (nextState) => renderPetElement(btn, stage, nextState),
    });

    active = { form, cid, btn, stage, machine };
    form.prepend(btn);
    machine.start();
    return btn;
  }

  function setCharacter(character) {
    if (!active) return;
    active.machine.setCharacter(character);
  }

  if (typeof window !== "undefined") {
    window.YanlanComposerPet = Object.freeze({
      PET_CATALOG,
      IDLE_MIN_MS,
      IDLE_MAX_MS,
      STAY_IDLE_PROBABILITY,
      normalizeCharacter,
      createStateMachine,
      mount,
      setCharacter,
      leave,
      getActiveState: () => active?.machine.getState() || null,
    });
  }
})();
