// ── Toast (brief, auto-dismissing status message) ─────────────────────────
// Originally lived only in api_client.js, for actions on that page with no
// full-page redirect to carry the usual flash-cookie message — moved here
// once Test Data's beautify button (testcases_step_data.js) needed the
// same thing on a page that mostly does use redirects+flash elsewhere.
function toast(message, kind) {
  const el = document.createElement("div");
  el.className = `toast toast--${kind || "success"}`;
  el.setAttribute("role", "status");
  el.textContent = message;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add("is-visible"));
  setTimeout(() => {
    el.classList.remove("is-visible");
    setTimeout(() => el.remove(), 250);
  }, 3200);
}

// ── Styled confirm dialog (replaces window.confirm on [data-confirm] forms) ─
let pendingConfirmForm = null;

function openConfirmDialog(message, form) {
  const dialog = document.getElementById("confirm-dialog");
  if (!dialog) {
    form.submit(); // no dialog markup on the page — degrade to submitting directly
    return;
  }
  dialog.querySelector("[data-confirm-message]").textContent = message;
  // The OK button reads "Delete" (in red) unless the form names its own
  // action with data-confirm-button="…" — e.g. "Set status".
  const ok = dialog.querySelector("[data-confirm-ok]");
  ok.textContent = form.dataset.confirmButton || "Delete";
  ok.classList.toggle("danger", !form.dataset.confirmButton);
  pendingConfirmForm = form;
  dialog.hidden = false;
  document.body.style.overflow = "hidden";
  ok.focus();
}

function closeConfirmDialog() {
  const dialog = document.getElementById("confirm-dialog");
  if (dialog) {
    dialog.hidden = true;
    document.body.style.overflow = "";
  }
  pendingConfirmForm = null;
}

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!form.matches("[data-confirm]")) return;
  if (form.dataset.confirmed === "true") return; // already approved — let it through
  event.preventDefault();
  openConfirmDialog(form.dataset.confirm, form);
});

document.addEventListener("click", (event) => {
  if (event.target.closest("[data-confirm-ok]")) {
    const form = pendingConfirmForm;
    closeConfirmDialog();
    if (form) {
      form.dataset.confirmed = "true";
      if (form.requestSubmit) form.requestSubmit();
      else form.submit();
    }
    return;
  }
  if (event.target.closest("[data-confirm-cancel]")) {
    closeConfirmDialog();
    return;
  }
  if (event.target.id === "confirm-dialog") closeConfirmDialog();
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const dialog = document.getElementById("confirm-dialog");
  if (dialog && !dialog.hidden) closeConfirmDialog();
});

// ── Flash toast (a one-shot cookie set by the server on a redirect) ─────────
(function showFlashToast() {
  const flashMatch = document.cookie.match(/(?:^|; )flash=([^;]*)/);
  if (!flashMatch) return;
  const typeMatch = document.cookie.match(/(?:^|; )flash_type=([^;]*)/);

  document.cookie = "flash=; Max-Age=0; path=/";
  document.cookie = "flash_type=; Max-Age=0; path=/";

  const toast = document.createElement("div");
  toast.className = `toast toast--${typeMatch ? typeMatch[1] : "success"}`;
  toast.setAttribute("role", "status");
  toast.textContent = decodeURIComponent(flashMatch[1]);
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("is-visible"));
  setTimeout(() => {
    toast.classList.remove("is-visible");
    setTimeout(() => toast.remove(), 250);
  }, 3200);
})();

// ── No browser autofill inside modals ────────────────────────────────────────
// Chrome's autofill dropdown (previously-typed values) is noise on fields
// like these — every value here is meant to be typed fresh, not recalled.
document.querySelectorAll("[data-modal] input, [data-modal] select, [data-modal] textarea").forEach((field) => {
  if (!field.hasAttribute("autocomplete") && field.type !== "radio" && field.type !== "checkbox") {
    field.setAttribute("autocomplete", "off");
  }
});

// ── Copy-to-clipboard for curl snippets ─────────────────────────────────────
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy]");
  if (!button) return;

  let text = button.dataset.copyText;
  if (text === undefined) {
    const block = button.closest(".code-block");
    // A note's own textarea (live, possibly unsaved edits) takes priority
    // over .code-body, an older fallback kept for any other code-block
    // that still relies on it.
    const source = block && (block.querySelector("[data-note-content]") || block.querySelector(".code-body"));
    if (!source) return;
    text = "value" in source ? source.value : source.textContent;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API needs a secure context; fall back to a hidden textarea.
    const scratch = document.createElement("textarea");
    scratch.value = text;
    scratch.setAttribute("readonly", "");
    scratch.style.position = "fixed";
    scratch.style.opacity = "0";
    document.body.appendChild(scratch);
    scratch.select();
    document.execCommand("copy");
    document.body.removeChild(scratch);
  }

  const label = button.querySelector("[data-copy-label]");
  const original = label.textContent;
  label.textContent = "Copied";
  button.classList.add("copied");
  setTimeout(() => {
    label.textContent = original;
    button.classList.remove("copied");
  }, 1400);
});

// ── Modals ──────────────────────────────────────────────────────────────────
// Triggers keep a real href to the standalone page, so the flow still works
// with JS disabled and when the server re-renders that page on a 422.
// A stack (not just "the one open modal") because a modal can itself hold
// triggers for another one (e.g. the Collections drawer's "New Collection"
// button) — Escape/Tab-trap need to act on whichever opened last, not
// whichever happens to sit first in the DOM.
let modalStack = [];

function openModal(modal, trigger) {
  modal.hidden = false;
  document.body.style.overflow = "hidden";
  modalStack.push({ modal, trigger: trigger || null });
  const field = modal.querySelector("input, select, textarea");
  if (field) field.focus();
}

function closeModal(modal) {
  modal.hidden = true;
  const index = modalStack.findIndex((entry) => entry.modal === modal);
  const trigger = index === -1 ? null : modalStack[index].trigger;
  if (index !== -1) modalStack.splice(index, 1);
  if (!modalStack.length) document.body.style.overflow = "";
  if (trigger) trigger.focus();
}

document.addEventListener("click", (event) => {
  const trigger = event.target.closest("[data-modal-open]");
  if (trigger) {
    const modal = document.getElementById(trigger.dataset.modalOpen);
    if (modal) {
      event.preventDefault();
      openModal(modal, trigger);
    }
    return;
  }

  const closer = event.target.closest("[data-modal-close]");
  if (closer) {
    const modal = closer.closest("[data-modal]");
    if (modal) closeModal(modal);
    return;
  }

  // Click on the backdrop itself (not the dialog) dismisses.
  if (event.target.matches("[data-modal]")) closeModal(event.target);
});

