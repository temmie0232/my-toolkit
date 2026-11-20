"use strict";
// claude-ade の画面。左にセッション一覧、右に選んだセッションの会話と入力欄。
// サーバーとは /api/* と /api/stream（Server-Sent Events）だけでやりとりする。

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem("ade:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ade:" + k, JSON.stringify(v)); } catch { /* 保存できなくても動く */ } },
};

const S = {
  data: null,          // /api/sessions の中身
  items: new Map(),    // sid -> 一覧の1行
  order: [],           // 一覧に出ている順（Alt+↑↓ 用）
  sel: null,
  entries: [], offset: 0, meta: {}, truncated: false,
  run: null,           // 選んでいるセッションの返答の様子
  pending: null,       // 返答が会話ファイルに載るまで残す途中の文
  attachBy: {},        // sid -> 入力欄に貼った画像 [{media_type, data, url}]
  optimistic: null,    // 送った直後の自分の発言（会話ファイルに載るまで仮に出す）
  es: null, esFails: 0,
  q: "",
  seen: LS.get("seen", {}),
  drafts: LS.get("drafts", {}),
  open: new Set(),
  closed: new Set(LS.get("closed", [])),
  sending: false,
  home: "",
};
const mdCache = new Map();

// ---------------------------------------------------------------- 小物

function ago(t) {
  const d = Date.now() / 1000 - t;
  if (d < 60) return "今";
  if (d < 3600) return `${Math.floor(d / 60)}分`;
  if (d < 86400) return `${Math.floor(d / 3600)}時間`;
  if (d < 172800) return "昨日";
  return `${Math.floor(d / 86400)}日`;
}
function secs(s) {
  s = Math.max(0, Math.floor(s));
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${String(s % 60).padStart(2, "0")}秒`;
}
function hm(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (isNaN(d)) return "";
  const today = new Date().toDateString() === d.toDateString();
  const t = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  return today ? t : `${d.getMonth() + 1}/${d.getDate()} ${t}`;
}
function short(p) {
  if (!p) return "";
  return S.home && (p === S.home || p.startsWith(S.home + "/")) ? "~" + p.slice(S.home.length) : p;
}
const STATUS = { busy: "作業中", waiting: "確認待ち", idle: "待ち", run: "返答中", shell: "シェル", done: "", failed: "失敗" };
const JOB_DOT = { working: "busy", running: "busy", blocked: "waiting", failed: "failed", done: "hollow", stopped: "hollow" };
const JOB_LABEL = { working: "作業中", running: "作業中", blocked: "確認待ち", done: "完了", failed: "失敗", stopped: "停止" };

let toastTimer = 0;
function toast(msg, action) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("has-act", !!action);
  if (action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "toast-act";
    b.textContent = action.label;
    b.addEventListener("click", () => { t.classList.remove("show"); action.act(); }, { once: true });
    t.append(b);
  }
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), action ? 6000 : 2600);
}

async function api(path, body) {
  const r = await fetch(path, body ? {
    method: "POST", headers: { "Content-Type": "application/json", "X-ADE": "1" }, body: JSON.stringify(body),
  } : {});
  const j = await r.json().catch(() => ({}));
  if (r.status === 403) throw new Error("合言葉が切れた。claude-ade で開き直して");
  if (!r.ok) throw new Error(j.error || `失敗した（${r.status}）`);
  return j;
}

async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what}をコピーした`); } catch { toast("コピーできなかった"); }
}

// ---------------------------------------------------------------- 左のパネル（幅を変える・閉じる）

const SIDE_MIN = 200, SIDE_MAX = 560, SIDE_DEF = 300;
function setSideWidth(w, save = true) {
  w = Math.round(Math.max(SIDE_MIN, Math.min(SIDE_MAX, Number(w) || SIDE_DEF)));
  $("#app").style.setProperty("--side-w", `${w}px`);
  if (save) LS.set("sideW", w);
}
function setSideOpen(open) {
  $("#app").classList.toggle("side-closed", !open);
  $("#btn-side-open").hidden = open;
  LS.set("sideOpen", open);
}
function initSide() {
  setSideWidth(LS.get("sideW", SIDE_DEF), false);
  setSideOpen(LS.get("sideOpen", true));
  const h = $("#side-resizer");
  h.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    h.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    const move = (ev) => setSideWidth(ev.clientX, false);
    const up = (ev) => {
      h.removeEventListener("pointermove", move);
      h.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
      // 細く引ききったら閉じる（幅は前のまま覚えておく）
      if (ev.clientX < SIDE_MIN - 60) { setSideWidth(LS.get("sideW", SIDE_DEF), false); setSideOpen(false); }
      else setSideWidth(ev.clientX);
    };
    h.addEventListener("pointermove", move);
    h.addEventListener("pointerup", up);
  });
  h.addEventListener("dblclick", () => setSideWidth(SIDE_DEF));
  $("#btn-side-close").addEventListener("click", () => setSideOpen(false));
  $("#btn-side-open").addEventListener("click", () => setSideOpen(true));
}

// ---------------------------------------------------------------- アカウントと使用量

function untilText(iso) {
  const m = Math.round((new Date(iso) - Date.now()) / 60000);
  if (!(m > 0)) return "";
  const h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d >= 1 ? `${d}d${h % 24}h` : h >= 1 ? `${h}h${m % 60}m` : `${m}m`;
}

function renderMeter(el, label, v) {
  const pct = v ? Math.max(0, Math.min(100, v.pct)) : 0;
  el.querySelector("i").style.width = `${pct}%`;
  el.classList.toggle("warn", pct >= 80 && pct < 95);
  el.classList.toggle("crit", pct >= 95);
  el.querySelector(".m-v").textContent = v ? `${Math.round(v.pct)}%` : "–";
  el.dataset.resetsAt = (v && v.resets_at) || "";
  const left = v && untilText(v.resets_at);
  el.setAttribute("aria-label", v ? `${label} ${Math.round(v.pct)}%${left ? `・リセットまで${left}` : ""}` : `${label}: 取れなかった`);
  setReset(el);
}

function setReset(el) {
  const left = el.dataset.resetsAt && untilText(el.dataset.resetsAt);
  el.querySelector(".m-reset").textContent = left ? `/ ${left}` : "";
}

async function loadUsage(force = false) {
  try {
    const u = await api(`/api/usage${force ? "?force=1" : ""}`);
    renderMeter($("#m-5h"), "5時間", u.five_hour);
    renderMeter($("#m-7d"), "7日", u.seven_day);
    const b = $("#btn-account");
    $("#acc-email").textContent = u.email || "";
    b.classList.toggle("has-email", !!u.email);
    b.setAttribute("aria-label", u.email ? `アカウントを切り替える（今: ${u.email}）` : "アカウントを切り替える");
  } catch { /* 取れないときは前の表示のまま */ }
}

let loginTimer = 0;
function loginMsg(text, { busy = false, err = false } = {}) {
  const m = $("#lg-msg");
  m.className = `lg-msg ${err ? "err" : ""}`;
  m.innerHTML = (busy ? '<span class="spark-spin" aria-hidden="true">✻</span>' : "") + `<span>${esc(text)}</span>`;
}

