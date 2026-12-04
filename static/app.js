// ====================================================================
// Decompass — multi-tab, async-aware client.
//
// State model:
//   - sidebarState: which tree nodes are expanded, ping cache.
//   - tabs[]:       independent workspaces. Each tab owns its own conn/db/coll,
//                   query inputs, last results, schema cache, and any in-flight
//                   job ids. Switching tabs swaps the visible pane but keeps
//                   the others' DOM (so scroll position and results survive).
//   - activeTabId:  which tab's pane is visible.
//
// Async model:
//   POST /find|/sample|/count|/explain|/aggregate returns one of:
//     { status: "done",    result, elapsed_ms }
//     { status: "running", job_id, elapsed_ms }
//     { status: "error",   error, elapsed_ms }
//   For "running" we poll /api/jobs/<id>. Polling is per-tab — one tab's
//   slow query doesn't slow another tab.
// ====================================================================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => root.querySelectorAll(sel);

const sidebarState = {
  expanded: new Set(),  // "conn" or "conn:db"
};

const tabs = [];               // [{ id, kind, conn, db, coll, isView, viewOn, query, lastDocs, lastSchema, jobs, paneEl, stages? }]
let activeTabId = null;
let nextTabId = 1;

const TAB_STORAGE_KEY = "mxp.tabs.v1";

// Every same-origin API call carries X-Decompass: 1. The server rejects API
// requests without it — a cross-site page can't add a custom header without
// a CORS preflight we never answer, so this blocks CSRF against localhost.
const _nativeFetch = window.fetch.bind(window);
window.fetch = (url, opts = {}) => {
  const headers = new Headers(opts.headers || {});
  headers.set("X-Decompass", "1");
  return _nativeFetch(url, { ...opts, headers });
};

function setStatus(msg, kind = "") {
  const el = $("#status");
  el.textContent = msg || "";
  el.title = msg || "";
  el.className = "status " + kind;
}

// ---- Toasts -----------------------------------------------------------

function toast(msg, kind = "info", ms = 3800) {
  const host = $("#toasts");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  host.appendChild(el);
  const kill = () => { el.classList.add("leaving"); setTimeout(() => el.remove(), 220); };
  el.onclick = kill;
  setTimeout(kill, kind === "err" ? Math.max(ms, 6500) : ms);
}

// ---- Modal (replaces alert/confirm/prompt) ---------------------------
//
// openModal resolves with the clicked button's `value` (or null on Esc /
// backdrop). `body` is a string (rendered as text) or a DOM node. A button
// may supply `onClick` returning false to keep the dialog open (validation).

let _modalClose = null;

