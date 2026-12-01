(() => {
  "use strict";
  const number = (value) => {
    if (!Number.isSafeInteger(value) || value < 0) return "—";
    return value >= 1000 ? +(value / 1000).toFixed(1) + "k" : String(value);
  };
  const creditsLabel = (value) => {
    if (typeof value === "string" && value.trim() !== "") return `${value.trim()} Credits`;
    if (typeof value === "number" && Number.isFinite(value)) return `${value} Credits`;
    return "Credits 未提供";
  };
  const elapsedLabel = (ms) =>
    typeof ms === "number" && Number.isFinite(ms) && ms >= 0
      ? `${(ms / 1000).toFixed(1)}s`
      : "";
  const format = (usage) => {
    if (usage?.provider === "kiro-cli") {
      const c = creditsLabel(usage.credits);
      const e = elapsedLabel(usage.runtime_elapsed_ms);
      return e ? `${c} · ${e}` : c;
    }
    return `↑${number(usage?.input_tokens)} tokens ↓${number(usage?.output_tokens)} tokens ${number(usage?.cache_read_tokens)} cache read`;
  };
  function timestamp(value) {
    if (!value) return "";const d = new Date(value);if (!Number.isFinite(d.getTime())) return "";
    const pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}.${pad(d.getMonth()+1)}.${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
  }
  function footer(article, usage, createdAt, showUsage = true) {
    let root = article.querySelector(".reply-footer");
    if (!root) {
      root = document.createElement("div");
      root.className = "reply-footer";
      article.append(root);
    }
    let meta = root.querySelector(".reply-meta");
    if (!meta) { meta = document.createElement("span");meta.className = "reply-meta";root.prepend(meta); }
    let label = root.querySelector(".reply-usage");
    if (showUsage) {
    if (!label) {
      label = document.createElement("small");
      label.className = "reply-usage";
      meta.prepend(label);
    }
    label.textContent = format(usage);
    if (usage?.provider === "kiro-cli") {
      label.title =
        usage?.credits != null && usage?.credits !== ""
          ? "Kiro CLI 报告的本轮 Credits 用量与运行时长"
          : "Kiro CLI 未提供本轮 Credits，不作估算或反推";
    } else {
      label.title =
        usage?.accuracy === "estimated"
          ? "供应商估算用量；— 表示未提供"
          : "供应商报告用量；— 表示未提供，不代表零";
      if (usage?.derived_fields?.includes("input_tokens"))
        label.title += "；输入为未缓存＋缓存读取＋缓存写入的总量，缓存读取为其中一部分";
      if (usage?.accuracy === "estimated")
        label.textContent = "≈ " + label.textContent;
    }
    } else label?.remove();
    let time = root.querySelector(".reply-time");
    if (createdAt && timestamp(createdAt)) {
      if (!time) { time = document.createElement("time");time.className = "reply-time";meta.append(time); }
      time.dateTime = createdAt;time.textContent = timestamp(createdAt);
    }
    return root;
  }
  window.YanlanReplyUsage = Object.freeze({ format, footer, timestamp });
})();
