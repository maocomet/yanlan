(() => {
  "use strict";
  const number = (value) => {
    if (!Number.isSafeInteger(value) || value < 0) return "—";
    return value >= 1000 ? +(value / 1000).toFixed(1) + "k" : String(value);
  };
  const format = (usage) =>
    `↑${number(usage?.input_tokens)} tokens ↓${number(usage?.output_tokens)} tokens ${number(usage?.cache_read_tokens)} cache read`;
  function footer(article, usage) {
    let root = article.querySelector(".reply-footer");
    if (!root) {
      root = document.createElement("div");
      root.className = "reply-footer";
      article.append(root);
    }
    let label = root.querySelector(".reply-usage");
    if (!label) {
      label = document.createElement("small");
      label.className = "reply-usage";
      root.prepend(label);
    }
    label.textContent = format(usage);
    label.title =
      usage?.accuracy === "estimated"
        ? "供应商估算用量；— 表示未提供"
        : "供应商报告用量；— 表示未提供，不代表零";
    if (usage?.derived_fields?.includes("input_tokens"))
      label.title += "；输入为未缓存＋缓存读取＋缓存写入的总量，缓存读取为其中一部分";
    if (usage?.accuracy === "estimated")
      label.textContent = "≈ " + label.textContent;
    return root;
  }
  window.YanlanReplyUsage = Object.freeze({ format, footer });
})();