function openModal({ title, body, buttons = [{ label: "OK", kind: "primary", value: true }], form = false }) {
  const overlay = $("#modal-overlay");
  $(".modal-title", overlay).textContent = title || "";
  const bodyEl = $(".modal-body", overlay);
  bodyEl.className = "modal-body" + (form ? " form" : "");
  bodyEl.innerHTML = "";
  if (typeof body === "string") bodyEl.textContent = body;
  else if (body) bodyEl.appendChild(body);
  const foot = $(".modal-foot", overlay);
  foot.innerHTML = "";
  return new Promise((resolve) => {
    const done = (v) => { overlay.hidden = true; _modalClose = null; resolve(v); };
    _modalClose = () => done(null);
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn ${b.kind || ""}`;
      btn.textContent = b.label;
      btn.onclick = async () => {
        if (b.onClick) {
          const r = await b.onClick();
          if (r === false) return;
        }
        done(b.value);
      };
      foot.appendChild(btn);
    }
    overlay.onmousedown = (e) => { if (e.target === overlay) done(null); };
    overlay.hidden = false;
    const focusEl = bodyEl.querySelector("input, textarea, select") || foot.querySelector(".primary, .danger") || foot.lastChild;
    if (focusEl) setTimeout(() => focusEl.focus(), 0);
  });
}

function confirmDialog(title, message, { okLabel = "Continue", danger = false } = {}) {
  return openModal({
    title, body: message,
    buttons: [
      { label: "Cancel", kind: "ghost", value: false },
      { label: okLabel, kind: danger ? "danger" : "primary", value: true },
    ],
  }).then(v => v === true);
}

// Inline error banner inside a pane (replaces easy-to-miss muted text).
function showError(root, sel, msg) {
  const el = $(sel, root);
  if (!el) return;
  if (!msg) { el.hidden = true; el.innerHTML = ""; return; }
  el.innerHTML = "";
  const m = document.createElement("span");
  m.className = "msg";
  m.textContent = String(msg).replace(/^Error:\s*/, "");
  const x = document.createElement("button");
  x.className = "dismiss"; x.type = "button"; x.title = "dismiss"; x.textContent = "✕";
  x.onclick = () => { el.hidden = true; };
  el.append(m, x);
  el.hidden = false;
}

function setRunState(el, text, kind = "") {
  if (!el) return;
  el.textContent = text || "";
  el.className = el.className.replace(/\b(running|ok|warn)\b/g, "").trim() + (kind ? ` ${kind}` : "");
}

function errText(e) { return String(e && e.message ? e.message : e).replace(/^Error:\s*/, ""); }

// Low-level fetch wrapper — used for plain endpoints that return data inline.
async function api(path, opts = {}) {
  const t0 = performance.now();
  const res = await fetch(path, opts);
  const ms = Math.round(performance.now() - t0);
  let body;
  try { body = await res.json(); } catch { body = { ok: false, error: "non-json response" }; }
  if (!res.ok || !body.ok) {
    setStatus(`error: ${body.error || res.status} (${ms}ms)`, "err");
    throw new Error(body.error || res.statusText);
  }
  setStatus(`ok ${ms}ms`, "ok");
  return body.data;
}

// Hybrid wrapper for job-backed endpoints.
//
// Returns { result, elapsed_ms, truncated } when the server completed inline
// OR after polling the job to completion. Throws on error/cancel. The
// `onProgress` callback fires on each poll tick so the UI can show elapsed
// time. `signal` (AbortController) cancels: the UI is released immediately
// and the server-side job is cancelled too — even when the abort lands during
// the initial sync-wait window, before we know the job id.
async function runJob(path, body, { onProgress, signal } = {}) {
  const cancelJobId = (id) => {
    if (id) fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
  };
  const startP = fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  }).then(async (res) => {
    let env;
    try { env = await res.json(); } catch { throw new Error(`server returned ${res.status} (non-JSON)`); }
    if (!res.ok || !env.ok) throw new Error(env.error || res.statusText);
    return env.data;
  });

  let data;
  if (signal) {
    if (signal.aborted) throw new Error("cancelled");
    const aborted = new Promise((_, rej) =>
      signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true }));
    try {
      data = await Promise.race([startP, aborted]);
    } catch (e) {
      // Aborted mid sync-wait: once the server tells us the job id, kill it.
      if (signal.aborted) startP.then(d => { if (d && d.status === "running") cancelJobId(d.job_id); }).catch(() => {});
      throw e;
    }
  } else {
    data = await startP;
  }

  if (data.status === "done") {
    return { result: data.result, elapsed_ms: data.elapsed_ms, jobId: data.job_id, truncated: !!data.truncated };
  }
  if (data.status === "error") throw new Error(data.error || "job failed");
  if (data.status === "cancelled") throw new Error("cancelled");

  // still running (or queued in the slow lane) → poll until terminal.
  const jobId = data.job_id;
  if (onProgress) onProgress(data);
  if (signal) signal.addEventListener("abort", () => cancelJobId(jobId), { once: true });
  // Poll with a small starting interval and gentle backoff so quick-finishing
  // jobs don't pay much extra latency, but big ones don't hammer the server.
  let interval = 400;
  while (true) {
    if (signal && signal.aborted) throw new Error("cancelled");
    await sleep(interval);
    if (signal && signal.aborted) throw new Error("cancelled");
    interval = Math.min(interval + 200, 1500);
    const r = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
    const b = await r.json();
    if (!b.ok) throw new Error(b.error);
    const snap = b.data;
    if (snap.status === "done") return { result: snap.result, elapsed_ms: snap.elapsed_ms, jobId, truncated: !!snap.truncated };
    if (snap.status === "error") throw new Error(snap.error || "job failed");
    if (snap.status === "cancelled") throw new Error("cancelled");
    if (onProgress) onProgress(snap);
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ====================================================================
// Sidebar
// ====================================================================

// Sidebar tree row: [chevron] [icon/dot] label [count] [hover actions]
function treeItem(cls, label, { chev = true, title = "" } = {}) {
  const row = document.createElement("div");
  row.className = `tree-item ${cls}`;
  row.tabIndex = 0;
  if (title) row.title = title;
  const c = document.createElement("span");
  c.className = "chev"; c.textContent = chev ? "▶" : "";
  const l = document.createElement("span");
  l.className = "label"; l.textContent = label;
  row.append(c, l);
  row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); row.click(); } });
  return row;
}

function rowActions(row, actions) {
  const wrap = document.createElement("span");
  wrap.className = "actions";
  for (const a of actions) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = a.label; b.title = a.title || a.label;
    if (a.cls) b.className = a.cls;
    b.onclick = (e) => { e.stopPropagation(); a.run(); };
    wrap.appendChild(b);
  }
  row.appendChild(wrap);
}

async function loadConnections() {
  let conns;
  try { conns = await api("/api/connections"); }
  catch (e) { toast(`could not load connections: ${errText(e)}`, "err"); return; }
  const ul = $("#conn-list");
  ul.innerHTML = "";
  $("#sidebar-empty").hidden = conns.length > 0;
  for (const c of conns) {
    const li = document.createElement("li");
    li.dataset.conn = c.name;

    const row = treeItem("conn", c.name, { title: c.uri });
    const dot = document.createElement("span");
    dot.className = "conn-dot";
    dot.dataset.conn = c.name;
    dot.title = "status unknown — click to ping";
    // Clicking the dot does an active ping — wakes an idle connection.
    dot.onclick = (e) => { e.stopPropagation(); pingOne(c.name).catch(() => {}); };
    row.insertBefore(dot, row.querySelector(".label"));
    rowActions(row, [
      { label: "ping", title: "ping (wakes an idle connection)", run: () => pingOne(c.name).catch(() => {}) },
      { label: "copy", title: "copy connection string (full, includes password)", run: async () => {
          try {
            const r = await api(`/api/connections/${encodeURIComponent(c.name)}/uri`);
            await navigator.clipboard.writeText(r.uri);
            toast("connection string copied", "ok", 1800);
          } catch (e) { toast(`could not copy: ${errText(e)}`, "err"); }
        } },
      { label: "edit", title: "edit connection", run: () => openConnectionForm({ name: c.name, default_db: c.default_db, editing: true }) },
      { label: "✕", title: "remove connection", cls: "del", run: async () => {
          if (!await confirmDialog("Remove connection", `Remove saved connection "${c.name}"?\n\nThis only deletes it from Decompass — nothing on the server is touched.`, { okLabel: "Remove", danger: true })) return;
          await fetch(`/api/connections/${encodeURIComponent(c.name)}`, { method: "DELETE" });
          toast(`removed ${c.name}`, "ok");
          loadConnections();
        } },
    ]);
    row.onclick = () => toggleConn(c.name, li, row);
    li.appendChild(row);

    const child = document.createElement("ul");
    child.style.display = "none";
    li.appendChild(child);
    ul.appendChild(li);

    const cached = pingState.get(c.name);
    if (cached) applyDotState(c.name, cached);

    if (sidebarState.expanded.has(c.name)) {
      await expandConn(c.name, li, row, child);
    }
  }
  schedulePingSweep();
}

// Add / edit connection dialog. The URI is never sent back to the browser
// unmasked, so editing requires re-entering it (the password is not stored
// client-side on purpose).
async function openConnectionForm({ name = "", default_db = "", editing = false } = {}) {
  const form = document.createElement("form");
  form.className = "modal-body form";
  form.innerHTML = `
    <label class="field"><span class="field-label">Name</span>
      <input name="name" placeholder="e.g. UATBAU" autocomplete="off" /></label>
    <label class="field"><span class="field-label">Connection string</span>
      <input name="uri" class="mono" placeholder="mongodb+srv://user:password@cluster.example.net/" autocomplete="off" spellcheck="false" /></label>
    <div class="hint">${editing ? "Re-enter the full URI (saved passwords are never sent to the browser)." : "Stored locally in connections.json next to the app."}</div>
    <label class="field"><span class="field-label">Default database <span class="muted">(optional)</span></span>
      <input name="default_db" autocomplete="off" /></label>
    <div class="form-error" hidden></div>`;
  form.elements.name.value = name;
  form.elements.default_db.value = default_db || "";
  if (editing) form.elements.name.readOnly = true;
  const errEl = form.querySelector(".form-error");
  const submit = async () => {
    const body = {
      name: form.elements.name.value.trim(),
      uri: form.elements.uri.value.trim(),
      default_db: form.elements.default_db.value.trim(),
      overwrite: editing,
    };
    if (!body.name || !body.uri) { errEl.textContent = "Name and connection string are required."; errEl.hidden = false; return false; }
    let r = await fetch("/api/connections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    let out = await r.json();
    if (r.status === 409) {
      // Name collision on "add": overwriting must be an explicit choice.
      $("#modal-overlay").hidden = true;
      if (!await confirmDialog("Replace connection?", `A connection named "${body.name}" already exists. Replace it with this URI?`, { okLabel: "Replace", danger: true })) return false;
      r = await fetch("/api/connections", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, overwrite: true }) });
      out = await r.json();
      if (!out.ok) { toast(out.error, "err"); return false; }
      toast(`replaced ${body.name}`, "ok");
      pingState.delete(body.name);
      loadConnections();
      return true;
    }
    if (!out.ok) { errEl.textContent = out.error; errEl.hidden = false; return false; }
    toast(`${editing ? "updated" : "added"} ${body.name}`, "ok");
    pingState.delete(body.name);
    loadConnections();
    pingOne(body.name).catch(() => {});
    return true;
  };
  form.onsubmit = (e) => { e.preventDefault(); $("#modal-overlay .modal-foot .primary").click(); };
  await openModal({
    title: editing ? `Edit connection · ${name}` : "New connection",
    body: form,
    form: true,
    buttons: [
      { label: "Cancel", kind: "ghost", value: null },
      { label: editing ? "Save" : "Add connection", kind: "primary", value: true, onClick: submit },
    ],
  });
}

const pingState = new Map();
const PING_INTERVAL_MS = 30_000;
let pingTimer = null;

function applyDotState(name, s) {
  pingState.set(name, s);
  document.querySelectorAll(`.conn-dot[data-conn="${cssEscape(name)}"]`).forEach(dot => {
    dot.classList.remove("ok", "err", "pending", "idle");
    if (s.kind) dot.classList.add(s.kind);
    if (s.kind === "ok")        dot.title = `${name} · MongoDB ${s.version || "?"} · rtt ${s.rtt_ms}ms`;
    else if (s.kind === "err")  dot.title = `${name} · unreachable: ${s.error || "?"}`;
    else if (s.kind === "idle") dot.title = `${name} · idle (connection closed to save resources — click to wake)`;
    else                        dot.title = `${name} · pinging…`;
  });
}

function cssEscape(s) { return String(s).replace(/(["\\])/g, "\\$1"); }

// A manual ping click is "active" — it wakes a sleeping connection. The
// background sweep is "passive": it only reports on connections that are
// already open, so checking status never resurrects a reaped client.
async function pingOne(name, { passive = false } = {}) {
  if (!passive) applyDotState(name, { kind: "pending" });
  const qs = passive ? "?passive=1" : "";
  try {
    const r = await api(`/api/connections/${encodeURIComponent(name)}/ping${qs}`, { method: "POST" });
    if (r.idle) {
      applyDotState(name, { kind: "idle" });
    } else {
      applyDotState(name, { kind: "ok", rtt_ms: r.rtt_ms, version: r.version });
      if (!passive) setStatus(`${name}: MongoDB ${r.version} · ${r.rtt_ms}ms`, "ok");
    }
    return r;
  } catch (e) {
    applyDotState(name, { kind: "err", error: errText(e) });
    if (!passive) toast(`${name}: ${errText(e)}`, "err");
    throw e;
  }
}

async function pingSweep() {
  let conns;
  try { conns = await api("/api/connections"); } catch { return; }
  // Passive sweep: report liveness without forcing idle connections awake.
  await Promise.allSettled(conns.map(c => pingOne(c.name, { passive: true })));
}

function schedulePingSweep() {
  if (pingTimer) return;
  pingSweep();
  pingTimer = setInterval(pingSweep, PING_INTERVAL_MS);
}

async function toggleConn(name, li, row) {
  const child = li.querySelector("ul");
  if (sidebarState.expanded.has(name)) {
    sidebarState.expanded.delete(name);
    child.style.display = "none";
    row.classList.remove("open");
  } else {
    sidebarState.expanded.add(name);
    await expandConn(name, li, row, child);
  }
}

function treeMsg(text, err = false) {
  const li = document.createElement("li");
  li.className = "tree-msg" + (err ? " err" : "");
  li.textContent = text;
  return li;
}

async function expandConn(name, li, row, child) {
  row.classList.add("open");
  child.innerHTML = "";
  child.appendChild(treeMsg("loading databases…"));
  child.style.display = "";
  try {
    const dbs = await api(`/api/${enc(name)}/databases`);
    applyDotState(name, { ...(pingState.get(name) || {}), kind: "ok" });
    child.innerHTML = "";
    if (!dbs.length) child.appendChild(treeMsg("no databases visible to this user"));
    dbs.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dbs) {
      const dli = document.createElement("li");
      const drow = treeItem("db", d.name, { title: `${d.name}${d.sizeOnDisk ? " · " + human(d.sizeOnDisk) + " on disk" : ""}` });
      const ico = document.createElement("span");
      ico.className = "db-ico"; ico.textContent = "◆";
      drow.insertBefore(ico, drow.querySelector(".label"));
      if (d.sizeOnDisk) {
        const sz = document.createElement("span");
        sz.className = "count"; sz.textContent = human(d.sizeOnDisk);
        drow.appendChild(sz);
      }
      // mongosh is the user's escape hatch out of read-only.
      rowActions(drow, [{ label: "mongosh", title: `open a mongosh terminal on ${name}.${d.name}`, run: () => openMongosh(name, d.name) }]);
      const dkey = `${name}:${d.name}`;
      drow.onclick = () => toggleDb(name, d.name, dli, drow);
      drow.oncontextmenu = (e) => {
        e.preventDefault();
        openSidebarContextMenu(e, { kind: "db", conn: name, db: d.name });
      };
      dli.appendChild(drow);
      const dchild = document.createElement("ul");
      dchild.style.display = "none";
      dli.appendChild(dchild);
      child.appendChild(dli);
      if (sidebarState.expanded.has(dkey)) await expandDb(name, d.name, dli, drow, dchild);
    }
  } catch (e) {
    child.innerHTML = "";
    child.appendChild(treeMsg(errText(e), true));
    applyDotState(name, { kind: "err", error: errText(e) });
  }
}

async function toggleDb(conn, db, li, row) {
  const key = `${conn}:${db}`;
  const child = li.querySelector("ul");
  if (sidebarState.expanded.has(key)) {
    sidebarState.expanded.delete(key);
    child.style.display = "none";
    row.classList.remove("open");
  } else {
    sidebarState.expanded.add(key);
    await expandDb(conn, db, li, row, child);
  }
}

async function expandDb(conn, db, li, row, child) {
  row.classList.add("open");
  child.innerHTML = "";
  child.appendChild(treeMsg("loading collections…"));
  child.style.display = "";
  try {
    const colls = await api(`/api/${enc(conn)}/${enc(db)}/collections`);
    child.innerHTML = "";

    if (colls.length > 8) {
      const searchLi = document.createElement("li");
      searchLi.className = "coll-search";
      const search = document.createElement("input");
      search.type = "search";
      search.placeholder = `filter ${colls.length} collections…`;
      search.oninput = () => filterColls(child, search.value);
      search.onclick = (e) => e.stopPropagation();
      searchLi.appendChild(search);
      const counter = document.createElement("span");
      counter.className = "coll-counter";
      counter.textContent = `${colls.length}`;
      searchLi.appendChild(counter);
      child.appendChild(searchLi);
    }
    if (!colls.length) child.appendChild(treeMsg("no collections"));

    for (const c of colls) {
      const cli = document.createElement("li");
      cli.className = "coll-item";
      cli.dataset.name = c.name.toLowerCase();
      const isView = c.type === "view";
      const crow = treeItem("coll" + (isView ? " is-view" : ""), c.name, {
        chev: false,
        title: isView
          ? `${c.name} (view) — opens as a pipeline tab`
          : `${c.name} — click: documents · shift-click: pipeline · right-click: menu`,
      });
      if (isView) {
        const badge = document.createElement("span");
        badge.className = "view-badge"; badge.textContent = "view";
        crow.appendChild(badge);
      }
      crow.onclick = (e) => {
        if (isView) openViewTab(conn, db, c.name);
        else if (e.shiftKey) openPipelineTab(conn, db, c.name, { isView: false });
        else openDocsTab(conn, db, c.name);
      };
      crow.oncontextmenu = (e) => {
        e.preventDefault();
        openSidebarContextMenu(e, { conn, db, coll: c.name, type: c.type });
      };
      cli.appendChild(crow);
      child.appendChild(cli);
    }
  } catch (e) {
    child.innerHTML = "";
    child.appendChild(treeMsg(errText(e), true));
  }
}

function filterColls(ulEl, query) {
  const q = (query || "").trim().toLowerCase();
  let shown = 0, total = 0;
  ulEl.querySelectorAll("li.coll-item").forEach(li => {
    total++;
    const match = !q || li.dataset.name.includes(q);
    li.style.display = match ? "" : "none";
    if (match) shown++;
  });
  const counter = ulEl.querySelector(".coll-counter");
  if (counter) counter.textContent = q ? `${shown}/${total}` : `${total}`;
}

function enc(s) { return encodeURIComponent(s); }
function human(bytes) {
  if (bytes == null) return "?";
  const u = ["B","KB","MB","GB","TB"]; let i = 0; let n = bytes;
  while (n >= 1024 && i < u.length-1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

// ====================================================================
// Tabs
// ====================================================================

function openDocsTab(conn, db, coll) {
  // Per "always new tab" preference: don't dedupe — user can have
  // multiple tabs on the same collection (e.g. comparing two queries).
  const tab = createTab({
    kind: "docs",
    conn, db, coll,
    title: `${coll}`,
    subtitle: `${conn} › ${db} › ${coll}`,
  });
  activateTab(tab.id);
  loadStatsForTab(tab);
  setTimeout(() => $(".q-filter", tab.paneEl)?.focus(), 0);
  return tab;
}

function openPipelineTab(conn, db, coll, { isView, viewOn, viewPipeline } = {}) {
  const tab = createTab({
    kind: "pipeline",
    conn, db, coll,
    title: coll,
    subtitle: `${conn} › ${db} › ${coll} · pipeline${isView ? ` · view on ${viewOn || "?"}` : ""}`,
    isView: !!isView,
    viewOn: viewOn || null,
    stages: (viewPipeline || []).map(s => stageFromMongo(s, !!isView)),
  });
  if (!isView && tab.stages.length === 0) {
    tab.stages = [{ op: "$match", body: "{}", enabled: true, readonly: false }];
  }
  activateTab(tab.id);
  loadStatsForTab(tab);
  renderPipelineStages(tab);
  return tab;
}

async function openViewTab(conn, db, coll) {
  // Need the view's source + pipeline before we can open the pipeline tab
  // properly. Show a quick-loading placeholder so the click feels instant.
  const placeholder = createTab({
    kind: "pipeline",
    conn, db, coll,
    title: coll,
    subtitle: `${conn} › ${db} › ${coll} · loading view…`,
    isView: true,
    viewOn: null,
    stages: [],
  });
  activateTab(placeholder.id);
  try {
    const s = await api(`/api/${enc(conn)}/${enc(db)}/${enc(coll)}/schema`);
    placeholder.viewOn = s.view_on || null;
    placeholder.stages = (s.view_pipeline || []).map(p => stageFromMongo(p, true));
    placeholder.subtitle = `${conn} › ${db} › ${coll} · view on ${s.view_on || "?"}`;
    placeholder.lastSchema = { ...s, _for: nsKey(conn, db, coll) };
    renderPaneHeader(placeholder);
    renderPipelineStages(placeholder);
    renderTabStrip();
    saveTabs();
  } catch (e) {
    placeholder.subtitle = `${conn} › ${db} › ${coll} · failed to load view`;
    renderPaneHeader(placeholder);
    showError(placeholder.paneEl, ".pipe-error", `failed to load view definition: ${errText(e)}`);
  }
}

function stageFromMongo(stageObj, readonly) {
  const op = Object.keys(stageObj)[0];
  return {
    op,
    body: JSON.stringify(stageObj[op], null, 2),
    enabled: true,
    readonly: !!readonly,
  };
}

const DEFAULT_QUERY_TIMEOUT_SEC = 10;
const DEFAULT_PIPELINE_TIMEOUT_SEC = 60;   // ≤ heavy threshold → no confirm, no slow lane

function createTab(init) {
  const id = `t${nextTabId++}`;
  const tab = {
    id,
    kind: init.kind,
    conn: init.conn, db: init.db, coll: init.coll,
    title: init.title || init.coll,
    subtitle: init.subtitle || "",
    isView: !!init.isView,
    viewOn: init.viewOn || null,
    query: { filter: "", projection: "", sort: "", skip: 0, limit: 50, timeoutSec: DEFAULT_QUERY_TIMEOUT_SEC },
    stages: init.stages || [],
    pipelineLimit: 50,
    pipelinePreviewSize: 20,
    pipelineTimeoutSec: DEFAULT_PIPELINE_TIMEOUT_SEC,
    lastDocs: [],
    lastFind: null,          // {skip, limit, n} of the last Find, drives the pager
    lastSchema: null,
    lastSchemaSample: null,
    lastExplain: null,
    activeSubtab: "docs",
    cstrSubtab: "formatted",
    explainView: "tree",
    pipeOutSubtab: "docs",
    jobs: { query: null, count: null, pipeline: null, preview: new Map() },
    busy: 0,
    paneEl: null,
  };
  tabs.push(tab);
  buildTabPane(tab);
  renderTabStrip();
  saveTabs();
  return tab;
}

// Busy counter → pulsing dot on the tab, so a background query in a hidden
// tab is still visible from the tab strip.
function setBusy(tab, delta) {
  tab.busy = Math.max(0, (tab.busy || 0) + delta);
  renderTabStrip();
}

function closeTab(id) {
  const idx = tabs.findIndex(t => t.id === id);
  if (idx < 0) return;
  const tab = tabs[idx];
  // Cancel anything in flight so the server can free its slot.
  cancelAllJobsFor(tab);
  if (tab.paneEl) tab.paneEl.remove();
  tabs.splice(idx, 1);
  if (activeTabId === id) {
    const next = tabs[idx] || tabs[idx - 1] || null;
    activeTabId = next ? next.id : null;
  }
  renderTabStrip();
  renderActivePane();
  saveTabs();
}

function activateTab(id) {
  activeTabId = id;
  renderTabStrip();
  renderActivePane();
  saveTabs();
}

function renderTabStrip() {
  const strip = $("#tab-strip");
  strip.innerHTML = "";
  for (const t of tabs) {
    const el = document.createElement("div");
    el.className = "tab" + (t.id === activeTabId ? " active" : "");
    el.dataset.id = t.id;
    el.title = t.subtitle;
    if (t.kind === "pipeline") el.classList.add(t.isView ? "kind-view" : "kind-pipeline");

    const kind = document.createElement("span");
    kind.className = "tab-kind";
    kind.textContent = t.isView ? "◎" : t.kind === "pipeline" ? "⇢" : "▤";
    el.appendChild(kind);

    const label = document.createElement("span");
    label.className = "tab-title";
    label.textContent = t.title;
    el.appendChild(label);

    if (t.busy) {
      const b = document.createElement("span");
      b.className = "tab-busy"; b.title = "query running";
      el.appendChild(b);
    }

    const close = document.createElement("button");
    close.className = "tab-close";
    close.title = "close tab (middle-click)";
    close.textContent = "✕";
    close.onclick = (e) => { e.stopPropagation(); closeTab(t.id); };
    el.appendChild(close);

    el.onclick = () => activateTab(t.id);
    el.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t.id); } };
    strip.appendChild(el);
  }
}

function renderActivePane() {
  const empty = $("#empty-state");
  const panes = $("#tab-panes");
  // Hide all panes; show only the active one. Panes stay in DOM so each
  // tab keeps its scroll position and rendered docs.
  for (const t of tabs) {
    if (!t.paneEl) continue;
    t.paneEl.style.display = (t.id === activeTabId) ? "" : "none";
  }
  empty.style.display = tabs.length === 0 ? "" : "none";
  panes.style.display = tabs.length === 0 ? "none" : "";
}

// ====================================================================
// Pane construction (per-tab DOM)
// ====================================================================

function buildTabPane(tab) {
  const tplId = tab.kind === "pipeline" ? "pane-template-pipeline" : "pane-template-docs";
  const tpl = document.getElementById(tplId);
  const node = tpl.content.firstElementChild.cloneNode(true);
  node.dataset.tabId = tab.id;
  $("#tab-panes").appendChild(node);
  tab.paneEl = node;

  if (tab.kind === "docs") wireDocsPane(tab);
  else                     wirePipelinePane(tab);

  renderPaneHeader(tab);
  return node;
}

function renderPaneHeader(tab) {
  const p = tab.paneEl;
  if (!p) return;
  const label = $(".ns-label", p);
  label.innerHTML = "";
  const parts = [tab.conn, tab.db];
  for (const part of parts) {
    const s = document.createElement("span");
    s.className = "crumb"; s.textContent = part;
    const sep = document.createElement("span");
    sep.className = "sep"; sep.textContent = "›";
    label.append(s, sep);
  }
  label.append(document.createTextNode(tab.coll));
  label.title = `${tab.conn} › ${tab.db} › ${tab.coll}`;
  if (tab.isView) {
    const banner = $(".view-banner", p);
    if (banner) {
      banner.hidden = false;
      $(".view-on", p).textContent = tab.viewOn || "?";
    }
  }
}

// Ctrl/Cmd+Enter inside `el` runs `fn`.
function onRunShortcut(el, fn) {
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); fn(); }
    else if (e.key === "Enter" && el.tagName === "INPUT") { e.preventDefault(); fn(); }
  });
}

// ---- Docs pane wiring -------------------------------------------------

function wireDocsPane(tab) {
  const p = tab.paneEl;

  // Restore query inputs from tab state.
  applyQueryToInputs(tab, tab.query);

  const persistQuery = () => {
    tab.query = readQueryFromTab(tab);
    $(".q-timeout", p).value = tab.query.timeoutSec;
    updateOptionsSummary(tab);
    saveTabs();
  };
  ["q-filter","q-projection","q-sort","q-skip","q-limit","q-timeout"].forEach(cls => {
    const el = $(`.${cls}`, p);
    el.addEventListener("change", persistQuery);
    el.addEventListener("input", () => { el.classList.remove("invalid"); updateOptionsSummary(tab); });
    onRunShortcut(el, () => runFind(tab));
  });

  $(".btn-find", p).onclick = () => runFind(tab);
  $(".btn-sample", p).onclick = () => runSample(tab);
  $(".btn-count", p).onclick = () => runCount(tab);
  $(".btn-open-pipeline", p).onclick = () => {
    // Carry the current filter over as the first $match stage.
    const f = $(".q-filter", p).value.trim();
    const t = openPipelineTab(tab.conn, tab.db, tab.coll, { isView: false });
    if (f) { t.stages[0].body = f; renderPipelineStages(t); saveTabs(); }
  };
  $(".btn-cancel-query", p).onclick = () => cancelJob(tab, "query");
  $(".btn-explain", p).onclick = () => runExplain(tab);
  $(".btn-sample-schema", p).onclick = () => runSchemaSample(tab);
  $(".btn-recent", p).onclick = (e) => openRecentMenu(tab, e.currentTarget);
  $(".btn-prev", p).onclick = () => pageFind(tab, -1);
  $(".btn-next", p).onclick = () => pageFind(tab, +1);

  // Explain plan/json subtabs
  $$(".sub-explain button", p).forEach(btn => {
    btn.onclick = () => {
      tab.explainView = btn.dataset.sub;
      $$(".sub-explain button", p).forEach(x => x.classList.toggle("active", x === btn));
      $(".explain-tree", p).classList.toggle("active", tab.explainView === "tree");
      $(".explain-out", p).classList.toggle("active", tab.explainView === "json");
    };
  });
  $(".btn-refresh-indexes", p).onclick = () => refreshIndexesTab(tab);
  $(".count-cancel", p).onclick = (e) => { e.preventDefault(); cancelJob(tab, "count"); };

  // Subtabs (Documents/JSON/Indexes/Constraints/Explain)
  $$(".subtabs-main button", p).forEach(btn => {
    btn.onclick = () => switchDocsSubtab(tab, btn.dataset.sub);
  });
  // Inner constraints subtabs
  $$(".sub-constraints button", p).forEach(btn => {
    btn.onclick = () => {
      tab.cstrSubtab = btn.dataset.sub;
      $$(".sub-constraints button", p).forEach(x => x.classList.remove("active"));
      btn.classList.add("active");
      $(".cstr-formatted", p).classList.toggle("active", tab.cstrSubtab === "formatted");
      $(".cstr-json", p).classList.toggle("active", tab.cstrSubtab === "json");
    };
  });
  updateOptionsSummary(tab);
  $(".docs-tree", p).innerHTML = `<div class="placeholder">Press <b>Find</b> (or <kbd>Ctrl</kbd>+<kbd>Enter</kbd>) to load documents.<br><span class="muted">An empty filter returns the first documents in natural order.</span></div>`;
}

function applyQueryToInputs(tab, q) {
  const p = tab.paneEl;
  $(".q-filter", p).value     = q.filter || "";
  $(".q-projection", p).value = q.projection || "";
  $(".q-sort", p).value       = q.sort || "";
  $(".q-skip", p).value       = q.skip || 0;
  $(".q-limit", p).value      = q.limit || 50;
  $(".q-timeout", p).value    = q.timeoutSec || DEFAULT_QUERY_TIMEOUT_SEC;
  // Auto-open Options when something non-default is set, so it's never hidden state.
  if (q.projection || q.sort || q.skip || (q.limit && q.limit !== 50) ||
      (q.timeoutSec && q.timeoutSec !== DEFAULT_QUERY_TIMEOUT_SEC)) {
    $(".query-options", p).open = true;
  }
  updateOptionsSummary(tab);
}

// Compact chips next to the collapsed "Options" toggle, so non-default
// projection/sort/skip/limit/timeout are visible without expanding it.
function updateOptionsSummary(tab) {
  const p = tab.paneEl;
  const el = $(".opt-summary", p);
  if (!el) return;
  const bits = [];
  if ($(".q-projection", p).value.trim()) bits.push("projection");
  if ($(".q-sort", p).value.trim()) bits.push("sort");
  const skip = Number($(".q-skip", p).value) || 0;
  if (skip) bits.push(`skip ${skip}`);
  bits.push(`limit ${Number($(".q-limit", p).value) || 50}`);
  const to = Number($(".q-timeout", p).value) || DEFAULT_QUERY_TIMEOUT_SEC;
  bits.push(`⏱ ${to}s${to > HEAVY_THRESHOLD_SEC ? " (background)" : ""}`);
  const html = bits.map(b => `<span class="chip neutral">${escapeHtml(b)}</span>`).join("");
  if (el.innerHTML !== html) el.innerHTML = html;
}

function switchDocsSubtab(tab, sub) {
  const p = tab.paneEl;
  tab.activeSubtab = sub;
  $$(".subtabs-main button", p).forEach(b => b.classList.toggle("active", b.dataset.sub === sub));
  ["docs","json","schema","indexes","constraints","explain"].forEach(s => {
    const el = $(`.subtab-${s}`, p);
    if (el) el.classList.toggle("active", s === sub);
  });
  $(".pager", p).hidden = !((sub === "docs" || sub === "json") && tab.lastFind);
  if (sub === "indexes" || sub === "constraints") {
    ensureSchemaLoaded(tab).then(() => {
      if (sub === "indexes")     renderIndexesTab(tab);
      else                       renderConstraintsTab(tab);
    });
  }
  if (sub === "schema") renderSchemaSampleTab(tab);
  if (sub === "docs" && tab.lastDocs.length) renderDocsTree(tab);
  if (sub === "json") renderDocsJson(tab);
  saveTabs();
}

// ---- Pipeline pane wiring ---------------------------------------------

function readPipelineSettings(tab) {
  // Read the inputs live (not from tab state) so a value typed and run via
  // Ctrl+Enter — before any change/blur event — is the one actually used.
  const p = tab.paneEl;
  const n = (sel, dflt, max) => {
    const v = Math.round(Number($(sel, p).value));
    return Number.isFinite(v) && v > 0 ? Math.min(v, max) : dflt;
  };
  tab.pipelineLimit = n(".pipe-limit", 50, 500);
  tab.pipelinePreviewSize = n(".pipe-preview-size", 20, 200);
  tab.pipelineTimeoutSec = n(".pipe-timeout", DEFAULT_PIPELINE_TIMEOUT_SEC, MAX_TIMEOUT_SEC);
  $(".pipe-limit", p).value = tab.pipelineLimit;
  $(".pipe-preview-size", p).value = tab.pipelinePreviewSize;
  $(".pipe-timeout", p).value = tab.pipelineTimeoutSec;
  return tab;
}

function wirePipelinePane(tab) {
  const p = tab.paneEl;
  $(".pipe-limit", p).value = tab.pipelineLimit;
  $(".pipe-preview-size", p).value = tab.pipelinePreviewSize;
  $(".pipe-timeout", p).value = tab.pipelineTimeoutSec;
  [".pipe-limit", ".pipe-preview-size", ".pipe-timeout"].forEach(sel => {
    $(sel, p).addEventListener("change", () => { readPipelineSettings(tab); saveTabs(); });
    onRunShortcut($(sel, p), () => runPipeline(tab));
  });

  $(".btn-add-stage", p).onclick = () => addStage(tab);
  $(".btn-run-pipeline", p).onclick = () => runPipeline(tab);
  $(".btn-cancel-pipeline", p).onclick = () => cancelJob(tab, "pipeline");
  $(".btn-export-pipeline", p).onclick = () => openExport(tab);

  // Pipeline output subtabs
  $$(".subtabs-pipe button", p).forEach(btn => {
    btn.onclick = () => {
      tab.pipeOutSubtab = btn.dataset.sub;
      $$(".subtabs-pipe button", p).forEach(b => b.classList.toggle("active", b === btn));
      $(".pipe-out-docs", p).classList.toggle("active", tab.pipeOutSubtab === "docs");
      $(".pipe-out-json", p).classList.toggle("active", tab.pipeOutSubtab === "json");
      saveTabs();
    };
  });
}

function addStage(tab, op = "$match") {
  tab.stages.push({ op, body: "{}", enabled: true, readonly: false });
  renderPipelineStages(tab);
  saveTabs();
  const rows = $$(".stage-row", tab.paneEl);
  const last = rows[rows.length - 1];
  if (last) {
    last.scrollIntoView({ block: "nearest" });
    const body = $(".stage-body", last);
    body.focus(); body.select();
  }
}

// ====================================================================
// Stats / schema
// ====================================================================

async function loadStatsForTab(tab) {
  const p = tab.paneEl;
  const slot = $(".ns-stats", p);
  slot.innerHTML = `<span class="stat">loading stats…</span>`;
  try {
    const stats = await api(`/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/stats`);
    const fmt = (n) => n == null ? "?" : Number(n).toLocaleString();
    const st = (label, val, title = "") => `<span class="stat" title="${escapeHtml(title)}"><b>${escapeHtml(val)}</b> ${escapeHtml(label)}</span>`;
    if (stats.is_view) {
      slot.innerHTML = `<span class="stat">view</span>`;
    } else {
      slot.innerHTML = [
        st("docs", `~${fmt(stats.estimated_count)}`, "estimatedDocumentCount (metadata, instant)"),
        st("data", human(stats.size), "uncompressed data size"),
        st("on disk", human(stats.storage_size)),
        st(`index${stats.nindexes === 1 ? "" : "es"}`, `${stats.nindexes ?? "?"}`, `total index size ${human(stats.total_index_size)}`),
      ].join("");
    }
  } catch { slot.innerHTML = ""; }
}

async function ensureSchemaLoaded(tab) {
  const key = nsKey(tab.conn, tab.db, tab.coll);
  if (tab.lastSchema && tab.lastSchema._for === key) return;
  try {
    const s = await api(`/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/schema`);
    s._for = key;
    tab.lastSchema = s;
  } catch (e) {
    tab.lastSchema = { _for: key, _error: String(e) };
  }
}

function nsKey(conn, db, coll) { return `${conn}:${db}:${coll}`; }

// ====================================================================
// Find / sample / count / explain
// ====================================================================

function readQueryFromTab(tab) {
  const p = tab.paneEl;
  return {
    filter: $(".q-filter", p).value,
    projection: $(".q-projection", p).value,
    sort: $(".q-sort", p).value,
    skip: Math.max(0, Math.round(Number($(".q-skip", p).value)) || 0),
    limit: Math.min(500, Math.max(1, Math.round(Number($(".q-limit", p).value)) || 50)),
    timeoutSec: clampTimeoutSec($(".q-timeout", p).value),
  };
}

// Timeout handling shared by docs (find/count/explain/sample) and pipeline.
// Strictly above this many seconds a query is "heavy" — it runs in the
// server's isolated slow lane (same rule server-side) and we confirm first
// so a fat-fingered timeout can't silently tie up a background slot.
const HEAVY_THRESHOLD_SEC = 60;
const MAX_TIMEOUT_SEC = 1800;

function clampTimeoutSec(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_QUERY_TIMEOUT_SEC;
  return Math.min(Math.max(1, Math.round(n)), MAX_TIMEOUT_SEC);
}

// Resolves true if OK to proceed. For heavy timeouts, confirms once and
// remembers the acknowledgement per tab+value so repeated runs don't nag.
async function confirmHeavy(tab, timeoutSec, label) {
  if (timeoutSec <= HEAVY_THRESHOLD_SEC) return true;
  if (tab._heavyAck === timeoutSec) return true;
  const ok = await confirmDialog(
    "Long-running query",
    `This ${label} may run for up to ${formatElapsed(timeoutSec * 1000)}.\n\n` +
    `It will run as an isolated background job (max 2 per connection) so it can't ` +
    `slow down other tabs. You can keep working and cancel it at any time.`,
    { okLabel: `Run ${label}` },
  );
  if (ok) tab._heavyAck = timeoutSec;
  return ok;
}

// Map a parse error back to the input it came from, so the right box turns red.
function markInvalid(tab, msg) {
  const p = tab.paneEl;
  const m = String(msg);
  const which = /projection/i.test(m) ? ".q-projection" : /\bsort\b/i.test(m) ? ".q-sort" : /filter|query/i.test(m) ? ".q-filter" : null;
  if (which) {
    $(which, p).classList.add("invalid");
    if (which !== ".q-filter") $(".query-options", p).open = true;
  }
}

function setDocsForTab(tab, docs, label, { truncated = false } = {}) {
  tab.lastDocs = docs || [];
  const note = truncated ? " · cut short at 32 MB — narrow the projection" : "";
  if (tab.kind === "docs") {
    renderDocsTree(tab);
    renderDocsJson(tab);
    setRunState($(".docs-meta", tab.paneEl), (label || "") + note, truncated ? "warn" : "ok");
  } else {
    renderPipelineDocs(tab);
    setRunState($(".pipeline-meta", tab.paneEl), (label || "") + note, truncated ? "warn" : "ok");
  }
}

function updatePager(tab) {
  const p = tab.paneEl;
  const lf = tab.lastFind;
  const pager = $(".pager", p);
  if (!lf) { pager.hidden = true; return; }
  pager.hidden = !(tab.activeSubtab === "docs" || tab.activeSubtab === "json");
  $(".pager-range", p).textContent = lf.n ? `${(lf.skip + 1).toLocaleString()}–${(lf.skip + lf.n).toLocaleString()}` : "no results";
  $(".btn-prev", p).disabled = lf.skip <= 0;
  $(".btn-next", p).disabled = lf.n < lf.limit;
}

function pageFind(tab, dir) {
  const lf = tab.lastFind;
  if (!lf) return;
  const p = tab.paneEl;
  $(".q-skip", p).value = Math.max(0, lf.skip + dir * lf.limit);
  runFind(tab);
}

async function runFind(tab) {
  const p = tab.paneEl;
  if (tab.jobs.query) cancelJob(tab, "query");   // a new Find supersedes the old one
  const q = readQueryFromTab(tab);
  tab.query = q;
  updateOptionsSummary(tab);
  saveTabs();
  if (!await confirmHeavy(tab, q.timeoutSec, "find")) return;
  const heavy = q.timeoutSec > HEAVY_THRESHOLD_SEC;

  showError(p, ".docs-error", null);
  $$(".invalid", p).forEach(el => el.classList.remove("invalid"));
  setRunState($(".docs-meta", p), heavy ? "running in background…" : "running…", "running");
  const btn = $(".btn-find", p);
  btn.classList.add("is-busy");
  const ac = new AbortController();
  tab.jobs.query = { ac, kind: "find" };
  $(".btn-cancel-query", p).hidden = false;
  setBusy(tab, +1);
  try {
    const t0 = performance.now();
    const { result, elapsed_ms, truncated } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/find`,
      { ...q, timeout_ms: q.timeoutSec * 1000 },
      { signal: ac.signal, onProgress: (snap) => setRunState($(".docs-meta", p), bgLabel(snap, "running"), "running") },
    );
    const n = (result || []).length;
    tab.lastFind = { skip: q.skip, limit: q.limit, n };
    setDocsForTab(tab, result, `${n.toLocaleString()} doc${n === 1 ? "" : "s"} · ${formatElapsed(elapsed_ms ?? Math.round(performance.now() - t0))}`, { truncated });
    if (tab.activeSubtab !== "docs" && tab.activeSubtab !== "json") switchDocsSubtab(tab, "docs");
    updatePager(tab);
    if (!n) $(".docs-tree", p).innerHTML = `<div class="placeholder">No documents match this filter.</div>`;
    rememberQueryFor(tab);
  } catch (e) {
    const msg = errText(e);
    if (msg === "cancelled") setRunState($(".docs-meta", p), "cancelled", "warn");
    else { setRunState($(".docs-meta", p), ""); showError(p, ".docs-error", msg); markInvalid(tab, msg); }
  } finally {
    if (tab.jobs.query && tab.jobs.query.ac === ac) {
      tab.jobs.query = null;
      $(".btn-cancel-query", p).hidden = true;
    }
    btn.classList.remove("is-busy");
    setBusy(tab, -1);
  }
}

// Progress label that distinguishes a queued-in-slow-lane job from a running
// one, so the user understands why a heavy job hasn't started yet.
function bgLabel(snap, verb) {
  if (snap && snap.status === "queued") return `queued — waiting for a background slot…`;
  const t = formatElapsed(snap && snap.elapsed_ms);
  const tag = snap && snap.heavy ? " in background" : "";
  return `${verb}${tag}… ${t}`;
}

async function runSample(tab) {
  const p = tab.paneEl;
  if (tab.jobs.query) cancelJob(tab, "query");
  const q = readQueryFromTab(tab);
  const size = Math.min(q.limit, 200);
  showError(p, ".docs-error", null);
  setRunState($(".docs-meta", p), "sampling…", "running");
  const ac = new AbortController();
  tab.jobs.query = { ac, kind: "sample" };
  $(".btn-cancel-query", p).hidden = false;
  setBusy(tab, +1);
  try {
    const { result, elapsed_ms, truncated } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/sample`,
      { size, timeout_ms: Math.min(q.timeoutSec, HEAVY_THRESHOLD_SEC) * 1000 },
      { signal: ac.signal, onProgress: (snap) => setRunState($(".docs-meta", p), `sampling… ${formatElapsed(snap.elapsed_ms)}`, "running") },
    );
    tab.lastFind = null;   // random sample — paging makes no sense
    setDocsForTab(tab, result, `${(result || []).length} random doc(s) · ${formatElapsed(elapsed_ms)}`, { truncated });
    if (tab.activeSubtab !== "docs" && tab.activeSubtab !== "json") switchDocsSubtab(tab, "docs");
    updatePager(tab);
  } catch (e) {
    const msg = errText(e);
    if (msg === "cancelled") setRunState($(".docs-meta", p), "cancelled", "warn");
    else { setRunState($(".docs-meta", p), ""); showError(p, ".docs-error", msg); }
  } finally {
    if (tab.jobs.query && tab.jobs.query.ac === ac) {
      tab.jobs.query = null;
      $(".btn-cancel-query", p).hidden = true;
    }
    setBusy(tab, -1);
  }
}

