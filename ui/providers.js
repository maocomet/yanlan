(() => {
  "use strict";
  const section = document.querySelector(
    "#scr-settings .settings-scroll>.settings-section",
  );
  if (!section) return;
  const title = section.querySelector(".settings-section-title");
  const heading = document.createElement("div");
  heading.className = "provider-heading";
  title.before(heading);
  heading.append(title);
  const add = document.createElement("button");
  add.type = "button";
  add.className = "provider-plus";
  add.textContent = "＋";
  add.setAttribute("aria-label", "添加 API 提供商");
  heading.append(add);
  const target = document.createElement("div");
  target.className = "provider-custom";
  target.id = "customProviderSettings";
  section.querySelector(".settings-card").append(target);
  let pending = false;
  async function refresh() {
    if (pending || !window.YanlanGate6?.state.authenticated) return;
    if (
      target.querySelector("[data-provider]") &&
      !target.querySelector("[data-provider]").hidden
    )
      return;
    pending = true;
    try {
      await window.YanlanV03?.renderProviders(target, true);
    } catch (error) {
      window.showToast?.(error.message);
    } finally {
      pending = false;
    }
  }
  add.onclick = async () => {
    if (!window.YanlanGate6?.state.authenticated) return;
    if (!target.querySelector("[data-provider]")) await refresh();
    const form = target.querySelector("[data-provider]");
    if (form) {
      form.hidden = false;
      target.querySelector("h2").hidden = false;
      form.scrollIntoView({
        behavior:
          document.documentElement.dataset.reducedMotion === "true"
            ? "auto"
            : "smooth",
        block: "start",
      });
      form.querySelector("input").focus();
    }
  };
  function clearPrivateState() {
    target.querySelectorAll("input[type=password]").forEach((input) => {
      input.value = "";
    });
    target.replaceChildren();
  }
  const shortcuts = document.createElement("div");
  shortcuts.className = "settings-shortcuts";
  shortcuts.innerHTML =
    '<button type="button" data-gallery>头像图库 ›</button><button type="button" data-themes>主题 ›</button>';
  section.parentElement.append(shortcuts);
  shortcuts.querySelector("[data-gallery]").onclick = () =>
    window.openScreen("scr-gallery");
  shortcuts.querySelector("[data-themes]").onclick = () =>
    window.openScreen("scr-themes");
  window.YanlanProviders = Object.freeze({ refresh, clearPrivateState });
  void refresh();
})();
