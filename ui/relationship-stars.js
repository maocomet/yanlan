/* Data contract: [{id, data:{name,...}, owner:'ASSISTANT'|'USER'}]. No data writes. */
(() => {
  "use strict";
  const ns = "http://www.w3.org/2000/svg";
  const hash = (s) =>
    [...String(s)].reduce(
      (h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0,
      2166136261,
    );
  function layout(people) {
    // Deterministic best-candidate packing, stable for a given page of IDs.
    const placed = [];
    for (const person of [...people].sort((a, b) => a.id.localeCompare(b.id))) {
      let seed = hash(person.id),
        best,
        score = -1;
      const random = () =>
        (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
      for (let n = 0; n < 100; n++) {
        const p = { x: 10 + random() * 80, y: 11 + random() * 78 };
        const center = Math.hypot(p.x - 50, p.y - 49);
        if (center < 19) continue;
        const distance = Math.min(
          28,
          ...placed.map((q) => Math.hypot(p.x - q.x, (p.y - q.y) * 1.2)),
        );
        if (distance > score) {
          score = distance;
          best = p;
        }
      }
      placed.push({
        ...best,
        id: person.id,
        size: 2.1 + random() * 1.6,
        delay: random() * -8,
      });
    }
    return placed;
  }
  function mount(
    root,
    people,
    { owner = "ASSISTANT", onSelect = () => {}, onSwipe = () => {} } = {},
  ) {
    root.classList.add("relationship-stars");
    root.dataset.owner = owner;
    root.innerHTML =
      '<svg class="star-dust" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"></svg><svg class="relationship-center" viewBox="0 0 80 80" aria-hidden="true"><path d="M40 9L48 29 70 31 54 47 59 70 39 58 18 69 23 46 8 31 31 28Z"/><path class="pencil-echo" d="M39 10L49 28 69 32 53 47 58 68 40 57 20 68 24 45 9 32 30 29Z"/></svg>';
    const dust = root.querySelector(".star-dust");
    for (let i = 0; i < 32; i++) {
      const dot = document.createElementNS(ns, "circle");
      dot.setAttribute("cx", String((i * 37.23 + 7) % 100));
      dot.setAttribute("cy", String((i * 61.91 + 3) % 100));
      dot.setAttribute("r", String(0.08 + (i % 3) * 0.025));
      dust.append(dot);
    }
    const points = layout(people);
    for (const p of points) {
      const person = people.find((x) => x.id === p.id),
        button = document.createElement("button");
      button.type = "button";
      button.className = "relationship-person";
      button.dataset.person = p.id;
      button.setAttribute("aria-label", person.data?.name || "查看人物");
      button.style.left = p.x + "%";
      button.style.top = p.y + "%";
      button.style.setProperty("--point-size", p.size + "px");
      button.style.setProperty("--point-delay", p.delay + "s");
      button.innerHTML = '<span aria-hidden="true"></span>';
      button.onclick = () => {
        root
          .querySelectorAll(".relationship-person")
          .forEach((x) => x.classList.toggle("selected", x === button));
        onSelect(person);
      };
      root.append(button);
    }
    let start = null;
    root.onpointerdown = (e) => {
      if (e.target.closest("button")) return;
      start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    };
    root.onpointerup = (e) => {
      if (!start || start.id !== e.pointerId) return;
      const dx = e.clientX - start.x,
        dy = e.clientY - start.y;
      start = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4)
        onSwipe(dx > 0 ? "right" : "left");
    };
    root.onpointercancel = () => {
      start = null;
    };
    root.tabIndex = 0;
    root.setAttribute("role", "group");
    root.setAttribute(
      "aria-label",
      owner === "USER"
        ? "猫猫的关系星图，左箭头返回"
        : "伙伴的关系星图，右箭头切换",
    );
    root.onkeydown = (e) => {
      if (e.target !== root) return;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        onSwipe(e.key === "ArrowRight" ? "right" : "left");
      }
    };
    return points;
  }
  function mountPager(
    viewport,
    people,
    { owner = "ASSISTANT", onSelect = () => {}, onChange = () => {} } = {},
  ) {
    viewport.classList.add("ocean-carousel");
    viewport.innerHTML = '<div class="ocean-strip"></div>';
    const strip = viewport.firstElementChild,
      panes = {};
    let index = owner === "USER" ? 1 : 0,
      drag = null,
      suppress = false,
      settling = false;
    const place = (x, animated = false) => {
      strip.style.transition =
        animated && !matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "transform 300ms cubic-bezier(.22,.8,.28,1)"
          : "none";
      strip.style.transform = `translate3d(${x}px,0,0)`;
    };
    const position = () => -(1 - index) * viewport.clientWidth;
    function select(next) {
      if (settling) return;
      const changed = next !== index;
      index = next;
      settling = true;
      place(position(), true);
      for (const [key, pane] of Object.entries(panes))
        pane.inert = (key === "USER" ? 1 : 0) !== index;
      setTimeout(() => {
        settling = false;
        if (changed) onChange(index === 1 ? "USER" : "ASSISTANT");
      }, 310);
    }
    for (const key of ["USER", "ASSISTANT"]) {
      const pane = document.createElement("div");
      pane.className = "ocean-graph";
      strip.append(pane);
      panes[key] = pane;
      mount(
        pane,
        people.filter((p) => p.owner === key),
        {
          owner: key,
          onSelect,
          onSwipe: (direction) => select(direction === "right" ? 1 : 0),
        },
      );
      pane.inert = key !== owner;
    }
    place(position());
    viewport.onpointerdown = (e) => {
      if (e.button !== 0 || settling) return;
      drag = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        moving: false,
        origin: position(),
      };
    };
    viewport.onpointermove = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (!drag.moving) {
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
          drag = null;
          return;
        }
        if (Math.abs(dx) < 8) return;
        drag.moving = true;
        viewport.setPointerCapture(e.pointerId);
        suppress = true;
      }
      place(Math.max(-viewport.clientWidth, Math.min(0, drag.origin + dx)));
    };
    viewport.onpointerup = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x,
        moving = drag.moving;
      drag = null;
      if (!moving) return;
      const next =
        index === 0 && dx > viewport.clientWidth / 2
          ? 1
          : index === 1 && dx < -viewport.clientWidth / 2
            ? 0
            : index;
      select(next);
      setTimeout(() => (suppress = false), 350);
    };
    viewport.onpointercancel = () => {
      drag = null;
      place(position(), true);
      setTimeout(() => (suppress = false), 350);
    };
    viewport.addEventListener(
      "click",
      (e) => {
        if (suppress) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true,
    );
    const observer = new ResizeObserver(() => {
      if (!drag && !settling) place(position());
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }
  window.YanlanRelationshipStars = Object.freeze({ mount, layout, mountPager });
})();
