marks.on("clear", () => document.body.replaceChildren());
marks.on("mark", (s) => {
  const el = document.createElement("div");
  el.className = s.action;
  Object.assign(el.style, {
    left: s.x / 10 + "vw",
    top: s.y / 10 + "vh",
    width: (s.w || 0) / 10 + "vw",
    height: (s.h || 0) / 10 + "vh",
  });
  if (s.action === "line") {
    const line = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    line.setAttribute("width", "100%");
    line.setAttribute("height", "100%");
    line.innerHTML =
      '<line x2="100%" y2="100%" stroke="#267bff" stroke-width="5"/>';
    el.append(line);
  }
  document.body.append(el);
  if (s.action === "label") placeLabel(el, s);
  else if (s.text) {
    const label = document.createElement("span");
    label.dir = "auto";
    label.textContent = s.text;
    el.append(label);
    const b = label.getBoundingClientRect();
    label.style.left = Math.min(0, innerWidth - b.right - 8) + "px";
    label.style.top =
      (b.top < 0 ? 8 - b.top : Math.min(0, innerHeight - b.bottom - 8)) + "px";
  }

  const close = document.createElement("button");
  close.type = "button";
  close.className = "erase";
  close.ariaLabel = "Dismiss annotation";
  const host = el.querySelector("span") || el;
  el.append(close);
  const origin = el.getBoundingClientRect();
  const anchor = host.getBoundingClientRect();
  close.style.left = Math.max(2, anchor.x - 6) - origin.x + "px";
  close.style.top = Math.max(2, anchor.y - 6) - origin.y + "px";
  close.addEventListener("mouseenter", () => marks.hover(true));
  close.addEventListener("mouseleave", () => marks.hover(false));
  close.addEventListener("click", () => {
    el.remove();
    marks.dismiss(!document.body.querySelector("div"));
  });
});
window.addEventListener("blur", () => marks.hover(false));
