/* Reusable native switches: visual enhancement only; persistence belongs to the host. */
(() => {
  "use strict";
  function sync(input) {
    const box = input.closest(".pencil-switch");
    if (!box) return;
    box.dataset.state = input.checked ? "on" : "off";
    box.querySelector(".switch-state").textContent = input.checked
      ? "ON"
      : "OFF";
  }
  function enhance(root = document) {
    root
      .querySelectorAll("label.switch input[type=checkbox]")
      .forEach((input) => {
        if (input.closest(".pencil-switch")) {
          sync(input);
          return;
        }
        const label = input.closest("label"),
          group = input
            .closest("details")
            ?.querySelector("summary")
            ?.textContent.trim();
        input.setAttribute("role", "switch");
        input.setAttribute(
          "aria-label",
          (group ? group + "，" : "") + label.textContent.trim(),
        );
        const wrapper = document.createElement("span");
        wrapper.className = "pencil-switch";
        input.before(wrapper);
        wrapper.append(input);
        const rail = document.createElement("span");
        rail.className = "switch-track";
        rail.setAttribute("aria-hidden", "true");
        const knob = document.createElement("span");
        knob.className = "switch-thumb";
        knob.setAttribute("aria-hidden", "true");
        const state = document.createElement("span");
        state.className = "switch-state";
        state.setAttribute("aria-hidden", "true");
        const status = document.createElement("span");
        status.className = "switch-save-status";
        status.setAttribute("role", "status");
        wrapper.append(rail, knob, state, status);
        sync(input);
        input.addEventListener("change", () => sync(input));
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter" && !event.repeat) {
            event.preventDefault();
            input.click();
          }
        });
      });
  }
  window.YanlanPencilSwitch = Object.freeze({ enhance, sync });
})();
