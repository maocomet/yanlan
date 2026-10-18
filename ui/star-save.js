/* A complete right-to-left gesture is the only pointer commit. */
(() => {
  "use strict";
  function mount(root, onComplete) {
    root.innerHTML =
      '<div class="star-save" role="slider" tabindex="0" aria-label="从右向左拉过三颗星保存，键盘左箭头移动，完成后回车" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="save-track"></span><span class="save-trace"></span><span class="save-star" style="left:0%">✧</span><span class="save-star" style="left:50%">✧</span><span class="save-star" style="left:100%">✧</span><span class="save-handle" aria-hidden="true">✧</span></div><span class="save-caption">向左拉完，保存这一页</span>';
    const rail = root.querySelector(".star-save");
    let progress = 0,
      drag = null,
      busy = false;
    function paint(p) {
      progress = Math.max(0, Math.min(1, p));
      rail.style.setProperty("--save-progress", progress);
      rail.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
      rail
        .querySelectorAll(".save-star")
        .forEach((n, i) =>
          n.classList.toggle("lit", progress > 0 && progress >= 1 - i * 0.5),
        );
    }
    async function commit() {
      if (progress < 1 || busy) return;
      busy = true;
      rail.setAttribute("aria-disabled", "true");
      try {
        await onComplete();
      } finally {
        busy = false;
        if (rail.isConnected) {
          paint(0);
          rail.setAttribute("aria-disabled", "false");
        }
      }
    }
    rail.onpointerdown = (e) => {
      if (busy || e.button !== 0) return;
      const box = rail.getBoundingClientRect();
      if (e.clientX < box.right - 28) return;
      drag = { id: e.pointerId, box };
      rail.setPointerCapture(e.pointerId);
      paint(0);
    };
    rail.onpointermove = (e) => {
      if (drag?.id !== e.pointerId) return;
      paint((drag.box.right - 12 - e.clientX) / Math.max(1, drag.box.width - 24));
    };
    rail.onpointerup = (e) => {
      if (drag?.id !== e.pointerId) return;
      paint((drag.box.right - 12 - e.clientX) / Math.max(1, drag.box.width - 24));
      const full =
        e.clientX <= drag.box.left + 14 &&
        progress >= 0.99 &&
        Math.abs(e.clientY - (drag.box.top + drag.box.height / 2)) <= 44;
      drag = null;
      if (full) {
        paint(1);
        void commit();
      } else paint(0);
    };
    rail.onpointercancel = () => {
      drag = null;
      paint(0);
    };
    rail.onlostpointercapture = (e) => {
      if (e.target !== rail) return;
      if (drag) {
        drag = null;
        paint(0);
      }
    };
    rail.onkeydown = (e) => {
      if (busy) return;
      if (
        ["ArrowLeft", "ArrowRight", "Home", "End", "Enter", " "].includes(e.key)
      )
        e.preventDefault();
      if (e.key === "ArrowLeft") paint(Math.round((progress + 0.1) * 10) / 10);
      if (e.key === "ArrowRight") paint(Math.round((progress - 0.1) * 10) / 10);
      if (e.key === "Home") paint(0);
      if (e.key === "End") paint(1);
      if ((e.key === "Enter" || e.key === " ") && progress === 1) void commit();
    };
    paint(0);
    return () => {
      drag = null;
    };
  }
  window.YanlanStarSave = Object.freeze({ mount });
})();
