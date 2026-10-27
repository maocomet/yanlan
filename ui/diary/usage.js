/* No content or keystrokes are collected; only bounded active time intervals. */
(() => {
  class DiaryUsage {
    constructor({ api, changed, now = () => Date.now() }) {
      this.api = api;
      this.changed = changed;
      this.now = now;
      this.lastInput = now();
      this.cursor = null;
      this.running = false;
      this.busy = false;
      this.value = null;
      this.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    }
    active() {
      return (
        document.visibilityState === "visible" &&
        this.now() - this.lastInput < 300000
      );
    }
    async refresh() {
      const data = await this.api(
        "/me/usage/today?timezone=" + encodeURIComponent(this.timezone),
      );
      this.value = data.usage;
      this.changed(this.value);
    }
    async flush() {
      if (!this.running || this.busy) return;
      const end = Math.floor(
          Math.min(this.now(), this.lastInput + 300000) / 1000,
        ),
        start = this.cursor;
      this.cursor = this.active() ? Math.floor(this.now() / 1000) : null;
      if (start === null || end <= start || end - start > 45) return;
      this.busy = true;
      try {
        await this.api("/me/usage/heartbeat", {
          method: "POST",
          body: { started_at: start, ended_at: end },
        });
        await this.refresh();
      } catch {
        this.value = null;
        this.changed(null);
      } finally {
        this.busy = false;
      }
    }
    start() {
      if (this.running) return;
      this.running = true;
      this.cursor = this.active() ? Math.floor(this.now() / 1000) : null;
      this.input = () => {
        this.lastInput = this.now();
        if (this.cursor === null && this.active())
          this.cursor = Math.floor(this.now() / 1000);
      };
      this.visibility = () => {
        void this.flush();
        if (this.active()) {
          this.cursor = Math.floor(this.now() / 1000);
          void this.refresh().catch(() => {
            this.value = null;
            this.changed(null);
          });
        }
      };
      this.events = ["pointerdown", "keydown", "input", "scroll"];
      this.events.forEach((e) =>
        document.addEventListener(e, this.input, {
          passive: true,
          capture: true,
        }),
      );
      document.addEventListener("visibilitychange", this.visibility);
      this.timer = setInterval(() => void this.flush(), 15000);
      void this.refresh().catch(() => this.changed(null));
    }
    stop() {
      this.running = false;
      clearInterval(this.timer);
      this.events?.forEach((e) =>
        document.removeEventListener(e, this.input, true),
      );
      document.removeEventListener("visibilitychange", this.visibility);
      this.cursor = null;
      this.value = null;
    }
    label() {
      if (!this.value) return "今天在檐岚 <small>使用时长暂时无法读取</small>";
      const minutes = Math.floor(this.value.seconds / 60);
      return `今天在檐岚 <span>${minutes < 1 ? "不足 1 分钟" : minutes < 60 ? minutes + " 分钟" : Math.floor(minutes / 60) + " 小时 " + (minutes % 60) + " 分钟"}</span>`;
    }
  }
  window.YanlanDiaryUsage = DiaryUsage;
})();