// A settings list row (Services, Simulate Types, ...) shows a static
// [data-row-view] block by default; a pencil button swaps it for the
// [data-row-edit] rename form in place, without a page reload. Cancel (or
// toggling again) swaps back without submitting.
document.addEventListener("click", (event) => {
  const toggle = event.target.closest("[data-row-edit-toggle]");
  if (toggle) {
    const row = toggle.closest("[data-row]");
    const view = row?.querySelector("[data-row-view]");
    const edit = row?.querySelector("[data-row-edit]");
    if (view && edit) {
      view.hidden = !view.hidden;
      edit.hidden = !edit.hidden;
      if (!edit.hidden) edit.querySelector("input")?.focus();
    }
    return;
  }

  const cancel = event.target.closest("[data-row-edit-cancel]");
  if (cancel) {
    const row = cancel.closest("[data-row]");
    const view = row?.querySelector("[data-row-view]");
    const edit = row?.querySelector("[data-row-edit]");
    if (view && edit) {
      view.hidden = false;
      edit.hidden = true;
    }
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const top = modalStack[modalStack.length - 1];
  if (top) closeModal(top.modal);
});

// Keep focus inside the topmost open dialog.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Tab") return;
  const top = modalStack[modalStack.length - 1];
  const modal = top ? top.modal : null;
  if (!modal) return;

  const focusable = modal.querySelectorAll(
    'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];

  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

// ── Autosave ────────────────────────────────────────────────────────────────
// Steps created by "+ Add Step" start empty, so anything typed into them was
// lost unless the per-step "Save" button was pressed — an exported document
// then showed blank step text and expected result. Forms marked
// [data-autosave] now persist themselves as you type. The manual submit
// button stays in the markup and is only hidden once this script runs, so the
// page still works without JS.
const SAVE_LABELS = {
  editing: "Unsaved changes",
  saving: "Saving…",
  saved: "Saved",
  error: "Not saved — retry",
};

// The indicator lives beside the form (a step block's header, a Test Data
// item's own header, or the card head for Section 1), so resolve it from
// the nearest enclosing block rather than from inside the form.
// .code-block first, not .step: Test Data's own items are .code-block
// forms nested *inside* a .step (added after the .step-first ordering
// below was written for step_text/expected_result, which has no
// .code-block ancestor at all), so checking .step first was finding and
// updating the whole step's indicator instead of the item's own — every
// Test Data autosave looked like it landed on the step header, and the
// item's own "Saved" label never changed. .code-block still correctly
// falls through to .step for a step's own fields (no .code-block ancestor
// there), and to .card for a note (no .step ancestor there either) — same
// as before, just reordered so the more specific match wins when both
// apply.
function indicatorFor(form) {
  const scope = form.closest(".code-block") || form.closest(".step") || form.closest(".card") || form;
  return scope.querySelector("[data-save-state]");
}

function setSaveState(form, state) {
  const indicator = indicatorFor(form);
  if (!indicator) return;
  indicator.textContent = SAVE_LABELS[state] || "";
  indicator.dataset.state = state;
}

async function submitAutosave(form) {
  setSaveState(form, "saving");
  // A [data-note-language] field is normally kept current by other
  // listeners (the per-keystroke one further down this file, or Test
  // Data's own blur handler in testcases_step_data.js) — recomputed here
  // too, synchronously, right before the FormData snapshot is taken, so a
  // save can never go out carrying a stale language value regardless of
  // which of those already ran (or didn't, for whatever reason) first.
  const contentField = form.querySelector("[data-note-content]");
  const languageField = form.querySelector("[data-note-language]");
  if (contentField && languageField) {
    languageField.value = detectSnippetLanguage(contentField.value) || "TEXT";
  }
  try {
    const response = await fetch(form.action, {
      method: "POST",
      body: new FormData(form),
      headers: { "X-Requested-With": "fetch" },
    });
    setSaveState(form, response.ok ? "saved" : "error");
  } catch {
    setSaveState(form, "error");
  }
}

// A named function (not an inline arrow in the forEach below) so a form
// inserted after page load — Test Data's "+ Add Data", in
// testcases_step_data.js — can get the identical wiring instead of only
// ever autosaving after its first full page reload.
function wireAutosaveForm(form) {
  form.querySelectorAll("[data-manual-save]").forEach((button) => {
    button.hidden = true;
  });

  let timer;
  form.addEventListener("input", (event) => {
    if (event.target.matches("[data-step-select]")) return; // copy-selection checkbox, not step content
    clearTimeout(timer);
    setSaveState(form, "editing");
    timer = setTimeout(() => submitAutosave(form), 700);
  });
  // Selects and date pickers commit in one gesture — save immediately.
  form.addEventListener("change", (event) => {
    if (event.target.matches("select, input[type=date]")) {
      clearTimeout(timer);
      submitAutosave(form);
    }
  });
  // Don't lose the last keystrokes if the tab is closed mid-debounce.
  form.addEventListener("focusout", () => {
    if (indicatorFor(form)?.dataset.state === "editing") {
      clearTimeout(timer);
      submitAutosave(form);
    }
  });
}

document.querySelectorAll("form[data-autosave]").forEach(wireAutosaveForm);

// ── Keep the scroll position across full-page form posts ────────────────────
// Adding a step or a section posts and redirects, which used to drop the
// viewport back at the top of a long execution page. Stash the offset on
// submit and put it back after the reload.
const SCROLL_KEY = `qa-toolbox:scroll:${location.pathname}`;

if ("scrollRestoration" in history) {
  history.scrollRestoration = "manual";
}

document.addEventListener("submit", (event) => {
  // Autosave posts via fetch and never reloads, so it needs no stashing.
  if (event.target.matches("form[data-autosave]")) return;
  try {
    sessionStorage.setItem(SCROLL_KEY, String(window.scrollY));
  } catch {
    /* private mode or storage disabled — scroll just won't be restored */
  }
});

(function restoreScroll() {
  let saved = null;
  try {
    saved = sessionStorage.getItem(SCROLL_KEY);
    if (saved !== null) sessionStorage.removeItem(SCROLL_KEY);
  } catch {
    return;
  }
  if (saved === null) return;

  const target = parseInt(saved, 10);
  if (Number.isNaN(target)) return;

  // Run once now and once after load: images and fonts settling can change
  // the document height between the two.
  const apply = () => window.scrollTo(0, target);
  requestAnimationFrame(apply);
  window.addEventListener("load", () => requestAnimationFrame(apply), { once: true });
})();

// ── Drag to reorder (sections, steps, and subtasks) ─────────────────────────
// Shared by the test case execution page, the prebuilt template editor, and
// the story page's per-phase subtask list. Sections reorder across a whole
// [data-sections] list; steps reorder within their own section's
// [data-steps] list, so drags never cross section boundaries; subtasks
// reorder within their own phase's [data-subtasks] list likewise.
document.querySelectorAll("[data-sections]").forEach((el) =>
  initReorder(el, { itemSelector: ".section-card", idKey: "sectionId", indexSelector: "[data-section-index]" })
);
document.querySelectorAll("[data-steps]").forEach((el) =>
  initReorder(el, { itemSelector: ".step", idKey: "stepId", indexSelector: "[data-step-index]" })
);
document.querySelectorAll("[data-subtasks]").forEach((el) =>
  initReorder(el, { itemSelector: ".list-row", idKey: "subtaskId", indexSelector: "[data-subtask-index]" })
);

function initReorder(container, { itemSelector, idKey, indexSelector }) {
  const items = () => Array.from(container.querySelectorAll(itemSelector));
  // A test case page has a Description card above the section list, so its
  // section numbering starts at 2; everywhere else (steps, prebuilt
  // sections) starts at 1. data-index-offset lets each container say which.
  const indexOffset = parseInt(container.dataset.indexOffset || "1", 10);
  let dragging = null;

  function setState(item, text, state) {
    container.querySelectorAll("[data-reorder-state]").forEach((el) => {
      el.textContent = "";
      delete el.dataset.state;
    });
    const indicator = item && item.querySelector("[data-reorder-state]");
    if (indicator) {
      indicator.textContent = text;
      indicator.dataset.state = state;
    }
  }

  function renumber() {
    items().forEach((item, index) => {
      const label = item.querySelector(indexSelector);
      if (label) label.textContent = String(index + indexOffset);
    });
  }

  // `item` is passed in because dragend clears `dragging` synchronously,
  // before this promise resolves — reading it after the await would leave the
  // confirmation with nowhere to render.
  async function persist(item) {
    const order = items().map((el) => el.dataset[idKey]).join(",");
    const body = new FormData();
    body.append("order", order);
    setState(item, "Saving…", "saving");
    try {
      const response = await fetch(container.dataset.reorderAction, { method: "POST", body });
      setState(item, response.ok ? "Order saved" : "Not saved", response.ok ? "saved" : "error");
    } catch {
      setState(item, "Not saved", "error");
    }
    setTimeout(() => setState(item, "", ""), 1600);
  }

  // A handle-only drag would use the handle as the drag image. Flipping the
  // item's draggable flag on handle press makes the whole item the subject
  // while still leaving text in it selectable the rest of the time.
  container.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest("[data-drag-handle]");
    if (!handle) return;
    const item = handle.closest(itemSelector);
    if (item) item.draggable = true;
  });

  document.addEventListener("pointerup", () => {
    items().forEach((item) => {
      item.draggable = false;
    });
  });

  container.addEventListener("dragstart", (event) => {
    const item = event.target.closest(itemSelector);
    if (!item || !item.draggable) return;
    dragging = item;
    item.classList.add("is-dragging");
    event.dataTransfer.effectAllowed = "move";
    // Firefox needs data set for a drag to start at all.
    event.dataTransfer.setData("text/plain", item.dataset[idKey]);
  });

  container.addEventListener("dragover", (event) => {
    if (!dragging) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";

    const after = items().find((item) => {
      if (item === dragging) return false;
      const box = item.getBoundingClientRect();
      if (container.classList.contains("is-cards")) {
        // Card grid: before an item that is on a later row, or on this row and to the right.
        return event.clientY < box.top || (event.clientY <= box.bottom && event.clientX < box.left + box.width / 2);
      }
      return event.clientY < box.top + box.height / 2;
    });

    if (after) {
      if (after !== dragging.nextElementSibling) container.insertBefore(dragging, after);
    } else if (container.lastElementChild !== dragging) {
      container.appendChild(dragging);
    }
  });

  container.addEventListener("drop", (event) => {
    if (dragging) event.preventDefault();
  });

  container.addEventListener("dragend", () => {
    if (!dragging) return;
    const moved = dragging;
    dragging = null;
    moved.classList.remove("is-dragging");
    moved.draggable = false;
    renumber();
    persist(moved);
  });
}

