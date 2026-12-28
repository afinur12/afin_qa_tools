(function () {
  // Used by both the {{var}}-in-a-plain-field overlay and the code-editor
  // overlay (further down). Declared here, right at the top: it's a `const`,
  // not a `function` — unlike function declarations, `const` isn't
  // initialized until its line actually runs, so anything below that tried
  // to use it before reaching that line would hit "Cannot access
  // 'VAR_TOKEN_PATTERN' before initialization" (a real bug this file had,
  // caught by attachCodeEditor being called unconditionally — i.e. before
  // the builder-only early-return below — for the Built-in Variables page).
  const VAR_TOKEN_PATTERN = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}/g;

  // Same TDZ hazard as above: wrapVarTokens (below) runs during the very
  // first render of the URL bar, well before the {{variable}} autocomplete
  // section further down this file would otherwise define this — so it has
  // to live up here too. Pages that don't render the Builder (Built-in
  // Variables' own script editor, etc.) never set window.__AC_VARIABLES__,
  // hence the fallback; nothing on those pages contains {{name}} tokens.
  const AC_VARIABLES = window.__AC_VARIABLES__ || [];
  const AC_VARIABLE_NAMES = new Set(AC_VARIABLES.map((v) => v.name));

  // Matches icon_chevron() in macros.html — used for the collapsible
  // Response Headers <details> summary, built as a plain string here since
  // it's assembled into an innerHTML template, not rendered by Jinja.
  const CHEVRON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>';

  // Used by the Response Payload toolbar's search toggle and inside the
  // search bar itself — built once here rather than duplicated at each
  // usage site.
  const ICON_SEARCH_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>';

  // Matches icon_pin() in macros.html — used to redraw the pin glyph inside
  // Pinned Center cards, built from an innerHTML template rather than the
  // Jinja macro for the same reason CHEVRON_SVG stands in for icon_chevron.
  const icon_pin_svg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5M9 10.5 7 12l2 1.5V17h6v-3.5L17 12l-2-1.5V5a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2z"/></svg>';
  // Matches icon_folder() in macros.html — used for the folder glyph on
  // pinned-folder cards, same reason as icon_pin_svg above.
  const icon_folder_svg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

  // Same TDZ hazard as VAR_TOKEN_PATTERN above: currentHeaders() (defined
  // much further down) reads this, and now gets called during the request
  // body editor's own initial, synchronous setup (attachCodeEditor's
  // language resolver calls detectBodyLanguage(currentHeaders(), ...)) —
  // which runs before execution ever reaches this `const`'s original
  // declaration line whenever a request already has a saved header at
  // page load. That threw "Cannot access 'SENSITIVE_HEADER_PATTERN'
  // before initialization", an uncaught exception that aborted the rest
  // of this script — including the Send button's own click listener
  // further down, never wiring it up.
  const SENSITIVE_HEADER_PATTERN = /authorization|cookie|api[-_]?key|token|secret|password/i;

  // Registered unconditionally: the Variables modal's Value/Script toggle
  // is also used on the standalone Built-in Variables page, which has none
  // of the builder-only elements the early-return below guards.
  document.addEventListener("change", (event) => {
    if (!event.target.matches("[data-ac-var-kind-select]")) return;
    const form = event.target.closest("form");
    const valueField = form.querySelector("[data-ac-var-value-field]");
    const scriptField = form.querySelector("[data-ac-var-script-field]");
    const isScript = event.target.value === "SCRIPT";
    if (valueField) valueField.hidden = isScript;
    if (scriptField) scriptField.hidden = !isScript;
    // The script textarea's auto-grown height was meaningless while this
    // field itself was hidden (display:none) — now that it's visible,
    // force its already-wired code-editor listener to recompute it.
    if (isScript) scriptField?.querySelector("[data-ac-script-editor]")?.dispatchEvent(new Event("input"));
  });

  // Also unconditional: every variable's Script field (builder page and
  // Built-in Variables page alike) gets the same editable-code-block
  // treatment as the request body. attachCodeEditor/renderCodeHighlight are
  // shared globals from app.js now (loaded before this file), so calling
  // them here — ahead of the builder-only early-return below, and ahead of
  // wrapVarTokens's own literal source position further down this same
  // IIFE (a hoisted `function` declaration, safe to call early) — is safe.
  document.querySelectorAll("[data-ac-script-editor]").forEach((ta) => attachCodeEditor(ta, "python", { postProcess: wrapVarTokens }));

  // A script field wired up while its modal was still hidden has a stale
  // auto-grown height — force a resync the moment its modal opens.
  document.addEventListener("click", (event) => {
    const trigger = event.target.closest("[data-modal-open]");
    if (!trigger) return;
    const modal = document.getElementById(trigger.dataset.modalOpen);
    modal?.querySelectorAll("[data-ac-script-editor]").forEach((ta) => ta.dispatchEvent(new Event("input")));
  });

  const root = document.querySelector("[data-ac-tree]");
  if (!root) return; // not on the API Client builder page

  const CURRENT = window.__AC_CURRENT__ || { id: null, method: "GET", url: "", headers: [], body: "", body_mode: "json", collection_id: null };
  // Set while a tab switch is replaying its stored fields into the DOM, so
  // the synthetic "input" events that replay fires (needed so highlight
  // overlays / param sync stay correct) aren't mistaken for a real user
  // edit by the autosave/tab-sync listeners below.
  let applyingTab = false;

  // toast() is a shared global from app.js — this page has no full-page
  // redirect for most actions, so the flash-cookie mechanism the rest of
  // the app relies on doesn't apply here. Moved out of this file once Test
  // Data's beautify button (testcases_step_data.js) needed the same thing.

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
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
  }

  // ── Tree: expand/collapse + search filter ────────────────────────────────
  // Collections/folders default to collapsed, remembering only what the
  // user has explicitly expanded — so an empty/missing localStorage entry
  // (first visit, or a folder created since) naturally means "collapsed",
  // matching the default without needing separate first-visit handling.
  const TREE_EXPANDED_KEY = "qa-toolbox:api-client-tree-expanded";

  function loadExpandedNodes() {
    try {
      const raw = localStorage.getItem(TREE_EXPANDED_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }
  function persistExpandedNodes(set) {
    try {
      localStorage.setItem(TREE_EXPANDED_KEY, JSON.stringify(Array.from(set)));
    } catch {}
  }
  // Collection rows carry only data-ac-drop-collection; folder rows carry
  // both that and data-ac-drop-folder — folder ids are unique on their own
  // (a DB primary key), so a folder's node id doesn't need the collection
  // id folded in too.
  function treeNodeIdFor(row) {
    if (row.classList.contains("is-collection")) return `collection-${row.dataset.acDropCollection}`;
    if (row.classList.contains("is-folder")) return `folder-${row.dataset.acDropFolder}`;
    return null;
  }

  const expandedNodes = loadExpandedNodes();

  root.querySelectorAll("[data-ac-tree-toggle]").forEach((row) => {
    const nodeId = treeNodeIdFor(row);
    if (nodeId && !expandedNodes.has(nodeId)) {
      row.classList.add("is-collapsed");
      const initialChildren = row.nextElementSibling;
      if (initialChildren && initialChildren.classList.contains("ac-tree-children")) {
        initialChildren.classList.add("is-collapsed");
      }
    }
    row.querySelector(".ac-chev").addEventListener("click", (event) => {
      event.preventDefault();
      row.classList.toggle("is-collapsed");
      const children = row.nextElementSibling;
      if (children && children.classList.contains("ac-tree-children")) {
        children.classList.toggle("is-collapsed");
      }
      if (nodeId) {
        if (row.classList.contains("is-collapsed")) expandedNodes.delete(nodeId);
        else expandedNodes.add(nodeId);
        persistExpandedNodes(expandedNodes);
      }
    });
  });

  const treeSearch = document.querySelector("[data-ac-tree-search]");
  if (treeSearch) {
    treeSearch.addEventListener("input", () => {
      const q = treeSearch.value.trim().toLowerCase();
      // Force every folder open while searching (without touching the
      // persisted collapse state above) — otherwise a match nested under a
      // collapsed folder would filter to visible yet still render nothing,
      // since a collapsed ancestor's display:none hides it regardless of
      // its own inline style.
      root.classList.toggle("ac-tree-searching", !!q);
      root.querySelectorAll(".ac-tree-row").forEach((row) => {
        const name = row.querySelector(".ac-tree-name").textContent.toLowerCase();
        // Requests also carry their URL (data-ac-tree-url) — a saved curl
        // command's identity lives in its URL as much as its name, so a
        // search for a path segment or host should surface it too.
        const url = (row.dataset.acTreeUrl || "").toLowerCase();
        const matches = !q || name.includes(q) || url.includes(q);
        row.closest("a, div").style.display = matches ? "" : "none";
      });
    });
  }

  // ── Tree: drag a request onto a folder/collection to move it ────────────
  // A handle-arm-then-drag gesture, same convention as the section reorder
  // in app.js — request rows are <a href> links, which browsers make
  // natively draggable on their own (for "drag this link" gestures) even
  // without draggable="true", so gating on a dedicated handle avoids that
  // native behavior firing instead of this one on an ordinary click.
  let draggingRequest = null;

  root.querySelectorAll("[data-ac-drag-handle]").forEach((handle) => {
    handle.addEventListener("pointerdown", () => {
      const row = handle.closest("[data-ac-drag-request]");
      if (row) row.draggable = true;
    });
  });

  document.addEventListener("pointerup", () => {
    root.querySelectorAll("[data-ac-drag-request]").forEach((row) => { row.draggable = false; });
  });

  root.querySelectorAll("[data-ac-drag-request]").forEach((row) => {
    row.addEventListener("dragstart", (event) => {
      if (!row.draggable) return;
      draggingRequest = row;
      row.classList.add("is-dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", row.dataset.acDragRequest);
    });
    row.addEventListener("dragend", () => {
      const container = row.parentElement;
      const reordered =
        container && container.classList.contains("ac-tree-children") &&
        container.dataset.acContainerCollection === row.dataset.acRequestCollection &&
        (container.dataset.acContainerFolder || "") === (row.dataset.acRequestFolder || "");
      row.classList.remove("is-dragging");
      row.draggable = false;
      draggingRequest = null;
      root.querySelectorAll(".is-drop-target").forEach((el) => el.classList.remove("is-drop-target"));
      if (reordered) persistRequestOrder(container);
    });
  });

  root.querySelectorAll("[data-ac-drop-target]").forEach((target) => {
    target.addEventListener("dragover", (event) => {
      if (!draggingRequest) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      target.classList.add("is-drop-target");
    });
    target.addEventListener("dragleave", () => target.classList.remove("is-drop-target"));
    target.addEventListener("drop", async (event) => {
      if (!draggingRequest) return;
      event.preventDefault();
      target.classList.remove("is-drop-target");
      const moved = draggingRequest;
      const children = target.nextElementSibling;
      if (!children || !children.classList.contains("ac-tree-children")) return;

      const body = new FormData();
      body.append("collection_id", target.dataset.acDropCollection);
      body.append("folder_id", target.dataset.acDropFolder || "");
      try {
        const response = await fetch(`/api-client/requests/${moved.dataset.acDragRequest}/move`, { method: "POST", body });
        if (!response.ok) throw new Error("move failed");
        children.appendChild(moved);
        // Follows wherever it actually landed, not where it started — same
        // rule the server-rendered tree uses (target depth + 1).
        const targetDepth = parseInt(target.style.getPropertyValue("--tree-depth") || "0", 10);
        moved.style.setProperty("--tree-depth", String(targetDepth + 1));
        // Keep the row's own container identity in sync so a same-folder
        // reorder drag works immediately after, without a page reload.
        moved.dataset.acRequestCollection = target.dataset.acDropCollection;
        moved.dataset.acRequestFolder = target.dataset.acDropFolder || "";
        toast(`Moved to "${target.querySelector(".ac-tree-name").textContent}".`);
      } catch {
        toast("Couldn't move the request — try again.", "danger");
      }
    });
  });

  // ── Tree: drag a request onto a sibling to reorder within its folder ────
  // Live-shuffles the row as you drag, same convention as the section
  // reorder in app.js. Scoped to the request's own container — dragging
  // over a different folder's list does nothing; use that folder's header
  // row (the gesture above) to move it there instead.
  function siblingRequestRows(container) {
    return Array.from(container.children).filter((el) => el.classList.contains("is-request"));
  }

  async function persistRequestOrder(container) {
    const body = new FormData();
    body.append("collection_id", container.dataset.acContainerCollection);
    body.append("folder_id", container.dataset.acContainerFolder || "");
    body.append("order", siblingRequestRows(container).map((row) => row.dataset.acDragRequest).join(","));
    try {
      const response = await fetch("/api-client/requests/reorder", { method: "POST", body });
      if (!response.ok) throw new Error("reorder failed");
    } catch {
      toast("Couldn't save the new order — try again.", "danger");
    }
  }

  root.querySelectorAll(".ac-tree-children").forEach((container) => {
    container.addEventListener("dragover", (event) => {
      if (!draggingRequest) return;
      const sameContainer =
        container.dataset.acContainerCollection === draggingRequest.dataset.acRequestCollection &&
        (container.dataset.acContainerFolder || "") === (draggingRequest.dataset.acRequestFolder || "");
      if (!sameContainer) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";

      const siblings = siblingRequestRows(container);
      const after = siblings.find((row) => {
        if (row === draggingRequest) return false;
        const box = row.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2;
      });
      if (after) {
        if (after !== draggingRequest.nextElementSibling) container.insertBefore(draggingRequest, after);
      } else if (siblings[siblings.length - 1] !== draggingRequest) {
        container.appendChild(draggingRequest);
      }
    });
    container.addEventListener("drop", (event) => {
      if (draggingRequest) event.preventDefault();
    });
  });

  // ── Collections drawer: resizable width ──────────────────────────────────
  const DRAWER_WIDTH_KEY = "qa-toolbox:api-client-drawer-width";
  const drawerPanel = document.querySelector(".modal--drawer");
  const drawerHandle = document.querySelector("[data-ac-drawer-resize]");
  if (drawerPanel && drawerHandle) {
    try {
      const savedWidth = localStorage.getItem(DRAWER_WIDTH_KEY);
      if (savedWidth) drawerPanel.style.width = `${savedWidth}px`;
    } catch {
      /* storage unavailable — falls back to the CSS default width */
    }

    let dragStartX = 0;
    let dragStartWidth = 0;

    function onDragMove(event) {
      const clientX = event.touches ? event.touches[0].clientX : event.clientX;
      // Anchored to the right edge, so dragging left (negative delta) grows it.
      const next = dragStartWidth + (dragStartX - clientX);
      const min = 280;
      const max = Math.round(window.innerWidth * 0.88);
      drawerPanel.style.width = `${Math.min(max, Math.max(min, next))}px`;
    }

    function onDragEnd() {
      document.removeEventListener("mousemove", onDragMove);
      document.removeEventListener("mouseup", onDragEnd);
      document.removeEventListener("touchmove", onDragMove);
      document.removeEventListener("touchend", onDragEnd);
      document.body.classList.remove("is-resizing-drawer");
      try {
        localStorage.setItem(DRAWER_WIDTH_KEY, String(Math.round(drawerPanel.getBoundingClientRect().width)));
      } catch {
        /* storage unavailable — width just won't persist across reloads */
      }
    }

    function onDragStart(event) {
      event.preventDefault();
      dragStartX = event.touches ? event.touches[0].clientX : event.clientX;
      dragStartWidth = drawerPanel.getBoundingClientRect().width;
      document.body.classList.add("is-resizing-drawer");
      document.addEventListener("mousemove", onDragMove);
      document.addEventListener("mouseup", onDragEnd);
      document.addEventListener("touchmove", onDragMove, { passive: false });
      document.addEventListener("touchend", onDragEnd);
    }

    drawerHandle.addEventListener("mousedown", onDragStart);
    drawerHandle.addEventListener("touchstart", onDragStart, { passive: false });
  }

  // ── Layout toggle (stacked / split) ──────────────────────────────────────
  const LAYOUT_KEY = "qa-toolbox:api-client-layout";
  const WRAP_KEY = "qa-toolbox:api-client-wrap";
  const layoutWrap = document.querySelector("[data-ac-layout]");
  const layoutButtons = document.querySelectorAll("[data-ac-layout-btn]");

  function applyLayout(mode) {
    if (!layoutWrap) return;
    layoutWrap.classList.toggle("ac-split", mode === "split");
    layoutWrap.classList.toggle("ac-stacked", mode !== "split");
    layoutButtons.forEach((btn) => btn.classList.toggle("is-active", btn.dataset.acLayoutBtn === mode));
  }

  layoutButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.acLayoutBtn;
      applyLayout(mode);
      try { localStorage.setItem(LAYOUT_KEY, mode); } catch { /* storage unavailable */ }
    });
  });

  try {
    const saved = localStorage.getItem(LAYOUT_KEY);
    if (saved) applyLayout(saved);
  } catch { /* storage unavailable — stays stacked */ }


  // ── Header rows: add / remove / sensitive flag ───────────────────────────
  const headersContainer = document.querySelector("[data-ac-headers]");
  const headerCount = document.querySelector("[data-ac-header-count]");

  function updateHeaderCount() {
    if (!headerCount) return;
    const filled = headerRows().filter((row) => row.querySelector("[data-ac-header-key]").value.trim()).length;
    headerCount.textContent = String(filled);
  }

  function headerRows() {
    return Array.from(headersContainer.querySelectorAll("[data-ac-header-row]"));
  }

  function addHeaderRow(key, value) {
    const row = document.createElement("tr");
    row.setAttribute("data-ac-header-row", "");
    row.innerHTML = `
      <td><input class="ac-kv-key" data-ac-header-key placeholder="Key" value="${escapeAttr(key || "")}"></td>
      <td><input data-ac-header-value placeholder="Value" value="${escapeAttr(value || "")}"></td>
      <td class="ac-kv-actions">
        <button type="button" class="btn act edit ac-sensitive-flag" data-ac-sensitive-toggle title="Mark sensitive — masked in exported images">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
        </button>
        <button type="button" class="btn act remove" data-ac-remove-header title="Remove header" aria-label="Remove header">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </td>`;
    headersContainer.appendChild(row);
    updateHeaderCount();
    initVariableHighlighting(row);
    return row;
  }

  function escapeAttr(s) {
    return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  }

  // ── {{variable}} highlighting inside editable fields ─────────────────────
  // A plain <input>/<textarea> can't style part of its own text, so this
  // overlays a non-interactive layer showing the same text with {{name}}
  // tokens colored, and makes the real field's glyphs transparent (keeping
  // a visible caret) so only the overlay's colors show through underneath
  // — the standard trick for "syntax highlighting" inside a native field.
  // Alternates two chip colors across the tokens found in one string, so
  // adjacent variables (e.g. {{amdocs-cm}}{{base_url_dev_tc}} with nothing
  // between them) read as two distinct chips instead of one unbroken block
  // of the same green.
  function wrapVarTokens(html) {
    let index = 0;
    return html.replace(VAR_TOKEN_PATTERN, (match, name) => {
      // Only a token that actually resolves (matches a real built-in/
      // global/collection variable) gets the badge treatment — anything
      // else ({{randomkjfdxk}}, a typo, {{}} you haven't defined yet) is
      // left as plain text so the highlight can be trusted as "this will
      // really substitute", not just "this looks like {{...}}".
      if (!AC_VARIABLE_NAMES.has(name)) return match;
      const cls = index % 2 === 0 ? "ac-var-token" : "ac-var-token-alt";
      index += 1;
      return `<span class="${cls}">${match}</span>`;
    });
  }

  function highlightMarkup(text) {
    return wrapVarTokens(escapeHtml(text));
  }

  function attachVariableHighlight(field) {
    if (!field || field.dataset.acHighlighted) return;
    field.dataset.acHighlighted = "1";

    const computed = getComputedStyle(field);
    const isTextarea = field.tagName === "TEXTAREA";

    const wrap = document.createElement("div");
    wrap.className = "ac-highlight-wrap";
    // Take over whatever flex/width sizing the bare field had, so the
    // wrapper claims the same space in its parent flex row (or block) —
    // a fixed-width header key input and a flex-grow URL bar both need to
    // keep behaving the way they did before being wrapped.
    wrap.style.flex = computed.flex;
    wrap.style.minWidth = computed.minWidth;
    if (isTextarea) wrap.style.width = "100%";

    field.parentNode.insertBefore(wrap, field);
    wrap.appendChild(field);

    const overlay = document.createElement("div");
    overlay.className = "ac-highlight-overlay" + (isTextarea ? " is-multiline" : "");
    wrap.appendChild(overlay);

    ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
     "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
     "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"].forEach((prop) => {
      overlay.style[prop] = computed[prop];
    });

    field.classList.add("ac-highlight-field");
    field.style.flex = "1 1 auto";
    field.style.width = "100%";

    function sync() {
      overlay.innerHTML = highlightMarkup(field.value);
      overlay.scrollLeft = field.scrollLeft;
      overlay.scrollTop = field.scrollTop;
    }
    field.addEventListener("input", sync);
    field.addEventListener("scroll", () => {
      overlay.scrollLeft = field.scrollLeft;
      overlay.scrollTop = field.scrollTop;
    });
    sync();
  }

  // [data-ac-body] is deliberately excluded here — it gets its own fuller
  // treatment (hljs JSON coloring + a line-number gutter, not just
  // {{var}} tokens) via attachBodyCodeEditor below.
  const AC_SIMPLE_HIGHLIGHT_SELECTOR = "[data-ac-url], [data-ac-header-key], [data-ac-header-value], [data-ac-param-key], [data-ac-param-value], [data-ac-form-key], [data-ac-form-value]";

  function initVariableHighlighting(scope) {
    (scope || document).querySelectorAll(AC_SIMPLE_HIGHLIGHT_SELECTOR).forEach(attachVariableHighlight);
    if (scope && scope.matches && scope.matches(AC_SIMPLE_HIGHLIGHT_SELECTOR)) {
      attachVariableHighlight(scope);
    }
  }

  initVariableHighlighting(document);

  // The URL bar auto-grows to fit wrapped text instead of horizontally
  // scrolling — the same "height:auto then scrollHeight" trick
  // syncNoteTextarea/attachCodeEditor use elsewhere. Re-queried fresh (not
  // cached) since every call site that sets [data-ac-url].value
  // programmatically (tab switch, curl paste, params sync) already
  // dispatches its own "input" event right after, which this just piggybacks
  // on rather than needing its own hook into each of them.
  function autoGrowUrlBar() {
    const field = document.querySelector("[data-ac-url]");
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }
  document.querySelector("[data-ac-url]")?.addEventListener("input", autoGrowUrlBar);
  autoGrowUrlBar();

  // ── Body language detection — shared by the request body editor and the
  // response payload viewer, so both highlight the same six content types
  // the same way. Content-Type is the primary signal (it's what actually
  // determines the wire format); with none set, fall back to sniffing the
  // body's own shape. xml doubles for html (hljs's xml grammar already
  // handles both); x-www-form-urlencoded and text/plain both render as
  // plaintext — there's no dedicated grammar for key=value&key=value, and
  // it doesn't gain much from token coloring anyway.
  function detectBodyLanguage(headers, body) {
    const found = (headers || []).find(([k]) => (k || "").toLowerCase() === "content-type");
    const ct = (found ? found[1] : "").toLowerCase();
    if (ct.includes("json")) return "json";
    if (ct.includes("graphql")) return "graphql";
    if (ct.includes("xml") || ct.includes("html")) return "xml";
    if (ct) return "plaintext"; // an explicit content-type we don't special-case (urlencoded, text/plain, ...)

    const trimmed = (body || "").trim();
    if (!trimmed) return "json"; // no signal at all yet — matches the field's own default
    if (trimmed[0] === "<") return "xml";
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      return "plaintext";
    }
  }

  // renderCodeHighlight/attachCodeEditor are shared globals from app.js —
  // Test Data (testcases_step_data.js) needs the exact same mechanism, so
  // it moved there rather than staying duplicated in two files. wrapVarTokens
  // is passed in as attachCodeEditor's optional postProcess hook, since
  // re-wrapping {{var}} tokens on top of hljs's own spans is specific to
  // this page (Test Data has no variable-token concept).
  // ── Body type: none / raw (JSON, Text, XML, HTML) / urlencoded / form-data
  // The dropdown's value is the request's body_mode (see app/api_body.py).
  // Raw modes keep using the code editor; both form modes share one
  // key/value table, sent as JSON rows and encoded server-side after
  // {{variable}} substitution. Declared before attachCodeEditor below: its
  // language resolver runs synchronously and reads bodyModeSelect.
  const bodyModeSelect = document.querySelector("[data-ac-body-mode]");
  const formRowsContainer = document.querySelector("[data-ac-form-rows]");
  const RAW_BODY_LANGUAGE = { json: "json", text: "plaintext", xml: "xml", html: "xml" };
  const FORM_BODY_MODES = new Set(["urlencoded", "formdata"]);

  function currentBodyMode() {
    return bodyModeSelect?.value || "json";
  }

  function bodyKind(mode) {
    if (mode === "none") return "none";
    return FORM_BODY_MODES.has(mode) ? "form" : "raw";
  }

  const bodyField = document.querySelector("[data-ac-body]");
  attachCodeEditor(
    bodyField,
    () => RAW_BODY_LANGUAGE[currentBodyMode()] || detectBodyLanguage(currentHeaders(), bodyField ? bodyField.value : ""),
    { postProcess: wrapVarTokens },
  );

  function formRows() {
    return formRowsContainer ? Array.from(formRowsContainer.querySelectorAll("[data-ac-form-row]")) : [];
  }

  function addFormRow(key, value, { description = "", enabled = true } = {}) {
    if (!formRowsContainer) return null;
    const row = document.createElement("tr");
    row.setAttribute("data-ac-form-row", "");
    row.classList.toggle("is-disabled", !enabled);
    row.innerHTML = `
      <td class="ac-form-check"><input type="checkbox" data-ac-form-enabled ${enabled ? "checked" : ""} title="Send this field" aria-label="Send this field"></td>
      <td><input class="ac-kv-key" data-ac-form-key placeholder="Key" value="${escapeAttr(key || "")}"></td>
      <td><input data-ac-form-value placeholder="Value" value="${escapeAttr(value || "")}"></td>
      <td><input data-ac-form-desc placeholder="Description" value="${escapeAttr(description)}"></td>
      <td class="ac-kv-actions">
        <button type="button" class="btn act remove" data-ac-remove-form-row title="Remove field" aria-label="Remove field">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </td>`;
    formRowsContainer.appendChild(row);
    initVariableHighlighting(row);
    return row;
  }

  function currentFormRows() {
    return formRows()
      .map((row) => ({
        key: row.querySelector("[data-ac-form-key]").value,
        value: row.querySelector("[data-ac-form-value]").value,
        description: row.querySelector("[data-ac-form-desc]").value,
        enabled: row.querySelector("[data-ac-form-enabled]").checked,
      }))
      .filter((r) => r.key || r.value || r.description);
  }

  function parseFormRows(body) {
    try {
      const data = JSON.parse(body || "[]");
      return Array.isArray(data) ? data.filter((r) => r && typeof r === "object") : [];
    } catch {
      return [];
    }
  }

  function decodeFormComponent(s) {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      return s;
    }
  }

  function urlencodedTextToRows(text) {
    return text.split("&").filter(Boolean).map((pair) => {
      const eq = pair.indexOf("=");
      const key = eq === -1 ? pair : pair.slice(0, eq);
      const value = eq === -1 ? "" : pair.slice(eq + 1);
      return { key: decodeFormComponent(key), value: decodeFormComponent(value), description: "", enabled: true };
    });
  }

  // A request saved before body modes existed has body_mode "" — pick the
  // mode its Content-Type/body already implied, the same signals the old
  // editor used for highlighting. The next autosave stores the result.
  function inferBodyMode(headers, body) {
    const found = (headers || []).find(([k]) => (k || "").toLowerCase() === "content-type");
    const ct = (found ? found[1] : "").toLowerCase();
    const text = body || "";
    if (ct.includes("x-www-form-urlencoded") && text.trim()) {
      return { mode: "urlencoded", body: JSON.stringify(urlencodedTextToRows(text.trim())) };
    }
    const lang = detectBodyLanguage(headers, text);
    if (lang === "json") return { mode: "json", body: text };
    if (lang === "xml") return { mode: ct.includes("html") ? "html" : "xml", body: text };
    return { mode: "text", body: text };
  }

  function showBodyMode() {
    const kind = bodyKind(currentBodyMode());
    document.querySelectorAll("[data-ac-body-view]").forEach((el) => {
      el.hidden = el.dataset.acBodyView !== kind;
    });
    if (kind === "form" && !formRows().length) addFormRow("", "");
    // Re-highlights with the new mode's language (and repaints the overlay
    // the code editor couldn't size while it was hidden).
    bodyField?.dispatchEvent(new Event("input"));
  }

  // Replaces the whole body (mode + content) — tab switch, curl paste,
  // page load. `mode` "" means "work it out" (see inferBodyMode).
  function setBody(mode, body, headers) {
    const next = mode ? { mode, body: body || "" } : inferBodyMode(headers, body);
    if (bodyModeSelect) bodyModeSelect.value = next.mode;
    if (formRowsContainer) formRowsContainer.innerHTML = "";
    if (FORM_BODY_MODES.has(next.mode)) {
      parseFormRows(next.body).forEach((r) => addFormRow(r.key, r.value, { description: r.description || "", enabled: r.enabled !== false }));
      if (bodyField) bodyField.value = "";
    } else if (bodyField) {
      bodyField.value = next.body;
    }
    showBodyMode();
    // Bubbling, unlike showBodyMode's own resync, so autosave/tab-sync see
    // it (both skip it themselves while a tab is being replayed).
    bodyField?.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function currentBody() {
    if (FORM_BODY_MODES.has(currentBodyMode())) return JSON.stringify(currentFormRows());
    return bodyField ? bodyField.value : "";
  }

  bodyModeSelect?.addEventListener("change", showBodyMode);

  document.querySelector("[data-ac-add-form-row]")?.addEventListener("click", () => {
    addFormRow("", "")?.querySelector("[data-ac-form-key]").focus();
  });

  formRowsContainer?.addEventListener("click", (event) => {
    const removeBtn = event.target.closest("[data-ac-remove-form-row]");
    if (!removeBtn) return;
    removeBtn.closest("[data-ac-form-row]").remove();
    if (!formRows().length) addFormRow("", "");
  });

  formRowsContainer?.addEventListener("change", (event) => {
    if (!event.target.matches("[data-ac-form-enabled]")) return;
    event.target.closest("[data-ac-form-row]").classList.toggle("is-disabled", !event.target.checked);
  });

  // Content-Type drives the request body's highlighting language (see
  // detectBodyLanguage above) — since it's the "language" argument that
  // was passed to attachCodeEditor, not something that field's own
  // "input" event fires for, a header add/edit/remove has to explicitly
  // nudge the body editor to resync.
  function resyncBodyLanguage() {
    bodyField?.dispatchEvent(new Event("input"));
  }

  document.querySelector("[data-ac-body-copy]")?.addEventListener("click", async () => {
    await copyText(bodyField?.value || "");
    toast("Request body copied");
  });

  document.querySelector("[data-ac-body-beautify]")?.addEventListener("click", () => {
    if (!bodyField) return;
    const raw = bodyField.value.trim();
    if (!raw) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      toast("Not valid JSON — can't beautify", "danger");
      return;
    }
    bodyField.value = JSON.stringify(parsed, null, 2);
    bodyField.dispatchEvent(new Event("input"));
  });

  document.querySelector("[data-ac-add-header]")?.addEventListener("click", () => addHeaderRow("", ""));

  headersContainer?.addEventListener("click", (event) => {
    const removeBtn = event.target.closest("[data-ac-remove-header]");
    if (removeBtn) {
      removeBtn.closest("[data-ac-header-row]").remove();
      updateHeaderCount();
      resyncBodyLanguage();
      return;
    }
    const sensitiveBtn = event.target.closest("[data-ac-sensitive-toggle]");
    if (sensitiveBtn) {
      const isOn = sensitiveBtn.classList.toggle("is-on");
      // Inline style rather than trusting the stylesheet cascade: this
      // button already carries .btn.act.edit (3 classes), and a same-file
      // .is-on override needs equal-or-higher specificity to ever win, so
      // setting it directly here is the reliable path. Longhand
      // backgroundColor, not the background shorthand — setting the
      // shorthand to a bare var() doesn't reliably expand into
      // background-color across browsers.
      sensitiveBtn.style.backgroundColor = isOn ? "var(--warn-bg)" : "";
      sensitiveBtn.style.color = isOn ? "var(--warn)" : "";
    }
  });

  headersContainer?.addEventListener("input", (event) => {
    if (event.target.matches("[data-ac-header-key]")) updateHeaderCount();
    if (event.target.matches("[data-ac-header-key], [data-ac-header-value]")) resyncBodyLanguage();
  });

  function currentHeaders() {
    return headerRows()
      .map((row) => [
        row.querySelector("[data-ac-header-key]").value.trim(),
        row.querySelector("[data-ac-header-value]").value,
        row.querySelector("[data-ac-sensitive-toggle]").classList.contains("is-on") || SENSITIVE_HEADER_PATTERN.test(row.querySelector("[data-ac-header-key]").value),
      ])
      .filter(([key]) => key);
  }

  function currentPayload() {
    return {
      method: document.querySelector("[data-ac-method]").value,
      url: document.querySelector("[data-ac-url]").value,
      headers: currentHeaders().map(([k, v]) => [k, v]),
      body: currentBody(),
      body_mode: currentBodyMode(),
      collection_id: CURRENT.collection_id,
      request_id: CURRENT.id,
    };
  }

  // Every edit that changes the request — autosave and the tab snapshot
  // both watch these. Bulk Edit textareas are included: they rebuild their
  // rows programmatically, which fires no input event of its own.
  const AC_REQUEST_INPUT_SELECTOR = "[data-ac-method], [data-ac-url], [data-ac-header-key], [data-ac-header-value], [data-ac-body], [data-ac-kv-bulk], [data-ac-form-key], [data-ac-form-value], [data-ac-form-desc]";
  const AC_REQUEST_CHANGE_SELECTOR = "[data-ac-method], [data-ac-body-mode], [data-ac-form-enabled]";
  const AC_REQUEST_CLICK_SELECTOR = "[data-ac-add-header], [data-ac-remove-header], [data-ac-sensitive-toggle], [data-ac-add-form-row], [data-ac-remove-form-row]";

  // ── {{variable}} autocomplete ─────────────────────────────────────────────
  // Triggers in the URL bar, header key/value inputs, and the body textarea:
  // typing "{{" opens a filtered list of every variable visible from here
  // (collection-scoped listed first, matching real resolution precedence —
  // see the server-side `all_variables` ordering in the api_client router).
  const AC_SCOPE_LABEL = { collection: "collection", global: "global", builtin: "built-in" };
  const AC_FIELD_SELECTOR = "[data-ac-url], [data-ac-header-key], [data-ac-header-value], [data-ac-param-key], [data-ac-param-value], [data-ac-form-key], [data-ac-form-value], [data-ac-body]";

  let suggestBox = null;
  let suggestField = null;
  let suggestMatchStart = -1;
  let suggestItems = [];
  let suggestActiveIndex = -1;

  function ensureSuggestBox() {
    if (!suggestBox) {
      suggestBox = document.createElement("div");
      suggestBox.className = "ac-varsuggest";
      suggestBox.hidden = true;
      document.body.appendChild(suggestBox);
    }
    return suggestBox;
  }

  function closeSuggest() {
    if (suggestBox) suggestBox.hidden = true;
    suggestField = null;
    suggestMatchStart = -1;
    suggestItems = [];
    suggestActiveIndex = -1;
  }

  function renderSuggest() {
    const box = ensureSuggestBox();
    box.innerHTML = suggestItems.map((item, i) => `
      <div class="ac-varsuggest-item${i === suggestActiveIndex ? " is-active" : ""}" data-index="${i}">
        <span class="ac-varsuggest-name">{{${item.name}}}</span>
        <span class="ac-varsuggest-scope">${AC_SCOPE_LABEL[item.scope] || item.scope}</span>
        ${item.description ? `<span class="ac-varsuggest-desc"></span>` : ""}
      </div>`).join("");
    // Descriptions can contain arbitrary user text — set via textContent,
    // never interpolated into the innerHTML string above.
    box.querySelectorAll(".ac-varsuggest-desc").forEach((el, i) => {
      el.textContent = suggestItems[i].description;
    });
    const rect = suggestField.getBoundingClientRect();
    box.style.left = `${rect.left + window.scrollX}px`;
    box.style.top = `${rect.bottom + window.scrollY + 4}px`;
    box.style.minWidth = `${Math.min(320, Math.max(220, rect.width))}px`;
    box.hidden = false;
  }

  function checkForVarTrigger(field) {
    if (typeof field.selectionStart !== "number") return;
    const pos = field.selectionStart;
    const before = field.value.slice(0, pos);
    const match = before.match(/\{\{([a-zA-Z0-9_-]*)$/);
    if (!match) {
      closeSuggest();
      return;
    }
    const partial = match[1].toLowerCase();
    // Prefix hits first (typing "base_url" should still lead with
    // base_url_dev_tc), then anything that merely contains what was typed
    // (so "dev_tc" also turns up base_url_dev_tc) — best of both.
    const startsWithMatches = AC_VARIABLES.filter((v) => v.name.toLowerCase().startsWith(partial));
    const containsMatches = partial
      ? AC_VARIABLES.filter((v) => !v.name.toLowerCase().startsWith(partial) && v.name.toLowerCase().includes(partial))
      : [];
    const matches = [...startsWithMatches, ...containsMatches].slice(0, 8);
    if (!matches.length) {
      closeSuggest();
      return;
    }
    suggestField = field;
    suggestMatchStart = pos - match[0].length;
    suggestItems = matches;
    suggestActiveIndex = 0;
    renderSuggest();
  }

  function applySuggest(item) {
    if (!suggestField) return;
    const field = suggestField;
    const pos = field.selectionStart;
    const insertion = `{{${item.name}}}`;
    field.value = field.value.slice(0, suggestMatchStart) + insertion + field.value.slice(pos);
    const newPos = suggestMatchStart + insertion.length;
    field.selectionStart = field.selectionEnd = newPos;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    closeSuggest();
    field.focus();
  }

  document.addEventListener("input", (event) => {
    if (!event.target.matches || !event.target.matches(AC_FIELD_SELECTOR)) return;
    checkForVarTrigger(event.target);
  });

  document.addEventListener("keydown", (event) => {
    if (!suggestBox || suggestBox.hidden) return;
    if (event.key === "Escape") {
      closeSuggest();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      suggestActiveIndex = Math.min(suggestActiveIndex + 1, suggestItems.length - 1);
      renderSuggest();
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      suggestActiveIndex = Math.max(suggestActiveIndex - 1, 0);
      renderSuggest();
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (suggestActiveIndex >= 0 && suggestItems[suggestActiveIndex]) {
        event.preventDefault();
        applySuggest(suggestItems[suggestActiveIndex]);
      }
    }
  });

  document.addEventListener("mousedown", (event) => {
    const item = event.target.closest(".ac-varsuggest-item");
    if (item && suggestBox && !suggestBox.hidden) {
      event.preventDefault();
      const index = parseInt(item.dataset.index, 10);
      if (suggestItems[index]) applySuggest(suggestItems[index]);
      return;
    }
    if (suggestBox && !suggestBox.hidden && event.target !== suggestField) {
      closeSuggest();
    }
  });

  // ── Populate hidden fields before "Save" / "Save As" submits ────────────
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!form.querySelector("[data-ac-hidden-method]")) return;
    const payload = currentPayload();
    form.querySelector("[data-ac-hidden-method]").value = payload.method;
    form.querySelector("[data-ac-hidden-url]").value = payload.url;
    form.querySelector("[data-ac-hidden-headers]").value = JSON.stringify(payload.headers);
    form.querySelector("[data-ac-hidden-body]").value = payload.body;
    form.querySelector("[data-ac-hidden-body-mode]").value = payload.body_mode;
  });

  // ── Autosave (already-saved requests only) ───────────────────────────────
  // A brand-new, never-saved request still goes through the "Save" modal
  // (it needs a name + a collection chosen, nothing to infer that from) —
  // but once it has an id, every further edit here debounces into a
  // background POST to the same edit route the manual Save button used,
  // same 700ms debounce + save-state-indicator pattern as the autosave
  // already used elsewhere in the app (see app.js's `submitAutosave`).
  (function initAutosave() {
    const editForm = document.getElementById("ac-edit-form");
    if (!editForm) return;

    // Visibility of the manual-save button / "Saved" label / "Save" (new)
    // link is owned by applyTabToDom (see "Request tabs" below) — it's the
    // one place that knows which tab is active, since that can now change
    // without a page reload. This IIFE only wires up autosave's behavior.
    const manualSaveBtn = document.querySelector("[data-ac-manual-save]");
    const stateEl = document.querySelector("[data-ac-save-state]");

    const SAVE_LABELS = { editing: "Unsaved changes", saving: "Saving…", saved: "Saved", error: "Not saved — retry" };
    function setState(state) {
      if (!stateEl) return;
      stateEl.textContent = SAVE_LABELS[state] || "";
      stateEl.dataset.state = state;
    }

    async function saveNow() {
      if (!CURRENT.id) return; // active tab is an unsaved "New Request" — nothing to autosave to
      setState("saving");
      const payload = currentPayload();
      const body = new FormData();
      body.append("name", CURRENT.name);
      body.append("method", payload.method);
      body.append("url", payload.url);
      body.append("headers_json", JSON.stringify(payload.headers));
      body.append("body", payload.body);
      body.append("body_mode", payload.body_mode);
      try {
        const response = await fetch(editForm.action, { method: "POST", body, headers: { "X-Requested-With": "fetch" } });
        setState(response.ok ? "saved" : "error");
      } catch {
        setState("error");
      }
    }

    let timer;
    function scheduleSave() {
      if (!CURRENT.id || applyingTab) return;
      setState("editing");
      clearTimeout(timer);
      timer = setTimeout(saveNow, 700);
    }

    document.addEventListener("input", (event) => {
      if (event.target.matches(AC_REQUEST_INPUT_SELECTOR)) scheduleSave();
    });
    document.addEventListener("change", (event) => {
      if (event.target.matches(AC_REQUEST_CHANGE_SELECTOR)) scheduleSave();
    });
    document.addEventListener("click", (event) => {
      if (event.target.closest(AC_REQUEST_CLICK_SELECTOR)) scheduleSave();
    });
    // Don't lose the last keystroke if the tab closes mid-debounce.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && stateEl?.dataset.state === "editing") {
        clearTimeout(timer);
        saveNow();
      }
    });
  })();

  // ── Paste-a-curl auto-fill ────────────────────────────────────────────────
  // applyParsedCurl fills the live builder from an already-parsed
  // /parse-curl response; shared by the paste handler below and by
  // autoFixSavedCurlUrl (self-heals a request whose saved `url` is itself
  // a raw curl string — see that function for why that can happen).
  function applyParsedCurl(data) {
    document.querySelector("[data-ac-method]").value = data.method;
    const urlField = document.querySelector("[data-ac-url]");
    urlField.value = data.url;
    headersContainer.innerHTML = "";
    (data.headers || []).forEach(([k, v]) => addHeaderRow(k, v));
    // Setting .value directly doesn't fire "input" on its own, and the URL
    // bar renders transparent text over a {{var}} overlay that only
    // repaints on "input" — skipping this leaves the address bar looking
    // blank even though its value is set correctly underneath. (setBody
    // does the same for the body editor.)
    urlField.dispatchEvent(new Event("input", { bubbles: true }));
    setBody(data.body_mode || "", data.body || "", data.headers || []);
  }

  const urlInput = document.querySelector("[data-ac-url]");
  urlInput?.addEventListener("paste", async (event) => {
    const text = (event.clipboardData || window.clipboardData).getData("text");
    if (!/^\s*curl\b/i.test(text || "")) return;
    event.preventDefault();
    try {
      const response = await fetch("/api-client/parse-curl", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await response.json();
      if (!data.matched) {
        urlInput.value = text;
        urlInput.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      applyParsedCurl(data);
      toast("Parsed from curl");
    } catch {
      urlInput.value = text;
      urlInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });

  // ── Self-heal a saved request whose URL is itself a raw curl string ─────
  // Before the quick "New Request" modals had their own curl-paste
  // handling, pasting a curl there saved it verbatim as the URL — so a
  // request created that way looks broken every single time it's opened,
  // not just once. Anything already saved that way gets parsed right on
  // load, same as a fresh paste, and the corrected fields are written back
  // so this only has to happen once per request.
  async function autoFixSavedCurlUrl() {
    if (!urlInput || !/^\s*curl\b/i.test(urlInput.value || "")) return;
    try {
      const response = await fetch("/api-client/parse-curl", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: urlInput.value }),
      });
      const data = await response.json();
      if (!data.matched) return;
      applyParsedCurl(data);
      toast("This saved request's URL was still a raw curl command — parsed it into Method/Headers/Body");

      const editForm = document.getElementById("ac-edit-form");
      if (editForm) {
        const payload = currentPayload();
        editForm.querySelector("[data-ac-hidden-method]").value = payload.method;
        editForm.querySelector("[data-ac-hidden-url]").value = payload.url;
        editForm.querySelector("[data-ac-hidden-headers]").value = JSON.stringify(payload.headers);
        editForm.querySelector("[data-ac-hidden-body]").value = payload.body;
        editForm.querySelector("[data-ac-hidden-body-mode]").value = payload.body_mode;
        await fetch(editForm.action, { method: "POST", body: new FormData(editForm) });
      }
    } catch {
      // Leave the raw curl text in place — paste-to-fix still works by hand.
    }
  }
  autoFixSavedCurlUrl();

  // ── Query Params, kept in sync with the URL bar's own query string ──────
  // Not a separate field of its own — the URL bar is still the one source
  // of truth that actually gets sent. This is a two-way convenience view
  // on top of it: editing a param row rewrites the URL bar's query string,
  // and editing the query string directly (typing, paste, curl-parse,
  // restoring from history) re-parses back into rows. `syncingParams`
  // stops the two directions from ping-ponging off each other.
  const paramsContainer = document.querySelector("[data-ac-params]");
  const paramCount = document.querySelector("[data-ac-param-count]");
  let syncingParams = false;

  function splitUrl(url) {
    const qIndex = url.indexOf("?");
    return qIndex === -1 ? { base: url, query: "" } : { base: url.slice(0, qIndex), query: url.slice(qIndex + 1) };
  }

  // Rows show the query text exactly as it sits in the URL bar — no
  // decoding here and (see encodeQueryPart) almost no encoding on the way
  // back, so the two views round-trip losslessly and {{variables}}, spaces
  // etc. stay as typed. Encoding for the wire happens once, server-side,
  // after variable substitution (_sanitize_url_for_wire in the router).
  function parseQueryString(query) {
    if (!query) return [];
    return query.split("&").filter(Boolean).map((pair) => {
      const eq = pair.indexOf("=");
      return eq === -1 ? [pair, ""] : [pair.slice(0, eq), pair.slice(eq + 1)];
    });
  }

  function paramRows() {
    return paramsContainer ? Array.from(paramsContainer.querySelectorAll("[data-ac-param-row]")) : [];
  }

  function currentParams() {
    return paramRows().map((row) => [
      row.querySelector("[data-ac-param-key]").value,
      row.querySelector("[data-ac-param-value]").value,
    ]);
  }

  // Only what would break the query string's own key=value&key=value
  // syntax gets escaped when a row is written back into the URL bar: "&"
  // and "#" anywhere, "=" in a key. Everything else ({{var}}, spaces, $,
  // unicode) is left exactly as typed.
  function encodeQueryPart(text, isKey) {
    return text.replace(isKey ? /[&#=]/g : /[&#]/g, (c) => encodeURIComponent(c));
  }

  function buildQueryString(params) {
    return params
      .filter(([k]) => k)
      .map(([k, v]) => `${encodeQueryPart(k, true)}=${encodeQueryPart(v, false)}`)
      .join("&");
  }

  function updateParamCount() {
    if (!paramCount) return;
    const filled = paramRows().filter((row) => row.querySelector("[data-ac-param-key]").value.trim()).length;
    paramCount.textContent = String(filled);
  }

  function addParamRow(key, value) {
    if (!paramsContainer) return;
    const row = document.createElement("tr");
    row.setAttribute("data-ac-param-row", "");
    row.innerHTML = `
      <td><input class="ac-kv-key" data-ac-param-key placeholder="Key" value="${escapeAttr(key || "")}"></td>
      <td><input data-ac-param-value placeholder="Value" value="${escapeAttr(value || "")}"></td>
      <td class="ac-kv-actions">
        <button type="button" class="btn act remove" data-ac-remove-param title="Remove param" aria-label="Remove param">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </td>`;
    paramsContainer.appendChild(row);
    initVariableHighlighting(row);
    updateParamCount();
    return row;
  }

  function syncParamsFromUrl() {
    if (syncingParams || !paramsContainer || !urlInput) return;
    syncingParams = true;
    const parsed = parseQueryString(splitUrl(urlInput.value).query);
    paramsContainer.innerHTML = "";
    parsed.forEach(([k, v]) => addParamRow(k, v));
    if (!parsed.length) addParamRow("", "");
    syncingParams = false;
  }

  function syncUrlFromParams() {
    if (syncingParams || !urlInput) return;
    syncingParams = true;
    const { base } = splitUrl(urlInput.value);
    const qs = buildQueryString(currentParams());
    urlInput.value = qs ? `${base}?${qs}` : base;
    // Re-triggers the URL bar's own {{var}} highlight overlay and the
    // autosave debounce — not a second params resync, syncingParams is
    // still true for the rest of this synchronous call.
    urlInput.dispatchEvent(new Event("input", { bubbles: true }));
    syncingParams = false;
  }

  document.querySelector("[data-ac-add-param]")?.addEventListener("click", () => {
    addParamRow("", "");
    syncUrlFromParams();
  });

  paramsContainer?.addEventListener("click", (event) => {
    const removeBtn = event.target.closest("[data-ac-remove-param]");
    if (!removeBtn) return;
    removeBtn.closest("[data-ac-param-row]").remove();
    if (!paramRows().length) addParamRow("", "");
    updateParamCount();
    syncUrlFromParams();
  });

  paramsContainer?.addEventListener("input", (event) => {
    if (!event.target.matches("[data-ac-param-key], [data-ac-param-value]")) return;
    updateParamCount();
    syncUrlFromParams();
  });

  urlInput?.addEventListener("input", syncParamsFromUrl);
  syncParamsFromUrl();

  // ── Bulk Edit toggle for Query Params / Request Headers ─────────────────
  // Each section gets a "Key-Value Edit" / "Bulk Edit" toggle; Bulk Edit is
  // a plain "key:value"-per-line textarea that rebuilds the real <tr> rows
  // on every keystroke (via the section's own addRow, so {{var}} highlight
  // wiring etc. all still happen normally) — so everything downstream
  // (Send, Save, counts, sensitive-header auto-detect, params<->URL sync)
  // keeps reading the same live DOM rows it always has, with no separate
  // "bulk mode" state for any of that code to know about.
  // The body form table also passes enabledSelector (a disabled row is
  // written as "//key:value") and descSelector (descriptions aren't part of
  // the bulk text, so they're carried over by key across a rebuild).
  function initKvBulkMode(sectionKey, { rowsContainer, keySelector, valueSelector, addRow, afterRebuild, enabledSelector, descSelector }) {
    const toggle = document.querySelector(`[data-ac-kv-mode="${sectionKey}"]`);
    const bulkArea = document.querySelector(`[data-ac-kv-bulk="${sectionKey}"]`);
    if (!toggle || !bulkArea || !rowsContainer) return;
    const section = toggle.closest("[data-ac-section]");

    function rowsToBulkText() {
      return Array.from(rowsContainer.children)
        .map((row) => {
          const key = row.querySelector(keySelector)?.value || "";
          const value = row.querySelector(valueSelector)?.value || "";
          const disabled = enabledSelector && !row.querySelector(enabledSelector)?.checked;
          return key ? `${disabled ? "//" : ""}${key}:${value}` : "";
        })
        .filter(Boolean)
        .join("\n");
    }

    function bulkTextToRows() {
      const descriptions = new Map(descSelector
        ? Array.from(rowsContainer.children).map((row) => [row.querySelector(keySelector)?.value, row.querySelector(descSelector)?.value || ""])
        : []);
      rowsContainer.innerHTML = "";
      let any = false;
      bulkArea.value.split("\n").forEach((rawLine) => {
        let line = rawLine.trim();
        if (!line) return;
        const disabled = Boolean(enabledSelector) && line.startsWith("//");
        if (disabled) line = line.slice(2);
        const sep = line.indexOf(":");
        const key = (sep === -1 ? line : line.slice(0, sep)).trim();
        const value = (sep === -1 ? "" : line.slice(sep + 1)).trim();
        if (!key) return;
        addRow(key, value, { enabled: !disabled, description: descriptions.get(key) || "" });
        any = true;
      });
      if (!any) addRow("", "");
      afterRebuild();
    }

    function setMode(mode) {
      toggle.querySelectorAll("[data-ac-kv-mode-btn]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.acKvModeBtn === mode);
      });
      section.querySelectorAll('[data-ac-kv-view="table"]').forEach((el) => { el.hidden = mode !== "table"; });
      section.querySelectorAll('[data-ac-kv-view="bulk"]').forEach((el) => { el.hidden = mode !== "bulk"; });
      if (mode === "bulk") bulkArea.value = rowsToBulkText();
    }

    toggle.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-ac-kv-mode-btn]");
      if (!btn) return;
      setMode(btn.dataset.acKvModeBtn);
    });

    bulkArea.addEventListener("input", bulkTextToRows);
  }

  initKvBulkMode("params", {
    rowsContainer: paramsContainer,
    keySelector: "[data-ac-param-key]",
    valueSelector: "[data-ac-param-value]",
    addRow: addParamRow,
    afterRebuild: () => {
      updateParamCount();
      syncUrlFromParams();
    },
  });

  initKvBulkMode("form", {
    rowsContainer: formRowsContainer,
    keySelector: "[data-ac-form-key]",
    valueSelector: "[data-ac-form-value]",
    enabledSelector: "[data-ac-form-enabled]",
    descSelector: "[data-ac-form-desc]",
    addRow: addFormRow,
    afterRebuild: () => {},
  });

  initKvBulkMode("headers", {
    rowsContainer: headersContainer,
    keySelector: "[data-ac-header-key]",
    valueSelector: "[data-ac-header-value]",
    addRow: addHeaderRow,
    afterRebuild: () => {
      updateHeaderCount();
      resyncBodyLanguage();
    },
  });

  // Same curl-paste auto-fill, but for the quick "New Request" modals' plain
  // URL field — those only have Name/Method/URL visible, so headers/body
  // land in hidden inputs (still submitted, just edited later in the full
  // builder). Delegated on document since a modal per collection/folder
  // means many of these fields exist at once, all created at render time.
  document.addEventListener("paste", async (event) => {
    const target = event.target;
    if (!target.matches || !target.matches("[data-ac-quickcreate-url]")) return;
    const text = (event.clipboardData || window.clipboardData).getData("text");
    if (!/^\s*curl\b/i.test(text || "")) return;
    event.preventDefault();
    const form = target.closest("form");
    try {
      const response = await fetch("/api-client/parse-curl", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await response.json();
      if (!data.matched) {
        target.value = text;
        return;
      }
      const methodField = form.querySelector("[data-ac-quickcreate-method]");
      if (methodField) methodField.value = data.method;
      target.value = data.url;
      const headersField = form.querySelector("[data-ac-quickcreate-headers]");
      if (headersField) headersField.value = JSON.stringify(data.headers || []);
      const bodyField = form.querySelector("[data-ac-quickcreate-body]");
      if (bodyField) bodyField.value = data.body || "";
      const bodyModeField = form.querySelector("[data-ac-quickcreate-body-mode]");
      if (bodyModeField) bodyModeField.value = data.body_mode || "";
      toast("Parsed from curl");
    } catch {
      target.value = text;
    }
  });

  // ── Send ──────────────────────────────────────────────────────────────────
  const sendBtn = document.querySelector("[data-ac-send]");
  const responseEmpty = document.querySelector("[data-ac-response-empty]");
  const responseBox = document.querySelector("[data-ac-response]");
  let lastSensitiveValues = [];

  function statusPillClass(status) {
    if (!status) return "is-fail";
    return status >= 200 && status < 400 ? "" : "is-fail";
  }

  function renderResponse(data, fromHistory) {
    responseEmpty.hidden = true;
    responseBox.hidden = false;
    lastSensitiveValues = data.sensitive_values || [];

    const historyNote = fromHistory
      ? `<p class="ac-hint">
           <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>
           Showing the last time this ran &mdash; hit Send for a fresh result.
         </p>`
      : "";

    if (data.error) {
      responseBox.innerHTML = `
        ${historyNote}
        <div class="ac-report-section-head">
          <span class="card-title">Response</span>
          <span class="ac-status-pill is-fail">Request failed</span>
        </div>
        <p class="muted" style="font-family: var(--font-mono); font-size: 12.5px;">${escapeHtml(data.error)}</p>`;
      return;
    }

    const unresolvedNote = (data.unresolved && data.unresolved.length)
      ? `<p class="ac-hint" style="color: var(--warn);">Unresolved: ${data.unresolved.map(escapeHtml).join(", ")}</p>`
      : "";

    const lines = (data.body || "").split("\n");
    const gutter = lines.map((_, i) => `<span>${i + 1}</span>`).join("");
    const lang = detectBodyLanguage(data.headers, data.body);
    const contentType = (data.headers || []).find(([k]) => k.toLowerCase() === "content-type");

    responseBox.innerHTML = `
      ${historyNote}
      <div class="ac-report-section-head">
        <span class="card-title">Response</span>
        <div class="ac-resp-status-row" style="margin-bottom: 0;">
          <span class="ac-status-pill ${statusPillClass(data.status)}">${data.status || "—"}</span>
          <span class="ac-stat-chip">${data.duration_ms} ms</span>
          <span class="ac-stat-chip">${formatSize(data.size_bytes)}</span>
        </div>
      </div>
      ${unresolvedNote}
      <div class="tabgroup-nav ac-resp-tabgroup-nav">
        <button type="button" class="tabgroup-btn is-active" data-ac-resp-tab="body">Body</button>
        <button type="button" class="tabgroup-btn" data-ac-resp-tab="headers">Headers ${(data.headers || []).length}</button>
      </div>
      <div class="tabgroup-panel is-active" data-ac-resp-panel="body">
        <div class="ac-report-subhead ac-report-subhead-row">
          <span class="ac-report-subhead-title">Response Payload <span class="badge code">${escapeHtml(contentType ? contentType[1] : "n/a")}</span></span>
          <div style="display: flex; gap: 6px;">
            <button type="button" class="btn ac-resp-toolbar-btn" data-ac-search-toggle title="Search response" aria-label="Search response">
              ${ICON_SEARCH_SVG}
            </button>
            <button type="button" class="btn ac-resp-toolbar-btn" data-ac-copy-response title="Copy response body" aria-label="Copy response body">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
            <button type="button" class="btn ac-resp-toolbar-btn" data-ac-wrap-toggle title="Wrap long lines" aria-label="Wrap long lines">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M3 12h13a3 3 0 0 1 0 6h-4m0 0 3-3m-3 3 3 3M3 18h4"/></svg>
            </button>
          </div>
        </div>
        <div class="ac-resp-search-bar" data-ac-search-bar hidden>
          ${ICON_SEARCH_SVG}
          <input type="text" placeholder="Search response" data-ac-search-input>
          <span class="ac-resp-search-count" data-ac-search-count></span>
          <button type="button" class="btn ac-resp-toolbar-btn" data-ac-search-prev title="Previous match" aria-label="Previous match" disabled>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 15l-6-6-6 6"/></svg>
          </button>
          <button type="button" class="btn ac-resp-toolbar-btn" data-ac-search-next title="Next match" aria-label="Next match" disabled>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
          </button>
          <button type="button" class="btn ac-resp-toolbar-btn" data-ac-search-close title="Close search" aria-label="Close search">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="code-block">
          <div class="snippet-code ac-code-scroll">
            <div class="snippet-gutter">${gutter}</div>
            <pre class="snippet-pre" data-ac-response-pre><code data-snippet-code="${lang}">${escapeHtml(data.body || "")}</code></pre>
          </div>
        </div>
      </div>
      <div class="tabgroup-panel" data-ac-resp-panel="headers">
        <div class="ac-report-table-wrap">
          <table class="ac-report-table">
            <thead><tr><th>HEADER</th><th>VALUE</th></tr></thead>
            <tbody>
              ${(data.headers || []).map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;

    // A lightweight tab toggle scoped to this one response box, not the
    // page-wide [data-tabgroup] wiring near the top of this file — that
    // attaches listeners once at initial page load, so it never sees
    // buttons that show up later via this innerHTML rebuild.
    const respTabButtons = Array.from(responseBox.querySelectorAll("[data-ac-resp-tab]"));
    respTabButtons.forEach((button) => {
      button.addEventListener("click", () => {
        const target = button.dataset.acRespTab;
        respTabButtons.forEach((b) => b.classList.toggle("is-active", b === button));
        responseBox.querySelectorAll("[data-ac-resp-panel]").forEach((panel) => {
          panel.classList.toggle("is-active", panel.dataset.acRespPanel === target);
        });
      });
    });

    if (window.hljs) {
      responseBox.querySelectorAll("[data-snippet-code]").forEach((block) => {
        block.classList.add(`language-${block.dataset.snippetCode}`);
        window.hljs.highlightElement(block);
      });
    }

    const wrapToggle = responseBox.querySelector("[data-ac-wrap-toggle]");
    const responsePre = responseBox.querySelector("[data-ac-response-pre]");
    function applyWrap(on) {
      if (responsePre) responsePre.classList.toggle("is-wrapped", on);
      if (wrapToggle) wrapToggle.classList.toggle("is-active", on);
    }
    let wrapOn = false;
    try { wrapOn = localStorage.getItem(WRAP_KEY) === "1"; } catch { /* storage unavailable */ }
    applyWrap(wrapOn);
    wrapToggle?.addEventListener("click", () => {
      wrapOn = !wrapOn;
      applyWrap(wrapOn);
      try { localStorage.setItem(WRAP_KEY, wrapOn ? "1" : "0"); } catch { /* storage unavailable */ }
    });

    responseBox.querySelector("[data-ac-copy-response]")?.addEventListener("click", async () => {
      await copyText(data.body || "");
      toast("Response copied");
    });

    // ── Search within the response payload ──────────────────────────────
    // Runs against the already-hljs-highlighted DOM (this fires after the
    // highlightElement() call above), wrapping each match in its own
    // <mark> without disturbing the existing hljs-* spans around it — a
    // match can straddle a span boundary in the rendered HTML, but since
    // this walks real text nodes (not the HTML string) rather than
    // re-parsing markup, that's not a concern here.
    const searchToggle = responseBox.querySelector("[data-ac-search-toggle]");
    const searchBar = responseBox.querySelector("[data-ac-search-bar]");
    const searchInput = responseBox.querySelector("[data-ac-search-input]");
    const searchCount = responseBox.querySelector("[data-ac-search-count]");
    const searchPrevBtn = responseBox.querySelector("[data-ac-search-prev]");
    const searchNextBtn = responseBox.querySelector("[data-ac-search-next]");
    const searchCloseBtn = responseBox.querySelector("[data-ac-search-close]");
    const responseCode = responseBox.querySelector("[data-ac-response-pre] code");

    let searchMatches = [];
    let searchCurrentIndex = -1;

    function clearSearchHighlights() {
      if (!responseCode) return;
      responseCode.querySelectorAll("mark.ac-search-hit").forEach((mark) => {
        mark.replaceWith(document.createTextNode(mark.textContent));
      });
      responseCode.normalize();
      searchMatches = [];
      searchCurrentIndex = -1;
    }

    function updateSearchCount() {
      if (!searchCount) return;
      searchCount.textContent = searchMatches.length
        ? `${searchCurrentIndex + 1}/${searchMatches.length}`
        : (searchInput.value ? "0/0" : "");
      if (searchPrevBtn) searchPrevBtn.disabled = searchMatches.length === 0;
      if (searchNextBtn) searchNextBtn.disabled = searchMatches.length === 0;
    }

    function setCurrentMatch(index) {
      searchMatches[searchCurrentIndex]?.classList.remove("is-current");
      searchCurrentIndex = index;
      const mark = searchMatches[searchCurrentIndex];
      if (mark) {
        mark.classList.add("is-current");
        mark.scrollIntoView({ block: "center", inline: "nearest" });
      }
      updateSearchCount();
    }

    function runSearch(query) {
      clearSearchHighlights();
      if (!responseCode || !query) {
        updateSearchCount();
        return;
      }
      const lowerQuery = query.toLowerCase();
      const walker = document.createTreeWalker(responseCode, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      let node;
      while ((node = walker.nextNode())) textNodes.push(node);

      textNodes.forEach((textNode) => {
        const text = textNode.nodeValue;
        const lowerText = text.toLowerCase();
        if (!lowerText.includes(lowerQuery)) return;
        const frag = document.createDocumentFragment();
        let cursor = 0;
        let idx;
        while ((idx = lowerText.indexOf(lowerQuery, cursor)) !== -1) {
          if (idx > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, idx)));
          const mark = document.createElement("mark");
          mark.className = "ac-search-hit";
          mark.textContent = text.slice(idx, idx + query.length);
          frag.appendChild(mark);
          searchMatches.push(mark);
          cursor = idx + query.length;
        }
        if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
        textNode.replaceWith(frag);
      });

      if (searchMatches.length) setCurrentMatch(0);
      else updateSearchCount();
    }

    function openSearch() {
      searchBar.hidden = false;
      searchToggle?.classList.add("is-active");
      searchInput.focus();
    }
    function closeSearch() {
      searchBar.hidden = true;
      searchToggle?.classList.remove("is-active");
      searchInput.value = "";
      clearSearchHighlights();
    }

    searchToggle?.addEventListener("click", () => (searchBar.hidden ? openSearch() : closeSearch()));
    searchCloseBtn?.addEventListener("click", closeSearch);

    let searchDebounce;
    searchInput?.addEventListener("input", () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => runSearch(searchInput.value.trim()), 150);
    });
    searchInput?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (!searchMatches.length) return;
        const next = event.shiftKey
          ? (searchCurrentIndex - 1 + searchMatches.length) % searchMatches.length
          : (searchCurrentIndex + 1) % searchMatches.length;
        setCurrentMatch(next);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeSearch();
      }
    });
    searchNextBtn?.addEventListener("click", () => {
      if (searchMatches.length) setCurrentMatch((searchCurrentIndex + 1) % searchMatches.length);
    });
    searchPrevBtn?.addEventListener("click", () => {
      if (searchMatches.length) setCurrentMatch((searchCurrentIndex - 1 + searchMatches.length) % searchMatches.length);
    });
  }

  // Opening a saved request shows its last real hit (from History) rather
  // than an empty panel, so the response area isn't blank just because you
  // navigated here instead of clicking Send — server sends it pre-fetched
  // (see the `builder` route's `last_response`) so this is a plain render,
  // no extra round trip.
  if (window.__AC_LAST_RESPONSE__) {
    renderResponse(window.__AC_LAST_RESPONSE__, true);
  }

  function formatSize(bytes) {
    if (bytes === undefined || bytes === null) return "—";
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  // escapeHtml is a shared global from app.js now.

  sendBtn?.addEventListener("click", async () => {
    sendBtn.disabled = true;
    const originalHtml = sendBtn.innerHTML;
    sendBtn.textContent = "Sending…";
    try {
      const response = await fetch("/api-client/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(currentPayload()),
      });
      const data = await response.json();
      renderResponse(data);
    } catch (err) {
      renderResponse({ error: `Network error: ${err}` });
    } finally {
      sendBtn.disabled = false;
      sendBtn.innerHTML = originalHtml;
    }
  });

  // Ctrl+Enter (Cmd+Enter on a Mac) sends the active request tab from anywhere
  // on the page, including while typing in the URL, headers or body. Ignored
  // while a dialog is open, on key repeat, and while a send is in flight
  // (the button is disabled then).
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.repeat || !sendBtn || sendBtn.disabled) return;
    if (document.querySelector("[data-modal]:not([hidden])")) return;
    event.preventDefault();
    sendBtn.click();
  });

  // ── View as cURL ──────────────────────────────────────────────────────────
  // build_curl (app/curl_tools.py) returns one long single-line command —
  // good for round-tripping through parse_curl, bad for reading. Break it
  // onto one line per -H/-d flag purely for display; the raw single-line
  // string (kept on the element) is still what gets copied to the
  // clipboard, since that's the form already proven to paste cleanly.
  function formatCurlForDisplay(curl) {
    return curl.replace(/ (-H|-d|--data-urlencode|--form-string) /g, " \\\n  $1 ");
  }

  document.querySelector("[data-ac-copy-curl]")?.addEventListener("click", async (event) => {
    const modal = document.getElementById("view-curl");
    const codeEl = modal?.querySelector("[data-ac-curl-code]");
    try {
      const response = await fetch("/api-client/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(currentPayload()),
      });
      const data = await response.json();
      if (codeEl) {
        codeEl.textContent = formatCurlForDisplay(data.curl);
        codeEl.dataset.rawCurl = data.curl;
        if (window.hljs) {
          // highlightElement refuses to re-run once dataset.highlighted is
          // set (from a previous open of this same reused modal), so clear
          // it and let highlightElement itself add the hljs/language-bash
          // classes — matching the one place in this file already proven
          // to highlight correctly (the response body's [data-snippet-code]
          // block), rather than pre-setting them by hand.
          codeEl.className = "";
          delete codeEl.dataset.highlighted;
          codeEl.classList.add("language-bash");
          window.hljs.highlightElement(codeEl);
        }
      }
      if (modal) openModal(modal, event.currentTarget);
    } catch {
      toast("Couldn't build the curl command", "danger");
    }
  });

  // Export-as-Image modal's own "Copy cURL": same /resolve call as View as
  // cURL, copied straight to the clipboard without opening that modal.
  document.querySelector("[data-ac-export-copy-curl]")?.addEventListener("click", async () => {
    try {
      const response = await fetch("/api-client/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(currentPayload()),
      });
      const data = await response.json();
      await copyText(data.curl);
      toast("curl copied");
    } catch {
      toast("Couldn't build the curl command", "danger");
    }
  });

  document.querySelector("[data-ac-curl-copy]")?.addEventListener("click", async () => {
    const codeEl = document.querySelector("#view-curl [data-ac-curl-code]");
    await copyText(codeEl?.dataset.rawCurl || codeEl?.textContent || "");
    toast("curl copied");
  });

  // ── Export image (download + copy to clipboard) ──────────────────────────
  // Renders via html2canvas (vendored — see
  // app/static/js/vendor/html2canvas/README.md for why: an earlier
  // hand-rolled SVG-<foreignObject>-to-canvas version always failed with
  // "Tainted canvases may not be exported" — Chrome taints any canvas
  // drawn from an SVG containing foreignObject on principle, same-origin
  // or not. html2canvas repaints the DOM with canvas primitives instead of
  // rasterizing an image, so the canvas is never "tainted" in the first
  // place.
  //
  // Always renders a CLONE, never the live DOM. cloneNode(true) only
  // copies each input/select/textarea's original value/selected
  // ATTRIBUTE, not whatever's actually been typed or selected since —
  // copyLiveFormValues corrects that before anything is masked or drawn.
  function copyLiveFormValues(sourceRoot, cloneRoot) {
    const srcFields = sourceRoot.querySelectorAll("input, textarea, select");
    const dstFields = cloneRoot.querySelectorAll("input, textarea, select");
    srcFields.forEach((src, i) => {
      if (!dstFields[i]) return;
      dstFields[i].value = src.value;
      if (src.type === "checkbox") dstFields[i].checked = src.checked;
    });
  }

  // html2canvas draws a <textarea>'s value as one unbroken line, so a
  // Bulk Edit view (Params/Headers/Body form) came out as a single long
  // horizontal strip. Swap each one in the clone for a plain block with
  // the same look that keeps its line breaks and wraps long values.
  function flattenBulkTextareas(cloneRoot) {
    cloneRoot.querySelectorAll("textarea.ac-kv-bulk").forEach((textarea) => {
      if (textarea.hidden) return;
      const block = document.createElement("div");
      block.className = "ac-kv-bulk";
      block.textContent = textarea.value;
      block.style.cssText = "white-space:pre-wrap;word-break:break-all;min-height:0;resize:none;";
      textarea.replaceWith(block);
    });
  }

  // An unfilled-in Query Parameters/Headers table or an empty Request Body
  // is noise in an exported image — drop those whole sections (subhead +
  // table/editor + its "Add ..." button, grouped via display:contents
  // wrappers in the template) rather than exporting empty placeholder rows.
  function removeEmptyRequestSections(cloneRoot) {
    const isBlank = (el) => !el || !el.value.trim();

    const hasParams = Array.from(cloneRoot.querySelectorAll("[data-ac-param-row]")).some(
      (row) => !isBlank(row.querySelector("[data-ac-param-key]")) || !isBlank(row.querySelector("[data-ac-param-value]"))
    );
    const hasHeaders = Array.from(cloneRoot.querySelectorAll("[data-ac-header-row]")).some(
      (row) => !isBlank(row.querySelector("[data-ac-header-key]")) || !isBlank(row.querySelector("[data-ac-header-value]"))
    );
    const bodyMode = currentBodyMode();
    const hasBody = bodyKind(bodyMode) === "form"
      ? Array.from(cloneRoot.querySelectorAll("[data-ac-form-row]")).some(
        (row) => !isBlank(row.querySelector("[data-ac-form-key]")) || !isBlank(row.querySelector("[data-ac-form-value]"))
      )
      : bodyKind(bodyMode) === "raw" && !isBlank(cloneRoot.querySelector("[data-ac-body]"));

    if (!hasParams) cloneRoot.querySelector('[data-ac-section="params"]')?.remove();
    if (!hasHeaders) cloneRoot.querySelector('[data-ac-section="headers"]')?.remove();
    if (!hasBody) cloneRoot.querySelector('[data-ac-section="body"]')?.remove();
  }

  function maskSensitiveValues(cloneRoot, maskValues) {
    const values = maskValues.filter(Boolean);
    if (!values.length) return;
    const walker = document.createTreeWalker(cloneRoot, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);
    textNodes.forEach((node) => {
      let text = node.nodeValue;
      let changed = false;
      values.forEach((value) => {
        if (text.includes(value)) {
          text = text.split(value).join("••••••••");
          changed = true;
        }
      });
      if (changed) node.nodeValue = text;
    });
    cloneRoot.querySelectorAll("input, textarea").forEach((el) => {
      let value = el.value;
      values.forEach((v) => {
        if (value && value.includes(v)) value = value.split(v).join("••••••••");
      });
      el.value = value;
    });
  }

  // A long request body/response (.ac-code-scroll) or a params/headers
  // table past a handful of rows (.ac-report-table-wrap) is internally
  // scrolled on the live page — for an export that's wrong, it would
  // silently crop out whatever's currently scrolled out of view (e.g. a
  // 6th query param hidden below the table's 220px cap). The clone gets
  // its scroll caps lifted first so html2canvas captures the whole thing
  // at full height instead of just the visible window.
  function expandScrollCaps(cloneRoot) {
    cloneRoot.querySelectorAll(".ac-code-scroll, .ac-report-table-wrap").forEach((el) => {
      el.style.maxHeight = "none";
      el.style.overflow = "visible";
    });
  }

  // A table-layout:fixed table with no explicit width (the headers list,
  // .ac-report-table) has a well-defined width on the live page because
  // every ancestor up to the page layout has a definite width. The export
  // wrapper's panels are flex:0 0 auto (size-to-content) so the response
  // can be as wide as its paginated columns need — but that makes the
  // table's containing block *indeterminate*, and Chromium's fixed-table
  // intrinsic-sizing falls back to a huge default (observed: ~1,000,000px),
  // ballooning the whole export. Pinning the table to its live counterpart's
  // real width keeps its containing block definite and sidesteps the bug.
  function pinFixedTableWidths(liveRoot, cloneRoot) {
    const liveTables = liveRoot.querySelectorAll(".ac-report-table-wrap");
    cloneRoot.querySelectorAll(".ac-report-table-wrap").forEach((el, i) => {
      const live = liveTables[i];
      if (live) el.style.width = `${live.getBoundingClientRect().width}px`;
    });
  }

  // ── Pagination for tall code blocks (export only) ────────────────────────
  // html2canvas renders whatever height expandScrollCaps left it with — a
  // response with thousands of lines produces an unshareable, tens-of-
  // thousands-of-pixels-tall image. Instead of shrinking or truncating
  // content, a block whose full text would exceed EXPORT_MAX_COLUMN_HEIGHT
  // gets split into that many side-by-side columns instead, so the export
  // grows wide-and-bounded rather than tall-and-unbounded.
  const EXPORT_MAX_COLUMN_HEIGHT = 1200;
  // Columns sit side by side up to this many per row — enough to turn a
  // long response into a landscape image — then continue on a new row, so a
  // huge response still can't grow the image sideways forever.
  const EXPORT_MAX_COLUMNS_PER_ROW = 4;
  // At this font size/family a monospace char is roughly 7.5px, so 70 chars
  // (~525px) plus the gutter and padding comfortably fits within one card's
  // 700px cap (see the export click handler) — 100 chars ran noticeably
  // wider than that cap, forcing overflow:hidden to clip column content.
  const EXPORT_MAX_LINE_CHARS = 70;

  // Soft-wraps one source line to EXPORT_MAX_LINE_CHARS: breaks at the last
  // space within the limit when there is one (keeps XML attributes/words
  // intact), otherwise hard-breaks at the limit (a long token or base64
  // blob with no whitespace at all). This is what lets a single giant
  // unbroken line (minified XML, a huge value) still participate in
  // column-capping instead of producing one absurdly wide column — the
  // common case (already-pretty-printed JSON, short lines) never triggers
  // it. Continuation rows get gutterLabel "" so the source line number
  // appears exactly once, the same convention editors use for soft-wrap.
  //
  // Each row also records `srcStart`, its offset in the whole original
  // text, so search highlights (located by offset) can be re-applied to
  // the rebuilt columns — see markSearchHits.
  function reflowLine(text, lineNumber, lineStart) {
    if (text.length <= EXPORT_MAX_LINE_CHARS) return [{ text, gutterLabel: String(lineNumber), srcStart: lineStart }];
    const rows = [];
    let rest = text;
    let offset = lineStart;
    let first = true;
    while (rest.length > EXPORT_MAX_LINE_CHARS) {
      let cut = rest.lastIndexOf(" ", EXPORT_MAX_LINE_CHARS);
      if (cut <= 0) cut = EXPORT_MAX_LINE_CHARS; // no whitespace to break on
      rows.push({ text: rest.slice(0, cut), gutterLabel: first ? String(lineNumber) : "", srcStart: offset });
      const skipSpace = rest[cut] === " " ? 1 : 0;
      rest = rest.slice(cut + skipSpace);
      offset += cut + skipSpace;
      first = false;
    }
    rows.push({ text: rest, gutterLabel: first ? String(lineNumber) : "", srcStart: offset });
    return rows;
  }

  function reflowText(text) {
    const rows = [];
    let lineStart = 0;
    text.split("\n").forEach((line, i) => {
      rows.push(...reflowLine(line, i + 1, lineStart));
      lineStart += line.length + 1;
    });
    return rows;
  }

  // Where the live response's search matches sit, as [start, end) offsets
  // into its text, plus which one is the current match. Read from the
  // <mark class="ac-search-hit"> elements runSearch left in the live DOM,
  // so the export shows exactly what's highlighted on screen.
  function collectSearchHits(codeEl) {
    const hits = [];
    if (!codeEl) return hits;
    const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT);
    let offset = 0;
    let node;
    while ((node = walker.nextNode())) {
      const mark = node.parentElement?.closest("mark.ac-search-hit");
      if (mark) {
        hits.push({ start: offset, end: offset + node.nodeValue.length, current: mark.classList.contains("is-current") });
      }
      offset += node.nodeValue.length;
    }
    return hits;
  }

  // Wraps the characters of a rebuilt column that fall inside a search hit
  // in the same <mark> the live page uses. The column's text is its rows
  // joined by "\n", so each character maps back to srcStart + its index
  // within its row (the joining newlines map to nothing).
  function markSearchHits(codeEl, rowsInColumn, hits) {
    if (!hits.length) return;
    const srcOf = [];
    rowsInColumn.forEach((row, r) => {
      if (r > 0) srcOf.push(-1);
      for (let k = 0; k < row.text.length; k += 1) srcOf.push(row.srcStart + k);
    });
    const hitAt = (src) => (src === undefined || src < 0 ? null : hits.find((h) => src >= h.start && src < h.end) || null);

    const walker = document.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);
    let index = 0;
    textNodes.forEach((textNode) => {
      const text = textNode.nodeValue;
      const frag = document.createDocumentFragment();
      let changed = false;
      let runStart = 0;
      let runHit = hitAt(srcOf[index]);
      for (let k = 1; k <= text.length; k += 1) {
        const hit = k < text.length ? hitAt(srcOf[index + k]) : null;
        if (k < text.length && hit === runHit) continue;
        const piece = text.slice(runStart, k);
        if (runHit) {
          const mark = document.createElement("mark");
          mark.className = runHit.current ? "ac-search-hit is-current" : "ac-search-hit";
          mark.textContent = piece;
          frag.appendChild(mark);
          changed = true;
        } else {
          frag.appendChild(document.createTextNode(piece));
        }
        runStart = k;
        runHit = hit;
      }
      index += text.length;
      if (changed) textNode.replaceWith(frag);
    });
  }

  // Rebuilds `rows` (from reflowText) as a static gutter+pre block, capped
  // at EXPORT_MAX_COLUMN_HEIGHT — one such block per column.
  function buildColumnBlock(rowsInColumn, language, hits = []) {
    const gutter = document.createElement("div");
    gutter.className = "snippet-gutter";
    gutter.innerHTML = rowsInColumn.map((r) => `<span>${r.gutterLabel}</span>`).join("");

    const pre = document.createElement("pre");
    pre.className = "snippet-pre";
    const code = document.createElement("code");
    // .snippet-pre code.hljs is what gives plain/unwrapped punctuation
    // (braces, colons, commas — anything hljs doesn't tokenize into its
    // own span) a visible color and the right font; without the .hljs
    // class here that rule doesn't match, so those characters fall back
    // to the browser's default text color, invisible on the dark background.
    code.className = "hljs";
    code.innerHTML = renderCodeHighlight(rowsInColumn.map((r) => r.text).join("\n"), language, wrapVarTokens);
    markSearchHits(code, rowsInColumn, hits);
    pre.appendChild(code);

    const block = document.createElement("div");
    block.className = "snippet-code";
    block.style.cssText = `height:${EXPORT_MAX_COLUMN_HEIGHT}px; overflow:hidden; flex:0 0 auto;`;
    block.appendChild(gutter);
    block.appendChild(pre);
    return block;
  }

  // Replaces `scrollEl` (a .snippet-code.ac-code-scroll — the gutter +
  // content wrapper shared by the response's <pre> and the request body's
  // textarea+overlay) with N side-by-side capped columns, but only when
  // its full content would actually exceed EXPORT_MAX_COLUMN_HEIGHT —
  // otherwise it's left exactly as expandScrollCaps already set it up.
  // Returns whether it paginated, so the caller can lift the card's 700px
  // width cap (one column alone is nearly that wide).
  function paginateOneBlock(scrollEl, text, language, referenceLineHeightEl, hits = []) {
    if (!scrollEl) return false;
    const rows = reflowText(text || "");
    const lineHeight = parseFloat(getComputedStyle(referenceLineHeightEl).lineHeight) || 21;
    const perColumn = Math.max(1, Math.floor(EXPORT_MAX_COLUMN_HEIGHT / lineHeight));
    if (rows.length <= perColumn) return false;

    const columnCount = Math.ceil(rows.length / perColumn);
    const wrap = document.createElement("div");
    // A grid bounds the export in BOTH directions: up to
    // EXPORT_MAX_COLUMNS_PER_ROW columns side by side (so a tall response
    // becomes a wide image instead), then further columns start a new row
    // below rather than extending the image sideways forever.
    const perRow = Math.min(columnCount, EXPORT_MAX_COLUMNS_PER_ROW);
    wrap.style.cssText = `display:grid; grid-template-columns:repeat(${perRow}, max-content); align-items:start; gap:14px;`;
    for (let i = 0; i < rows.length; i += perColumn) {
      wrap.appendChild(buildColumnBlock(rows.slice(i, i + perColumn), language, hits));
    }
    const codeBlock = scrollEl.closest(".code-block");
    if (codeBlock) {
      codeBlock.style.width = "100%";
      codeBlock.style.overflow = "hidden";
    }
    scrollEl.replaceWith(wrap);
    return true;
  }

  // paginateOneBlock only replaces a block once it's TALL enough to need
  // splitting into columns — a block under that height threshold is left
  // exactly as the live page renders it, which for the request body's
  // .ac-code-overlay and any .snippet-pre is white-space:pre (deliberately,
  // for the live editor — see the CSS comment on .ac-code-overlay). A
  // handful of very long lines (a big single-line JSON response, one huge
  // header/token value) can stay under the height threshold while still
  // rendering enormously wide with nothing to stop it. The export clone is
  // never live-edited, so it's safe to force wrapping here regardless of
  // whether pagination ends up triggering too.
  function forceCodeWrap(cloneRoot) {
    cloneRoot.querySelectorAll(".ac-code-overlay, .snippet-pre, .snippet-pre code, [data-ac-body]").forEach((el) => {
      el.style.whiteSpace = "pre-wrap";
      el.style.wordBreak = "break-word";
      el.style.overflowWrap = "anywhere";
    });
    // The overlay is absolutely positioned (inset:0) inside
    // .ac-code-editor-inner, which — as a flex:1 0 auto item — otherwise
    // sizes to the invisible textarea's own unwrapped natural width even
    // once the overlay itself wraps. Pin it to the (now width-capped)
    // card's content width instead of letting it size from content.
    cloneRoot.querySelectorAll(".ac-code-editor-inner").forEach((el) => {
      el.style.flex = "1 1 auto";
      el.style.width = "100%";
    });
  }

  // `liveSource` is the original (attached, styled) request card or
  // response panel — getComputedStyle on a not-yet-attached clone returns
  // meaningless defaults, so line-height is measured from the live element
  // instead (identical CSS applies to both, only one is actually rendered).
  // Returns whether any block was split into columns.
  function paginateCodeBlocks(cloneRoot, liveSource) {
    forceCodeWrap(cloneRoot);
    const referenceLineHeightEl = liveSource.querySelector(".snippet-pre") || liveSource;
    let paginated = false;

    const responsePre = cloneRoot.querySelector("[data-ac-response-pre]");
    if (responsePre) {
      const code = responsePre.querySelector("code");
      // An unpaginated clone keeps the live search <mark>s as-is; a
      // paginated one is rebuilt from plain text, so they're re-applied.
      paginated = paginateOneBlock(
        responsePre.closest(".ac-code-scroll"), code?.textContent || "",
        code?.dataset.snippetCode || "plaintext", referenceLineHeightEl,
        collectSearchHits(liveSource.querySelector("[data-ac-response-pre] code")),
      );
    }

    const bodyTextarea = cloneRoot.querySelector("[data-ac-body]");
    if (bodyTextarea && bodyKind(currentBodyMode()) === "raw") {
      paginated = paginateOneBlock(
        bodyTextarea.closest(".ac-code-scroll"), bodyTextarea.value,
        RAW_BODY_LANGUAGE[currentBodyMode()] || "plaintext", referenceLineHeightEl,
      ) || paginated;
    }
    return paginated;
  }

  let lastExportUrl = null;

  document.querySelector("[data-ac-export-image]")?.addEventListener("click", async () => {
    if (!window.html2canvas) {
      toast("Image export isn't available (html2canvas failed to load)", "danger");
      return;
    }
    const topbar = document.querySelector("[data-ac-topbar]");
    const requestCard = document.querySelector("[data-ac-request-card]");
    const responsePanel = document.querySelector("[data-ac-response-panel]");
    if (!responseBox || responseBox.hidden) {
      toast("Send the request first", "danger");
      return;
    }

    const topbarClone = topbar.cloneNode(true);
    const requestClone = requestCard.cloneNode(true);
    const responseClone = responsePanel.cloneNode(true);
    pinFixedTableWidths(requestCard, requestClone);
    pinFixedTableWidths(responsePanel, responseClone);
    copyLiveFormValues(topbar, topbarClone);
    copyLiveFormValues(requestCard, requestClone);
    copyLiveFormValues(responsePanel, responseClone);
    flattenBulkTextareas(requestClone);
    removeEmptyRequestSections(requestClone);
    expandScrollCaps(requestClone);
    expandScrollCaps(responseClone);

    const maskValues = [...lastSensitiveValues];
    headerRows().forEach((row) => {
      if (row.querySelector("[data-ac-sensitive-toggle]").classList.contains("is-on")) {
        maskValues.push(row.querySelector("[data-ac-header-value]").value);
      }
    });
    maskSensitiveValues(requestClone, maskValues);
    maskSensitiveValues(responseClone, maskValues);
    const requestPaginated = paginateCodeBlocks(requestClone, requestCard);
    const responsePaginated = paginateCodeBlocks(responseClone, responsePanel);

    const columns = document.createElement("div");
    columns.style.cssText = "display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap;";
    // A max-width is what actually gives forceCodeWrap's pre-wrap something
    // to wrap against — flex:0 0 auto alone just sizes each card to fit its
    // widest (unwrapped) line, which is exactly the unbounded-width problem
    // this is meant to prevent.
    // A card whose code was split into columns drops the cap — its columns
    // (each already reflowed to EXPORT_MAX_LINE_CHARS) are what bound its
    // width, and the cap would stack them back into one tall column.
    requestClone.style.cssText += `flex:0 0 auto;max-width:${requestPaginated ? "none" : "700px"};`;
    responseClone.style.cssText += `flex:0 0 auto;max-width:${responsePaginated ? "none" : "700px"};`;
    columns.appendChild(requestClone);
    columns.appendChild(responseClone);

    // Read the live theme's page background rather than hardcoding one —
    // the export used to always render on a fixed light-cream backdrop,
    // which looked wrong (mismatched panel) when the page itself was in
    // dark theme.
    const pageBg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#faf9f5";

    const wrapper = document.createElement("div");
    wrapper.style.cssText = `display:flex;flex-direction:column;gap:18px;padding:18px;background:${pageBg};position:fixed;left:-99999px;top:0;`;
    wrapper.appendChild(topbarClone);
    wrapper.appendChild(columns);
    document.body.appendChild(wrapper);

    const modal = document.getElementById("export-image-preview");
    const statusEl = modal.querySelector("[data-ac-export-status]");
    const previewImg = modal.querySelector("[data-ac-export-preview-img]");

    try {
      const canvas = await window.html2canvas(wrapper, { backgroundColor: pageBg, scale: 2 });
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("canvas.toBlob returned null");

      if (lastExportUrl) URL.revokeObjectURL(lastExportUrl);
      lastExportUrl = URL.createObjectURL(blob);
      previewImg.src = lastExportUrl;

      openModal(modal, document.querySelector("[data-ac-export-image]"));

      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        statusEl.textContent = "Copied to clipboard — paste it anywhere.";
      } catch {
        statusEl.textContent = "Couldn't copy automatically — use Copy Image above.";
      }

      modal.querySelector("[data-ac-export-download]").onclick = () => {
        const link = document.createElement("a");
        link.href = lastExportUrl;
        link.download = `api-client-${Date.now()}.png`;
        document.body.appendChild(link);
        link.click();
        link.remove();
      };
      modal.querySelector("[data-ac-export-copy-again]").onclick = async () => {
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          toast("Image copied to clipboard");
        } catch {
          toast("Clipboard copy not available here", "danger");
        }
      };
    } catch (err) {
      console.error("Export image failed:", err);
      toast("Couldn't render the image", "danger");
    } finally {
      wrapper.remove();
    }
  });

  // ── Request tabs ──────────────────────────────────────────────────────────
  // Lets several requests stay open at once and switches between them
  // entirely client-side (no reload), so in-progress edits in a tab you're
  // not looking at aren't lost. The open set + which one's active persists
  // in localStorage (the qa-toolbox: convention used elsewhere — see
  // app.js's sidebar-collapsed key) so it survives navigating away to
  // History/Variables and back.
  //
  // A tab isn't the same thing as a saved ApiRequest row: it's a snapshot
  // of everything the request bar/panel would show (method, url, headers,
  // body, last response), tied to a requestId only once that snapshot has
  // actually been saved. Sending, and the server-side resolution of
  // {{variables}}, are entirely unaffected — they already work off
  // whatever's currently in the DOM (currentPayload()); tabs just decide
  // what that DOM contains at any given moment.
  (function initRequestTabs() {
    const stripEl = document.querySelector("[data-ac-request-tabs]");
    if (!stripEl) return; // not on the Builder page

    const scrollLeftBtn = document.querySelector("[data-ac-tabs-scroll-left]");
    const scrollRightBtn = document.querySelector("[data-ac-tabs-scroll-right]");

    function updateScrollArrows() {
      if (!scrollLeftBtn || !scrollRightBtn) return;
      const overflowing = stripEl.scrollWidth > stripEl.clientWidth + 1;
      scrollLeftBtn.hidden = !overflowing;
      scrollRightBtn.hidden = !overflowing;
    }
    scrollLeftBtn?.addEventListener("click", () => stripEl.scrollBy({ left: -160, behavior: "smooth" }));
    scrollRightBtn?.addEventListener("click", () => stripEl.scrollBy({ left: 160, behavior: "smooth" }));
    window.addEventListener("resize", updateScrollArrows);

    const TABS_KEY = "qa-toolbox:api-client-tabs";
    const SAVING_MARKER_KEY = "qa-toolbox:api-client-saving-tab";

    function loadStore() {
      try {
        const raw = localStorage.getItem(TABS_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && Array.isArray(parsed.tabs)) return parsed;
      } catch {
        /* corrupt or storage unavailable — start fresh */
      }
      return { tabs: [], activeClientId: null };
    }

    const store = loadStore();
    const tabs = store.tabs;
    let activeClientId = store.activeClientId;

    function persist() {
      try {
        localStorage.setItem(TABS_KEY, JSON.stringify({ tabs, activeClientId }));
      } catch {
        /* storage unavailable — tabs just won't survive navigating away */
      }
    }

    function newClientId() {
      return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    }

    function tabFromCurrent(current, lastResponse) {
      return {
        clientId: newClientId(),
        requestId: current.id ?? null,
        name: current.name || "New Request",
        method: current.method || "GET",
        url: current.url || "",
        headers: current.headers || [],
        body: current.body || "",
        bodyMode: current.body_mode || "",
        collectionId: current.collection_id ?? null,
        lastResponse: lastResponse || null,
      };
    }

    function blankTab() {
      return tabFromCurrent({ id: null, name: "New Request", method: "GET", url: "", headers: [], body: "", body_mode: "json", collection_id: null });
    }

    function findByClientId(id) {
      return tabs.find((t) => t.clientId === id);
    }
    function findByRequestId(id) {
      return id ? tabs.find((t) => t.requestId === id) : undefined;
    }
    function activeTab() {
      return findByClientId(activeClientId) || tabs[0] || null;
    }

    // ── DOM <-> tab state ─────────────────────────────────────────────────
    function captureIntoActiveTab() {
      const tab = activeTab();
      if (!tab) return;
      const payload = currentPayload();
      tab.method = payload.method;
      tab.url = payload.url;
      tab.headers = payload.headers;
      tab.body = payload.body;
      tab.bodyMode = payload.body_mode;
    }

    function applyTabToDom(tab) {
      applyingTab = true;
      CURRENT.id = tab.requestId;
      CURRENT.name = tab.name;
      CURRENT.collection_id = tab.collectionId;

      document.querySelector("[data-ac-method]").value = tab.method;
      const urlField = document.querySelector("[data-ac-url]");
      // Param edits used to percent-encode the whole URL bar, turning
      // {{guid}} into %7B%7Bguid%7D%7D (which then never resolved). Undo
      // that on open; the next edit's autosave stores the repaired URL.
      urlField.value = tab.url.replace(/%7B%7B([a-zA-Z_][a-zA-Z0-9_-]*)%7D%7D/gi, "{{$1}}");
      urlField.dispatchEvent(new Event("input", { bubbles: true }));

      headersContainer.innerHTML = "";
      tab.headers.forEach(([k, v]) => addHeaderRow(k, v));

      // bodyMode is missing on tabs persisted before body modes existed —
      // setBody infers one, same as for an old saved request.
      setBody(tab.bodyMode || "", tab.body, tab.headers);
      applyingTab = false;

      const nameEl = document.querySelector("[data-ac-current-name]");
      if (nameEl) nameEl.textContent = tab.name;

      // Which "Save" affordance shows (new-request modal link vs. the
      // already-saved autosave label) and where the hidden edit form
      // actually posts both depend on whether THIS tab has a requestId —
      // baked in once per page load before tabs existed, now decided here
      // on every switch instead.
      const editForm = document.getElementById("ac-edit-form");
      const saveNewLink = document.querySelector("[data-ac-save-new]");
      const manualSaveBtn = document.querySelector("[data-ac-manual-save]");
      const stateEl = document.querySelector("[data-ac-save-state]");
      if (tab.requestId) {
        if (editForm) editForm.action = `/api-client/requests/${tab.requestId}/edit`;
        if (saveNewLink) saveNewLink.hidden = true;
        if (manualSaveBtn) manualSaveBtn.hidden = true;
        if (stateEl) {
          stateEl.hidden = false;
          stateEl.textContent = "Saved";
          stateEl.dataset.state = "saved";
        }
      } else {
        if (editForm) editForm.action = "";
        if (saveNewLink) saveNewLink.hidden = false;
        if (manualSaveBtn) manualSaveBtn.hidden = true;
        if (stateEl) stateEl.hidden = true;
      }

      if (tab.lastResponse) {
        renderResponse(tab.lastResponse, true);
      } else {
        responseBox.hidden = true;
        responseBox.innerHTML = "";
        responseEmpty.hidden = false;
      }
    }

    // ── Tab strip ─────────────────────────────────────────────────────────
    let draggingTab = null;
    function renderStrip() {
      stripEl.innerHTML = "";
      tabs.forEach((tab) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ac-request-tab" + (tab.clientId === activeClientId ? " is-active" : "");
        btn.dataset.acTabId = tab.clientId;
        btn.draggable = true;
        btn.innerHTML = `
          <span class="ac-method-badge m-${escapeAttr(tab.method.toLowerCase())}">${escapeHtml(tab.method)}</span>
          <span class="ac-request-tab-name">${escapeHtml(tab.name)}</span>
          <span class="ac-request-tab-close" data-ac-tab-close title="Close" aria-label="Close ${escapeHtml(tab.name)}">&times;</span>
        `;
        stripEl.appendChild(btn);
      });
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "ac-request-tab-add";
      addBtn.dataset.acTabAdd = "";
      addBtn.title = "New tab";
      addBtn.setAttribute("aria-label", "New tab");
      addBtn.textContent = "+";
      stripEl.appendChild(addBtn);
      updateScrollArrows();
    }

    stripEl.addEventListener("dragstart", (event) => {
      const btn = event.target.closest("[data-ac-tab-id]");
      if (!btn) return;
      draggingTab = btn;
      btn.classList.add("is-dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", btn.dataset.acTabId);
    });

    stripEl.addEventListener("dragover", (event) => {
      if (!draggingTab) return;
      const overBtn = event.target.closest("[data-ac-tab-id]");
      if (!overBtn || overBtn === draggingTab) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      // Move the actual dragged <button> node directly (same convention as
      // the tree's own sibling-request reorder above), instead of splicing
      // `tabs` and calling renderStrip() to rebuild the whole strip from
      // scratch. A real browser's native drag session is bound to the
      // literal DOM node dragstart fired on — replacing it mid-drag (via
      // innerHTML) detaches that node, and confirmed against a real Chrome
      // install, the browser then never fires "drop"/"dragend" at all for
      // the rest of the gesture. That silently broke persistence: the live
      // reorder still looked right (this handler repaints the DOM on every
      // dragover), but dragend — the only place persist() below is called —
      // never ran, so the new order never survived a reload.
      const before = event.clientX < overBtn.getBoundingClientRect().left + overBtn.getBoundingClientRect().width / 2;
      stripEl.insertBefore(draggingTab, before ? overBtn : overBtn.nextSibling);
    });

    stripEl.addEventListener("dragend", () => {
      if (draggingTab) draggingTab.classList.remove("is-dragging");
      draggingTab = null;
      // Reconcile `tabs` to whatever order the drag left the DOM in — the
      // DOM (moved directly above, not re-rendered from `tabs`) is the
      // source of truth for the gesture, same as persistRequestOrder does
      // for the tree's reorder via siblingRequestRows.
      const domOrder = Array.from(stripEl.querySelectorAll("[data-ac-tab-id]")).map((btn) => btn.dataset.acTabId);
      tabs.sort((a, b) => domOrder.indexOf(a.clientId) - domOrder.indexOf(b.clientId));
      persist();
    });

    function switchTo(clientId) {
      if (clientId === activeClientId) return;
      captureIntoActiveTab();
      activeClientId = clientId;
      renderStrip();
      applyTabToDom(activeTab());
      persist();
    }

    // Keep the active tab's localStorage snapshot current as you type —
    // not just at switch/close time — otherwise a plain page reload (e.g.
    // re-opening the same ?request_id= link, or navigating away and back)
    // would restore the stale snapshot from whenever a tab last changed
    // focus and clobber whatever autosave had since persisted server-side.
    let syncTimer;
    function scheduleTabSync() {
      if (applyingTab) return;
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        captureIntoActiveTab();
        persist();
      }, 400);
    }
    document.addEventListener("input", (event) => {
      if (event.target.matches(AC_REQUEST_INPUT_SELECTOR)) scheduleTabSync();
    });
    document.addEventListener("change", (event) => {
      if (event.target.matches(AC_REQUEST_CHANGE_SELECTOR)) scheduleTabSync();
    });
    document.addEventListener("click", (event) => {
      if (event.target.closest(AC_REQUEST_CLICK_SELECTOR)) scheduleTabSync();
    });

    stripEl.addEventListener("click", (event) => {
      if (event.target.closest("[data-ac-tab-add]")) {
        captureIntoActiveTab();
        const tab = blankTab();
        tabs.push(tab);
        activeClientId = tab.clientId;
        renderStrip();
        applyTabToDom(tab);
        persist();
        document.querySelector("[data-ac-url]")?.focus();
        return;
      }
      const closeBtn = event.target.closest("[data-ac-tab-close]");
      if (closeBtn) {
        event.stopPropagation();
        const tabBtn = closeBtn.closest("[data-ac-tab-id]");
        const clientId = tabBtn?.dataset.acTabId;
        const index = tabs.findIndex((t) => t.clientId === clientId);
        if (index === -1) return;
        tabs.splice(index, 1);
        if (!tabs.length) tabs.push(blankTab());
        if (activeClientId === clientId) {
          const next = tabs[Math.min(index, tabs.length - 1)];
          activeClientId = next.clientId;
          applyTabToDom(next);
        }
        renderStrip();
        persist();
        return;
      }
      const tabBtn = event.target.closest("[data-ac-tab-id]");
      if (tabBtn) switchTo(tabBtn.dataset.acTabId);
    });

    // Closing all tabs never deletes anything saved (same as closing one),
    // so — matching that same UX — there's no confirmation prompt here.
    document.querySelector("[data-ac-close-all-tabs]")?.addEventListener("click", () => {
      tabs.length = 0;
      const tab = blankTab();
      tabs.push(tab);
      activeClientId = tab.clientId;
      renderStrip();
      applyTabToDom(tab);
      persist();
    });

    // A save through the "Save Request" modal (POST /api-client/requests)
    // is the one thing that still reloads the page: it needs a name and a
    // collection chosen, nothing here to infer either from. Stash which tab
    // was mid-save so the reload can update that same tab in place instead
    // of opening a second, duplicate one for what's now the same request.
    document.getElementById("save-request")?.addEventListener("submit", () => {
      // Force the just-typed fields into this tab's localStorage snapshot
      // right now, synchronously — the debounced sync (scheduleTabSync)
      // might not have fired yet, and the page is about to navigate away
      // to the newly-saved request. Without this, the reload could
      // reconcile onto a stale (e.g. still-blank) snapshot, and the
      // replay-triggered autosave 700ms later would then push that stale
      // data back over the save that was just made.
      captureIntoActiveTab();
      persist();
      try {
        sessionStorage.setItem(SAVING_MARKER_KEY, activeClientId || "");
      } catch {
        /* storage unavailable — worst case, saving opens a second tab */
      }
    });

    // Keep every tab's own memory of "what it last showed" in sync,
    // whether that's a fresh Send or the page's initial replay of the last
    // real hit — wrapping here covers both without duplicating the logic
    // at each call site.
    const originalRenderResponse = renderResponse;
    renderResponse = function (data, fromHistory) {
      originalRenderResponse(data, fromHistory);
      const tab = activeTab();
      if (tab) tab.lastResponse = data;
    };

    // ── Resolve this page load into a tab ──────────────────────────────────
    const params = new URLSearchParams(location.search);
    if (params.has("request_id") || params.has("restore_history_id")) {
      let savingMarker = null;
      try {
        savingMarker = sessionStorage.getItem(SAVING_MARKER_KEY);
        sessionStorage.removeItem(SAVING_MARKER_KEY);
      } catch {
        /* ignore */
      }

      let tab = null;
      if (savingMarker) {
        const marked = findByClientId(savingMarker);
        if (marked && !marked.requestId) {
          marked.requestId = CURRENT.id;
          marked.name = CURRENT.name;
          tab = marked;
        }
      }
      if (!tab && params.has("request_id")) {
        tab = findByRequestId(CURRENT.id);
        if (tab) tab.name = CURRENT.name; // pick up a rename, keep any in-flight edits
      }
      if (!tab) {
        tab = tabFromCurrent(CURRENT, window.__AC_LAST_RESPONSE__);
        tabs.push(tab);
      }
      activeClientId = tab.clientId;
      // Drop the query string so a refresh restores from localStorage
      // instead of re-running this branch (and re-adding a tab) every time.
      history.replaceState(null, "", "/api-client");
    } else if (!tabs.length) {
      const tab = tabFromCurrent(CURRENT, window.__AC_LAST_RESPONSE__);
      tabs.push(tab);
      activeClientId = tab.clientId;
    } else if (!findByClientId(activeClientId)) {
      activeClientId = tabs[0].clientId;
    }

    renderStrip();
    applyTabToDom(activeTab());
    persist();
  })();

  // ── Pinning (Collections Drawer) ─────────────────────────────────────────
  // Which Collections/Folders/Requests are pinned, for the new "Pinned
  // Center" panel (see initPinnedCenter below, Task 4). Same localStorage
  // convention as the tab-state store above: personal, per-browser, no
  // backend route — loaded once, held in memory, re-persisted on toggle.
  const PINS_KEY = "qa-toolbox:api-client-pins";

  function loadPins() {
    try {
      const raw = localStorage.getItem(PINS_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && Array.isArray(parsed.folders) && Array.isArray(parsed.requests)) return parsed;
    } catch {
      /* corrupt or storage unavailable — start fresh */
    }
    return { folders: [], requests: [] };
  }

  function persistPins(pins) {
    try {
      localStorage.setItem(PINS_KEY, JSON.stringify(pins));
    } catch {
      /* storage unavailable — pins just won't survive a reload */
    }
  }

  function isFolderPinned(pins, type, id) {
    return pins.folders.some((f) => f.type === type && f.id === id);
  }
  function isRequestPinned(pins, id) {
    return pins.requests.includes(id);
  }

  function toggleFolderPin(pins, type, id) {
    const index = pins.folders.findIndex((f) => f.type === type && f.id === id);
    if (index === -1) {
      pins.folders.push({ type, id });
      return true;
    }
    pins.folders.splice(index, 1);
    return false;
  }

  function toggleRequestPin(pins, id) {
    const index = pins.requests.indexOf(id);
    if (index === -1) {
      pins.requests.push(id);
      return true;
    }
    pins.requests.splice(index, 1);
    return false;
  }

  function updatePinIconEl(el, pinned) {
    el.classList.toggle("is-pinned", pinned);
    el.setAttribute("aria-pressed", pinned ? "true" : "false");
    el.title = pinned ? "Unpin" : "Pin";
  }

  let pinsStore = loadPins();

  document.querySelectorAll("[data-ac-pin-bucket]").forEach((btn) => {
    const bucket = btn.dataset.acPinBucket;
    const id = parseInt(btn.dataset.acPinId, 10);
    const pinned = bucket === "requests" ? isRequestPinned(pinsStore, id) : isFolderPinned(pinsStore, btn.dataset.acPinType, id);
    updatePinIconEl(btn, pinned);
  });

  document.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-ac-pin-bucket]");
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const bucket = btn.dataset.acPinBucket;
    const id = parseInt(btn.dataset.acPinId, 10);
    const pinned = bucket === "requests"
      ? toggleRequestPin(pinsStore, id)
      : toggleFolderPin(pinsStore, btn.dataset.acPinType, id);
    persistPins(pinsStore);
    renderPinnedCenter();
    document.querySelectorAll(`[data-ac-pin-bucket="${bucket}"][data-ac-pin-id="${id}"]`).forEach((matchEl) => {
      if (bucket === "folders" && matchEl.dataset.acPinType !== btn.dataset.acPinType) return;
      updatePinIconEl(matchEl, pinned);
    });
  });

  // ── Pinned Center panel ──────────────────────────────────────────────────
  // A summary of everything pinned above, rendered on top of pinsStore and
  // the tree rows already in the DOM — no separate data source, no fetch.
  const pinnedCenterEl = document.getElementById("ac-pinned-center");
  let pinnedCenterView = "folders";
  // Which pinned folder cards are currently expanded inline (showing their
  // requests right in the panel) — session-only, not persisted, same as
  // pinnedCenterView above.
  const pinnedFolderExpanded = new Set();

  function findTreeRowFor(bucket, type, id) {
    const selector = bucket === "requests"
      ? `[data-ac-pin-bucket="requests"][data-ac-pin-id="${id}"]`
      : `[data-ac-pin-bucket="folders"][data-ac-pin-type="${type}"][data-ac-pin-id="${id}"]`;
    // Scoped to `root` (the actual tree, [data-ac-tree]) rather than the
    // whole document: the Pinned Center panel below renders its own copy
    // of these same pin buttons (so its cards are unpinnable too), and it
    // sits *earlier* in the DOM than the tree (see builder.html) — a
    // document-wide querySelector would return that Pinned Center button
    // first once it exists, and .closest(".ac-tree-row") on it resolves to
    // null (a Pinned Center card isn't a tree row), silently dropping that
    // card the next time anything else pinned/unpinned triggered a
    // re-render. Confirmed against a real browser: pin a folder, then pin
    // a request — the folder's card would vanish from the panel on the
    // second render even though it was still pinned.
    const pinBtn = root.querySelector(selector);
    return pinBtn ? pinBtn.closest(".ac-tree-row") : null;
  }

  // Walks up from a pinned request's row through nested
  // .ac-tree-children/.ac-tree-row pairs to build "Collection / Folder /
  // Folder" — each .ac-tree-children container's previousElementSibling is
  // always the header row that owns it (see tree_collection_row/
  // tree_folder_row in builder.html), and a container's parentElement is
  // always itself the next container up (or, at the top, no container at
  // all) — so .closest(".ac-tree-children") on that parentElement resolves
  // immediately to itself rather than skipping a level.
  function parentPathFor(row) {
    const names = [];
    let el = row.closest(".ac-tree-children");
    while (el) {
      const headerRow = el.previousElementSibling;
      if (headerRow && headerRow.classList.contains("ac-tree-row")) {
        const nameEl = headerRow.querySelector(".ac-tree-name");
        if (nameEl) names.unshift(nameEl.textContent.trim());
      }
      el = el.parentElement ? el.parentElement.closest(".ac-tree-children") : null;
    }
    return names.join(" / ");
  }

  // Immediate child requests of a pinned folder's tree row, for its inline
  // expansion in Pinned Center — mirrors item_count's own "immediate
  // children only" semantic (app/routers/api_client.py). A folder's
  // .ac-tree-children container holds both its own request rows AND, as
  // flat siblings, each nested sub-folder's header row plus that
  // sub-folder's own .ac-tree-children — filtering for .is-request alone
  // already excludes both of those, no depth-tracking needed.
  function childRequestsFor(row) {
    const children = row.nextElementSibling;
    if (!children || !children.classList.contains("ac-tree-children")) return [];
    return Array.from(children.children)
      .filter((el) => el.classList.contains("ac-tree-row") && el.classList.contains("is-request"))
      .map((el) => ({
        id: el.dataset.acDragRequest,
        name: el.querySelector(".ac-tree-name")?.textContent.trim() || "",
        method: el.querySelector(".ac-method-badge")?.textContent.trim() || "GET",
        methodClass: el.querySelector(".ac-method-badge")?.className || "ac-method-badge m-get",
      }));
  }

  function renderPinnedCenter() {
    const folderCards = pinsStore.folders
      .map(({ type, id }) => {
        const row = findTreeRowFor("folders", type, id);
        if (!row) return null;
        const name = row.querySelector(".ac-tree-name")?.textContent.trim() || "";
        const count = row.dataset.acTreeCount || "0";
        return { type, id: String(id), name, count, row };
      })
      .filter(Boolean);

    const requestCards = pinsStore.requests
      .map((id) => {
        const row = findTreeRowFor("requests", null, id);
        if (!row) return null;
        const name = row.querySelector(".ac-tree-name")?.textContent.trim() || "";
        const method = row.querySelector(".ac-method-badge")?.textContent.trim() || "GET";
        const methodClass = row.querySelector(".ac-method-badge")?.className || "ac-method-badge m-get";
        return { id, name, method, methodClass, path: parentPathFor(row) };
      })
      .filter(Boolean);

    pinnedCenterEl.hidden = folderCards.length === 0 && requestCards.length === 0;
    pinnedCenterEl.querySelector('[data-ac-pinned-count="folders"]').textContent = String(folderCards.length);
    pinnedCenterEl.querySelector('[data-ac-pinned-count="requests"]').textContent = String(requestCards.length);

    const folderListEl = pinnedCenterEl.querySelector('[data-ac-pinned-list="folders"]');
    folderListEl.innerHTML = folderCards.map((card) => {
      // Composite key: a collection id and a folder id can collide (they're
      // separate DB tables/PKs), so `type` has to be part of the identity
      // here, same as findTreeRowFor's own selector above.
      const expandKey = `${card.type}-${card.id}`;
      const expanded = pinnedFolderExpanded.has(expandKey);
      const childRows = expanded
        ? childRequestsFor(card.row).map((req) => `
            <a class="ac-pinned-folder-child" href="/api-client?request_id=${req.id}">
              <span class="${escapeAttr(req.methodClass)}">${escapeHtml(req.method)}</span>
              <span class="ac-tree-name">${escapeHtml(req.name)}</span>
            </a>
          `).join("") || `<div class="ac-pinned-folder-empty">No requests directly in this folder</div>`
        : "";
      return `
      <div class="ac-pinned-folder-group">
        <div class="ac-pinned-card${expanded ? " is-expanded" : ""}" role="button" tabindex="0" aria-expanded="${expanded}" data-ac-pinned-folder-key="${expandKey}">
          <span class="ac-pinned-expand-chev">${CHEVRON_SVG}</span>
          ${icon_folder_svg}
          <span class="ac-pinned-card-name">${escapeHtml(card.name)}</span>
          <span class="ac-pinned-card-count">${escapeHtml(card.count)}</span>
          <button type="button" class="ac-tree-pin is-pinned" data-ac-pin-bucket="folders" data-ac-pin-type="${card.type}" data-ac-pin-id="${card.id}" title="Unpin" aria-pressed="true">${icon_pin_svg}</button>
        </div>
        ${expanded ? `<div class="ac-pinned-folder-children">${childRows}</div>` : ""}
      </div>
    `;
    }).join("");

    const requestListEl = pinnedCenterEl.querySelector('[data-ac-pinned-list="requests"]');
    requestListEl.innerHTML = requestCards.map((card) => `
      <a class="ac-pinned-card" href="/api-client?request_id=${card.id}">
        <span class="${escapeAttr(card.methodClass)}">${escapeHtml(card.method)}</span>
        <span class="ac-pinned-card-body">
          <span class="ac-pinned-card-name">${escapeHtml(card.name)}</span>
          <span class="ac-pinned-card-path">${escapeHtml(card.path)}</span>
        </span>
        <button type="button" class="ac-tree-pin is-pinned" data-ac-pin-bucket="requests" data-ac-pin-id="${card.id}" title="Unpin" aria-pressed="true">${icon_pin_svg}</button>
      </a>
    `).join("");

    if (pinnedCenterView === "folders" && folderCards.length === 0 && requestCards.length > 0) pinnedCenterView = "requests";
    if (pinnedCenterView === "requests" && requestCards.length === 0 && folderCards.length > 0) pinnedCenterView = "folders";
    pinnedCenterEl.querySelectorAll("[data-ac-pinned-toggle]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.acPinnedToggle === pinnedCenterView);
    });
    folderListEl.hidden = pinnedCenterView !== "folders";
    requestListEl.hidden = pinnedCenterView !== "requests";
  }

  pinnedCenterEl.addEventListener("click", (event) => {
    const toggleBtn = event.target.closest("[data-ac-pinned-toggle]");
    if (toggleBtn) {
      pinnedCenterView = toggleBtn.dataset.acPinnedToggle;
      renderPinnedCenter();
      return;
    }
    // Clicking a pinned folder card (anywhere but its own unpin button)
    // expands it in place, listing its requests right here — it does not
    // jump to or touch the tree below at all.
    const folderCard = event.target.closest("[data-ac-pinned-folder-key]");
    if (!folderCard || event.target.closest(".ac-tree-pin")) return;
    const key = folderCard.dataset.acPinnedFolderKey;
    if (pinnedFolderExpanded.has(key)) pinnedFolderExpanded.delete(key);
    else pinnedFolderExpanded.add(key);
    renderPinnedCenter();
  });

  renderPinnedCenter();
})();
