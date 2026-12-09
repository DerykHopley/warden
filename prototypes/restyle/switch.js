/* global document, location, localStorage, URLSearchParams */
// The restyle prototype's switcher: the new styling or today's (?style=old), and the new styling's theme (?theme=).
// Each page is a snapshot of the real dashboard (main, Acme's demo seed, signed in as its Admin), with its script
// removed, so nothing on it does anything: this compares looks only.
(function () {
  const q = new URLSearchParams(location.search);
  const read = (k, d) => {
    try {
      return q.get(k) || localStorage.getItem("restyle-" + k) || d;
    } catch {
      return q.get(k) || d;
    }
  };
  const save = (k, v) => {
    try {
      localStorage.setItem("restyle-" + k, v);
    } catch {
      /* private window: the choice lasts for this page only */
    }
  };
  let style = read("style", "new");
  let theme = read("theme", "auto");
  let display = read("display", "grotesk");
  let palette = read("palette", "warm");
  const apply = () => {
    document.getElementById("restyle").disabled = style === "old";
    if (theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.display = display;
    document.documentElement.dataset.palette = palette;
    bar.querySelector("[data-k=style]").textContent =
      style === "new" ? "New style" : "Today's style";
    bar.querySelector("[data-k=theme]").textContent = theme + " theme";
    bar.querySelector("[data-k=theme]").hidden = style === "old";
    bar.querySelector("[data-k=display]").textContent = "headings: " + display;
    bar.querySelector("[data-k=display]").hidden = style === "old";
    bar.querySelector("[data-k=palette]").textContent = palette + " colours";
    bar.querySelector("[data-k=palette]").hidden = style === "old";
  };
  const bar = document.createElement("div");
  bar.className = "proto-switch";
  // Styled inline, so it looks the same with either stylesheet.
  bar.style.cssText =
    "position:fixed;left:50%;transform:translateX(-50%);bottom:14px;z-index:99;display:flex;gap:4px;padding:5px;border-radius:999px;background:#111;box-shadow:0 4px 16px rgba(0,0,0,.25);font:13px system-ui,sans-serif";
  const btnCss =
    "min-height:32px;padding:0 14px;border-radius:999px;border:0;background:#2a2a2a;color:#fff;cursor:pointer;font:inherit";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Prototype");
  bar.innerHTML =
    '<button data-k="style"></button><button data-k="theme"></button><button data-k="display"></button><button data-k="palette"></button>';
  bar.querySelectorAll("button").forEach((b) => (b.style.cssText = btnCss));
  bar.addEventListener("click", (e) => {
    const k = e.target.dataset.k;
    if (k === "style") style = style === "new" ? "old" : "new";
    if (k === "theme") theme = { auto: "light", light: "dark", dark: "auto" }[theme];
    if (k === "display") display = { grotesk: "serif", serif: "plain", plain: "grotesk" }[display];
    if (k === "palette") palette = palette === "warm" ? "cool" : "warm";
    save("style", style);
    save("theme", theme);
    save("display", display);
    save("palette", palette);
    apply();
  });
  document.body.append(bar);
  apply();
})();