// ── Assignee mirrors Tester until manually touched ──────────────────────────
// On page load, an Assignee that already has a value (editing an existing
// record) counts as already "touched" — Tester changes must never silently
// overwrite a deliberately-set Assignee. A blank Assignee (a fresh create
// form) starts untouched, so it mirrors Tester until the user picks
// something themselves. Both selects use the "change" event (not "input" —
// a <select> doesn't fire that consistently across browsers the way a text
// field does).
document.querySelectorAll('select[name="assignee_id"]').forEach((select) => {
  if (select.value) select.dataset.touched = "1";
});

// Registered on the capture phase (not the default bubble phase) so this
// runs BEFORE any bubble-phase "change" listener on a nearer ancestor —
// notably testcases/execute.html's per-form autosave listener, which reads
// the form's current field values via FormData as soon as the event reaches
// the <form>. On the bubble phase this listener (bound to `document`, the
// farthest ancestor) would fire last, after autosave already captured the
// stale Assignee value — and since setting `.value` via JS never fires its
// own "change" event, autosave would never re-run to pick up the mirrored
// value. Capture-phase listeners on an ancestor always run before
// bubble-phase listeners on a descendant for the same event, so mirroring
// Assignee here guarantees the form's own change handlers (autosave
// included) see the updated value.
document.addEventListener(
  "change",
  (event) => {
    if (event.target.matches('select[name="assignee_id"]')) {
      event.target.dataset.touched = "1";
      return;
    }
    // A Tester select with data-assignee-mirror="off" (Edit selected test
    // cases, where a blank Assignee means "keep") never copies into Assignee.
    if (event.target.matches('select[name="tester_id"]') && event.target.dataset.assigneeMirror !== "off") {
      const form = event.target.closest("form");
      const assignee = form?.querySelector('select[name="assignee_id"]');
      if (assignee && !assignee.dataset.touched) assignee.value = event.target.value;
    }
  },
  true
);

// ── Prebuilt picker: search/filter, pagination, and title autofill ──────────
// "Blank" is pinned — always visible, never paginated or filtered away.
// Everything else is filtered by search/service/test-type, then sliced into
// pages of PREBUILT_PAGE_SIZE so a large template library stays scannable.
const PREBUILT_PAGE_SIZE = 6;

function prebuiltRealOptions(field) {
  return Array.from(field.querySelectorAll("[data-prebuilt-option]")).filter((o) => o.dataset.name !== "");
}

function applyPrebuiltView(field, resetPage) {
  if (!field) return;
  const search = (field.querySelector("[data-prebuilt-search]")?.value || "").trim().toLowerCase();
  const filters = {};
  field.querySelectorAll("[data-prebuilt-filter]").forEach((select) => {
    if (select.value) filters[select.dataset.prebuiltFilter] = select.value;
  });

  const matches = prebuiltRealOptions(field).filter((option) => {
    const matchesSearch = !search || option.dataset.name.includes(search);
    const matchesFilters = Object.entries(filters).every(([key, value]) => option.dataset[key] === value);
    return matchesSearch && matchesFilters;
  });

  if (resetPage) field.dataset.prebuiltPage = "0";
  const totalPages = Math.max(1, Math.ceil(matches.length / PREBUILT_PAGE_SIZE));
  let page = parseInt(field.dataset.prebuiltPage || "0", 10);
  page = Math.min(Math.max(page, 0), totalPages - 1);
  field.dataset.prebuiltPage = String(page);

  const start = page * PREBUILT_PAGE_SIZE;
  const visible = new Set(matches.slice(start, start + PREBUILT_PAGE_SIZE));
  prebuiltRealOptions(field).forEach((option) => {
    option.hidden = !visible.has(option);
  });

  const empty = field.querySelector("[data-prebuilt-empty]");
  if (empty) empty.hidden = matches.length > 0;

  const pager = field.querySelector("[data-prebuilt-pager]");
  if (pager) {
    pager.hidden = totalPages <= 1;
    const label = pager.querySelector("[data-prebuilt-page-label]");
    if (label) label.textContent = `Page ${page + 1} of ${totalPages}`;
    const prev = pager.querySelector("[data-prebuilt-prev]");
    const next = pager.querySelector("[data-prebuilt-next]");
    if (prev) prev.disabled = page === 0;
    if (next) next.disabled = page >= totalPages - 1;
  }
}

// Paginate every picker on load, even before any search/filter interaction.
document.querySelectorAll("[data-prebuilt-list]").forEach((list) => applyPrebuiltView(list.closest(".field"), true));

document.addEventListener("input", (event) => {
  if (event.target.matches("[data-prebuilt-search]")) applyPrebuiltView(event.target.closest(".field"), true);
});

document.addEventListener("change", (event) => {
  if (event.target.matches("[data-prebuilt-filter]")) applyPrebuiltView(event.target.closest(".field"), true);

  if (event.target.matches('input[name="prebuilt_id"]')) {
    const form = event.target.closest("form");
    const name = event.target.dataset.prebuiltName;
    const title = form?.querySelector('input[name="title"]');
    if (title) title.value = name || ""; // Blank clears it back out, a real template fills it in

    const previewTarget = form?.querySelector("[data-prebuilt-preview-target]");
    if (previewTarget) {
      if (!event.target.value) {
        previewTarget.innerHTML =
          '<div class="muted">Blank template &mdash; Pre Condition, Main Test and Post Condition with no steps.</div>';
      } else {
        const tpl = document.querySelector(`template[data-prebuilt-preview="${event.target.value}"]`);
        previewTarget.innerHTML = tpl ? tpl.innerHTML : "";
      }
    }
  }
});

document.addEventListener("click", (event) => {
  const prev = event.target.closest("[data-prebuilt-prev]");
  if (prev) {
    const field = prev.closest(".field");
    field.dataset.prebuiltPage = String(Math.max(0, parseInt(field.dataset.prebuiltPage || "0", 10) - 1));
    applyPrebuiltView(field, false);
    return;
  }
  const next = event.target.closest("[data-prebuilt-next]");
  if (next) {
    const field = next.closest(".field");
    field.dataset.prebuiltPage = String(parseInt(field.dataset.prebuiltPage || "0", 10) + 1);
    applyPrebuiltView(field, false);
  }
});

// ── Collapsible sidebar ─────────────────────────────────────────────────────
// The choice is applied before paint by an inline script in <head>, so the
// rail never flashes open on navigation; this only handles the toggle.
(function initSidebarToggle() {
  const KEY = "qa-toolbox:sidebar-collapsed";
  const toggle = document.querySelector("[data-sidebar-toggle]");
  if (!toggle) return;

  function sync() {
    const collapsed = document.body.classList.contains("is-collapsed");
    const text = collapsed ? "Expand sidebar" : "Collapse sidebar";
    toggle.title = text;
    toggle.setAttribute("aria-label", text);
    toggle.setAttribute("aria-expanded", String(!collapsed));
  }

  toggle.addEventListener("click", () => {
    const collapsed = document.body.classList.toggle("is-collapsed");
    try {
      localStorage.setItem(KEY, collapsed ? "1" : "0");
    } catch {
      /* storage unavailable — the choice just won't persist */
    }
    sync();
  });

  sync();
})();