async function runCount(tab) {
  const p = tab.paneEl;
  if (tab.jobs.count) {
    toast("a count is already running in this tab", "info");
    return;
  }
  const timeoutSec = clampTimeoutSec($(".q-timeout", p).value);
  if (!await confirmHeavy(tab, timeoutSec, "count")) return;
  const ac = new AbortController();
  tab.jobs.count = { ac };
  setCountStatus(tab, { kind: "running", text: "counting…", cancellable: true });
  setBusy(tab, +1);
  try {
    const { result, elapsed_ms } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/count`,
      { filter: $(".q-filter", p).value, timeout_ms: timeoutSec * 1000, sync_wait_ms: 500 },
      {
        signal: ac.signal,
        onProgress: (snap) => {
          setCountStatus(tab, {
            kind: "running",
            text: snap.status === "queued" ? "count queued (background slot)…" : `counting… ${formatElapsed(snap.elapsed_ms)}`,
            cancellable: true,
          });
        },
      },
    );
    setCountStatus(tab, {
      kind: "done",
      text: `count = ${Number(result).toLocaleString()} · ${formatElapsed(elapsed_ms)}`,
      cancellable: false,
    });
    rememberQueryFor(tab);
  } catch (e) {
    const msg = errText(e);
    setCountStatus(tab, {
      kind: "err",
      text: msg === "cancelled" ? "count cancelled" : `count failed`,
      cancellable: false,
    });
    if (msg !== "cancelled") showError(p, ".docs-error", `count: ${msg}`);
  } finally {
    tab.jobs.count = null;
    setBusy(tab, -1);
  }
}

async function runExplain(tab) {
  const p = tab.paneEl;
  const exec = $(".explain-exec", p).checked;
  const verbosity = exec ? "executionStats" : "queryPlanner";
  const meta = $(".explain-meta", p);
  const q = readQueryFromTab(tab);
  // Planning is instant; only executionStats actually runs the query, so
  // only then does the user's timeout (and its heavy confirmation) apply.
  const timeoutSec = exec ? q.timeoutSec : DEFAULT_QUERY_TIMEOUT_SEC;
  if (exec && !await confirmHeavy(tab, timeoutSec, "explain")) return;
  meta.textContent = "running…";
  $(".explain-tree", p).innerHTML = `<div class="placeholder">running ${verbosity}…</div>`;
  setBusy(tab, +1);
  try {
    const { result, elapsed_ms } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/explain`,
      { filter: q.filter, sort: q.sort, limit: q.limit, verbosity, timeout_ms: timeoutSec * 1000 },
    );
    tab.lastExplain = result;
    meta.textContent = `${verbosity} · ${formatElapsed(elapsed_ms)}`;
    $(".explain-out", p).textContent = JSON.stringify(result, null, 2);
    $(".explain-tree", p).innerHTML = renderExplainTree(result);
  } catch (e) {
    meta.textContent = "";
    $(".explain-tree", p).innerHTML = `<div class="error-banner"><span class="msg">${escapeHtml(errText(e))}</span></div>`;
    $(".explain-out", p).textContent = errText(e);
  } finally {
    setBusy(tab, -1);
  }
}