async function startLogin() {
  // ポップアップを止められないよう、押した瞬間に窓だけ開けておいて後から行き先を入れる
  const w = window.open("about:blank", "_blank");
  if (w) w.opener = null;
  S.loginManual = "";
  $("#lg-code-row").hidden = true;
  $("#lg-code").value = "";
  $("#lg-manual").hidden = true;
  loginMsg("ログインの画面を開いてる", { busy: true });
  $("#dlg-login").hidden = false;
  try {
    const r = await api("/api/login", {});
    S.loginManual = r.manual || "";
    $("#lg-manual").hidden = !S.loginManual;
    if (w && !w.closed) w.location.href = r.url; else window.open(r.url, "_blank", "noopener");
    loginMsg("ブラウザでログインしてね", { busy: true });
    clearInterval(loginTimer);
    loginTimer = setInterval(pollLogin, 1500);
  } catch (e) {
    if (w) w.close();
    loginMsg(e.message, { err: true });
  }
}

async function pollLogin() {
  if ($("#dlg-login").hidden) { clearInterval(loginTimer); return; }
  let st;
  try { st = await api("/api/login"); } catch { return; }
  if (st.state === "done") {
    clearInterval(loginTimer);
    $("#dlg-login").hidden = true;
    toast(st.email ? `${st.email} でログインした` : "ログインした");
    loadUsage(true);
  } else if (st.state === "failed") {
    clearInterval(loginTimer);
    loginMsg("ログインできなかった", { err: true });
  }
}

function closeLogin() {
  clearInterval(loginTimer);
  if (!$("#dlg-login").hidden) api("/api/login/cancel", {}).catch(() => {});
  $("#dlg-login").hidden = true;
}

async function sendLoginCode() {
  const code = $("#lg-code").value.trim();
  if (!code) return;
  try {
    await api("/api/login/code", { code });
    loginMsg("確かめてる", { busy: true });
  } catch (e) { loginMsg(e.message, { err: true }); }
}

// ---------------------------------------------------------------- Markdown（自前・必ず esc してからタグを足す）

