(() => {
  let pending = null, busy = false, installed = false;
  const standalone = window.matchMedia("(display-mode: standalone)");
  const isInstalled = () => installed || standalone.matches || navigator.standalone === true;
  function refresh(message) {
    const button = document.querySelector("[data-pwa-install]");
    if (!button) return;
    button.disabled = busy || isInstalled();
    button.textContent = isInstalled() ? "已在小屋应用中" : busy ? "正在打开安装…" : "安装到桌面";
    if (message) document.querySelector("[data-pwa-status]").textContent = message;
  }
  window.YanlanInstall = { refresh };
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    pending = event;
    refresh("可以将檐岚安装到桌面，随时回到小屋。");
  });
  window.addEventListener("appinstalled", () => {
    installed = true;
    pending = null;
    refresh("已经安装，可以从桌面打开檐岚。");
  });
  standalone.addEventListener("change", () => refresh());
  document.addEventListener("click", async (event) => {
    if (!event.target.closest("[data-pwa-install]") || busy || isInstalled()) return;
    if (!pending) {
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      refresh(ios
        ? "请在 Safari 打开本站，点「分享」→「添加到主屏幕」→「添加」。"
        : "请打开浏览器菜单，选择「安装应用」或「添加到主屏幕」。若没有此选项，请使用最新版 Chrome、Edge 或 Safari；已经安装时可直接从桌面打开。");
      return;
    }
    const prompt = pending;
    pending = null;
    busy = true;
    refresh();
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      refresh(choice.outcome === "accepted" ? "已提交安装，请按浏览器提示完成。" : "已取消安装，仍可继续在浏览器使用。");
    } catch {
      refresh("暂时无法打开安装窗口，请从浏览器菜单安装，或刷新后重试。");
    } finally {
      busy = false;
      refresh();
    }
  });
  if (window.isSecureContext && "serviceWorker" in navigator)
    navigator.serviceWorker.register("/pwa/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {
      refresh("浏览器暂未启用应用安装，仍可正常在线使用檐岚。");
    });
})();