// Distil the explain document into a readable summary + winning-plan stage
// tree. Works for both queryPlanner (no exec stats) and executionStats.
function renderExplainTree(explain) {
  if (!explain || typeof explain !== "object") return `<div class="muted">no plan</div>`;
  const qp = explain.queryPlanner || (explain.stages && explain.stages[0] &&
             explain.stages[0].$cursor && explain.stages[0].$cursor.queryPlanner) || {};
  const winning = qp.winningPlan || {};
  const execStats = explain.executionStats;

  const chips = [];
  if (qp.namespace) chips.push(chip("ns", qp.namespace));
  const idxName = findIndexName(winning);
  chips.push(idxName
    ? chip("index", idxName, "info")
    : chip("COLLSCAN", "no index used", "warn"));
  if (execStats) {
    chips.push(chip("returned", Number(execStats.nReturned).toLocaleString()));
    chips.push(chip("examined keys", Number(execStats.totalKeysExamined).toLocaleString(),
      execStats.totalKeysExamined > execStats.nReturned * 10 ? "warn" : ""));
    chips.push(chip("examined docs", Number(execStats.totalDocsExamined).toLocaleString(),
      execStats.totalDocsExamined > execStats.nReturned * 10 ? "warn" : ""));
    chips.push(chip("time", `${execStats.executionTimeMillis}ms`));
  } else {
    chips.push(chip("mode", "queryPlanner (not executed)"));
  }

  const treeHtml = explainStageTree(execStats ? execStats.executionStages : winning);
  const rejected = (qp.rejectedPlans || []).length;
  return `
    <div class="explain-summary schema-summary">${chips.join(" ")}</div>
    <h3 class="schema-h">Winning plan</h3>
    <div class="explain-stage-tree">${treeHtml}</div>
    ${rejected ? `<div class="muted" style="margin-top:8px">${rejected} rejected plan(s) — see JSON tab</div>` : ""}
  `;
}

function findIndexName(plan) {
  // Walk down inputStage chain looking for an IXSCAN's indexName.
  let node = plan;
  while (node) {
    if (node.indexName) return node.indexName;
    node = node.inputStage || (node.inputStages && node.inputStages[0]);
  }
  return null;
}

function explainStageTree(stage) {
  if (!stage) return `<div class="muted">—</div>`;
  const render = (node, depth) => {
    if (!node) return "";
    const name = node.stage || node.$cursor ? (node.stage || "$cursor") : "?";
    const bits = [];
    if (node.indexName) bits.push(`idx: ${escapeHtml(node.indexName)}`);
    if (node.nReturned != null) bits.push(`n=${Number(node.nReturned).toLocaleString()}`);
    if (node.keysExamined != null) bits.push(`keys=${Number(node.keysExamined).toLocaleString()}`);
    if (node.docsExamined != null) bits.push(`docs=${Number(node.docsExamined).toLocaleString()}`);
    if (node.executionTimeMillisEstimate != null) bits.push(`${node.executionTimeMillisEstimate}ms`);
    const isScan = node.stage === "COLLSCAN";
    let html = `<div class="explain-node" style="margin-left:${depth * 16}px">
      <span class="explain-stage ${isScan ? "scan" : ""}">${escapeHtml(node.stage || "stage")}</span>
      ${bits.length ? `<span class="explain-bits muted">${bits.join(" · ")}</span>` : ""}
    </div>`;
    const children = node.inputStage ? [node.inputStage] : (node.inputStages || []);
    for (const c of children) html += render(c, depth + 1);
    return html;
  };
  return render(stage, 0);
}

