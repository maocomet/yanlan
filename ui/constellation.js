(() => {
  "use strict";
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let choice;
  try {
    choice = localStorage.getItem("yanlan.reduce-motion");
  } catch {}
  document.documentElement.dataset.reducedMotion = String(
    choice === "true" || reduced.matches,
  );
  const stars = document.createElement("div");
  stars.className = "constellation-stars";
  stars.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 36; i++) {
    const s = document.createElement("i");
    s.style.left = `${(i * 37.73) % 100}%`;
    s.style.top = `${(i * 23.61) % 100}%`;
    s.style.animationDelay = `-${i % 7}s`;
    stars.append(s);
  }
  document.body.prepend(stars);
  const intro = document.createElement("div");
  intro.className = "constellation-intro";
  intro.setAttribute("role", "status");
  intro.setAttribute("aria-label", "檐岚，正在进入星空");
  intro.innerHTML =
    '<div class="intro-mark"><div class="intro-orbit"><span>✧</span></div><div class="intro-title">檐岚</div><p class="intro-caption">檐下有风 · 心中有星</p></div><button class="intro-skip" type="button">进入星空</button>';
  document.body.append(intro);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    intro.classList.add("leaving");
    setTimeout(() => intro.remove(), 500);
  };
  intro.addEventListener("click", close);
  setTimeout(
    close,
    document.documentElement.dataset.reducedMotion === "true" ? 100 : 1600,
  );
  const motion = document.createElement("button");
  motion.type = "button";
  motion.className = "v03-motion";
  motion.textContent = "✧ 动效";
  motion.setAttribute("aria-label", "减少动态效果");
  motion.setAttribute(
    "aria-pressed",
    document.documentElement.dataset.reducedMotion,
  );
  motion.onclick = () => {
    const v = document.documentElement.dataset.reducedMotion !== "true";
    document.documentElement.dataset.reducedMotion = String(v);
    motion.setAttribute("aria-pressed", String(v));
    try {
      localStorage.setItem("yanlan.reduce-motion", String(v));
    } catch {}
  };
  document.querySelector(".app")?.append(motion);
  document.addEventListener("visibilitychange", () => {
    stars.style.display = document.hidden ? "none" : "";
  });
})();
