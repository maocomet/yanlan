/* Paper-page controls. Values remain ephemeral and use each page's existing save path. */
(() => {
  "use strict";
  const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
  const button=(text,run,cls)=>{const b=node('button',text,cls);b.type='button';b.onclick=run;return b;};
  // A single source of selection state, with native details navigation and keyboard radios.
  function choice(root, label, values, initial) {
    const inline = window.YanlanTheme?.inline;
    if (root.closest(".anchored-body") && inline?.choice) return inline.choice(root, label, values, initial);
    const d = node("details", undefined, "paper-choice"),
      summary = node("summary"), group = node("div", undefined, "paper-choices");
    d.name = "paper-plan-choices";
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", label);
    let value = initial ?? "";
    const options = values.map(([v, text]) => {
      const b = button(text, () => {
        const changed = value !== v;
        d.value = v;
        d.open = false;
        summary.focus();
        if (changed) d.dispatchEvent(new Event("change", { bubbles: true }));
      }, "quiet paper-option");
      b.setAttribute("role", "radio");
      b.setAttribute("aria-label", text);
      b.dataset.value = v;
      group.append(b);
      return b;
    });
    function paint() {
      summary.textContent = label + " · " + (values.find(([v]) => v === value)?.[1] || "请选择");
      options.forEach((b, i) => {
        b.setAttribute("aria-checked", String(values[i][0] === value));
        b.tabIndex = values[i][0] === value || (!values.some(([v]) => v === value) && i === 0) ? 0 : -1;
      });
    }
    Object.defineProperty(d, "value", { get: () => value, set: (v) => { value = v; paint(); } });
    group.onkeydown = (e) => {
      if (e.key === "Escape") { e.preventDefault(); d.open = false; summary.focus(); return; }
      const index = options.indexOf(document.activeElement);
      if (index < 0 || !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : (index + (["ArrowUp", "ArrowLeft"].includes(e.key) ? -1 : 1) + options.length) % options.length;
      value = values[next][0]; paint(); options[next].focus();
      d.dispatchEvent(new Event("change", { bubbles: true }));
    };
    if (!values.length) group.append(node("p", "暂无可选择的聊天", "fineprint"));
    d.append(summary, group); root.append(d); paint();
    return d;
  }

  function fold(root,label,open=false){
    const d=node('details',undefined,'paper-fold'),summary=node('summary',label),body=node('div',undefined,'paper-fold-body');
    d.open=open;d.append(summary,body);root.append(d);return body;
  }
  window.YanlanSettings={choice,fold};
})();