// ---- Schema sampling --------------------------------------------------

async function runSchemaSample(tab) {
  const p = tab.paneEl;
  // Reuse the docs-tab limit input as the sample size (server caps at 200).
  const q = readQueryFromTab(tab);
  const size = Math.min(q.limit || 100, 200);
  const meta = $(".schema-sample-meta", p);
  meta.textContent = "sampling…";
  $(".schema-fields-out", p).innerHTML = `<div class="placeholder">sampling ${size} docs…</div>`;
  setBusy(tab, +1);
  try {
    const { result, elapsed_ms } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/schema-sample`,
      { size, timeout_ms: Math.min(q.timeoutSec, HEAVY_THRESHOLD_SEC) * 1000 },
    );
    tab.lastSchemaSample = result;
    meta.textContent = `${result.sampled} docs sampled · ${result.fields.length} fields · ${formatElapsed(elapsed_ms)}`;
    $(".schema-fields-out", p).innerHTML = renderSchemaSample(result);
  } catch (e) {
    meta.textContent = "";
    $(".schema-fields-out", p).innerHTML = `<div class="error-banner"><span class="msg">${escapeHtml(errText(e))}</span></div>`;
  } finally {
    setBusy(tab, -1);
  }
}

function renderSchemaSampleTab(tab) {
  // Show last result if we have one; otherwise prompt to analyze.
  const p = tab.paneEl;
  const out = $(".schema-fields-out", p);
  if (tab.lastSchemaSample) {
    out.innerHTML = renderSchemaSample(tab.lastSchemaSample);
  } else if (!out.innerHTML.trim()) {
    out.innerHTML = `<div class="placeholder">Click <b>Analyze sample</b> to infer field types from a bounded document sample (sample-only — never scans the whole collection)</div>`;
  }
}

function renderSchemaSample(report) {
  if (!report || !report.fields || !report.fields.length) {
    return `<div class="muted">no fields found in sample</div>`;
  }
  const sampled = report.sampled || 0;
  const rows = report.fields.map(f => {
    const pct = Math.round((f.presence || 0) * 100);
    const types = (f.types || []).map(t => {
      const share = sampled ? Math.round((t.count / f.count) * 100) : 0;
      return `<span class="chip small type-${escapeHtml(t.type)}" title="${t.count} of ${f.count}">${escapeHtml(t.type)} ${share}%</span>`;
    }).join(" ");
    const presenceTone = pct < 100 ? "partial" : "";
    return `<tr>
      <td><code>${escapeHtml(f.path)}</code></td>
      <td>${types}</td>
      <td class="schema-presence ${presenceTone}">
        <span class="presence-bar"><span style="width:${pct}%"></span></span> ${pct}%
      </td>
    </tr>`;
  }).join("");
  return `<table class="idx-table schema-table">
    <thead><tr><th>field</th><th>type(s)</th><th>presence</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function cancelJob(tab, slot) {
  if (slot === "preview") return;  // previews use their own abort controllers
  const j = tab.jobs[slot];
  if (j && j.ac) j.ac.abort();
}

function cancelAllJobsFor(tab) {
  ["query","count","pipeline"].forEach(slot => {
    const j = tab.jobs[slot];
    if (j && j.ac) j.ac.abort();
  });
  for (const ac of tab.jobs.preview.values()) ac.abort();
}

function setCountStatus(tab, { kind, text, cancellable }) {
  const wrap = $(".count-status", tab.paneEl);
  if (!wrap) return;
  const txt = $(".count-status-text", tab.paneEl);
  const cancel = $(".count-cancel", tab.paneEl);
  if (!kind) { wrap.hidden = true; return; }
  wrap.hidden = false;
  wrap.classList.remove("done", "err");
  if (kind === "done") wrap.classList.add("done");
  if (kind === "err")  wrap.classList.add("err");
  wrap.querySelector(".spinner").style.visibility = (kind === "running") ? "visible" : "hidden";
  txt.textContent = text;
  cancel.style.display = cancellable ? "" : "none";
}

function formatElapsed(ms) {
  if (ms == null) return "";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60), rest = Math.round(s - m * 60);
  return `${m}m${rest}s`;
}

// ====================================================================
// Pipeline rendering & execution
// ====================================================================

function renderPipelineStages(tab) {
  const p = tab.paneEl;
  if (!p) return;
  const list = $(".stage-list", p);
  list.innerHTML = "";
  const tpl = document.getElementById("stage-template");
  tab.stages.forEach((stage, idx) => {
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.dataset.idx = idx;
    if (stage.readonly) node.classList.add("readonly");
    if (stage.enabled === false) node.classList.add("disabled");
    $(".stage-idx", node).textContent = `${idx + 1}`;
    $(".stage-lock", node).hidden = !stage.readonly;

    const opSel = $(".stage-op", node);
    const opCustom = $(".stage-custom-op", node);
    const known = Array.from(opSel.options).map(o => o.value);
    if (known.includes(stage.op)) {
      opSel.value = stage.op;
    } else {
      opSel.value = "custom";
      opCustom.hidden = false;
      opCustom.value = stage.op;
    }
    opSel.disabled = !!stage.readonly;
    opCustom.disabled = !!stage.readonly;
    opSel.onchange = () => {
      if (opSel.value === "custom") {
        opCustom.hidden = false;
        opCustom.value = stage.op;
        opCustom.focus();
      } else {
        opCustom.hidden = true;
        stage.op = opSel.value;
        // Give an empty/default body a sensible template for the new op.
        const b = $(".stage-body", node);
        if (!b.value.trim() || b.value.trim() === "{}" || b.dataset.templated === "1") {
          b.value = STAGE_TEMPLATES[stage.op] ?? "{}";
          b.dataset.templated = "1";
          stage.body = b.value;
        }
      }
      clearStageError(node);
      saveTabs();
    };
    opCustom.oninput = () => { stage.op = opCustom.value.trim() || "$match"; saveTabs(); };

    const enabled = $(".stage-enabled", node);
    enabled.checked = stage.enabled !== false;
    enabled.disabled = !!stage.readonly;
    enabled.onchange = () => {
      stage.enabled = enabled.checked;
      node.classList.toggle("disabled", !enabled.checked);
      markPreviewsStale(tab, idx);
      saveTabs();
    };

    const body = $(".stage-body", node);
    body.value = stage.body || "";
    body.readOnly = !!stage.readonly;
    autoGrow(body);
    // Save on every keystroke — not just on blur — so Run/Preview (or
    // Ctrl+Enter) always sends exactly what's on screen.
    body.oninput = () => {
      stage.body = body.value;
      body.dataset.templated = "0";
      clearStageError(node);
      autoGrow(body);
      markPreviewsStale(tab, idx);
      saveTabsSoon();
    };
    body.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (e.shiftKey) runStagePreview(tab, idx); else runPipeline(tab);
      } else if (e.key === "Tab" && !e.shiftKey && !body.readOnly) {
        // Indent instead of leaving the editor.
        e.preventDefault();
        const s = body.selectionStart, en = body.selectionEnd;
        body.value = body.value.slice(0, s) + "  " + body.value.slice(en);
        body.selectionStart = body.selectionEnd = s + 2;
        body.oninput();
      }
    });

    const up = $(".stage-up", node);
    const down = $(".stage-down", node);
    const remove = $(".stage-remove", node);
    [up, down, remove].forEach(b => { if (stage.readonly) b.disabled = true; });
    // Editable stages can't move above the locked view stages.
    const firstEditable = tab.stages.findIndex(s => !s.readonly);
    up.disabled = up.disabled || idx === 0 || idx === firstEditable;
    down.disabled = down.disabled || idx === tab.stages.length - 1;
    up.onclick = () => moveStage(tab, idx, -1);
    down.onclick = () => moveStage(tab, idx, +1);
    remove.onclick = () => {
      tab.stages.splice(idx, 1);
      renderPipelineStages(tab);
      saveTabs();
    };

    $(".stage-preview", node).onclick = () => runStagePreview(tab, idx);
    $(".stage-preview-close", node).onclick = (e) => {
      e.preventDefault();
      $(".stage-preview-out", node).hidden = true;
      e.target.hidden = true;
    };

    list.appendChild(node);
  });
  const add = document.createElement("button");
  add.type = "button";
  add.className = "stage-add-inline";
  add.textContent = tab.stages.length ? "+ Add stage" : "+ Add the first stage";
  add.onclick = () => addStage(tab);
  list.appendChild(add);
}

// Starter bodies for a freshly chosen operator (only applied while the body
// is still empty / untouched, never over user text).
const STAGE_TEMPLATES = {
  $match: "{}",
  $project: "{ field: 1, _id: 0 }",
  $group: "{ _id: \"$field\", n: { $sum: 1 } }",
  $sort: "{ _id: -1 }",
  $limit: "10",
  $skip: "0",
  $unwind: "\"$arrayField\"",
  $lookup: "{\n  from: \"otherCollection\",\n  localField: \"field\",\n  foreignField: \"_id\",\n  as: \"joined\"\n}",
  $addFields: "{ newField: \"$field\" }",
  $set: "{ newField: \"$field\" }",
  $unset: "\"field\"",
  $count: "\"n\"",
  $facet: "{ a: [ { $limit: 5 } ] }",
  $replaceRoot: "{ newRoot: \"$sub\" }",
  $bucket: "{ groupBy: \"$field\", boundaries: [0, 10, 100], default: \"other\" }",
  $bucketAuto: "{ groupBy: \"$field\", buckets: 5 }",
  $sortByCount: "\"$field\"",
  $sample: "{ size: 20 }",
};

function autoGrow(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.min(Math.max(ta.scrollHeight + 2, 64), 360) + "px";
}

let _saveTimer = null;
function saveTabsSoon() {
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(saveTabs, 300);
}

function moveStage(tab, idx, dir) {
  const j = idx + dir;
  if (j < 0 || j >= tab.stages.length) return;
  if (tab.stages[idx].readonly || tab.stages[j].readonly) return;
  const tmp = tab.stages[idx];
  tab.stages[idx] = tab.stages[j];
  tab.stages[j] = tmp;
  renderPipelineStages(tab);
  saveTabs();
}

function stagesForServer(tab) {
  return tab.stages.map(s => ({
    op: s.op,
    body: s.body,
    enabled: s.enabled !== false,
  }));
}

// Where a pipeline tab actually runs.
//  - Regular collection: on itself.
//  - View with a known source: on the SOURCE collection, with the view's own
//    (locked) stages first. Running on the view itself would apply the view
//    pipeline twice — once by the server, once by us.
//  - View whose definition failed to load: on the view, with any locked
//    stages disabled (indices stay aligned for previews).
function pipelineTarget(tab) {
  const stages = stagesForServer(tab);
  if (tab.isView && tab.viewOn) return { coll: tab.viewOn, stages };
  if (tab.isView) return { coll: tab.coll, stages: stages.map((s, i) => tab.stages[i].readonly ? { ...s, enabled: false } : s) };
  return { coll: tab.coll, stages };
}

function stageRow(tab, idx) { return $(`.stage-row[data-idx="${idx}"]`, tab.paneEl); }

// A preview shows the output of stages 1..N, so editing stage k makes every
// open preview at index ≥ k out of date. Say so rather than show stale numbers.
function markPreviewsStale(tab, fromIdx) {
  $$(".stage-row", tab.paneEl).forEach(row => {
    if (Number(row.dataset.idx) < fromIdx) return;
    const out = $(".stage-preview-out", row);
    const meta = $(".stage-meta", row);
    if (out.hidden || meta.classList.contains("err") || meta.dataset.stale === "1") return;
    meta.dataset.stale = "1";
    meta.textContent = "pipeline changed — preview again to refresh";
    out.style.opacity = ".45";
  });
}

function clearStageError(node) {
  node.classList.remove("has-error");
  const meta = $(".stage-meta", node);
  if (meta.classList.contains("err")) { meta.textContent = ""; meta.classList.remove("err"); }
}

// Server errors name the 1-based stage ("stage 3 ($group): …") — light up
// that card so the user doesn't have to hunt for it.
function flagStageFromError(tab, msg) {
  const m = /stage (\d+)/.exec(msg);
  if (!m) return;
  const node = stageRow(tab, Number(m[1]) - 1);
  if (!node) return;
  node.classList.add("has-error");
  const meta = $(".stage-meta", node);
  meta.textContent = msg.replace(/^bad pipeline:\s*/, "").replace(/^stage \d+ \([^)]*\):\s*/, "");
  meta.className = "stage-meta err";
  node.scrollIntoView({ block: "nearest" });
}