// ── Collapsed-sidebar nav tooltip ────────────────────────────────────────
// A single shared [data-nav-tooltip] element, positioned per-hover — not a
// child of the link itself, since .sidebar's own vertical scroll (overflow-y:
// auto) forces the x-axis into a clipping context too, hiding anything an
// absolutely-positioned descendant renders outside the 68px collapsed rail.
// position: fixed escapes that: it's relative to the viewport, not scoped by
// any scrolling ancestor. Only wired above the mobile breakpoint (820px),
// where .is-collapsed stops meaning "narrow icon rail" and labels already
// show inline in the nav links themselves.
(function initNavTooltip() {
  const tooltip = document.querySelector("[data-nav-tooltip]");
  if (!tooltip) return;

  function show(link) {
    if (window.innerWidth <= 820 || !document.body.classList.contains("is-collapsed")) return;
    const label = link.querySelector("span")?.textContent?.trim();
    if (!label) return;
    const rect = link.getBoundingClientRect();
    tooltip.textContent = label;
    tooltip.style.left = `${rect.right + 14}px`;
    tooltip.style.top = `${rect.top + rect.height / 2}px`;
    tooltip.style.transform = "translateY(-50%)";
    tooltip.hidden = false;
  }

  function hide() {
    tooltip.hidden = true;
  }

  document.querySelectorAll(".nav-link").forEach((link) => {
    link.addEventListener("mouseenter", () => show(link));
    link.addEventListener("mouseleave", hide);
    link.addEventListener("focus", () => show(link));
    link.addEventListener("blur", hide);
  });
})();

