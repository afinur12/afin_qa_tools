/* Dark palette picker (sidebar). The palette is an attribute on <html>
   (data-palette), applied before paint by the inline script in base.html;
   Graphite is the original look and carries no attribute. Choosing a palette
   while the light theme is on switches to dark, since that is what you are
   asking to see. */
(function () {
  var KEY = "qa-toolbox:palette";
  var THEME_KEY = "qa-toolbox:theme";
  var root = document.documentElement;
  var picker = document.querySelector("[data-palette-picker]");
  if (!picker) return;
  var toggle = picker.querySelector("[data-palette-toggle]");
  var pop = picker.querySelector("[data-palette-pop]");
  var options = Array.prototype.slice.call(pop.querySelectorAll("[data-palette]"));
  var DEFAULT = "graphite";
  // The sidebar is its own stacking context, so the menu lives on <body> to
  // sit above the page content.
  document.body.appendChild(pop);

  function current() { return root.getAttribute("data-palette") || DEFAULT; }

  function mark() {
    options.forEach(function (o) { o.setAttribute("aria-checked", String(o.dataset.palette === current())); });
  }

  function place() {
    var r = toggle.getBoundingClientRect();
    pop.style.left = Math.round(r.right + 10) + "px";
    pop.style.bottom = Math.max(8, Math.round(window.innerHeight - r.bottom - 4)) + "px";
  }

  function open() {
    mark(); place();
    pop.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
  }
  function close() {
    pop.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  }

  function choose(id) {
    if (id === DEFAULT) root.removeAttribute("data-palette"); else root.setAttribute("data-palette", id);
    try { localStorage.setItem(KEY, id === DEFAULT ? "" : id); } catch (e) { /* not persisted */ }
    if (root.getAttribute("data-theme") !== "dark") {
      root.setAttribute("data-theme", "dark");
      try { localStorage.setItem(THEME_KEY, "dark"); } catch (e) { /* not persisted */ }
      document.dispatchEvent(new CustomEvent("qa:themechange"));
    }
    mark();
  }

  toggle.addEventListener("click", function (e) {
    e.stopPropagation();
    if (pop.hidden) open(); else close();
  });
  pop.addEventListener("click", function (e) {
    var o = e.target.closest("[data-palette]");
    if (o) choose(o.dataset.palette);
  });
  document.addEventListener("click", function (e) { if (!pop.hidden && !picker.contains(e.target) && !pop.contains(e.target)) close(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !pop.hidden) { close(); toggle.focus(); } });
  window.addEventListener("resize", function () { if (!pop.hidden) place(); });
  mark();
})();