async function runPipeline(tab) {
  const p = tab.paneEl;
  readPipelineSettings(tab);
  saveTabs();
  const timeoutSec = tab.pipelineTimeoutSec;
  if (!await confirmHeavy(tab, timeoutSec, "pipeline")) return;
  if (tab.jobs.pipeline) cancelJob(tab, "pipeline");
  const heavy = timeoutSec > HEAVY_THRESHOLD_SEC;
  $$(".stage-row", p).forEach(clearStageError);
  showError(p, ".pipe-error", null);
  setRunState($(".pipeline-meta", p), heavy ? "running in background…" : "running…", "running");
  $(".btn-cancel-pipeline", p).hidden = false;
  const runBtn = $(".btn-run-pipeline", p);
  runBtn.classList.add("is-busy");
  const ac = new AbortController();
  tab.jobs.pipeline = { ac };
  setBusy(tab, +1);
  const target = pipelineTarget(tab);
  try {
    const { result, elapsed_ms, truncated } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(target.coll)}/aggregate`,
      { stages: target.stages, limit: tab.pipelineLimit, timeout_ms: timeoutSec * 1000 },
      { signal: ac.signal, onProgress: (snap) => setRunState($(".pipeline-meta", p), bgLabel(snap, "running"), "running") },
    );
    const n = (result || []).length;
    setDocsForTab(tab, result, `${n.toLocaleString()} doc${n === 1 ? "" : "s"} · ${formatElapsed(elapsed_ms)}${n >= tab.pipelineLimit ? ` (limit ${tab.pipelineLimit})` : ""}`, { truncated });
    if (!n) $(".pipe-out-docs .docs-tree", p).innerHTML = `<div class="placeholder">The pipeline returned no documents.</div>`;
  } catch (e) {
    const msg = errText(e);
    if (msg === "cancelled") setRunState($(".pipeline-meta", p), "cancelled", "warn");
    else {
      setRunState($(".pipeline-meta", p), "failed", "warn");
      showError(p, ".pipe-error", msg);
      flagStageFromError(tab, msg);
    }
  } finally {
    if (tab.jobs.pipeline && tab.jobs.pipeline.ac === ac) {
      tab.jobs.pipeline = null;
      $(".btn-cancel-pipeline", p).hidden = true;
    }
    runBtn.classList.remove("is-busy");
    setBusy(tab, -1);
  }
}

async function runStagePreview(tab, idx) {
  const row = stageRow(tab, idx);
  if (!row) return;
  readPipelineSettings(tab);
  const out = $(".stage-preview-out", row);
  const meta = $(".stage-meta", row);
  const close = $(".stage-preview-close", row);
  clearStageError(row);
  out.hidden = true;
  meta.className = "stage-meta running";
  meta.textContent = `running stages 1–${idx + 1}…`;
  // Each stage preview is its own job — previewing stage 5 doesn't kill the
  // preview running on stage 3.
  const existing = tab.jobs.preview.get(idx);
  if (existing) existing.abort();
  const ac = new AbortController();
  tab.jobs.preview.set(idx, ac);
  setBusy(tab, +1);
  const target = pipelineTarget(tab);
  const note = tab.stages[idx].enabled === false ? " · this stage is off, showing output of the stages before it" : "";
  try {
    const { result, elapsed_ms } = await runJob(
      `/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(target.coll)}/aggregate/preview`,
      {
        stages: target.stages,
        up_to: idx,   // index into the full list; the server skips disabled stages inside the slice
        size: tab.pipelinePreviewSize,
        timeout_ms: tab.pipelineTimeoutSec * 1000,
      },
      { signal: ac.signal, onProgress: (snap) => { meta.textContent = bgLabel(snap, "previewing"); } },
    );
    const n = (result || []).length;
    meta.className = "stage-meta";
    meta.dataset.stale = "0";
    out.style.opacity = "";
    meta.textContent = `${n} doc${n === 1 ? "" : "s"} after stage ${idx + 1} · ${formatElapsed(elapsed_ms)}${n >= tab.pipelinePreviewSize ? ` (first ${tab.pipelinePreviewSize})` : ""}${note}`;
    out.innerHTML = "";
    if (n) out.appendChild(buildDocsList(result));
    else out.innerHTML = `<div class="placeholder">no documents reach this stage</div>`;
    out.hidden = false;
    close.hidden = false;
  } catch (e) {
    const msg = errText(e);
    if (msg === "cancelled") { meta.className = "stage-meta"; meta.textContent = "cancelled"; }
    else {
      meta.className = "stage-meta";
      meta.textContent = "";
      const m = /stage (\d+)/.exec(msg);
      if (m) flagStageFromError(tab, msg);
      else { meta.className = "stage-meta err"; meta.textContent = msg; row.classList.add("has-error"); }
    }
  } finally {
    if (tab.jobs.preview.get(idx) === ac) tab.jobs.preview.delete(idx);
    setBusy(tab, -1);
  }
}

function renderPipelineDocs(tab) {
  const p = tab.paneEl;
  // Reuse the docs-tree / docs-json containers in the pipeline pane.
  const tree = $(".pipe-out-docs .docs-tree", p);
  const json = $(".pipe-out-json .docs-json", p);
  tree.innerHTML = "";
  if (tab.lastDocs.length) tree.appendChild(buildDocsList(tab.lastDocs));
  json.textContent = tab.lastDocs.length ? JSON.stringify(tab.lastDocs, null, 2) : "";
}

// ====================================================================
// Indexes / Constraints rendering (docs pane)
// ====================================================================

function renderIndexesTab(tab) {
  const p = tab.paneEl;
  const out = $(".indexes-out", p);
  const meta = $(".indexes-meta", p);
  const s = tab.lastSchema;
  if (!s || s._error) { out.innerHTML = `<div class="muted">${escapeHtml(s ? s._error : "no data")}</div>`; return; }
  // Render immediately with whatever usage we already have, then enrich
  // with $indexStats in the background. This keeps the tab snappy even
  // on large clusters — usage just lights up a moment later.
  out.innerHTML = renderIndexes(s.indexes || [], tab.indexUsage || {});
  if (!tab.indexUsage) loadIndexUsage(tab, /*force=*/false);
  else if (meta) meta.textContent = tab.indexUsageMeta || "";
}

async function loadIndexUsage(tab, force) {
  const p = tab.paneEl;
  const meta = $(".indexes-meta", p);
  const out = $(".indexes-out", p);
  if (meta) meta.textContent = "loading usage…";
  try {
    if (force) {
      // Server-side cache invalidate so we don't read stale stats.
      await fetch(`/api/connections/${enc(tab.conn)}/invalidate?db=${enc(tab.db)}&coll=${enc(tab.coll)}`, { method: "POST" });
    }
    const resp = await api(`/api/${enc(tab.conn)}/${enc(tab.db)}/${enc(tab.coll)}/index-usage`);
    // Server now returns {usage, error}. Tolerate the older bare-map shape
    // in case an old tab payload is still cached client-side.
    const usage = (resp && resp.usage) || (resp && !resp.error ? resp : {}) || {};
    const err = resp && resp.error;
    tab.indexUsage = usage;
    let suffix = "";
    if (err) suffix = ` — $indexStats failed: ${err}`;
    else if (!Object.keys(usage).length) suffix = " (none — view or restricted)";
    tab.indexUsageMeta = `usage as of ${new Date().toLocaleTimeString()}${suffix}`;
    if (meta) meta.textContent = tab.indexUsageMeta;
    if (tab.lastSchema && !tab.lastSchema._error) {
      out.innerHTML = renderIndexes(tab.lastSchema.indexes || [], tab.indexUsage);
    }
  } catch (e) {
    if (meta) meta.textContent = `usage failed: ${e}`;
  }
}

async function refreshIndexesTab(tab) {
  // Full reload: invalidate caches, then re-pull schema + usage. Stats
  // for the ns-bar pill also refresh so the user sees one consistent view.
  const p = tab.paneEl;
  const meta = $(".indexes-meta", p);
  if (meta) meta.textContent = "refreshing…";
  tab.lastSchema = null;
  tab.indexUsage = null;
  await fetch(`/api/connections/${enc(tab.conn)}/invalidate?db=${enc(tab.db)}&coll=${enc(tab.coll)}`, { method: "POST" });
  await Promise.all([
    ensureSchemaLoaded(tab),
    loadStatsForTab(tab),
  ]);
  // ensureSchemaLoaded sets _for; if it errored we still want to show that.
  renderIndexesTab(tab);
  // Force-refresh usage too (loadIndexUsage above already cleared it).
  loadIndexUsage(tab, /*force=*/true);
}

function renderConstraintsTab(tab) {
  const p = tab.paneEl;
  const sum = $(".constraints-summary", p);
  const tbl = $(".constraints-table", p);
  const valBlock = $(".constraints-validator-block", p);
  const jsonOut = $(".cstr-json", p);
  const s = tab.lastSchema;
  if (!s || s._error) {
    sum.innerHTML = `<span class="muted">${escapeHtml(s ? s._error : "no data")}</span>`;
    tbl.innerHTML = "";
    valBlock.innerHTML = "";
    jsonOut.textContent = "";
    return;
  }
  sum.innerHTML = renderConstraintsSummary(s);
  tbl.innerHTML = renderConstraintsTable(s);
  valBlock.innerHTML = renderValidatorRules(s);
  jsonOut.textContent = JSON.stringify({
    type: s.type,
    capped: s.capped, capped_size: s.capped_size, capped_max: s.capped_max,
    view_on: s.view_on, view_pipeline: s.view_pipeline,
    timeseries: s.timeseries, clustered_index: s.clustered_index,
    validator: s.validator, validation_level: s.validation_level, validation_action: s.validation_action,
    id_index: s.id_index, options: s.options,
  }, null, 2);
}

function renderConstraintsTable(s) {
  const rows = [];
  rows.push(["type", s.type || "collection", ""]);
  if (s.capped) {
    const parts = [];
    if (s.capped_size != null) parts.push(`max size ${human(s.capped_size)}`);
    if (s.capped_max != null) parts.push(`max docs ${Number(s.capped_max).toLocaleString()}`);
    rows.push(["capped", "yes", parts.join(" · ") || ""]);
  } else {
    rows.push(["capped", "no", ""]);
  }
  if (s.view_on) {
    rows.push(["view source", s.view_on, ""]);
    if (s.view_pipeline) {
      rows.push(["view pipeline", `${s.view_pipeline.length} stage(s)`,
        `<code>${escapeHtml(JSON.stringify(s.view_pipeline))}</code>`]);
    }
  }
  if (s.timeseries) {
    const ts = s.timeseries;
    const detail = [
      ts.metaField ? `meta=<code>${escapeHtml(ts.metaField)}</code>` : "",
      ts.granularity ? `granularity=${escapeHtml(ts.granularity)}` : "",
      ts.bucketMaxSpanSeconds ? `bucketMaxSpan=${ts.bucketMaxSpanSeconds}s` : "",
    ].filter(Boolean).join(" · ");
    rows.push(["timeseries", `time field <code>${escapeHtml(ts.timeField)}</code>`, detail]);
  }
  if (s.clustered_index) {
    const ci = s.clustered_index;
    const keyParts = Object.entries(ci.key || {}).map(([k, v]) => `${k}: ${v}`).join(", ");
    rows.push(["clustered index", `<code>{ ${escapeHtml(keyParts)} }</code>`, ci.unique ? "unique" : ""]);
  }
  rows.push([
    "validator",
    s.validator ? "set" : "none",
    s.validator ? `level=${escapeHtml(s.validation_level || "strict")} · action=${escapeHtml(s.validation_action || "error")}` : "",
  ]);
  if (s.id_index) {
    const ki = Object.entries(s.id_index.key || {}).map(([k, v]) => `${k}: ${v}`).join(", ");
    rows.push(["_id index", `<code>{ ${escapeHtml(ki)} }</code>`, escapeHtml(s.id_index.name || "")]);
  }
  const body = rows.map(([k, v, d]) => `<tr>
    <td>${escapeHtml(k)}</td><td>${v}</td><td>${d}</td>
  </tr>`).join("");
  return `<table class="idx-table">
    <thead><tr><th>property</th><th>value</th><th>details</th></tr></thead>
    <tbody>${body}</tbody>
  </table>`;
}

function renderValidatorRules(s) {
  if (!s.validator) return `<div class="muted">no JSON-schema validator set</div>`;
  const rules = flattenValidator(s.validator);
  if (!rules.length) {
    return `<pre class="result schema-result">${escapeHtml(JSON.stringify(s.validator, null, 2))}</pre>`;
  }
  const body = rules.map(r => `<tr>
    <td><code>${escapeHtml(r.path || "(root)")}</code></td>
    <td>${escapeHtml(r.required ? "yes" : "no")}</td>
    <td>${escapeHtml(r.types.join(" | ") || "")}</td>
    <td>${escapeHtml(r.constraints.join(" · ") || "")}</td>
    <td>${r.description ? escapeHtml(r.description) : ""}</td>
  </tr>`).join("");
  return `<table class="idx-table">
    <thead><tr><th>field</th><th>required</th><th>type</th><th>constraints</th><th>description</th></tr></thead>
    <tbody>${body}</tbody>
  </table>`;
}

function flattenValidator(validator) {
  if (!validator || typeof validator !== "object") return [];
  const schema = validator.$jsonSchema;
  if (!schema) return [];
  const out = [];
  walkJsonSchema(schema, "", new Set(), out);
  return out;
}

function walkJsonSchema(node, path, requiredHere, out) {
  if (!node || typeof node !== "object") return;
  const props = node.properties || {};
  const required = new Set(node.required || []);
  for (const [name, sub] of Object.entries(props)) {
    const childPath = path ? `${path}.${name}` : name;
    const types = []
      .concat(sub.bsonType ? (Array.isArray(sub.bsonType) ? sub.bsonType : [sub.bsonType]) : [])
      .concat(sub.type ? (Array.isArray(sub.type) ? sub.type : [sub.type]) : []);
    const constraints = [];
    if (sub.enum) constraints.push(`enum(${sub.enum.length})`);
    if (sub.pattern) constraints.push(`pattern=/${sub.pattern}/`);
    if (sub.minimum != null) constraints.push(`min=${sub.minimum}`);
    if (sub.maximum != null) constraints.push(`max=${sub.maximum}`);
    if (sub.minLength != null) constraints.push(`minLength=${sub.minLength}`);
    if (sub.maxLength != null) constraints.push(`maxLength=${sub.maxLength}`);
    if (sub.minItems != null) constraints.push(`minItems=${sub.minItems}`);
    if (sub.maxItems != null) constraints.push(`maxItems=${sub.maxItems}`);
    if (sub.uniqueItems) constraints.push("uniqueItems");
    if (sub.additionalProperties === false) constraints.push("strict");
    out.push({ path: childPath, required: required.has(name), types, constraints, description: sub.description || "" });
    if (sub.properties) walkJsonSchema(sub, childPath, requiredHere, out);
    if (sub.items && typeof sub.items === "object") walkJsonSchema(sub.items, `${childPath}[]`, requiredHere, out);
  }
}

function renderConstraintsSummary(s) {
  const chips = [];
  chips.push(chip("type", s.type || "collection"));
  if (s.capped) {
    const parts = [];
    if (s.capped_size) parts.push(`size=${human(s.capped_size)}`);
    if (s.capped_max) parts.push(`max=${Number(s.capped_max).toLocaleString()}`);
    chips.push(chip("capped", parts.join(" ") || "yes", "warn"));
  }
  if (s.view_on) chips.push(chip("view on", s.view_on, "info"));
  if (s.timeseries) {
    const ts = s.timeseries;
    chips.push(chip("timeseries", `${ts.timeField}${ts.metaField ? " / " + ts.metaField : ""}`, "info"));
  }
  if (s.clustered_index) chips.push(chip("clustered", "yes", "info"));
  if (s.validator) chips.push(chip("validator", s.validation_action || "error", "warn"));
  return chips.join(" ");
}

function chip(label, value, kind = "") {
  return `<span class="chip ${kind}"><b>${escapeHtml(label)}</b> ${escapeHtml(value)}</span>`;
}

function renderIndexes(indexes, usage = {}) {
  if (!indexes.length) return `<div class="muted">no indexes</div>`;
  // For "since" we want a relative age — index counters reset on stepdown
  // or restart, so a recent "since" with low ops is its own signal.
  const rows = indexes.map(idx => {
    const keyParts = Object.entries(idx.key || {}).map(
      ([k, v]) => `${escapeHtml(k)}: ${escapeHtml(String(v))}`
    ).join(", ");
    const flags = [];
    if (idx.unique) flags.push("unique");
    if (idx.sparse) flags.push("sparse");
    if (idx.partialFilterExpression) flags.push("partial");
    if (idx.expireAfterSeconds != null) flags.push(`ttl=${idx.expireAfterSeconds}s`);
    if (idx.collation) flags.push("collation");
    if (idx.hidden) flags.push("hidden");
    if (idx["2dsphereIndexVersion"]) flags.push("2dsphere");
    if (idx.textIndexVersion) flags.push("text");
    const u = usage[idx.name];
    let usageCell = `<span class="muted">—</span>`;
    if (u) {
      const ops = u.ops != null ? Number(u.ops) : null;
      const since = u.since && u.since.$date ? u.since.$date : (u.since || null);
      const opsLabel = ops == null ? "?" : Number(ops).toLocaleString();
      const sinceLabel = since ? humanAgo(new Date(since).getTime()) : "?";
      const tone = ops === 0 ? "warn" : "info";
      usageCell = `<span class="chip small ${tone}" title="since ${escapeHtml(String(since || "?"))}">${escapeHtml(opsLabel)} ops · ${escapeHtml(sinceLabel)}</span>`;
    }
    return `<tr>
      <td>${escapeHtml(idx.name)}</td>
      <td><code>{ ${keyParts} }</code></td>
      <td>${usageCell}</td>
      <td>${flags.map(f => `<span class="chip small">${escapeHtml(f)}</span>`).join(" ")}</td>
    </tr>`;
  }).join("");
  return `<table class="idx-table">
    <thead><tr><th>name</th><th>key</th><th>usage</th><th>flags</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ====================================================================