function fmt(s) {
  s = esc(s);
  s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_]+?)__/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~]+?)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s;
}
function inline(s) {
  let out = "", last = 0, m;
  const re = /(`+)([\s\S]*?[^`])\1(?!`)/g;
  while ((m = re.exec(s))) {
    out += fmt(s.slice(last, m.index)) + `<code>${esc(m[2])}</code>`;
    last = re.lastIndex;
  }
  return out + fmt(s.slice(last));
}
const RE_FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const RE_LI = /^\s*([-*+]|\d+[.)])\s+/;
const RE_TSEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
function isTable(lines, i) { return lines[i].includes("|") && i + 1 < lines.length && RE_TSEP.test(lines[i + 1]); }
function mdList(lines, i) {
  const base = lines[i].match(/^\s*/)[0].length;
  const ordered = /^\s*\d+[.)]\s+/.test(lines[i]);
  const start = ordered ? parseInt(lines[i].trim(), 10) : 1;
  const items = [];
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      if (i + 1 < lines.length && RE_LI.test(lines[i + 1]) && lines[i + 1].match(/^\s*/)[0].length >= base) { i++; continue; }
      break;
    }
    const ind = l.match(/^\s*/)[0].length;
    const m = l.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (m && ind === base) { items.push([m[2]]); i++; continue; }
    if (ind > base && items.length) { items[items.length - 1].push(l.slice(Math.min(ind, base + 2))); i++; continue; }
    if (!m && items.length && !/^\s*(#{1,6}\s|>|`{3,}|~{3,})/.test(l) && !isTable(lines, i)) { items[items.length - 1].push(l.trim()); i++; continue; }
    break;
  }
  const tag = ordered ? "ol" : "ul";
  const lis = items.map(([first, ...rest]) => {
    const nested = rest.some((x) => RE_LI.test(x) || RE_FENCE.test(x));
    const sub = rest.length ? (nested ? md(rest.join("\n")) : "<br>" + rest.map(inline).join("<br>")) : "";
    return `<li>${inline(first)}${sub}</li>`;
  }).join("");
  return { html: `<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${lis}</${tag}>`, i };
}
function md(src) {
  const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    let m = l.match(RE_FENCE);
    if (m) {
      const fence = m[1], lang = m[2], buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) buf.push(lines[i++]);
      i++;
      out.push(`<pre>${lang ? `<span class="lang">${esc(lang)}</span>` : ""}<code>${esc(buf.join("\n"))}</code><button class="copy" type="button">コピー</button></pre>`);
      continue;
    }
    if (!l.trim()) { i++; continue; }
    m = l.match(/^(#{1,6})\s+(.*)$/);
    if (m) { const lv = Math.min(4, m[1].length); out.push(`<h${lv}>${inline(m[2])}</h${lv}>`); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push("<hr>"); i++; continue; }
    if (isTable(lines, i)) {
      const row = (s) => { s = s.trim(); if (s.startsWith("|")) s = s.slice(1); if (s.endsWith("|")) s = s.slice(0, -1); return s.split("|").map((c) => c.trim()); };
      const head = row(l);
      i += 2;
      const body = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) body.push(row(lines[i++]));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    if (/^\s*>/.test(l)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${md(buf.join("\n"))}</blockquote>`);
      continue;
    }
    if (RE_LI.test(l)) { const r = mdList(lines, i); out.push(r.html); i = r.i; continue; }
    const buf = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !RE_FENCE.test(lines[i]) && !/^#{1,6}\s/.test(lines[i])
      && !/^\s*>/.test(lines[i]) && !RE_LI.test(lines[i]) && !isTable(lines, i)) buf.push(lines[i++]);
    out.push(`<p>${buf.map(inline).join("<br>")}</p>`);
  }
  return out.join("");
}
function mdc(id, text) {
  let h = mdCache.get(id);
  if (h === undefined) { h = md(text); mdCache.set(id, h); }
  return h;
}

// ---------------------------------------------------------------- 一覧

function buildItems() {
  const d = S.data;
  const names = d.names || {};
  const runs = d.runs || {};
  const ours = new Set(Object.values(runs).filter((r) => r.state === "running").map((r) => r.sid));
  const items = new Map();
  for (const s of d.live) {
    const mine = ours.has(s.sessionId);
    // 表示は人が読む名前（付けた名前 → /rename 等 → 自動の題名 → 最初の指示）。送り先の名前（derived）は最後の手段
    const display = names[s.sessionId] || (s.nameSource && s.nameSource !== "derived" ? s.name : "") || s.title || s.first || s.name;
    items.set(s.sessionId, {
      sid: s.sessionId, kind: mine ? "recent" : "live", name: display, agent: s.name, title: s.title, pid: s.pid,
      cwd: s.cwd, status: s.status, updated: s.updated, rss: s.rss, entry: s.entry,
      last_user: s.last_user, last_assistant: s.last_assistant,
    });
  }
  const jobSids = new Set((d.jobs || []).map((j) => j.sessionId).filter(Boolean));
  for (const r of d.recent) {
    if (items.has(r.sessionId) || jobSids.has(r.sessionId)) continue;
    items.set(r.sessionId, {
      sid: r.sessionId, kind: "recent", name: names[r.sessionId] || r.title, cwd: r.cwd, status: "done",
      updated: r.updated, entry: r.entry, last_user: r.last_user, last_assistant: r.last_assistant,
    });
  }
  for (const [k, r] of Object.entries(runs)) {
    const sid = r.sid || k;
    if (!items.has(sid)) items.set(sid, { sid, kind: "recent", name: names[sid] || "新しい会話", cwd: "", status: "done", updated: r.started });
  }
  for (const [sid, it] of items) {
    const r = runs[sid];
    if (r && r.state === "running") { it.status = "run"; it.activity = r.activity; it.updated = Math.max(it.updated || 0, r.started); }
    it.ade = (d.ade || []).includes(sid);
    // アーカイブしたときと同じプロセスのあいだだけ Archive に出す（開き直したら Active に戻る）
    const ap = (d.archived || {})[sid];
    it.archived = it.kind === "live" && !!ap && Number(ap) === Number(it.pid);
  }
  return items;
}

function statusDot(st) {
  return { busy: "busy", waiting: "waiting", run: "run", idle: "idle", failed: "failed", done: "hollow" }[st] || "idle";
}

function itemHTML(it, extra = "") {
  const unread = it.sid !== S.sel && it.status !== "busy" && it.status !== "run" && S.seen[it.sid] && it.updated > S.seen[it.sid] + 1;
  // 一覧は題名だけ。状態・時刻・最後の返答はマウスを載せたときに出す
  const state = it.status === "run" ? (it.activity || "返答中") : STATUS[it.status] || "";
  const tip = [it.name, [state, ago(it.updated)].filter(Boolean).join("・"), it.last_assistant || it.last_user || ""].filter(Boolean).join("\n");
  return `<button class="item ${it.sid === S.sel ? "active" : ""} ${unread ? "unread" : ""} ${extra}" data-sid="${esc(it.sid)}" title="${esc(tip)}">
    <span class="dot ${statusDot(it.status)}"></span><span class="item-name">${esc(it.name)}</span>${it.kind === "live"
    ? (it.archived
      ? `<span class="item-act" data-act="unarchive" title="Active に戻す"><svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M10 15V6M6 9.5 10 5.5l4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`
      : `<span class="item-act" data-act="archive" title="アーカイブ"><svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><rect x="3" y="4" width="14" height="4" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4.5 8v6.5a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5V8M8.5 11h3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span>`)
    : canDelete(it) ? `<span class="item-act danger" data-act="delete" title="削除"><svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M4 6h12M8 6V4.5h4V6M5.5 6l.7 9.6a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4L14.5 6M8.5 9v5M11.5 9v5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>` : ""}
  </button>`;
}

// 閉じた会話だけ消せる（開いているセッション・返答中は、プロセスが同じファイルに書き続ける）
function canDelete(it) {
  return !!it && it.kind === "recent" && it.status !== "run";
}
async function deleteSession(sid) {
  const it = S.items.get(sid);
  const name = (it && it.name) || sid.slice(0, 8);
  try {
    await api("/api/delete", { sid });
    if (S.sel === sid) clearSel();
    toast(`「${name.length > 24 ? name.slice(0, 24) + "…" : name}」を削除した`, { label: "元に戻す", act: () => restoreSession(sid) });
  } catch (e) { toast(e.message); }
}
async function restoreSession(sid) {
  try {
    await api("/api/restore", { sid });
    toast("元に戻した");
  } catch (e) { toast(e.message); }
}
function clearSel() {
  S.sel = "";
  LS.set("sel", "");
  S.entries = []; S.offset = 0; S.meta = {}; S.run = null; S.pending = null; S.optimistic = null;
  $("#chat").hidden = true;
  $("#empty").hidden = false;
  $("#pin").hidden = true;
  renderList();
  connect();
}

async function setArchived(sid, on) {
  try {
    await api("/api/archive", { sid, archived: on });
    toast(on ? "アーカイブした" : "Active に戻した");
  } catch (e) { toast(e.message); }
}

function jobHTML(j, child = true) {
  const sid = j.sessionId || "";
  const tip = [j.name, `${JOB_LABEL[j.state] || j.state}・${ago(j.updated)}`, j.needs || j.detail || ""].filter(Boolean).join("\n");
  return `<button class="item ${child ? "child" : ""} ${sid && sid === S.sel ? "active" : ""}" data-sid="${esc(sid)}" data-job="${esc(j.id)}" title="${esc(tip)}">
    <span class="dot ${JOB_DOT[j.state] || "hollow"}"></span><span class="item-name">${esc(j.name)}</span>
  </button>`;
}

function section(key, title, count, body) {
  const closed = S.closed.has(key);
  return `<div class="sec ${closed ? "closed" : ""}" data-sec="${key}">
    <div class="sec-title" data-toggle="${key}"><span class="chev">▾</span><span>${esc(title)}</span>${count ? `<span class="count">${count}</span>` : ""}</div>
    <div class="sec-body">${body}</div></div>`;
}

function renderList() {
  const d = S.data;
  if (!d) return;
  S.home = d.home || S.home;
  S.items = buildItems();
  const q = S.q.trim().toLowerCase();
  const hit = (it) => !q || [it.name, it.agent, it.title, it.cwd, it.last_user, it.last_assistant].some((x) => String(x || "").toLowerCase().includes(q));
  // 初めて見るセッションは「今の時刻まで見た」ことにする（全部が未読にならないように）
  let seenChanged = false;
  for (const it of S.items.values()) {
    if (!S.seen[it.sid]) { S.seen[it.sid] = it.updated || 1; seenChanged = true; }
  }
  if (S.sel && S.items.get(S.sel)) { S.seen[S.sel] = Math.max(S.seen[S.sel] || 0, S.items.get(S.sel).updated || 0); seenChanged = true; }
  if (seenChanged) LS.set("seen", S.seen);

  const order = [];
  let html = "";
  const all = [...S.items.values()];
  // ADE から分岐した会話は、元の会話の下に字下げで並べる（分岐の分岐も一番上の元の下）
  const forks = d.forks || {};
  const branches = new Map();
  const nested = new Set();
  for (const it of all) {
    let root = forks[it.sid];
    if (it.kind === "live" || !root || !S.items.has(root)) continue;
    for (let i = 0; i < 20 && forks[root] && S.items.has(forks[root]); i++) root = forks[root];
    if (!branches.has(root)) branches.set(root, []);
    branches.get(root).push(it);
    nested.add(it.sid);
  }
  const branchesOf = (it) => (branches.get(it.sid) || []).slice().sort((a, b) => b.updated - a.updated);
  const withBranches = (it) => {
    let h = itemHTML(it);
    order.push(it.sid);
    for (const c of branchesOf(it)) { order.push(c.sid); h += itemHTML(c, "child"); }
    return h;
  };
  // Active: 今開いているセッション
  const liveAll = all.filter((it) => it.kind === "live");
  const live = liveAll.filter((it) => !it.archived);
  const byName = new Map(liveAll.map((it) => [it.agent, it]));
  const kids = new Map();
  const orphans = [];
  for (const j of d.jobs) {
    const parent = byName.get(d.links[j.name]);
    if (parent) { if (!parent.archived) { if (!kids.has(parent.sid)) kids.set(parent.sid, []); kids.get(parent.sid).push(j); } } else orphans.push(j);
  }
  // プロジェクトで分けず、更新の新しい順に1列で並べる。バックグラウンドの子は親の下
  let liveBody = "";
  for (const it of live.slice().sort((a, b) => b.updated - a.updated)) {
    const kidsHit = (kids.get(it.sid) || []).some((j) => !q || j.name.toLowerCase().includes(q)) || branchesOf(it).some(hit);
    if (!hit(it) && !kidsHit) continue;
    liveBody += withBranches(it);
    for (const j of kids.get(it.sid) || []) { if (j.sessionId) order.push(j.sessionId); liveBody += jobHTML(j); }
  }
  for (const j of orphans.filter((j) => !q || j.name.toLowerCase().includes(q))) {
    if (j.sessionId) order.push(j.sessionId);
    liveBody += jobHTML(j, false);
  }
  html += section("live", "Active", live.length, liveBody || `<div class="list-empty">${q ? "見つからない" : "開いているセッションはない"}</div>`);
  // Archive: 閉じたセッション（7日以内）。ADE で始めた会話もここ
  const recent = all.filter((it) => (it.kind === "recent" || it.archived) && !nested.has(it.sid) && (hit(it) || branchesOf(it).some(hit)))
    .sort((a, b) => b.updated - a.updated);
  let recentBody = "";
  for (const it of recent) recentBody += withBranches(it);
  html += section("recent", "Archive", recent.length, recentBody || `<div class="list-empty">${q ? "見つからない" : "なし"}</div>`);

  const list = $("#list");
  const top = list.scrollTop;
  list.innerHTML = html;
  list.scrollTop = top;
  S.order = order;

  // タブの題名と空の画面の数
  const busy = d.live.filter((s) => s.status === "busy").length;
  const waiting = d.live.filter((s) => s.status === "waiting").length + d.jobs.filter((j) => j.state === "blocked").length;
  document.title = waiting ? `(${waiting}) Claude ADE` : "Claude ADE";
  $("#empty-stats").textContent = `実行中のセッション ${d.live.length}・作業中 ${busy}・確認待ち ${waiting}`;
}

// ---------------------------------------------------------------- 右の見出し

function current() {
  return S.items.get(S.sel) || null;
}
function jobOf(sid) {
  return (S.data?.jobs || []).find((j) => j.sessionId === sid) || null;
}

function renderHead() {
  if (!S.sel) return;
  const it = current();
  const job = jobOf(S.sel);
  const name = (it && it.name) || (job && job.name) || S.meta.custom_title || S.meta.title || "新しい会話";
  let st = it ? it.status : "done";
  if (S.run && S.run.state === "running") st = "run";
  if (job) st = JOB_DOT[job.state] === "busy" ? "busy" : job.state === "blocked" ? "waiting" : "done";
  if (!$("#h-title-edit").hidden) { /* 名前を変えている最中は書き換えない */ } else $("#h-title").textContent = name;
  $("#h-dot").className = `dot ${statusDot(st)}`;
}

// ---------------------------------------------------------------- 会話

const PEEK = {
  Read: (r) => `${r.lines} 行を読んだ`,
  Write: () => "書いた",
  Edit: () => "書き換えた",
  MultiEdit: () => "書き換えた",
  TodoWrite: () => "TODO を更新した",
};
function firstLine(s) {
  return String(s || "").split("\n").map((x) => x.trim()).find(Boolean) || "";
}
function peekOf(e, r) {
  if (r.err) return firstLine(r.text) || "失敗";
  const f = PEEK[e.raw];
  return f ? f(r) : (firstLine(r.text) || "（出力なし）");
}

// 送り先の名前（project-db など）を、一覧で出している人が読む名前に直す
function displayOf(agent) {
  if (!agent) return "";
  for (const it of S.items.values()) if (it.agent === agent) return it.name;
  const job = (S.data?.jobs || []).find((j) => j.name === agent);
  return job ? job.name : agent;
}

function stepTool(e, r, live) {
  const st = r ? (r.err ? "err" : "ok") : live ? "run" : "wait";
  const open = S.open.has(e.id);
  const peek = r ? peekOf(e, r) : "";
  return `<div class="step tool ${open ? "open" : ""}" data-id="${esc(e.id)}">
    <span class="tl ${st}"></span>
    <button class="tool-row" type="button" data-tool="${esc(e.id)}" title="${esc(peek.slice(0, 240))}"><span class="tool-name">${esc(e.name)}</span>${e.to ? `<span class="tool-to" title="送り先の名前: ${esc(e.to)}">→ ${esc(displayOf(e.to))}</span>` : ""}<span class="tool-sum">${esc(e.sum)}</span>${r && r.err ? `<span class="tool-err">失敗</span>` : ""}<span class="chev">▶</span></button>
    <div class="tool-detail"><div class="io"><span class="io-l">IN</span><pre>${esc(e.detail || e.sum)}</pre>${r ? `<span class="io-l">OUT</span><pre class="${r.err ? "err" : ""}">${esc(r.text || "（出力なし）")}${r.more ? "\n…" : ""}</pre>` : ""}</div></div>
  </div>`;
}

// 続けて使ったツールは1行にまとめて畳んでおく（押すと中身が出る）
function stepTools(list, results, lastTool, running) {
  if (list.length === 1) return stepTool(list[0], results.get(list[0].tool), running && list[0] === lastTool);
  const gid = "g:" + list[0].id;
  const rs = list.map((e) => results.get(e.tool));
  const live = running && list.includes(lastTool);
  const st = rs.some((r) => r && r.err) ? "err" : live ? "run" : rs.every(Boolean) ? "ok" : "wait";
  const count = new Map();
  for (const e of list) { const n = String(e.name).split(" · ")[0]; count.set(n, (count.get(n) || 0) + 1); }
  const names = [...count].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(" · ");
  const open = S.open.has(gid);
  const errs = rs.filter((r) => r && r.err).length;
  return `<div class="step tools ${open ? "open" : ""}">
    <span class="tl ${st}"></span>
    <button class="tool-row" type="button" data-tool="${esc(gid)}"><span class="tool-name">ツール ${list.length} 回</span><span class="tool-sum">${esc(names)}</span>${errs ? `<span class="tool-err">失敗 ${errs}</span>` : ""}<span class="chev">▶</span></button>
    <div class="tools-body">${list.map((e) => stepTool(e, results.get(e.tool), running && e === lastTool)).join("")}</div>
  </div>`;
}

function stepSay(e) {
  return `<div class="step say ${e.synthetic ? "synthetic" : ""}"><span class="tl"></span><div class="md">${mdc(e.id, e.text)}</div></div>`;
}

function nearBottom() {
  const sc = $("#scroller");
  return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120;
}
function toBottom() {
  const sc = $("#scroller");
  sc.scrollTop = sc.scrollHeight;
  $("#to-bottom").hidden = true;
}

function renderLog(forceBottom) {
  const stick = forceBottom || nearBottom();
  const results = new Map();
  for (const e of S.entries) if (e.k === "result") results.set(e.tool, e);
  const running = S.run && S.run.state === "running";
  const lastTool = [...S.entries].reverse().find((e) => e.k === "tool");
  let html = S.truncated ? `<div class="trunc">これより前は省略している</div>` : "";
  let inTurn = false;
  let tools = [];
  const flush = () => { if (tools.length) { html += stepTools(tools, results, lastTool, running); tools = []; } };
  for (const e of S.entries) {
    if (e.k === "result") continue;
    if (e.k === "say" || e.k === "tool") {
      if (!inTurn) { html += `<div class="turn">`; inTurn = true; }
      if (e.k === "tool") { tools.push(e); continue; }
      flush();
      html += stepSay(e);
      continue;
    }
    flush();
    if (inTurn) { html += "</div>"; inTurn = false; }
    if (e.k === "user") {
      const from = e.from ? `<span class="from" title="送り先の名前: ${esc(e.from)}">${esc(displayOf(e.from))} から届いた依頼</span>` : "";
      const note = e.mid ? "作業の途中で送った · " : "";
      const pinText = (e.from ? `${displayOf(e.from)} から: ` : "") + (e.text || (e.images ? `画像 ${e.images} 枚` : ""));
      html += `<div class="msg user ${e.from ? "xmsg" : ""}" data-pin="${esc(pinText.slice(0, 400))}"><div class="ubox">${from}${esc(e.text)}${e.images ? thumbs(e.id, e.images) : ""}</div><div class="when">${esc(note + hm(e.ts))}</div></div>`;
    } else if (e.k === "command") {
      html += `<div class="command"><span>${esc(e.text)}</span></div>`;
    } else if (e.k === "divider") {
      html += `<div class="divider">${esc(e.text)}</div>`;
    }
  }
  flush();
  if (inTurn) html += "</div>";
  if (!S.entries.length && !S.optimistic && !(S.run && S.run.state === "running")) {
    html += `<div class="trunc">まだ会話がない</div>`;
  }
  $("#log").innerHTML = html;
  if (stick) toBottom();
  else $("#to-bottom").hidden = false;
  updatePin();
}

// 下へ読み進めたら、いま読んでいる返答のもとになった発言を上に出しておく
let pinFor = null;
function updatePin() {
  const sc = $("#scroller");
  const top = sc.getBoundingClientRect().top;
  let cur = null;
  for (const m of $("#log").querySelectorAll(".msg.user")) {
    if (m.getBoundingClientRect().bottom <= top + 2) cur = m;
    else break;
  }
  const pin = $("#pin");
  pinFor = cur;
  if (!cur) { pin.hidden = true; return; }
  // 会話の列（#log）とぴったり同じ位置・幅に置く
  const lr = $("#log").getBoundingClientRect(), cr = $("#chat").getBoundingClientRect();
  pin.style.top = `${$("#head").offsetHeight}px`;
  pin.style.left = `${lr.left - cr.left}px`;
  pin.style.width = `${lr.width}px`;
  pin.querySelector(".pin-box").textContent = cur.dataset.pin || "";
  pin.hidden = false;
}
let pinQueued = false;
function queuePin() {
  if (pinQueued) return;
  pinQueued = true;
  requestAnimationFrame(() => { pinQueued = false; updatePin(); });
}

function renderLive() {
  const stick = nearBottom();
  let html = "";
  if (S.optimistic) {
    html += `<div class="msg user"><div class="ubox">${esc(S.optimistic.text)}${(S.optimistic.images || []).length ? localThumbs(S.optimistic.images) : ""}</div><div class="when">送信中</div></div>`;
  }
  const r = S.run;
  const running = r && r.state === "running";
  const steps = [];
  if (S.pending) steps.push(`<div class="step say"><span class="tl"></span><div class="md">${md(S.pending.text)}</div></div>`);
  if (running && r.partial) steps.push(`<div class="step say"><span class="tl run"></span><div class="md caret">${md(r.partial)}</div></div>`);
  if (running) {
    steps.push(`<div class="step"><span class="tl run"></span><div class="live-act"><span class="spark-spin">✻</span><span>${esc(r.activity || "考え中")}…</span><span class="elapsed">${secs(Date.now() / 1000 - r.started)}</span></div></div>`);
  }
  if (steps.length) html += `<div class="turn">${steps.join("")}</div>`;
  if (r && !running && r.ended && Date.now() / 1000 - r.ended < 600) {
    if (r.state === "error") html += `<div class="run-err">${esc(r.error || "失敗した")}</div>`;
    else if (r.state === "stopped") html += `<div class="run-end">止めた</div>`;
    else if (r.result) {
      const parts = [`${secs((r.result.ms || 0) / 1000)}`];
      if (r.result.cost != null) parts.push(`$${Number(r.result.cost).toFixed(3)}`);
      html += `<div class="run-end">完了 · ${parts.join(" · ")}</div>`;
    }
  }
  $("#live").innerHTML = html;
  if (stick) toBottom();
}

function tick() {
  const el = $(".live-act .elapsed");
  if (el && S.run && S.run.state === "running") el.textContent = secs(Date.now() / 1000 - S.run.started);
  let changed = false;
  if (S.pending && Date.now() - S.pending.at > 4000) { S.pending = null; changed = true; }
  if (S.optimistic && Date.now() - S.optimistic.at > 60000) { S.optimistic = null; changed = true; }
  if (changed) renderLive();
}

// ---------------------------------------------------------------- 画像（貼り付け・拡大）

const IMG_OK = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const ATTACH_MAX = 5;
const IMG_B64_MAX = 6_500_000;

const attached = () => S.attachBy[S.sel] || [];

function thumbs(id, n) {
  const sid = encodeURIComponent(S.sel);
  let h = "";
  for (let i = 0; i < n; i++) h += `<img class="uimg" loading="lazy" alt="画像 ${i + 1}" src="/api/image?sid=${sid}&id=${encodeURIComponent(id)}&n=${i}">`;
  return `<div class="uimgs">${h}</div>`;
}

function localThumbs(urls) {
  return `<div class="uimgs">${urls.map((u, i) => `<img class="uimg" alt="画像 ${i + 1}" src="${esc(u)}">`).join("")}</div>`;
}

function renderAttach() {
  const box = $("#attach");
  const list = attached();
  box.hidden = !list.length;
  box.innerHTML = list.map((a, i) => `<div class="att"><img alt="画像 ${i + 1}" src="${esc(a.url)}"><button type="button" data-rm="${i}" aria-label="外す" title="外す">×</button></div>`).join("");
  updateComposer();
}

function fileToDataUrl(f) {
  return new Promise((ok, ng) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = ng; r.readAsDataURL(f); });
}

// 大きい画像は縮める（長辺 2000px・JPEG）。API の上限と送信サイズを超えないように
async function prepImage(file) {
  let url = await fileToDataUrl(file);
  const img = await new Promise((ok, ng) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ng; i.src = url; });
  const long = Math.max(img.naturalWidth, img.naturalHeight);
  let type = file.type;
  if (long > 2000 || file.size > 1_500_000 || !IMG_OK.has(type)) {
    for (const edge of [2000, 1400, 900]) {
      const k = Math.min(1, edge / long);
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const g = c.getContext("2d");
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      url = c.toDataURL("image/jpeg", 0.88);
      type = "image/jpeg";
      if (url.length < IMG_B64_MAX) break;
    }
  }
  const m = /^data:([^;]+);base64,(.+)$/.exec(url);
  if (!m || m[2].length > IMG_B64_MAX) throw new Error("too big");
  return { media_type: m[1], data: m[2], url };
}

async function addImages(files) {
  if (!S.sel || composerState().off) return;
  const sid = S.sel;
  const imgs = files.filter((f) => f.type.startsWith("image/"));
  if (!imgs.length) return;
  for (const f of imgs) {
    if ((S.attachBy[sid] || []).length >= ATTACH_MAX) { toast(`画像は${ATTACH_MAX}枚まで`); break; }
    try {
      const a = await prepImage(f);
      (S.attachBy[sid] ||= []).push(a);
    } catch { toast("この画像は読み込めなかった"); }
  }
  if (S.sel === sid) renderAttach();
}

function openLightbox(src) {
  const lb = $("#lightbox");
  lb.querySelector("img").src = src;
  lb.hidden = false;
}
function closeLightbox() {
  const lb = $("#lightbox");
  lb.hidden = true;
  lb.querySelector("img").removeAttribute("src");
}

function setupImages() {
  const isInput = (t) => t === $("#input");
  const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  document.addEventListener("paste", (e) => {
    if (editable(e.target) && !isInput(e.target)) return;
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [...cd.items].filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter(Boolean);
    if (!files.length) return;
    if (cd.getData("text/plain")) return; // 文字もあるときは文字を貼る（表計算のコピーなど）
    e.preventDefault();
    addImages(files);
  });
  const chat = $("#chat");
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  chat.addEventListener("dragover", (e) => { if (hasFiles(e)) { e.preventDefault(); $(".box").classList.add("drag"); } });
  chat.addEventListener("dragleave", (e) => { if (!chat.contains(e.relatedTarget)) $(".box").classList.remove("drag"); });
  chat.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $(".box").classList.remove("drag");
    addImages([...e.dataTransfer.files]);
  });
  $("#attach").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-rm]");
    if (rm) { (S.attachBy[S.sel] || []).splice(+rm.dataset.rm, 1); renderAttach(); $("#input").focus(); return; }
    const im = e.target.closest("img");
    if (im) openLightbox(im.src);
  });
  for (const id of ["#log", "#live"]) {
    $(id).addEventListener("click", (e) => { const im = e.target.closest("img.uimg"); if (im) openLightbox(im.src); });
    $(id).addEventListener("error", (e) => {
      const im = e.target;
      if (im.matches && im.matches("img.uimg")) im.replaceWith(Object.assign(document.createElement("span"), { className: "uimg-miss", textContent: "画像（表示できない）" }));
    }, true);
  }
  $("#lightbox").addEventListener("click", closeLightbox);
}

// ---------------------------------------------------------------- 指示のキュー

function renderQueue() {
  const box = $("#queue");
  const run = S.run;
  const q = (run && run.queue) || [];
  box.hidden = !q.length;
  if (!q.length) { box.innerHTML = ""; return; }
  const running = run.state === "running";
  const note = !running ? (run.queue_note || "") : "";
  let h = `<div class="q-head"><span class="q-title">キュー ${q.length}件</span>`;
  h += note ? `<span class="q-note" title="${esc(note)}">${esc(note)}</span>` : `<span class="grow"></span>`;
  if (!running) h += `<button type="button" class="q-btn primary" data-q="resume">続きを送る</button>`;
  h += `<button type="button" class="q-btn" data-q="clear">すべて消す</button></div>`;
  q.forEach((it, i) => {
    const first = (it.text.split("\n").find((l) => l.trim()) || "").trim();
    const label = first || (it.images ? "（画像だけ）" : "");
    h += `<div class="q-item"><span class="q-n">${i + 1}</span><span class="q-t" title="${esc(it.text)}">${esc(label)}</span>`
      + (it.images && first ? `<span class="q-i">画像 ${it.images}</span>` : "")
      + `<button type="button" class="q-x" data-q="remove" data-id="${esc(it.id)}" aria-label="消す" title="消す">×</button></div>`;
  });
  box.innerHTML = h;
}

async function queueAct(act, id) {
  if (!S.sel) return;
  try {
    const r = await api("/api/queue", { sid: S.sel, act, id });
    if (S.run) S.run.queue = r.queue;
    renderQueue();
  } catch (e) { toast(e.message); }
}

// ---------------------------------------------------------------- 入力欄

function composerState() {
  const it = current();
  const job = jobOf(S.sel);
  const running = S.run && S.run.state === "running";
  // 送れないときだけ入力欄の薄い字で短く知らせる
  if (job) return { off: true, hint: "読むだけ", running };
  if (running) return { off: false, hint: "次の指示（Enter でキューに追加）", running };
  if (it && it.kind === "live" && it.status === "busy") return { off: true, hint: "作業中", running };
  return { off: false, hint: "", running };
}

const INPUT_HINT = "指示を入力（Enter で送信・Shift+Enter で改行）";
function updateComposer() {
  if (!S.sel) return;
  const c = composerState();
  $("#input").placeholder = c.hint || INPUT_HINT;
  $(".box").classList.toggle("disabled", c.off);
  $("#input").disabled = c.off;
  $("#btn-send").hidden = false;
  $("#btn-send").title = c.running ? "キューに追加（Enter）" : "送信（Enter）";
  $("#btn-send").setAttribute("aria-label", c.running ? "キューに追加" : "送信");
  $("#btn-stop").hidden = !c.running;
  renderQueue();
  $("#btn-send").disabled = c.off || S.sending || !($("#input").value.trim() || attached().length);
}

function autosize() {
  const t = $("#input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.4) + "px";
}

let draftTimer = 0;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    if (!S.sel) return;
    const v = $("#input").value;
    if (v) S.drafts[S.sel] = v; else delete S.drafts[S.sel];
    LS.set("drafts", S.drafts);
  }, 300);
}

async function send() {
  const text = $("#input").value.trim();
  const imgs = attached();
  if ((!text && !imgs.length) || !S.sel || S.sending) return;
  const c = composerState();
  if (c.off) return;
  S.sending = true;
  updateComposer();
  try {
    const r = await api("/api/send", { sid: S.sel, text, model: $("#model").value, effort: $("#effort").value,
                                       images: imgs.map(({ media_type, data }) => ({ media_type, data })) });
    $("#input").value = "";
    delete S.attachBy[S.sel];
    renderAttach();
    delete S.drafts[S.sel];
    LS.set("drafts", S.drafts);
    autosize();
    if (r.queued) { if (S.run) S.run.queue = r.queue; renderQueue(); }
    else if (r.mode === "fork") toast("分岐した新しい会話として送った");
    else { S.optimistic = { text, images: imgs.map((i) => i.url), at: Date.now() }; renderLive(); toBottom(); }
  } catch (e) {
    toast(e.message);
  } finally {
    S.sending = false;
    updateComposer();
  }
}

async function stop() {
  if (!S.sel) return;
  try { await api("/api/stop", { sid: S.sel }); } catch (e) { toast(e.message); }
}

// ---------------------------------------------------------------- 選ぶ・つなぐ

function connect() {
  if (S.es) S.es.close();
  const url = S.sel ? `/api/stream?sid=${encodeURIComponent(S.sel)}&offset=${S.offset}` : "/api/stream";
  const es = new EventSource(url);
  S.es = es;
  es.addEventListener("open", () => { S.esFails = 0; });
  es.addEventListener("sessions", (ev) => {
    S.data = JSON.parse(ev.data);
    renderList();
    renderHead();
    updateComposer();
  });
  es.addEventListener("entries", (ev) => {
    const d = JSON.parse(ev.data);
    S.offset = d.offset;
    Object.assign(S.meta, d.meta || {});
    if (!d.entries.length) return;
    S.entries.push(...d.entries);
    if (S.entries.length > 1200) { S.entries = S.entries.slice(-1000); S.truncated = true; }
    if (S.pending && d.entries.some((e) => e.k === "say" && e.text.trim().startsWith(S.pending.text.trim().slice(0, 30)))) S.pending = null;
    if (S.optimistic && d.entries.some((e) => e.k === "user" && e.text.trim() === S.optimistic.text.trim() && (e.images || 0) === (S.optimistic.images || []).length)) S.optimistic = null;
    renderLog();
    renderLive();
    renderHead();
  });
  es.addEventListener("run", (ev) => onRun(JSON.parse(ev.data)));
  es.addEventListener("reset", () => select(S.sel, true));
  es.onerror = () => {
    es.close();
    if (S.es !== es) return;
    S.esFails++;
    if (S.esFails === 4) toast("サーバーに繋がらない。claude-ade で開き直して");
    setTimeout(() => { if (S.es === es) connect(); }, Math.min(10000, 1000 * S.esFails));
  };
}

function onRun(r) {
  if (r.forked_to && r.key === S.sel && r.forked_to !== S.sel && r.state === "running") {
    toast("分岐した新しい会話に移った");
    select(r.forked_to);
    return;
  }
  if (r.sid !== S.sel && r.key !== S.sel) return;
  const prev = S.run;
  if (prev && prev.partial && !r.partial && r.state === "running") S.pending = { text: prev.partial, at: Date.now() };
  if (prev && prev.partial && r.state !== "running") S.pending = { text: prev.partial, at: Date.now() };
  const stateChanged = !prev || prev.state !== r.state;
  S.run = r;
  if (r.state !== "running") S.optimistic = null;
  renderQueue();
  renderLive();
  if (stateChanged) { renderLog(); renderHead(); updateComposer(); }
}

async function select(sid, keepState) {
  if (!sid) return;
  if (S.sel !== sid || !keepState) {
    S.open.clear();
    S.pending = null;
    S.optimistic = null;
    mdCache.clear();
  }
  S.sel = sid;
  LS.set("sel", sid);
  S.entries = []; S.offset = 0; S.meta = {}; S.truncated = false; S.run = null;
  $("#empty").hidden = true;
  $("#chat").hidden = false;
  $("#log").innerHTML = "";
  $("#live").innerHTML = "";
  renderList();
  renderHead();
  $("#input").value = S.drafts[sid] || "";
  autosize();
  renderAttach();
  try {
    const r = await api(`/api/transcript?sid=${encodeURIComponent(sid)}`);
    if (S.sel !== sid) return;
    S.entries = r.entries || [];
    S.offset = r.offset || 0;
    S.meta = r.meta || {};
    S.truncated = !!r.truncated;
    S.run = r.run || null;
  } catch (e) {
    if (S.sel !== sid) return;
    toast(e.message);
  }
  renderHead();
  renderLog(true);
  renderLive();
  updateComposer();
  connect();
  if (!$("#input").disabled) $("#input").focus();
}

function move(delta) {
  if (!S.order.length) return;
  let i = S.order.indexOf(S.sel);
  i = i < 0 ? 0 : (i + delta + S.order.length) % S.order.length;
  select(S.order[i]);
  const el = $(`#list .item[data-sid="${CSS.escape(S.order[i])}"]`);
  if (el) el.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------- 名前を変える

function startRename() {
  if (!S.sel) return;
  const t = $("#h-title"), inp = $("#h-title-edit");
  inp.value = t.textContent;
  t.hidden = true;
  inp.hidden = false;
  inp.focus();
  inp.select();
}
async function endRename(save) {
  const t = $("#h-title"), inp = $("#h-title-edit");
  if (inp.hidden) return;
  inp.hidden = true;
  t.hidden = false;
  if (!save) return;
  const name = inp.value.trim();
  try {
    await api("/api/rename", { sid: S.sel, name });
    t.textContent = name || t.textContent;
    toast(name ? "名前を変えた" : "名前を戻した");
  } catch (e) { toast(e.message); }
}

// ---------------------------------------------------------------- 右クリックのメニュー

let MENU = [];
function menuItems(sid) {
  const it = S.items.get(sid) || {};
  const job = jobOf(sid);
  const cwd = it.cwd || (sid === S.sel ? S.meta.cwd : "") || (job && job.cwd) || "";
  const agent = it.agent || (job && job.name) || "";
  const list = [
    { label: "名前を変える", act: () => (S.sel === sid ? startRename() : select(sid).then(startRename)) },
    "-",
    { label: "セッション ID をコピー", val: sid.slice(0, 8) + "…", act: () => copy(sid, "セッション ID") },
  ];
  if (agent) list.push({ label: "送り先の名前をコピー", val: agent, act: () => copy(agent, "送り先の名前") });
  list.push({ label: "続けるコマンドをコピー", val: "claude --resume", act: () => copy(`${cwd ? `cd ${JSON.stringify(cwd)} && ` : ""}claude --resume ${sid}`, "続けるコマンド") });
  if (cwd) list.push({ label: "フォルダのパスをコピー", val: short(cwd), act: () => copy(cwd, "フォルダのパス") });
  if (it.kind === "live") {
    list.push("-");
    list.push(it.archived ? { label: "Active に戻す", act: () => setArchived(sid, false) } : { label: "アーカイブ", act: () => setArchived(sid, true) });
  }
  if (canDelete(it)) {
    list.push("-");
    list.push({ label: "削除", danger: true, act: () => deleteSession(sid) });
  }
  return list;
}
function openMenu(sid, x, y, alignRight) {
  if (sid) showMenu(menuItems(sid), x, y, { alignRight });
}
function showMenu(items, x, y, { alignRight = false, above = false, kind = "session" } = {}) {
  const m = $("#menu");
  MENU = items;
  m.dataset.kind = kind;
  m.innerHTML = MENU.map((it, i) => (it === "-" ? "<hr>"
    : `<button type="button" role="menuitem" data-i="${i}"${it.danger ? ' class="danger"' : ""}><span>${esc(it.label)}</span>${it.val ? `<span class="val">${esc(it.val)}</span>` : ""}</button>`)).join("");
  m.hidden = false;
  const r = m.getBoundingClientRect();
  const left = alignRight ? x - r.width : x;
  const top = above ? y - r.height : y;
  m.style.left = Math.max(8, Math.min(left, innerWidth - r.width - 8)) + "px";
  m.style.top = Math.max(8, Math.min(top, innerHeight - r.height - 8)) + "px";
  const first = m.querySelector("button");
  if (first) first.focus();
}
function closeMenu() { $("#menu").hidden = true; }

// ---------------------------------------------------------------- 新しい会話

let folderList = [];
async function openNew() {
  const dlg = $("#dlg-new");
  dlg.hidden = false;
  const it = current();
  $("#n-folder").value = short((it && it.cwd) || S.meta.cwd || "") || "~";
  $("#n-name").value = "";
  $("#n-text").value = "";
  $("#n-model").value = $("#model").value;
  renderFolders();
  $("#n-text").focus();
  try {
    const r = await api("/api/folders");
    S.home = r.home || S.home;
    folderList = r.folders || [];
    renderFolders();
  } catch (e) { toast(e.message); }
}
function renderFolders() {
  const v = $("#n-folder").value.trim().toLowerCase();
  const cur = $("#n-folder").value.trim();
  const list = folderList.map(short).filter((f) => !v || f.toLowerCase().includes(v.replace(/^~\/?/, "")) || f.toLowerCase().startsWith(v)).slice(0, 40);
  $("#n-folders").innerHTML = list.map((f) => `<button type="button" class="${f === cur ? "sel" : ""}" data-folder="${esc(f)}">${esc(f)}</button>`).join("")
    || `<div class="list-empty">候補なし</div>`;
}
function closeNew() { $("#dlg-new").hidden = true; }
async function goNew() {
  const text = $("#n-text").value.trim();
  if (!text) { $("#n-text").focus(); toast("最初の指示を書いて"); return; }
  let cwd = $("#n-folder").value.trim() || "~";
  if (cwd.startsWith("~")) cwd = S.home + cwd.slice(1);
  $("#n-go").disabled = true;
  try {
    const r = await api("/api/new", { cwd, text, name: $("#n-name").value.trim(), model: $("#n-model").value });
    closeNew();
    S.optimistic = { text, at: Date.now() };
    await select(r.sid, true);
    S.optimistic = { text, at: Date.now() };
    renderLive();
  } catch (e) {
    toast(e.message);
  } finally {
    $("#n-go").disabled = false;
  }
}

// ---------------------------------------------------------------- 明るさ

const THEMES = ["auto", "light", "dark"];
const THEME_LABEL = { auto: "表示: Windows に合わせる", light: "表示: ライト", dark: "表示: ダーク" };
function applyTheme(t) {
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}
function settingsItems(theme, setTheme) {
  return THEMES.map((t) => ({ label: THEME_LABEL[t], val: t === theme ? "✓" : "", act: () => setTheme(t) }));
}

// ---------------------------------------------------------------- つなぎこみ

function wire() {
  $("#list").addEventListener("click", (e) => {
    const tg = e.target.closest("[data-toggle]");
    if (tg) {
      const k = tg.dataset.toggle;
      if (S.closed.has(k)) S.closed.delete(k); else S.closed.add(k);
      LS.set("closed", [...S.closed]);
      tg.parentElement.classList.toggle("closed");
      return;
    }
    const act = e.target.closest(".item-act");
    if (act) {
      const sid = act.closest(".item").dataset.sid;
      if (act.dataset.act === "delete") deleteSession(sid); else setArchived(sid, act.dataset.act === "archive");
      return;
    }
    const it = e.target.closest(".item");
    if (!it) return;
    if (!it.dataset.sid) { toast("このセッションの会話ファイルは分からない"); return; }
    select(it.dataset.sid);
  });
  $("#log").addEventListener("click", (e) => {
    const cp = e.target.closest(".copy");
    if (cp) { copy(cp.parentElement.querySelector("code").textContent, "コード"); return; }
    const row = e.target.closest(".tool-row");
    if (row) {
      const id = row.dataset.tool;
      const step = row.parentElement;
      if (S.open.has(id)) S.open.delete(id); else S.open.add(id);
      step.classList.toggle("open", S.open.has(id));
    }
  });
  $("#live").addEventListener("click", (e) => {
    const cp = e.target.closest(".copy");
    if (cp) copy(cp.parentElement.querySelector("code").textContent, "コード");
  });
  $("#scroller").addEventListener("scroll", () => { if (nearBottom()) $("#to-bottom").hidden = true; queuePin(); });
  $("#pin").addEventListener("click", () => {
    if (!pinFor) return;
    const sc = $("#scroller");
    sc.scrollTop += pinFor.getBoundingClientRect().top - sc.getBoundingClientRect().top - 12;
  });
  window.addEventListener("resize", queuePin);
  $("#to-bottom").addEventListener("click", toBottom);

  const input = $("#input");
  input.addEventListener("input", () => { autosize(); saveDraft(); updateComposer(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      send();
    }
  });
  setupImages();
  $("#queue").addEventListener("click", (e) => {
    const b = e.target.closest("[data-q]");
    if (b) queueAct(b.dataset.q, b.dataset.id || "");
  });
  $("#btn-send").addEventListener("click", send);
  $("#btn-stop").addEventListener("click", stop);
  $("#model").value = LS.get("model", "");
  $("#effort").value = LS.get("effort", "");
  $("#model").addEventListener("change", () => LS.set("model", $("#model").value));
  $("#effort").addEventListener("change", () => LS.set("effort", $("#effort").value));

  $("#h-title").addEventListener("click", startRename);
  $("#h-title-edit").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); endRename(true); }
    if (e.key === "Escape") endRename(false);
  });
  $("#h-title-edit").addEventListener("blur", () => endRename(true));
  // 右クリックのメニュー（一覧の行・見出し・⋯ ボタン）
  $("#list").addEventListener("contextmenu", (e) => {
    const it = e.target.closest(".item");
    if (!it) return;
    e.preventDefault();
    if (!it.dataset.sid) { toast("このセッションの会話ファイルは分からない"); return; }
    openMenu(it.dataset.sid, e.clientX, e.clientY);
  });
  $("#head").addEventListener("contextmenu", (e) => {
    if (!S.sel || e.target.closest("input")) return;
    e.preventDefault();
    openMenu(S.sel, e.clientX, e.clientY);
  });
  $("#btn-more").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!$("#menu").hidden) { closeMenu(); return; }
    const r = $("#btn-more").getBoundingClientRect();
    openMenu(S.sel, r.right, r.bottom + 4, true);
  });
  $("#menu").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-i]");
    if (!b) return;
    const item = MENU[Number(b.dataset.i)];
    closeMenu();
    if (item && item.act) item.act();
  });
  $("#menu").addEventListener("keydown", (e) => {
    const bs = [...$("#menu").querySelectorAll("button")];
    const i = bs.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); bs[(i - 1 + bs.length) % bs.length].focus(); }
  });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#menu") && !e.target.closest("#btn-more, #btn-settings")) closeMenu(); });
  window.addEventListener("blur", closeMenu);
  window.addEventListener("resize", closeMenu);
  $("#list").addEventListener("scroll", closeMenu);
  $("#scroller").addEventListener("scroll", closeMenu);

  const q = $("#q");
  q.addEventListener("input", () => { S.q = q.value; renderList(); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { q.value = ""; S.q = ""; renderList(); q.blur(); }
    if (e.key === "Enter" && S.order.length) { select(S.order[0]); }
  });

  $("#btn-new").addEventListener("click", openNew);
  $("#btn-new2").addEventListener("click", openNew);
  $("#dlg-new").addEventListener("click", (e) => {
    if (e.target === $("#dlg-new") || e.target.closest("[data-close]")) { closeNew(); return; }
    const f = e.target.closest("[data-folder]");
    if (f) { $("#n-folder").value = f.dataset.folder; renderFolders(); $("#n-text").focus(); }
  });
  $("#n-folder").addEventListener("input", renderFolders);
  $("#n-go").addEventListener("click", goNew);
  $("#n-text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); goNew(); }
  });

  $("#btn-account").addEventListener("click", startLogin);
  setInterval(() => document.querySelectorAll(".meter").forEach(setReset), 30000);
  $("#dlg-login").addEventListener("click", (e) => {
    if (e.target === $("#dlg-login") || e.target.closest("[data-close]")) closeLogin();
  });
  $("#lg-manual").addEventListener("click", () => {
    if (S.loginManual) window.open(S.loginManual, "_blank", "noopener");
    $("#lg-code-row").hidden = false;
    $("#lg-code").focus();
  });
  $("#lg-send").addEventListener("click", sendLoginCode);
  $("#lg-code").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) sendLoginCode(); });
  initSide();
  loadUsage();
  setInterval(() => { if (!document.hidden) loadUsage(); }, 60000);
  window.addEventListener("focus", () => loadUsage());

  let theme = LS.get("theme", "auto");
  applyTheme(theme);
  const setTheme = (t) => { theme = t; LS.set("theme", t); applyTheme(t); };
  $("#btn-settings").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!$("#menu").hidden && $("#menu").dataset.kind === "settings") { closeMenu(); return; }
    const r = $("#btn-settings").getBoundingClientRect();
    showMenu(settingsItems(theme, setTheme), r.left, r.top - 6, { above: true, kind: "settings" });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#lightbox").hidden) { closeLightbox(); return; }
    if (e.key === "Escape" && !$("#menu").hidden) { closeMenu(); return; }
    if (e.key === "Escape" && !$("#dlg-new").hidden) { closeNew(); return; }
    if (e.key === "Escape" && !$("#dlg-login").hidden) { closeLogin(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); setSideOpen($("#app").classList.contains("side-closed")); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setSideOpen(true); q.focus(); q.select(); return; }
    if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); move(-1); return; }
    if (e.altKey && e.key === "ArrowDown") { e.preventDefault(); move(1); return; }
    if (e.altKey && e.key.toLowerCase() === "n") { e.preventDefault(); openNew(); }
  });
  setInterval(tick, 1000);
}

async function boot() {
  wire();
  try {
    S.data = await api("/api/sessions");
    renderList();
  } catch (e) {
    toast(e.message);
  }
  const last = LS.get("sel", null);
  if (last && S.items.has(last)) select(last);
  else connect();
}

boot();
