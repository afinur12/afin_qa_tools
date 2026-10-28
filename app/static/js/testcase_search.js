// Test Cases page: live search over every test case. The server sends all of
// them once (#tc-data); typing filters in the browser. The box and the two
// filters live in the URL (?q=&status=&tester=) so a search can be shared.
(function (root) {
  // ── pure helpers (tests/test_testcase_search_js.py runs these under Node) ──
  function terms(query) {
    return String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  }

  // Every word must appear somewhere in the case's code, title or text.
  function matches(row, words, status, tester) {
    if (status && row.status !== status) return false;
    if (tester && row.tester !== tester) return false;
    if (!words.length) return true;
    const haystack = `${row.code}\n${row.title}\n${row.story}\n${row.subtask}\n${row.text}`.toLowerCase();
    return words.every((w) => haystack.includes(w));
  }

  // [{text, hit}] pieces of `text`, the parts equal to a search word marked.
  function highlight(text, words) {
    const source = String(text || "");
    if (!words.length) return [{ text: source, hit: false }];
    const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const pattern = new RegExp(`(${escaped.join("|")})`, "gi");
    return source.split(pattern).filter((s) => s !== "").map((s) => ({ text: s, hit: words.includes(s.toLowerCase()) }));
  }

  const api = { terms, matches, highlight };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }

  const MAX_ROWS = 500;
  const data = JSON.parse(document.getElementById("tc-data").textContent).cases;
  const box = document.getElementById("tc-search");
  const statusSelect = document.getElementById("tc-status");
  const testerSelect = document.getElementById("tc-tester");
  const rows = document.getElementById("tc-rows");
  const count = document.getElementById("tc-count");
  const empty = document.getElementById("tc-empty");

  function cell(content, words) {
    const td = document.createElement("td");
    for (const piece of highlight(content, words)) {
      if (piece.hit) {
        const mark = document.createElement("mark");
        mark.textContent = piece.text;
        td.append(mark);
      } else {
        td.append(piece.text);
      }
    }
    return td;
  }

  function render() {
    const words = terms(box.value);
    const found = data.filter((row) => matches(row, words, statusSelect.value, testerSelect.value));
    const fragment = document.createDocumentFragment();
    for (const row of found.slice(0, MAX_ROWS)) {
      const tr = document.createElement("tr");
      tr.tabIndex = 0;
      tr.dataset.href = row.url;
      tr.append(cell(row.code, words), cell(row.title, words));
      const story = cell(row.story, words);
      story.title = row.storyTitle;
      tr.append(story, cell(row.subtask, words));
      const status = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `badge badge--${row.status.toLowerCase()}`;
      badge.textContent = row.statusLabel;
      status.append(badge);
      tr.append(status, cell(row.assignee, []), cell(row.tester, []), cell(row.type, []));
      fragment.append(tr);
    }
    rows.replaceChildren(fragment);
    empty.hidden = found.length > 0;
    count.textContent = found.length === data.length
      ? `${data.length} test cases`
      : `${found.length} of ${data.length} test cases`;
    if (found.length > MAX_ROWS) count.textContent += ` (first ${MAX_ROWS} shown, narrow the search)`;
    const params = new URLSearchParams();
    if (box.value.trim()) params.set("q", box.value.trim());
    if (statusSelect.value) params.set("status", statusSelect.value);
    if (testerSelect.value) params.set("tester", testerSelect.value);
    const query = params.toString();
    history.replaceState(null, "", query ? `?${query}` : location.pathname);
  }

  rows.addEventListener("click", (event) => {
    const tr = event.target.closest("tr[data-href]");
    if (tr) location.assign(tr.dataset.href);
  });
  rows.addEventListener("keydown", (event) => {
    const tr = event.target.closest("tr[data-href]");
    if (tr && event.key === "Enter") location.assign(tr.dataset.href);
  });
  box.addEventListener("input", render);
  statusSelect.addEventListener("change", render);
  testerSelect.addEventListener("change", render);

  const saved = new URLSearchParams(location.search);
  box.value = saved.get("q") || "";
  statusSelect.value = saved.get("status") || "";
  testerSelect.value = saved.get("tester") || "";
  render();
})(typeof window !== "undefined" ? window : globalThis);