// Recent queries (per-tab namespace)
// ====================================================================

const RECENT_KEY_PREFIX = "mxp.recent.";
const RECENT_MAX = 10;

function recentKeyFor(tab) {
  return tab.coll ? RECENT_KEY_PREFIX + nsKey(tab.conn, tab.db, tab.coll) : null;
}

function loadRecentFor(tab) {
  const k = recentKeyFor(tab);
  if (!k) return [];
  try { return JSON.parse(localStorage.getItem(k) || "[]"); } catch { return []; }
}

function saveRecentFor(tab, list) {
  const k = recentKeyFor(tab);
  if (!k) return;
  try { localStorage.setItem(k, JSON.stringify(list.slice(0, RECENT_MAX))); } catch {}
}

function rememberQueryFor(tab) {
  const k = recentKeyFor(tab);
  if (!k) return;
  const q = readQueryFromTab(tab);
  if (!q.filter && !q.projection && !q.sort) return;
  const list = loadRecentFor(tab);
  const key = JSON.stringify([q.filter, q.projection, q.sort, q.skip, q.limit]);
  const filtered = list.filter(x => x._key !== key);
  filtered.unshift({ ...q, _key: key, ts: Date.now() });
  saveRecentFor(tab, filtered);
}

function openRecentMenu(tab, anchor) {
  const menu = $("#recent-menu");
  if (!menu.hidden) { menu.hidden = true; return; }
  const list = loadRecentFor(tab);
  if (!list.length) {
    menu.innerHTML = `<div class="recent-empty">no saved queries for this collection yet — run a Find first</div>`;
  } else {
    const items = list.map((q, i) => {
      const filter = q.filter || "{}";
      const bits = [];
      if (q.projection) bits.push(`proj`);
      if (q.sort) bits.push(`sort`);
      if (q.skip) bits.push(`skip=${q.skip}`);
      if (q.limit && q.limit !== 50) bits.push(`limit=${q.limit}`);
      return `<div class="recent-item" data-i="${i}">
        <div class="recent-filter">${escapeHtml(filter.length > 200 ? filter.slice(0, 200) + "…" : filter)}</div>
        <div class="recent-meta">${bits.join(" · ") || "find"} · ${humanAgo(q.ts)}</div>
      </div>`;
    }).join("");
    menu.innerHTML = items + `<div class="recent-clear" id="recent-clear">clear history</div>`;
    menu.querySelectorAll(".recent-item").forEach(el => {
      el.onclick = () => {
        const q = list[Number(el.dataset.i)];
        applyQueryToInputs(tab, { ...q, timeoutSec: q.timeoutSec || readQueryFromTab(tab).timeoutSec });
        tab.query = readQueryFromTab(tab);
        saveTabs();
        menu.hidden = true;
        $(".q-filter", tab.paneEl).focus();
      };
    });
    $("#recent-clear").onclick = () => {
      const k = recentKeyFor(tab);
      if (k) localStorage.removeItem(k);
      openRecentMenu(tab, anchor);
    };
  }
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  menu.hidden = false;
}

function humanAgo(ts) {
  if (!ts) return "";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

document.addEventListener("click", (e) => {
  const menu = $("#recent-menu");
  if (menu.hidden) return;
  if (e.target.closest("#recent-menu") || e.target.closest(".btn-recent")) return;
  menu.hidden = true;
});

// ====================================================================
// Sidebar context menu (right-click on a collection)
// ====================================================================

function openSidebarContextMenu(evt, ctx) {
  const menu = $("#ctx-menu");
  const items = [];
  if (ctx.kind === "db") {
    items.push({ label: `open mongosh @ ${ctx.db}`, run: () => openMongosh(ctx.conn, ctx.db) });
  } else if (ctx.type === "view") {
    items.push({ label: "open as pipeline (view)", run: () => openViewTab(ctx.conn, ctx.db, ctx.coll) });
    items.push({ label: "open as docs", run: () => openDocsTab(ctx.conn, ctx.db, ctx.coll) });
  } else {
    items.push({ label: "open in docs tab", run: () => openDocsTab(ctx.conn, ctx.db, ctx.coll) });
    items.push({ label: "open in pipeline tab", run: () => openPipelineTab(ctx.conn, ctx.db, ctx.coll, { isView: false }) });
  }
  menu.innerHTML = items.map((it, i) =>
    `<div class="ctx-item" data-i="${i}">${escapeHtml(it.label)}</div>`
  ).join("");
  menu.querySelectorAll(".ctx-item").forEach(el => {
    el.onclick = () => {
      const item = items[Number(el.dataset.i)];
      menu.hidden = true;
      item.run();
    };
  });
  // Position at the click; clamp to viewport so it doesn't overflow.
  const x = Math.min(evt.clientX, window.innerWidth - 240);
  const y = Math.min(evt.clientY, window.innerHeight - 80);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.hidden = false;
}

document.addEventListener("click", (e) => {
  const menu = $("#ctx-menu");
  if (menu.hidden) return;
  if (e.target.closest("#ctx-menu")) return;
  menu.hidden = true;
});
document.addEventListener("contextmenu", (e) => {
  // Right-click outside a tracked target should also dismiss the menu —
  // but only if the click isn't on a tracked target (those open a fresh menu).
  const menu = $("#ctx-menu");
  if (menu.hidden) return;
  if (e.target.closest(".coll") || e.target.closest(".db")) return;
  menu.hidden = true;
});

async function openMongosh(conn, db) {
  setStatus(`launching mongosh @ ${conn}.${db}…`);
  try {
    const r = await fetch(`/api/connections/${enc(conn)}/mongosh`, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({ db }),
    });
    const body = await r.json();
    if (!body.ok) throw new Error(body.error);
    setStatus(`mongosh opened (${body.data.binary})`, "ok");
    toast(`mongosh opened on ${conn}.${db} — note: mongosh is NOT read-only`, "info");
  } catch (e) {
    setStatus(`mongosh failed`, "err");
    toast(`Couldn't launch mongosh: ${errText(e)}. Put mongosh on PATH or set DECOMPASS_MONGOSH.`, "err");
  }
}

// ====================================================================
// Document tree / JSON renderers
// ====================================================================

function renderDocsJson(tab) {
  const el = $(".docs-json", tab.paneEl);
  if (!el) return;
  el.textContent = tab.lastDocs.length ? JSON.stringify(tab.lastDocs, null, 2) : "";
}

function renderDocsTree(tab) {
  const root = $(".docs-tree", tab.paneEl);
  if (!root) return;
  root.innerHTML = "";
  if (!tab.lastDocs.length) return;
  root.appendChild(buildDocsList(tab.lastDocs, (tab.lastFind && tab.lastFind.skip) || 0));
}

function buildDocsList(docs, offset = 0) {
  const frag = document.createDocumentFragment();
  docs.forEach((doc, i) => {
    const card = document.createElement("div");
    card.className = "doc-card";
    const head = document.createElement("div");
    head.className = "doc-head";
    head.innerHTML = `<span class="doc-idx">#${offset + i + 1}</span>
      <span class="doc-id">${escapeHtml(idLabel(doc))}</span>
      <span class="muted doc-fcount">${Object.keys(doc || {}).length} fields</span>
      <span class="doc-actions">
        <button type="button" data-act="expand" title="expand / collapse all fields">expand</button>
        <button type="button" data-act="copy" title="copy as extended JSON">copy</button>
      </span>`;
    card.appendChild(head);
    const tree = buildTreeNode(doc, true);
    card.appendChild(tree);
    head.querySelector('[data-act="copy"]').onclick = async () => {
      try { await navigator.clipboard.writeText(JSON.stringify(doc, null, 2)); toast("document copied as extended JSON", "ok", 1800); }
      catch { toast("copy failed — use the JSON tab", "err"); }
    };
    const expBtn = head.querySelector('[data-act="expand"]');
    expBtn.onclick = () => {
      const open = expBtn.dataset.open !== "1";
      expBtn.dataset.open = open ? "1" : "0";
      expBtn.textContent = open ? "collapse" : "expand";
      tree.querySelectorAll(".tree-node .tree-children").forEach(ul => {
        if (ul.parentElement === tree) return;   // top level stays open
        ul.style.display = open ? "" : "none";
      });
      tree.querySelectorAll(".tree-row").forEach(li => {
        const tw = li.querySelector(":scope > .tree-twisty");
        const v = li.querySelector(":scope > .tree-val");
        if (tw && tw.textContent.trim()) { tw.textContent = open ? "▾" : "▸"; if (v) v.style.display = open ? "none" : ""; }
      });
    };
    frag.appendChild(card);
  });
  return frag;
}

function idLabel(doc) {
  if (!doc || doc._id == null) return "";
  const id = doc._id;
  if (typeof id === "object" && id.$oid) return `_id: ObjectId("${id.$oid}")`;
  if (typeof id === "object" && "$date" in id) return `_id: ${dateString(id.$date)}`;
  if (typeof id === "object") return `_id: ${previewValue(id)}`;
  return `_id: ${id}`;
}

// Canonical extended-JSON encodes the date payload as { $date: { $numberLong } }
// (epoch ms) or, for in-range dates, an ISO string. Normalize both.
function dateString(d) {
  if (d && typeof d === "object" && "$numberLong" in d) {
    const ms = Number(d.$numberLong);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : d.$numberLong;
  }
  return String(d);
}

// Type detection over CANONICAL extended-JSON. Numbers now arrive tagged so
// int32/int64/double are distinguishable; we still tolerate bare numbers
// (relaxed) and the old $numberLong-only form for safety.
function bsonType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int32" : "double";
  if (typeof v === "string") return "string";
  if (typeof v === "object") {
    if ("$oid" in v) return "objectId";
    if ("$date" in v) return "date";
    if ("$numberInt" in v) return "int32";
    if ("$numberLong" in v) return "int64";
    if ("$numberDouble" in v) return "double";
    if ("$numberDecimal" in v) return "decimal";
    if ("$binary" in v) return "binary";
    if ("$regularExpression" in v) return "regex";
    if ("$timestamp" in v) return "timestamp";
    if ("$minKey" in v) return "minKey";
    if ("$maxKey" in v) return "maxKey";
    if ("$code" in v) return "code";
    if ("$symbol" in v) return "symbol";
    if ("$undefined" in v) return "undefined";
    if ("$dbPointer" in v) return "dbPointer";
    return "object";
  }
  return typeof v;
}

