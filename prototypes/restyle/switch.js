/* global document, location, localStorage, URLSearchParams */
// The restyle prototype's switcher (also ?look=home|app, the landing page's feel or the restyle's, and a jump
// between home.html and the app): the new styling or today's (?style=old), and the new styling's theme (?theme=).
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
  let look = read("look", "home");
  let layout = read("layout", "room");
  const onHome = location.pathname.endsWith("home.html");
  const apply = () => {
    document.getElementById("restyle").disabled = style === "old";
    if (theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.display = display;
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.look = look;
    document.documentElement.dataset.layout = layout;
    bar.querySelector("[data-k=style]").textContent =
      style === "new" ? "New style" : "Today's style";
    bar.querySelector("[data-k=theme]").textContent = theme + " theme";
    bar.querySelector("[data-k=theme]").hidden = style === "old";
    bar.querySelector("[data-k=display]").textContent = "headings: " + display;
    bar.querySelector("[data-k=display]").hidden = style === "old" || look === "home";
    bar.querySelector("[data-k=look]").textContent =
      look === "home" ? "look: home page" : "look: app";
    bar.querySelector("[data-k=look]").hidden = style === "old";
    bar.querySelector("[data-k=layout]").textContent = "page: " + layout;
    bar.querySelector("[data-k=layout]").hidden = style === "old" || onHome;
    bar.querySelector("[data-k=page]").textContent = onHome
      ? "Go to the app"
      : "Go to the home page";
    bar.querySelector("[data-k=palette]").textContent = palette + " colours";
    bar.querySelector("[data-k=palette]").hidden = style === "old";
  };
  const bar = document.createElement("div");
  bar.className = "proto-switch";
  // Styled inline, so it looks the same with either stylesheet.
  bar.style.cssText =
    "position:fixed;left:12px;right:12px;margin:0 auto;width:fit-content;bottom:14px;z-index:99;display:flex;flex-wrap:wrap;justify-content:center;gap:4px;padding:5px;border-radius:20px;background:#111;box-shadow:0 4px 16px rgba(0,0,0,.25);font:13px system-ui,sans-serif";
  const btnCss =
    "min-height:32px;padding:0 14px;border-radius:999px;border:0;background:#2a2a2a;color:#fff;cursor:pointer;font:inherit";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Prototype");
  bar.innerHTML =
    '<button data-k="style"></button><button data-k="theme"></button><button data-k="display"></button><button data-k="palette"></button><button data-k="look"></button><button data-k="layout"></button><button data-k="page"></button>';
  bar.querySelectorAll("button").forEach((b) => (b.style.cssText = btnCss));
  bar.addEventListener("click", (e) => {
    const k = e.target.dataset.k;
    if (k === "style") style = style === "new" ? "old" : "new";
    if (k === "theme") theme = { auto: "light", light: "dark", dark: "auto" }[theme];
    if (k === "display") display = { grotesk: "serif", serif: "plain", plain: "grotesk" }[display];
    if (k === "page") {
      location.href = onHome ? "findings.html" : "home.html";
      return;
    }
    if (k === "layout") layout = { room: "center", center: "left", left: "room" }[layout];
    if (k === "look") look = look === "app" ? "home" : "app";
    if (k === "palette") palette = palette === "warm" ? "cool" : "warm";
    save("style", style);
    save("theme", theme);
    save("display", display);
    save("palette", palette);
    save("look", look);
    save("layout", layout);
    apply();
  });
  document.body.append(bar);
  apply();
})();
