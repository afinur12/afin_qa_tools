/* Live per-step check chips (step name / expected result / test data /
   screenshot). Server renders the first state (app/step_checks.py); this
   recomputes it from the DOM whenever the user types or data/screenshot
   tiles come and go. Keep the "before" rule identical to the Python one. */
(function (root) {
  var BEFORE = /\bbefore\b/i;

  function stepChecks(f) {
    var wantsData = BEFORE.test(f.stepText || "");
    return {
      name: { ok: !!(f.stepText || "").trim(), na: false },
      expected: { ok: !!(f.expected || "").trim(), na: false },
      data: { ok: f.dataCount > 0, na: !wantsData },
      shot: { ok: f.shotCount > 0, na: false },
    };
  }

  function tip(kind, state, f) {
    if (kind === "name") return state.ok ? "Step name" : "Step name: missing";
    if (kind === "expected") return state.ok ? "Expected result" : "Expected result: missing";
    if (kind === "data") {
      if (state.na && !state.ok) return "Test data: not required";
      return state.ok ? "Test data: " + f.dataCount : "Test data: missing (before step)";
    }
    return f.shotCount ? "Screenshots: " + f.shotCount : "Screenshot: missing";
  }

  var api = { stepChecks: stepChecks, BEFORE: BEFORE };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; return; }

  function read(step) {
    var text = step.querySelector('input[name="step_text"]');
    var expected = step.querySelector('textarea[name="expected_result"]');
    var dataCount = 0;
    step.querySelectorAll('.step-data-block [name="value"]').forEach(function (el) {
      if ((el.value || "").trim()) dataCount++;
    });
    var shotCount = step.querySelectorAll(".shots .shot:not(.is-uploading):not(.is-failed)").length;
    return {
      stepText: text ? text.value : "",
      expected: expected ? expected.value : "",
      dataCount: dataCount,
      shotCount: shotCount,
    };
  }

  // Card view's glance: expected-result line + first two screenshots.
  function refreshGlance(step, f) {
    var exp = step.querySelector("[data-glance-exp]");
    if (exp) {
      var text = (f.expected || "").trim();
      exp.textContent = text || "No expected result yet";
      exp.classList.toggle("is-empty", !text);
    }
    var shots = step.querySelector("[data-glance-shots]");
    if (!shots) return;
    var srcs = [];
    step.querySelectorAll(".shots .shot:not(.is-uploading):not(.is-failed) img").forEach(function (img) {
      if (srcs.length < 2) srcs.push(img.getAttribute("src"));
    });
    var key = srcs.join("|");
    if (shots.dataset.key === key) return;
    shots.dataset.key = key;
    shots.textContent = "";
    shots.classList.toggle("is-empty", !srcs.length);
    if (!srcs.length) { shots.textContent = "No screenshot yet"; return; }
    srcs.forEach(function (src) {
      var img = document.createElement("img");
      img.src = src; img.alt = "";
      shots.appendChild(img);
    });
  }

  function refresh(step) {
    var box = step.querySelector("[data-step-checks]");
    if (!box) return;
    var f = read(step);
    refreshGlance(step, f);
    var states = stepChecks(f);
    box.querySelectorAll("[data-check]").forEach(function (chip) {
      var kind = chip.getAttribute("data-check");
      var st = states[kind];
      chip.classList.toggle("is-ok", st.ok);
      chip.classList.toggle("is-missing", !st.ok && !st.na);
      chip.classList.toggle("is-na", st.na && !st.ok);
      var t = tip(kind, st, f);
      chip.setAttribute("title", t);
      chip.setAttribute("aria-label", t);
    });
  }

  var queued = new Set();
  function schedule(step) {
    if (!step || queued.has(step)) return;
    queued.add(step);
    requestAnimationFrame(function () { queued.delete(step); refresh(step); });
  }

  function onEdit(event) {
    var step = event.target.closest && event.target.closest(".step");
    if (step) schedule(step);
  }

  document.addEventListener("input", onEdit);
  document.addEventListener("change", onEdit);
  new MutationObserver(function (records) {
    records.forEach(function (r) {
      var step = r.target.closest ? r.target.closest(".step") : r.target.parentElement && r.target.parentElement.closest(".step");
      if (step) schedule(step);
    });
  }).observe(document.body, { childList: true, subtree: true });
  document.querySelectorAll(".step").forEach(refresh);
})(this);