function previewValue(v) {
  const t = bsonType(v);
  if (t === "object") {
    const keys = Object.keys(v);
    return `{ ${keys.length} field${keys.length === 1 ? "" : "s"} }`;
  }
  if (t === "array") return `[ ${v.length} element${v.length === 1 ? "" : "s"} ]`;
  if (t === "string") return `"${v.length > 80 ? v.slice(0, 80) + "…" : v}"`;
  if (t === "objectId") return `ObjectId("${v.$oid}")`;
  if (t === "date") return dateString(v.$date);
  if (t === "int32") return String(typeof v === "number" ? v : v.$numberInt);
  // Plain digits — the int64 type badge already marks the type. The value
  // is the exact string from canonical extended JSON (never a JS Number), so
  // big Oracle-migrated IDs past 2^53 keep full precision.
  if (t === "int64") return v.$numberLong;
  if (t === "double") return String(typeof v === "number" ? v : v.$numberDouble);
  if (t === "decimal") return v.$numberDecimal;
  if (t === "binary") return "<binary>";
  if (t === "timestamp") return v.$timestamp ? `Timestamp(${v.$timestamp.t}, ${v.$timestamp.i})` : "<timestamp>";
  if (t === "regex") return `/${v.$regularExpression?.pattern ?? ""}/${v.$regularExpression?.options ?? ""}`;
  if (t === "null") return "null";
  return String(v);
}

function buildTreeNode(value, expanded = false) {
  const t = bsonType(value);
  const wrap = document.createElement("div");
  wrap.className = "tree-node";
  if (t !== "object" && t !== "array") {
    wrap.classList.add("leaf");
    return wrap;
  }
  const entries = t === "array"
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value || {});
  const ul = document.createElement("ul");
  ul.className = "tree-children";
  if (!expanded) ul.style.display = "none";
  for (const [key, child] of entries) {
    const li = document.createElement("li");
    li.className = "tree-row";
    const ct = bsonType(child);
    const isContainer = ct === "object" || ct === "array";
    const tw = document.createElement("span");
    tw.className = "tree-twisty"; tw.textContent = isContainer ? "▸" : " "; li.appendChild(tw);
    const k = document.createElement("span");
    k.className = "tree-key"; k.textContent = key; li.appendChild(k);
    const ty = document.createElement("span");
    ty.className = `tree-type type-${ct}`; ty.textContent = ct; li.appendChild(ty);
    const v = document.createElement("span");
    v.className = "tree-val"; v.textContent = previewValue(child); li.appendChild(v);
    if (isContainer) {
      const sub = buildTreeNode(child, false);
      li.appendChild(sub);
      const toggle = () => {
        const subUl = sub.querySelector(":scope > .tree-children");
        if (!subUl) return;
        const open = subUl.style.display !== "none";
        subUl.style.display = open ? "none" : "";
        tw.textContent = open ? "▸" : "▾";
        v.style.display = open ? "" : "none";
      };
      tw.style.cursor = "pointer"; tw.onclick = toggle;
      k.style.cursor = "pointer";  k.onclick = toggle;
    }
    ul.appendChild(li);
  }
  wrap.appendChild(ul);
  return wrap;
}

// ====================================================================
// Add-connection form, init, persistence
// ====================================================================

$("#btn-add-conn").onclick = () => openConnectionForm();
$('#sidebar-empty [data-action="add-conn"]').onclick = () => openConnectionForm();

$("#btn-new-tab").onclick = () => {
  // "+" duplicates the current active tab's collection in a fresh tab.
  const cur = tabs.find(t => t.id === activeTabId);
  if (!cur) {
    toast("nothing to duplicate — open a collection from the sidebar first", "info");
    return;
  }
  if (cur.isView) openViewTab(cur.conn, cur.db, cur.coll);
  else if (cur.kind === "pipeline") openPipelineTab(cur.conn, cur.db, cur.coll, { isView: false });
  else openDocsTab(cur.conn, cur.db, cur.coll);
};

// ---- Tab persistence (sessionStorage) ---------------------------------

function saveTabs() {
  try {
    const payload = tabs.map(t => ({
      id: t.id, kind: t.kind, conn: t.conn, db: t.db, coll: t.coll,
      title: t.title, subtitle: t.subtitle,
      isView: t.isView, viewOn: t.viewOn,
      query: t.query,
      stages: t.stages.map(s => ({ op: s.op, body: s.body, enabled: s.enabled, readonly: s.readonly })),
      pipelineLimit: t.pipelineLimit,
      pipelinePreviewSize: t.pipelinePreviewSize,
      pipelineTimeoutSec: t.pipelineTimeoutSec,
      activeSubtab: t.activeSubtab,
      cstrSubtab: t.cstrSubtab,
      pipeOutSubtab: t.pipeOutSubtab,
    }));
    sessionStorage.setItem(TAB_STORAGE_KEY, JSON.stringify({ tabs: payload, activeTabId, nextTabId }));
  } catch {}
}

function restoreTabs() {
  let raw;
  try { raw = sessionStorage.getItem(TAB_STORAGE_KEY); } catch { return; }
  if (!raw) return;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!parsed || !Array.isArray(parsed.tabs)) return;
  nextTabId = parsed.nextTabId || 1;
  for (const t of parsed.tabs) {
    const tab = createTab({
      kind: t.kind,
      conn: t.conn, db: t.db, coll: t.coll,
      title: t.title, subtitle: t.subtitle,
      isView: t.isView, viewOn: t.viewOn,
      stages: t.stages || [],
    });
    tab.query = { ...tab.query, ...(t.query || {}) };
    tab.pipelineLimit = t.pipelineLimit || 50;
    tab.pipelinePreviewSize = t.pipelinePreviewSize || 20;
    tab.pipelineTimeoutSec = t.pipelineTimeoutSec || DEFAULT_PIPELINE_TIMEOUT_SEC;
    tab.activeSubtab = t.activeSubtab || "docs";
    tab.cstrSubtab = t.cstrSubtab || "formatted";
    tab.pipeOutSubtab = t.pipeOutSubtab || "docs";
    // Re-apply visible state — the pane was wired with defaults by createTab,
    // so the restored values must be pushed back into the inputs.
    const p = tab.paneEl;
    if (tab.kind === "docs") {
      applyQueryToInputs(tab, tab.query);
      switchDocsSubtab(tab, tab.activeSubtab);
    } else {
      $(".pipe-limit", p).value = tab.pipelineLimit;
      $(".pipe-preview-size", p).value = tab.pipelinePreviewSize;
      $(".pipe-timeout", p).value = tab.pipelineTimeoutSec;
      renderPipelineStages(tab);
    }
    loadStatsForTab(tab);
  }
  if (parsed.activeTabId && tabs.find(t => t.id === parsed.activeTabId)) {
    activateTab(parsed.activeTabId);
  } else if (tabs.length) {
    activateTab(tabs[0].id);
  }
}

// ====================================================================
// Pipeline → code export (no DB call)
//
// Stage bodies are typed in shell syntax (unquoted keys, ObjectId(), /re/),
// which JSON.parse can't read. So the server's parser (POST /api/parse-stages
// — pure parsing, never touches a database) turns them into canonical
// extended JSON, which each driver can load losslessly. mongosh gets the
// bodies exactly as typed, since that's already valid shell.
// ====================================================================

const EXPORT_LANGS = [
  { id: "mongosh", label: "mongosh" },
  { id: "python", label: "Python" },
  { id: "node", label: "Node.js" },
  { id: "java", label: "Java" },
];
let exportCtx = { tab: null, lang: "mongosh", parsed: null, error: null };

function genExportCode(ctx, lang) {
  const tab = ctx.tab;
  const target = pipelineTarget(tab);
  const ns = { db: tab.db, coll: target.coll };
  if (lang === "mongosh") {
    const indent = (s) => s.replace(/\n/g, "\n    ");
    const stages = tab.stages
      .filter((s, i) => target.stages[i].enabled)
      .map(s => `  { ${s.op}: ${indent((s.body || "").trim() || "{}")} }`)
      .join(",\n");
    return `db.getSiblingDB(${JSON.stringify(ns.db)})` +
      `.getCollection(${JSON.stringify(ns.coll)}).aggregate([\n${stages}\n])`;
  }
  if (ctx.error) return `// could not parse the pipeline:\n// ${ctx.error}`;
  const pipeline = ctx.parsed || [];
  const ejson = JSON.stringify(pipeline, null, 2);
  if (lang === "python") {
    const q = "'''";
    return `from bson import json_util\nfrom pymongo import MongoClient\n\n` +
      `client = MongoClient("<your-uri>")\n` +
      `# canonical extended JSON -> exact BSON types (ObjectId, dates, int64...)\n` +
      `pipeline = json_util.loads(r${q}\n${ejson}\n${q})\n\n` +
      `for doc in client[${JSON.stringify(ns.db)}][${JSON.stringify(ns.coll)}].aggregate(pipeline):\n    print(doc)`;
  }
  if (lang === "node") {
    return `const { MongoClient, BSON } = require("mongodb");\n\n` +
      `// canonical extended JSON -> exact BSON types (ObjectId, dates, Long...)\n` +
      `const pipeline = BSON.EJSON.deserialize(${ejson});\n\n` +
      `(async () => {\n` +
      `  const client = new MongoClient("<your-uri>");\n` +
      `  await client.connect();\n` +
      `  const docs = await client.db(${JSON.stringify(ns.db)}).collection(${JSON.stringify(ns.coll)}).aggregate(pipeline).toArray();\n` +
      `  console.log(docs);\n` +
      `  await client.close();\n})();`;
  }
  if (lang === "java") {
    // Document.parse understands extended JSON, one stage per call.
    const stages = pipeline.map(st =>
      `    Document.parse(${JSON.stringify(JSON.stringify(st))})`).join(",\n");
    return `import com.mongodb.client.*;\n` +
      `import org.bson.Document;\nimport java.util.*;\n\n` +
      `MongoClient client = MongoClients.create("<your-uri>");\n` +
      `MongoCollection<Document> coll = client.getDatabase(${JSON.stringify(ns.db)})\n` +
      `    .getCollection(${JSON.stringify(ns.coll)});\n` +
      `List<Document> pipeline = Arrays.asList(\n${stages}\n);\n` +
      `for (Document doc : coll.aggregate(pipeline)) {\n    System.out.println(doc.toJson());\n}`;
  }
  return ejson;
}

async function openExport(tab) {
  exportCtx = { tab, lang: exportCtx.lang || "mongosh", parsed: null, error: null };
  const overlay = $("#export-overlay");
  const langs = $(".export-langs", overlay);
  langs.innerHTML = EXPORT_LANGS.map(l =>
    `<button class="btn sm export-lang${l.id === exportCtx.lang ? " active" : ""}" data-lang="${l.id}">${l.label}</button>`
  ).join("");
  langs.querySelectorAll(".export-lang").forEach(b => {
    b.onclick = () => { exportCtx.lang = b.dataset.lang; paintExport(); };
  });
  $(".export-close", overlay).onclick = closeExport;
  $(".export-copy", overlay).onclick = async () => {
    const code = $(".export-code", overlay).textContent;
    try { await navigator.clipboard.writeText(code); toast("code copied", "ok", 1800); }
    catch { toast("copy failed — select the text manually", "err"); }
  };
  overlay.onmousedown = (e) => { if (e.target === overlay) closeExport(); };
  $(".export-code", overlay).textContent = "// parsing pipeline…";
  overlay.hidden = false;
  try {
    const r = await fetch("/api/parse-stages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ stages: pipelineTarget(tab).stages }),
    });
    const out = await r.json();
    if (out.ok) exportCtx.parsed = out.data; else exportCtx.error = out.error;
  } catch (e) {
    exportCtx.error = errText(e);
  }
  paintExport();
}

function paintExport() {
  const overlay = $("#export-overlay");
  overlay.querySelectorAll(".export-lang").forEach(b =>
    b.classList.toggle("active", b.dataset.lang === exportCtx.lang));
  $(".export-code", overlay).textContent = genExportCode(exportCtx, exportCtx.lang);
}

function closeExport() { $("#export-overlay").hidden = true; }

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#modal-overlay").hidden && _modalClose) { _modalClose(); return; }
  if (!$("#export-overlay").hidden) { closeExport(); return; }
  $("#recent-menu").hidden = true;
  $("#ctx-menu").hidden = true;
});

// ====================================================================
// Theme toggle (dark default, persisted)
// ====================================================================

const THEME_KEY = "mxp.theme";

function applyTheme(theme) {
  const t = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", t);
  const btn = $("#btn-theme");
  if (btn) {
    btn.textContent = t === "light" ? "☀️" : "🌙";
    btn.title = t === "light" ? "switch to dark theme" : "switch to light theme";
  }
}

function initTheme() {
  let saved;
  try { saved = localStorage.getItem(THEME_KEY); } catch {}
  applyTheme(saved || "dark");
  const btn = $("#btn-theme");
  if (btn) btn.onclick = () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "light" ? "dark" : "light";
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch {}
  };
}

// ====================================================================
// Resizable sidebar
// ====================================================================

const SIDEBAR_W_KEY = "mxp.sidebarWidth";

function initSidebarResizer() {
  const resizer = $("#sidebar-resizer");
  if (!resizer) return;
  let saved;
  try { saved = localStorage.getItem(SIDEBAR_W_KEY); } catch {}
  if (saved) document.documentElement.style.setProperty("--sidebar-w", saved);

  let dragging = false;
  const onMove = (e) => {
    if (!dragging) return;
    // Clamp so the sidebar can't swallow the workspace or vanish.
    const w = Math.max(200, Math.min(e.clientX, window.innerWidth - 360));
    document.documentElement.style.setProperty("--sidebar-w", `${w}px`);
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove("dragging");
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    const w = getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w").trim();
    try { localStorage.setItem(SIDEBAR_W_KEY, w); } catch {}
  };
  resizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    dragging = true;
    resizer.classList.add("dragging");
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  });
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}

// ====================================================================
// Bootstrap
// ====================================================================

initTheme();
initSidebarResizer();
loadConnections();
restoreTabs();
renderActivePane();