// ── Light/dark theme ─────────────────────────────────────────────────────
// The choice is applied before paint by an inline script in <head>, so the
// page never flashes light-then-dark; this only handles the toggle.
(function initThemeToggle() {
  const KEY = "qa-toolbox:theme";
  const toggle = document.querySelector("[data-theme-toggle]");
  if (!toggle) return;
  const label = toggle.querySelector("[data-theme-label]");

  function sync() {
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    const text = dark ? "Switch to light theme" : "Switch to dark theme";
    toggle.title = text;
    toggle.setAttribute("aria-label", text);
    if (label) label.textContent = dark ? "Light theme" : "Dark theme";
  }

  toggle.addEventListener("click", () => {
    const dark = document.documentElement.getAttribute("data-theme") !== "dark";
    if (dark) {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    try {
      localStorage.setItem(KEY, dark ? "dark" : "light");
    } catch {
      /* storage unavailable — the choice just won't persist */
    }
    sync();
  });

  sync();
  // palette.js switches to dark when a palette is picked while in light mode.
  document.addEventListener("qa:themechange", sync);
})();

// ── Note Section: guess the snippet's language from what got pasted ─────────
function detectSnippetLanguage(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;

  if (/^curl\b/i.test(trimmed)) return "CURL";

  try {
    JSON.parse(trimmed);
    return "JSON";
  } catch {
    /* not JSON — keep checking */
  }

  if (/^(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+(TABLE|INDEX|VIEW)|ALTER\s+TABLE|DROP\s+TABLE|WITH)\b/i.test(trimmed)) {
    return "SQL";
  }

  if (/^<\?xml/i.test(trimmed) || (/^<[a-zA-Z!][^>]*>/.test(trimmed) && /<\/[a-zA-Z][^>]*>\s*$/.test(trimmed))) {
    return "XML";
  }

  if (/^#!.*\b(bash|sh)\b/.test(trimmed) || /^\s*(if|for|while)\s*\[.*\]\s*;\s*then\b/m.test(trimmed) || /^\$\s+\S/m.test(trimmed)) {
    return "BASH";
  }

  if (/^\s*(import\s+\w|from\s+\w+\s+import|def\s+\w+\s*\(|print\()/m.test(trimmed)) {
    return "PYTHON";
  }

  if (/\b(function\s*\w*\s*\(|=>|const\s+\w+\s*=|let\s+\w+\s*=|console\.log\()/.test(trimmed)) {
    return "JAVASCRIPT";
  }

  if (/^---/.test(trimmed) || /^[\w.-]+:\s?.+$/m.test(trimmed)) {
    return "YAML";
  }

  return "TEXT";
}

// Detected at submit time, against whatever the field actually holds, rather
// than at paste time against just the pasted text: the language field is
// hidden (no dropdown to show a live guess to), so there's no reason to
// commit to a guess before the user is done — typing after a paste, editing
// a paste, or pasting more than once should all still land on the type that
// matches what's actually being saved.
document.addEventListener("submit", (event) => {
  const contentField = event.target.querySelector("[data-note-content]");
  const languageField = event.target.querySelector("[data-note-language]");
  if (!contentField || !languageField) return;
  languageField.value = detectSnippetLanguage(contentField.value) || "TEXT";
});

// Our language names -> the names highlight.js registers them under (see
// app/static/js/vendor/highlightjs/README.md for the vendored bundle).
const HLJS_LANGUAGE_MAP = {
  CURL: "bash", JSON: "json", SQL: "sql", TEXT: "plaintext",
  YAML: "yaml", XML: "xml", BASH: "bash", PYTHON: "python", JAVASCRIPT: "javascript",
};

// ── Editable dark code-block (gutter + hljs, live-highlighted overlay) ────
// Shared by the API Client's request body / variable Script fields
// (api_client.js) and Test Data's value field (testcases_step_data.js): a
// transparent-text textarea stacked exactly on top of a read-only hljs
// overlay underneath it, so what you're typing is always shown in color —
// no separate "click to see it highlighted" step. Originally lived only in
// api_client.js; moved here once Test Data needed the identical mechanism,
// rather than keeping two copies of a technique this fiddly (see
// attachCodeEditor's own comments below for why it can't wrap).
function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

// `postProcess`, when given, runs on the highlighted HTML before it's
// used — e.g. api_client.js's wrapVarTokens, which re-wraps {{var}} tokens
// on top of hljs's own spans. Callers with nothing to add (Test Data) just
// omit it.
function renderCodeHighlight(text, language, postProcess) {
  let html;
  if (window.hljs) {
    try {
      html = window.hljs.highlight(text, { language, ignoreIllegals: true }).value;
    } catch {
      html = escapeHtml(text);
    }
  } else {
    html = escapeHtml(text);
  }
  return postProcess ? postProcess(html) : html;
}

let codeWidthMirror = null;
function measureNaturalTextWidth(referenceField, text) {
  if (!codeWidthMirror) {
    codeWidthMirror = document.createElement("div");
    codeWidthMirror.style.cssText = "position:absolute; visibility:hidden; left:-99999px; top:0; white-space:pre;";
    document.body.appendChild(codeWidthMirror);
  }
  const cs = getComputedStyle(referenceField);
  codeWidthMirror.style.fontFamily = cs.fontFamily;
  codeWidthMirror.style.fontSize = cs.fontSize;
  codeWidthMirror.style.fontWeight = cs.fontWeight;
  codeWidthMirror.style.letterSpacing = cs.letterSpacing;
  codeWidthMirror.textContent = text;
  return codeWidthMirror.scrollWidth;
}

// `language` may be a plain string (always the same grammar) or a function
// re-evaluated on every sync (Test Data and the request body: the language
// can change as the content itself, or a header, changes). `options`:
// `postProcess` is handed through to renderCodeHighlight; `onSync(text,
// language)`, when given, runs at the end of every sync — e.g. Test Data
// updates its language badge and hidden form field there; `wrap: true`
// (Test Data) switches to CSS word-wrap instead of the default horizontal
// scroll — accepting some risk of the overlay and the real textarea
// disagreeing on a wrap point for one especially long, unbreakable run of
// text (the exact failure the no-wrap default exists to avoid), traded for
// never showing a scrollbar next to content that isn't actually that wide.
function attachCodeEditor(textarea, language, options) {
  if (!textarea || textarea.dataset.acCodeEditor) return;
  textarea.dataset.acCodeEditor = "1";
  const container = textarea.closest(".ac-code-editor");
  const overlay = container?.querySelector(".ac-code-overlay code");
  const gutter = container?.querySelector(".snippet-gutter");
  const inner = container?.querySelector(".ac-code-editor-inner");
  const scroller = container?.querySelector(".snippet-code");

  function sync() {
    const text = textarea.value;
    const lang = typeof language === "function" ? language() : language;
    if (overlay) overlay.innerHTML = renderCodeHighlight(text, lang, options?.postProcess);
    if (gutter) {
      const lineCount = text.split("\n").length;
      let html = "";
      for (let i = 1; i <= lineCount; i++) html += `<span>${i}</span>`;
      gutter.innerHTML = html;
    }
    // resize:none hands height entirely to this — grow to fit content
    // exactly (no internal textarea scrollbar), so it's the *outer*
    // .ac-code-scroll wrapper that scrolls once things get long, with
    // the gutter and highlight overlay scrolling right along with it.
    // scrollHeight is meaningless while a display:none ancestor (a still-
    // closed modal, a collapsed Test Data item, the hidden Value/Script
    // sub-field) hides this — callers that can toggle that visibility
    // re-dispatch an "input" event at the moment it actually becomes
    // visible to force a resync (see the modal-open and kind-toggle
    // listeners in api_client.js, and the collapse toggle in
    // testcases_step_data.js).
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;

    // Horizontal counterpart of the height auto-grow above — skipped
    // entirely for a wrap-mode caller (options.wrap), which instead relies
    // on CSS wrap: the point of this block is only relevant when wrap is
    // off. With wrap disabled, nothing else makes this box — or the
    // overlay stacked on top of it, sized to match via inset: 0 — wide
    // enough for its longest line. A <textarea>'s own intrinsic width
    // isn't driven by its content the way a block of text is, so it's
    // measured here instead, the same "render off-screen and read
    // scrollWidth" trick used for the {{var}}-drift + wrap-divergence
    // diagnosis that found this bug in the first place.
    if (!options?.wrap && inner && scroller) {
      const natural = measureNaturalTextWidth(textarea, text) + 24; // headroom so the last glyph isn't flush against the scroll edge
      const gutterWidth = gutter ? gutter.getBoundingClientRect().width : 0;
      const available = scroller.getBoundingClientRect().width - gutterWidth;
      inner.style.width = `${Math.max(natural, available)}px`;
    }
    options?.onSync?.(text, lang);
  }
  textarea.addEventListener("input", sync);
  sync();
}

// ── Note Section: direct editing ─────────────────────────────────────────
// An existing note's content is now a plain <textarea> inside .snippet-code
// (autosaved via the generic form[data-autosave] handling above) instead of
// a read-only <pre><code> — as opposed to the "+ Add Note" form's own plain
// [data-note-content] textarea below, which stays exactly as it was (fixed
// rows, no gutter). Two things the old static markup got for free need to
// be kept in sync here for the editable one: the line-number gutter, and
// the field's own height (a <textarea> doesn't grow to fit its content the
// way a block of text does).
function syncNoteTextarea(textarea) {
  const scroller = textarea.closest(".snippet-code");
  if (!scroller) return; // the "+ Add Note" textarea — leave it alone
  const gutter = scroller.querySelector(".snippet-gutter");
  if (gutter) {
    const lineCount = textarea.value.split("\n").length;
    let html = "";
    for (let i = 1; i <= lineCount; i++) html += `<span>${i}</span>`;
    gutter.innerHTML = html;
  }
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

document.querySelectorAll("[data-note-content]").forEach(syncNoteTextarea);

// Detected on every keystroke here (autosave never fires a real "submit"
// event, so the submit-time detector above never runs for it) — keeps the
// hidden language field current for whatever the debounced save actually
// sends. Harmless no-op duplication for the "+ Add Note" form, which the
// submit-time detector already covers.
document.addEventListener("input", (event) => {
  if (!event.target.matches("[data-note-content]")) return;
  syncNoteTextarea(event.target);
  const languageField = event.target.closest("form")?.querySelector("[data-note-language]");
  if (languageField) languageField.value = detectSnippetLanguage(event.target.value) || "TEXT";
});

// The delete <form> has to live outside the note's own form (forms can't
// nest — the note's whole block is already one, for autosave) — see
// notes/_panel.html.
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-note-delete]");
  if (!button) return;
  button.closest(".code-block")?.nextElementSibling?.requestSubmit();
});

// A tiny, deliberately-scoped Markdown subset — headings, bold/italic,
// inline/fenced code, lists, links — rendered for the preview toggle only.
// The source is HTML-escaped FIRST and every tag below is one this function
// adds itself, so there's no way embedded HTML in a note can ever survive
// into the rendered output (the panel's own promise: "stored verbatim,
// nothing is executed").
function escapeHtmlForMarkdown(text) {
  const el = document.createElement("div");
  el.textContent = text;
  return el.innerHTML;
}

function renderNoteMarkdown(rawText) {
  const inline = (s) => s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\(((?:https?:|mailto:)[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const html = [];
  let list = null; // { tag: "ul"|"ol", items: [] }
  let inFence = false;
  let fenceLines = [];
  // Unlike standard Markdown, every blank line becomes an empty line in the
  // preview, so a note's deliberate spacing survives instead of collapsing.

  function closeList() {
    if (!list) return;
    html.push(`<${list.tag}>${list.items.map((item) => `<li>${inline(item)}</li>`).join("")}</${list.tag}>`);
    list = null;
  }

  escapeHtmlForMarkdown(rawText).replace(/\r\n?/g, "\n").split("\n").forEach((line) => {
    if (/^```/.test(line.trim())) {
      if (inFence) {
        html.push(`<pre><code>${fenceLines.join("\n")}</code></pre>`);
        fenceLines = [];
      } else {
        closeList();
      }
      inFence = !inFence;
      return;
    }
    if (inFence) {
      fenceLines.push(line);
      return;
    }
    if (!line.trim()) {
      closeList();
      html.push('<div class="md-blank-line"></div>');
      return;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      html.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
      return;
    }
    const ordered = line.match(/^\d+\.\s+(.*)$/);
    const unordered = line.match(/^[-*]\s+(.*)$/);
    if (ordered || unordered) {
      const tag = ordered ? "ol" : "ul";
      if (!list || list.tag !== tag) { closeList(); list = { tag, items: [] }; }
      list.items.push((ordered || unordered)[1]);
      return;
    }
    closeList();
    html.push(`<p>${inline(line)}</p>`);
  });
  closeList();
  if (inFence && fenceLines.length) html.push(`<pre><code>${fenceLines.join("\n")}</code></pre>`);
  return html.join("\n");
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-note-preview-toggle]");
  if (!button) return;
  const block = button.closest(".code-block");
  const rawView = block.querySelector("[data-note-raw-view]");
  const previewView = block.querySelector("[data-note-preview-view]");
  const textarea = block.querySelector("[data-note-content]");
  const showingPreview = !previewView.hidden;
  if (showingPreview) {
    previewView.hidden = true;
    rawView.hidden = false;
  } else {
    previewView.innerHTML = renderNoteMarkdown(textarea.value);
    previewView.hidden = false;
    rawView.hidden = true;
  }
  button.classList.toggle("is-active", !showingPreview);
});

// A header checkbox with data-select-all="<css selector>" toggles every
// checkbox matching that selector (used by the test case export/import
// checklists — see subtasks/detail.html and testcases/import_preview.html).
document.addEventListener("change", (event) => {
  const selectAll = event.target.closest("[data-select-all]");
  if (selectAll) {
    document.querySelectorAll(selectAll.dataset.selectAll).forEach((cb) => {
      cb.checked = selectAll.checked;
    });
  }
});

// A [data-selection-actions="<name>"] group (bulk export/delete) is only
// shown while at least one data-selection-name="<name>" checkbox is ticked,
// with a live "N selected" count; a form in it carrying
// data-confirm-template gets its confirm message rewritten to match.
// Registered after the select-all handler above, so a header-checkbox
// toggle (which sets .checked without firing events) is already applied.
function syncSelectionActions() {
  document.querySelectorAll("[data-selection-actions]").forEach((group) => {
    const count = document.querySelectorAll(`input[data-selection-name="${group.dataset.selectionActions}"]:checked`).length;
    group.hidden = count === 0;
    const countEl = group.querySelector("[data-selection-count]");
    if (countEl) countEl.textContent = `${count} selected`;
    group.querySelectorAll("form[data-confirm-template]").forEach((form) => {
      form.dataset.confirm = form.dataset.confirmTemplate.replace("{count}", count).replace("{s}", count === 1 ? "" : "s");
    });
  });
}
document.addEventListener("change", syncSelectionActions);
window.addEventListener("pageshow", syncSelectionActions); // back/forward cache can restore ticked boxes
syncSelectionActions();

// A button with data-submit-selected="<hidden form id>" copies every checked
// checkbox in data-selection-name="<name>" into that form as hidden inputs,
// then submits it. Keeps the bulk-export form separate from the per-row
// delete <form>s in the same table (forms can't nest). requestSubmit (not
// submit) so a [data-confirm] form still goes through the confirm dialog.
document.addEventListener("click", (event) => {
  const trigger = event.target.closest("[data-submit-selected]");
  if (!trigger) return;
  const form = document.getElementById(trigger.dataset.submitSelected);
  if (!form) return;
  const checked = document.querySelectorAll(`input[data-selection-name="${trigger.dataset.selectionName}"]:checked`);
  if (checked.length === 0) return;
  form.querySelectorAll('input[data-generated="1"]').forEach((el) => el.remove());
  checked.forEach((cb) => {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = trigger.dataset.selectionName;
    input.value = cb.value;
    input.dataset.generated = "1";
    form.appendChild(input);
  });
  if (trigger.dataset.format) {
    const format = document.createElement("input");
    format.type = "hidden";
    format.name = "format";
    format.value = trigger.dataset.format;
    format.dataset.generated = "1";
    form.appendChild(format);
  }
  if (form.requestSubmit) form.requestSubmit();
  else form.submit();
});

// "Edit selected" on a subtask page: one dialog sets status, assignee,
// iteration and costs on every ticked test case. A field left on "Keep" (or
// empty) changes nothing, the "Now:" hints sum up what the ticked rows have
// (from their data-bulk-* attributes), and Apply stays off until something
// would change. The dialog itself is the confirmation.
(function () {
  const dialog = document.getElementById("bulk-edit");
  if (!dialog) return;
  const form = dialog.querySelector("form");
  const inputs = [...form.querySelectorAll("[data-bulk-input]")];
  const summary = form.querySelector("[data-bulk-summary]");
  const apply = form.querySelector("[data-bulk-apply]");
  const iterationError = form.querySelector("[data-bulk-iteration-error]");
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const escape = (text) => {
    const span = document.createElement("span");
    span.textContent = text;
    return span.innerHTML;
  };
  // hint key -> [row data attribute, what an empty value means]
  const NOW = {
    status: ["bulkStatus", "TO DO"], assignee: ["bulkAssignee", "Nobody"], tester: ["bulkTester", "Nobody"],
    iteration: ["bulkIteration", "1"],
    planned: ["bulkPlanned", "empty"], actual: ["bulkActual", "empty"],
  };
  function nowHint(rows, key) {
    const [attribute, blank] = NOW[key];
    const counts = new Map();
    rows.forEach((row) => {
      const value = row.dataset[attribute] || blank;
      counts.set(value, (counts.get(value) || 0) + 1);
    });
    if (counts.size === 1) return `Now: <b>${escape([...counts.keys()][0])}</b> on all`;
    return "Now: " + [...counts].sort((a, b) => b[1] - a[1]).map(([value, n]) => `<b>${escape(value)}</b> ${n}`).join(" &middot; ");
  }
  // Costs are Rupiah-formatted when their field is left (see formatRupiah),
  // the same as on the test case page.
  const COSTS = ["planned_cost", "actual_cost"];
  const badIteration = () => {
    const value = form.elements.iteration.value.trim();
    return value !== "" && !/^[1-9]\d{0,3}$/.test(value);
  };
  function changes() {
    return inputs
      .filter((el) => el.value.trim() && !(el.name === "iteration" && badIteration()))
      .map((el) => {
        let value = el.value.trim();
        if (el.tagName === "SELECT") value = el.value === "none" ? "Nobody" : el.selectedOptions[0].textContent.trim();
        else if (COSTS.includes(el.name)) value = formatRupiah(value); // what leaving the field turns it into
        return [el.dataset.bulkLabel, value];
      });
  }
  function refresh() {
    inputs.forEach((el) => el.closest(".field").classList.toggle("is-set", Boolean(el.value.trim())));
    iterationError.hidden = !badIteration();
    const list = changes();
    summary.innerHTML = list.length
      ? "Will change: " + list.map(([label, value]) => `${escape(label)} &rarr; <b>${escape(value)}</b>`).join(" &middot; ")
      : '<span class="muted">Nothing to change yet: pick a value in at least one field.</span>';
    apply.disabled = list.length === 0 || badIteration();
  }
  document.addEventListener("click", (event) => {
    const opener = event.target.closest("[data-bulk-edit-open]");
    if (!opener) return;
    const boxes = [...document.querySelectorAll('input[data-selection-name="testcase_ids"]:checked')];
    if (!boxes.length) return;
    form.reset();
    form.querySelector("[data-bulk-edit-ids]").replaceChildren(...boxes.map((box) =>
      Object.assign(document.createElement("input"), { type: "hidden", name: "testcase_ids", value: box.value })));
    const rows = boxes.map((box) => box.closest("tr"));
    Object.keys(NOW).forEach((key) => {
      form.querySelector(`[data-bulk-now="${key}"]`).innerHTML = nowHint(rows, key);
    });
    dialog.querySelector(".modal-title").textContent = `Edit ${plural(boxes.length, "selected test case")}`;
    apply.textContent = `Apply to ${plural(boxes.length, "test case")}`;
    refresh();
    openModal(dialog, opener);
  });
  form.addEventListener("input", refresh);
  form.addEventListener("change", refresh);
  form.addEventListener("submit", (event) => {
    if (apply.disabled) {
      event.preventDefault();
      return;
    }
    // Enter in a cost field submits before the field is left: format it here too.
    COSTS.forEach((name) => {
      if (form.elements[name].value.trim()) form.elements[name].value = formatRupiah(form.elements[name].value.trim());
    });
  });
})();

document.querySelectorAll("[data-snippet-code]").forEach((block) => {
  if (!window.hljs) return; // vendored bundle failed to load — plain text is still readable
  const lang = HLJS_LANGUAGE_MAP[block.dataset.snippetCode] || "plaintext";
  block.classList.add(`language-${lang}`);
  window.hljs.highlightElement(block);
});

// ── Page tabs (e.g. Description / Testing Steps) ─────────────────────────────
// One [data-tabgroup] container holds [data-tab-target] buttons and matching
// [data-tab-panel] panels; clicking a button shows its panel and hides the rest.
//
// Adding a step/section or deleting a step/screenshot is a real POST that
// reloads the whole page, which would otherwise always land back on
// whichever tab the server rendered active (Description) — the last
// selected tab is stashed in sessionStorage (keyed by path, same pattern as
// the scroll-position restore below) and restored after a reload.
document.querySelectorAll("[data-tabgroup]").forEach((group) => {
  const buttons = Array.from(group.querySelectorAll("[data-tab-target]"));
  const panels = Array.from(group.querySelectorAll("[data-tab-panel]"));
  const tabStorageKey = `qa-toolbox:tab:${location.pathname}`;

  function activateTab(target) {
    buttons.forEach((b) => b.classList.toggle("is-active", b.dataset.tabTarget === target));
    panels.forEach((p) => p.classList.toggle("is-active", p.dataset.tabPanel === target));
  }

  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      activateTab(button.dataset.tabTarget);
      try {
        sessionStorage.setItem(tabStorageKey, button.dataset.tabTarget);
      } catch {
        /* private mode or storage disabled — tab choice just won't persist */
      }
    });
  });

  try {
    const saved = sessionStorage.getItem(tabStorageKey);
    if (saved && buttons.some((b) => b.dataset.tabTarget === saved)) activateTab(saved);
  } catch {
    /* private mode or storage disabled */
  }
});

// ── Collapse all steps ───────────────────────────────────────────────────
document.querySelectorAll("[data-collapse-all]").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".step").forEach((step) => step.classList.add("is-collapsed"));
  });
});

// ── Back to top ───────────────────────────────────────────────────────────
document.querySelectorAll("[data-back-to-top]").forEach((button) => {
  const toggle = () => {
    button.hidden = window.scrollY < 400;
  };
  toggle();
  window.addEventListener("scroll", toggle, { passive: true });
  button.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
});

// ── Pill quick-jump nav (one pill per section, in section order — a kind
// can repeat, so this jumps to that exact section rather than just "the
// first Main Test", and never filters, so section drag-reorder across
// kinds still sees every section at once) ────────────────────────────────
document.querySelectorAll("[data-pillnav]").forEach((nav) => {
  const pills = Array.from(nav.querySelectorAll("[data-pill-target]"));
  pills.forEach((pill) => {
    pill.addEventListener("click", () => {
      pills.forEach((p) => p.classList.toggle("is-active", p === pill));
      const target = document.querySelector(`[data-section-id="${pill.dataset.pillTarget}"]`);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
});

// ── Step accordion ────────────────────────────────────────────────────────────
// Every step starts collapsed. Clicking the toggle (or anywhere in the header
// besides the drag handle and the step-text input) expands/collapses it.
document.addEventListener("click", (event) => {
  const head = event.target.closest(".step-head, .step-glance");
  if (!head) return;
  if (event.target.closest("[data-drag-handle], input")) return;
  const step = head.closest(".step");
  if (step) step.classList.toggle("is-collapsed");
});

// Focusing any real field inside a step (step_text, or expected/actual
// result once expanded) expands that step and collapses every other step in
// the same section, so only one step is open for editing at a time — on
// both the test-case execute page and the Prebuilt editor.
document.addEventListener("focusin", (event) => {
  const field = event.target.closest(".step input, .step textarea");
  if (!field || field.matches("[data-step-select]")) return;
  const step = field.closest(".step");
  const container = step && step.closest("[data-steps]");
  if (!container) return;
  container.querySelectorAll(":scope > .step").forEach((s) => {
    s.classList.toggle("is-collapsed", s !== step);
  });
});

// ── Full-screen image slideshow ───────────────────────────────────────────────
// Built from whatever [data-steps] .shot images already exist on the page —
// no separate data source, so it can never drift from what's actually shown.
document.querySelectorAll("[data-images-trigger]").forEach((trigger) => {
  trigger.addEventListener("click", () => openSlideshow());
});

function collectSlideshowSlides() {
  const slides = [];
  document.querySelectorAll("[data-sections] .step").forEach((step) => {
    const section = step.closest(".section-card");
    const sectionLabel = section ? section.dataset.sectionLabel || "" : "";
    const stepNo = step.querySelector("[data-step-index]");
    const stepTextInput = step.querySelector('input[name="step_text"]');
    const expectedField = step.querySelector('textarea[name="expected_result"]');
    step.querySelectorAll(".shot img").forEach((img) => {
      slides.push({
        src: img.src,
        stepNo: stepNo ? stepNo.textContent : "",
        sectionLabel,
        stepText: stepTextInput ? stepTextInput.value : "",
        expected: expectedField ? expectedField.value : "",
      });
    });
  });
  return slides;
}

let slideshowSlides = [];
let slideshowIndex = 0;

// ── Zoom & pan ──────────────────────────────────────────────────────────
// zoom/panX/panY describe the current slide's <img> transform. Reset
// whenever a new slide renders (or the overlay closes) so zooming one
// screenshot never carries over and crops the next one unexpectedly.
const SLIDESHOW_ZOOM_MIN = 1;
const SLIDESHOW_ZOOM_MAX = 4;
const SLIDESHOW_ZOOM_STEP = 0.25;
let slideshowZoom = SLIDESHOW_ZOOM_MIN;
let slideshowPanX = 0;
let slideshowPanY = 0;

function slideshowZoomFrame() {
  return document.querySelector("[data-slideshow-zoom-frame]");
}

// Keeps the image from being dragged so far that its edge leaves the
// frame — the max pan is exactly how far the scaled image overhangs the
// frame on each axis. img.offsetWidth/Height are the pre-transform
// (zoom===1) layout size, since a CSS transform never affects layout.
function clampSlideshowPan() {
  const frame = slideshowZoomFrame();
  const img = frame?.querySelector("img");
  if (!frame || !img) return;
  const overhangX = Math.max(0, (img.offsetWidth * slideshowZoom - frame.clientWidth) / 2);
  const overhangY = Math.max(0, (img.offsetHeight * slideshowZoom - frame.clientHeight) / 2);
  slideshowPanX = Math.min(overhangX, Math.max(-overhangX, slideshowPanX));
  slideshowPanY = Math.min(overhangY, Math.max(-overhangY, slideshowPanY));
}

function applySlideshowZoom() {
  const frame = slideshowZoomFrame();
  const img = frame?.querySelector("img");
  if (!frame || !img) return;
  img.style.transform = `translate(${slideshowPanX}px, ${slideshowPanY}px) scale(${slideshowZoom})`;
  frame.classList.toggle("is-zoomed", slideshowZoom > SLIDESHOW_ZOOM_MIN);
  const zoomOutBtn = document.querySelector("[data-slideshow-zoom-out]");
  const zoomInBtn = document.querySelector("[data-slideshow-zoom-in]");
  if (zoomOutBtn) zoomOutBtn.disabled = slideshowZoom <= SLIDESHOW_ZOOM_MIN;
  if (zoomInBtn) zoomInBtn.disabled = slideshowZoom >= SLIDESHOW_ZOOM_MAX;
}

function resetSlideshowZoom() {
  slideshowZoom = SLIDESHOW_ZOOM_MIN;
  slideshowPanX = 0;
  slideshowPanY = 0;
  applySlideshowZoom();
}

function slideshowZoomBy(delta) {
  const next = Math.min(SLIDESHOW_ZOOM_MAX, Math.max(SLIDESHOW_ZOOM_MIN, Math.round((slideshowZoom + delta) * 100) / 100));
  if (next === slideshowZoom) return;
  slideshowZoom = next;
  if (slideshowZoom === SLIDESHOW_ZOOM_MIN) {
    slideshowPanX = 0;
    slideshowPanY = 0;
  }
  clampSlideshowPan();
  applySlideshowZoom();
}

function renderSlideshowSlide() {
  const overlay = document.getElementById("slideshow-overlay");
  if (!overlay) return;
  const slide = slideshowSlides[slideshowIndex];
  if (!slide) return;
  resetSlideshowZoom();
  overlay.querySelector(".slideshow-zoom-frame img").src = slide.src;
  overlay.querySelector(".slideshow-caption .label").textContent =
    `STEP ${slide.stepNo} OF ${slideshowSlides.length} — ${slide.sectionLabel.toUpperCase()}`;
  overlay.querySelector(".slideshow-caption .name").textContent = slide.stepText;
  overlay.querySelector(".slideshow-caption .expected").textContent = slide.expected ? `Expected: ${slide.expected}` : "";
  overlay.querySelector(".slideshow-arrow.prev").disabled = slideshowIndex === 0;
  overlay.querySelector(".slideshow-arrow.next").disabled = slideshowIndex === slideshowSlides.length - 1;
}

function openSlideshow(startSrc) {
  slideshowSlides = collectSlideshowSlides();
  if (slideshowSlides.length === 0) return;
  const startIndex = startSrc ? slideshowSlides.findIndex((slide) => slide.src === startSrc) : 0;
  slideshowIndex = startIndex >= 0 ? startIndex : 0;
  renderSlideshowSlide();
  document.getElementById("slideshow-overlay").hidden = false;
}

// Clicking a screenshot thumbnail opens the same slideshow as the "View
// Images" toolbar button, scrolled straight to that image instead of
// always starting at the first one. Delegated, so a thumbnail added after
// the page loaded (a pasted screenshot) works without a refresh.
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-shot-view]");
  if (!button) return;
  const img = button.querySelector("img");
  openSlideshow(img ? img.src : undefined);
});

function closeSlideshow() {
  const overlay = document.getElementById("slideshow-overlay");
  if (overlay) overlay.hidden = true;
  resetSlideshowZoom();
}

document.addEventListener("click", (event) => {
  const overlay = document.getElementById("slideshow-overlay");
  if (!overlay || overlay.hidden) return;
  if (event.target.closest("[data-slideshow-close]")) closeSlideshow();
  if (event.target.closest("[data-slideshow-prev]") && slideshowIndex > 0) {
    slideshowIndex -= 1;
    renderSlideshowSlide();
  }
  if (event.target.closest("[data-slideshow-next]") && slideshowIndex < slideshowSlides.length - 1) {
    slideshowIndex += 1;
    renderSlideshowSlide();
  }
  if (event.target.closest("[data-slideshow-zoom-in]")) slideshowZoomBy(SLIDESHOW_ZOOM_STEP);
  if (event.target.closest("[data-slideshow-zoom-out]")) slideshowZoomBy(-SLIDESHOW_ZOOM_STEP);
});

document.addEventListener("dblclick", (event) => {
  const overlay = document.getElementById("slideshow-overlay");
  if (!overlay || overlay.hidden) return;
  if (event.target.closest("[data-slideshow-zoom-frame]")) resetSlideshowZoom();
});

document.addEventListener(
  "wheel",
  (event) => {
    const overlay = document.getElementById("slideshow-overlay");
    if (!overlay || overlay.hidden) return;
    if (!event.target.closest("[data-slideshow-zoom-frame]")) return;
    event.preventDefault();
    slideshowZoomBy(event.deltaY < 0 ? SLIDESHOW_ZOOM_STEP : -SLIDESHOW_ZOOM_STEP);
  },
  { passive: false }
);

let slideshowPanDragging = false;
let slideshowPanStart = { x: 0, y: 0, panX: 0, panY: 0 };

document.addEventListener("pointerdown", (event) => {
  const frame = event.target.closest("[data-slideshow-zoom-frame]");
  if (!frame || slideshowZoom <= SLIDESHOW_ZOOM_MIN) return;
  slideshowPanDragging = true;
  frame.classList.add("is-panning");
  slideshowPanStart = { x: event.clientX, y: event.clientY, panX: slideshowPanX, panY: slideshowPanY };
  frame.setPointerCapture(event.pointerId);
});

document.addEventListener("pointermove", (event) => {
  if (!slideshowPanDragging) return;
  slideshowPanX = slideshowPanStart.panX + (event.clientX - slideshowPanStart.x);
  slideshowPanY = slideshowPanStart.panY + (event.clientY - slideshowPanStart.y);
  clampSlideshowPan();
  applySlideshowZoom();
});

document.addEventListener("pointerup", () => {
  if (!slideshowPanDragging) return;
  slideshowPanDragging = false;
  slideshowZoomFrame()?.classList.remove("is-panning");
});

document.addEventListener("keydown", (event) => {
  const overlay = document.getElementById("slideshow-overlay");
  if (!overlay || overlay.hidden) return;
  if (event.key === "Escape") closeSlideshow();
  if (event.key === "ArrowLeft" && slideshowIndex > 0) {
    slideshowIndex -= 1;
    renderSlideshowSlide();
  }
  if (event.key === "ArrowRight" && slideshowIndex < slideshowSlides.length - 1) {
    slideshowIndex += 1;
    renderSlideshowSlide();
  }
  if (event.key === "+" || event.key === "=") slideshowZoomBy(SLIDESHOW_ZOOM_STEP);
  if (event.key === "-" || event.key === "_") slideshowZoomBy(-SLIDESHOW_ZOOM_STEP);
  if (event.key === "0") resetSlideshowZoom();
});

// ── Click-to-sort tables ─────────────────────────────────────────────────
// Rows carry a `data-sort-<key>` attribute per sortable column; a header's
// `data-sort-key` says which one to read. Values compare numerically when
// every visible row's value for that column parses as a number (e.g. the
// test-priority column sorts by the priority's id, not its label text).
function sortTableCompare(a, b, numeric) {
  if (numeric) return parseFloat(a) - parseFloat(b);
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

document.addEventListener("click", (event) => {
  const th = event.target.closest("[data-sortable-table] th[data-sort-key]");
  if (!th) return;
  const table = th.closest("[data-sortable-table]");
  const tbody = table.tBodies[0];
  const key = th.dataset.sortKey;
  const attr = `data-sort-${key}`;
  const rows = Array.from(tbody.querySelectorAll(`tr[${attr}]`));
  if (!rows.length) return;

  const numeric = rows.every((row) => row.getAttribute(attr).trim() !== "" && !Number.isNaN(Number(row.getAttribute(attr))));
  const asc = th.dataset.sortDir !== "asc";
  rows.sort((r1, r2) => sortTableCompare(r1.getAttribute(attr), r2.getAttribute(attr), numeric) * (asc ? 1 : -1));

  table.querySelectorAll("th[data-sort-key]").forEach((h) => delete h.dataset.sortDir);
  th.dataset.sortDir = asc ? "asc" : "desc";
  rows.forEach((row) => tbody.appendChild(row));
  // appendChild relocates each sorted row to the end of the tbody in turn,
  // which pushes any row NOT in `rows` (e.g. a [data-filter-empty] "no
  // results" row) up to the front instead of leaving it trailing. Move it
  // back to the end so it stays last regardless of sort order.
  const emptyRow = tbody.querySelector("[data-filter-empty]");
  if (emptyRow) tbody.appendChild(emptyRow);
});

// ── Search + filter tables ────────────────────────────────────────────────
// A `[data-filterable-table]` wrapper holds a `[data-table-search]` input,
// zero or more `[data-table-filter="<key>"]` selects, and rows (table `<tr>`
// or plain `.list-row` divs) that carry `data-filter-search` (lowercased
// text to match against) and `data-filter-<key>` per filterable column. A
// row shows only while it matches the search text and every active filter;
// an optional `[data-filter-empty]` row shows only once none do.
function applyTableFilter(wrapper) {
  const search = (wrapper.querySelector("[data-table-search]")?.value || "").trim().toLowerCase();
  const filters = Array.from(wrapper.querySelectorAll("[data-table-filter]"))
    .filter((select) => select.value)
    .map((select) => [select.dataset.tableFilter, select.value]);
  const rows = Array.from(wrapper.querySelectorAll("[data-filter-search]"));
  let visible = 0;
  rows.forEach((row) => {
    const matchesSearch = !search || row.getAttribute("data-filter-search").includes(search);
    const matchesFilters = filters.every(([key, value]) => row.getAttribute(`data-filter-${key}`) === value);
    const show = matchesSearch && matchesFilters;
    row.hidden = !show;
    if (show) visible += 1;
  });
  const empty = wrapper.querySelector("[data-filter-empty]");
  if (empty) empty.hidden = visible > 0;
}

document.querySelectorAll("[data-filterable-table]").forEach((wrapper) => applyTableFilter(wrapper));

document.addEventListener("input", (event) => {
  if (event.target.matches("[data-table-search]")) applyTableFilter(event.target.closest("[data-filterable-table]"));
});

document.addEventListener("change", (event) => {
  if (event.target.matches("[data-table-filter]")) applyTableFilter(event.target.closest("[data-filterable-table]"));
});

// ── Currency-formatted cost/balance fields ───────────────────────────────
// Planned/Actual Cost and Balance Before/After/Usage are free-text fields,
// but typing "1000000" should read back as "Rp 1.000.000". Formatting only
// happens once the field is left (not on every keystroke, which would
// fight the cursor), and unformats back to plain digits on focus so it's
// easy to keep typing. Balance fields default to the literal placeholder
// text "Rp. -" (no digits) — that's left completely untouched rather than
// blanked out, since it's a deliberate "not applicable" value, not a number.
function formatRupiah(raw) {
  const digits = (raw || "").replace(/\D/g, "");
  return digits ? `Rp ${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}` : raw;
}

document.querySelectorAll(
  'input[name="planned_cost"], input[name="actual_cost"], ' +
  'input[name="balance_before"], input[name="balance_after"], input[name="usage"]'
).forEach((field) => {
  field.value = formatRupiah(field.value);
  field.addEventListener("focusin", () => {
    const digits = field.value.replace(/\D/g, "");
    if (digits) field.value = digits;
  });
  field.addEventListener("focusout", () => {
    field.value = formatRupiah(field.value);
  });
});
