/* List / Cards switch for the steps on the execute page. The choice is kept
   in localStorage and applied as .is-cards on every [data-steps] container
   (the layout itself is pure CSS). */
(function () {
  var KEY = "qa.stepView";
  var switchEl = document.querySelector("[data-step-view-switch]");
  if (!switchEl) return;

  function apply(view) {
    document.querySelectorAll("[data-steps]").forEach(function (box) {
      box.classList.toggle("is-cards", view === "cards");
    });
    switchEl.querySelectorAll("[data-step-view]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.dataset.stepView === view));
    });
  }

  var saved = "list";
  try { saved = localStorage.getItem(KEY) === "cards" ? "cards" : "list"; } catch (e) { /* storage off */ }
  apply(saved);

  switchEl.addEventListener("click", function (event) {
    var b = event.target.closest("[data-step-view]");
    if (!b) return;
    apply(b.dataset.stepView);
    try { localStorage.setItem(KEY, b.dataset.stepView); } catch (e) { /* storage off */ }
  });
})();
