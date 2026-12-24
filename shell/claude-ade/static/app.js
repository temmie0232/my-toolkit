"use strict";
// claude-ade の画面。左にセッション一覧、右に選んだセッションの会話と入力欄。
// サーバーとは /api/* と /api/stream（Server-Sent Events）だけでやりとりする。

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// 1会話モード（/?embed=1&sid=…）。メイン画面を分割したときの2枠目以降（panes.js）で、ADE 自身を iframe に開く。
// サイドバーを隠し、使用量などの取り直しを止める。最後に開いた会話・サイドバーの幅など、1枠目の画面の保存値は書き換えない
const EMBED = new URLSearchParams(location.search).get("embed") === "1";
if (EMBED) document.documentElement.classList.add("embed");
// 質問モード（/?embed=1&q=1）。サイドバーの「質問」ボタンで開く小窓（qwin.js）の中身。開くたびに ~/question で新しい会話を始める。
// 親の枠の仕組み（panes.js）には載らないので、会話は自分で SSE を張る。下書き・前回のフォルダなど、メイン画面の保存値は触らない
const QMODE = EMBED && new URLSearchParams(location.search).get("q") === "1";
const Q_FOLDER = "~/question";
if (QMODE) document.documentElement.classList.add("qmode");
const LS_MAIN_ONLY = new Set(["sel", "sideOpen", "sideW", "panes"]);
const LS = {
  get(k, d) { try { const v = localStorage.getItem("ade:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { if (EMBED && LS_MAIN_ONLY.has(k)) return; try { localStorage.setItem("ade:" + k, JSON.stringify(v)); } catch { /* 保存できなくても動く */ } },
};
// 1会話モードから、枠を並べている親の画面へ知らせる（panes.js が受ける）
function toParent(msg) { if (EMBED && parent !== window) parent.postMessage({ ade: 1, ...msg }, location.origin); }

const S = {
  data: null,          // /api/sessions の中身
  items: new Map(),    // sid -> 一覧の1行
  order: [],           // 一覧に出ている順（Alt+↑↓ 用）
  sel: null,
  entries: [], offset: 0, meta: {}, truncated: false,
  run: null,           // 選んでいるセッションの返答の様子
  pending: null,       // 返答が会話ファイルに載るまで残す途中の文
  attachBy: {},        // sid -> 入力欄に貼った画像 [{media_type, data, url}]
  optimistic: [],      // 送った直後の自分の発言（会話ファイルに載るまで仮に出す。返答中に続けて送ると複数になる）
  es: null, esFails: 0,
  seen: LS.get("seen", {}),
  shelved: LS.get("shelved", {}),  // sid -> 手でアーカイブした時刻。その後に動きがなければ Archive のまま
  kept: LS.get("kept", {}),        // sid -> 手で Active に戻した時刻。そこから12時間は Active
  drafts: LS.get("drafts", {}),
  open: new Set(),
  closed: new Set(LS.get("closed", [])),
  hidden: LS.get("hidden", {}),                  // 会話の sid（ジョブは "job:<id>"）-> 非表示にした時刻。その後に動きがあれば出てくる
  hiddenEntries: [],                             // 非表示にしてある行（設定の「非表示を見る」で出す。一覧の描き直しのたびに作る）
  grpRows: new Map(),                            // "セクション:プロジェクト" -> { name, rows }（フォルダごとの操作用）
  grpClosed: new Set(LS.get("grpClosed", [])),
  grpOrder: LS.get("grpOrder", []),
  splitOpts: LS.get("splitOpts", {}),           // 分担先のモデル・effort。{ subagent: { model, effort }, session: { model, effort } }（空は「スキルに任せる」）
  inboxAt: new Map(),                           // 玉に入った時刻（並びを変えないため）。sid -> 秒
  peek: "",                                     // 玉に載せていて、左の一覧で光らせているセッション             // プロジェクトの並び（固定）。キーの配列
  treeOpen: new Set(LS.get("treeOpen", [])),   // 手で開いた親子の木（会話の ID）
  treeShut: new Set(LS.get("treeShut", [])),   // 手で畳んだ親子の木。どちらでもなければ、子が動いているときだけ開く  // 折りたたんだプロジェクト（"セクション:プロジェクト"）
  grpOpen: new Set(),                           // 「さらに N 件」で全部出しているプロジェクト（保存しない）
  per: LS.get("perGroup", 10),                  // プロジェクトごとに最初に出す件数
  qImgBad: new Set(),                           // サムネイルを取れなかった待ちの id（以降は「画像 N」の文字で出す）
  sending: false,
  home: "",
};
const mdCache = new Map();

// ---------------------------------------------------------------- 小物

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
// 状態の色は3つだけ: オレンジ＝作業中（返答中・確認待ちも含む）、緑＝終わっていて未読、グレー＝終わっていて既読（サブエージェントは緑にならない）
const WORKING = new Set(["busy", "run", "waiting"]);
const JOB_WORKING = new Set(["working", "running", "blocked"]);
// 一覧の Active は今の作業の中心だけ。作業中・確認待ち・返答中のもの、または最後の動きからこの時間以内のもの。それ以外は Archive
const JOB_ACTIVE = new Set(["working", "running", "blocked"]);
const FRESH_SEC = 12 * 3600;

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
  const fail = (m) => Object.assign(new Error(m), { status: r.status });
  if (r.status === 403) throw fail("合言葉が切れた。claude-ade で開き直して");
  if (!r.ok) throw fail(j.error || `失敗した（${r.status}）`);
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
  if (!open) closeTodoNote(false);   // サイドバーと一緒に、Todo のメモの吹き出しも閉じる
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
    document.querySelectorAll("#m-5h, #m-7d").forEach((m) => m.classList.toggle("stale", !!u.error));
    S.claudeModel = u.claude_model || "";
    S.claudeEffort = u.claude_effort || "";
    S.localModel = u.local_model || null;
    syncLocalOption();
    const b = $("#btn-account");
    $("#acc-email").textContent = u.email || "";
    b.classList.toggle("has-email", !!u.email);
    b.setAttribute("aria-label", u.email ? `アカウントを切り替える（今: ${u.email}）` : "アカウントを切り替える");
  } catch { /* 取れないときは前の表示のまま */ }
}

// ローカルモデルのサーバーの空き。設定が無い・サーバーが対応していないときは行ごと出さない
async function loadLocalLoad() {
  const el = $("#m-local");
  let d;
  try { d = await api("/api/local-load"); } catch { return; }   // 取れないときは前の表示のまま（古い server.py なら出ないまま）
  if (d.error && !el.hidden) { el.classList.add("stale"); el.setAttribute("aria-label", `${d.model}: つながらない`); return; }
  el.hidden = !d.total;
  if (el.hidden) return;
  const full = d.busy >= d.total, mine = d.mine ?? d.busy;   // mine: この PC の分。左から自分・ほかの人の順に塗る
  el.classList.remove("stale");
  el.classList.toggle("warn", full && !d.waiting);
  el.classList.toggle("crit", d.waiting > 0);
  el.querySelector(".m-l").textContent = d.model;
  el.querySelector(".m-slots").innerHTML = Array.from({ length: d.total }, (_, i) => `<i class="${i < mine ? "on" : i < d.busy ? "on other" : ""}"></i>`).join("");
  el.querySelector(".m-v").textContent = `${d.busy}/${d.total}`;
  el.querySelector(".m-reset").textContent = d.waiting ? `/ 待ち${d.waiting}` : "";
  el.setAttribute("aria-label", `${d.model} ${d.total}枠中${d.busy}枠を使用中${d.mine == null ? "" : `（自分${d.mine}・ほかの人${d.busy - d.mine}）`}${d.waiting ? `・待ち${d.waiting}件` : ""}`);
}

let loginTimer = 0;
function loginMsg(text, { busy = false, err = false } = {}) {
  const m = $("#lg-msg");
  m.className = `lg-msg ${err ? "err" : ""}`;
  m.innerHTML = (busy ? '<span class="spark-spin" aria-hidden="true">✻</span>' : "") + `<span>${esc(text)}</span>`;
}

async function startLogin() {
  // ログインの画面はサーバーが Chrome に渡して、今使っている窓の新しいタブで開く（opened）。
  // 渡せなかったときだけここで開く（押してから時間がたつとポップアップを止められることがある）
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
    if (!r.opened) window.open(r.url, "_blank", "noopener");
    loginMsg("ブラウザでログインしてね", { busy: true });
    clearInterval(loginTimer);
    loginTimer = setInterval(pollLogin, 1500);
  } catch (e) {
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

// 一時フォルダ（/tmp・/var/tmp）で動いている会話は一覧に出さない（サブエージェントの作業場などが出たり消えたりしてうるさいため）。
// ホームがその下にある環境は除く。ADE で作った会話と、今開いている会話は隠さない
function isTempCwd(cwd) {
  if (!cwd) return false;
  const home = S.home || "";
  if (home && (cwd === home || cwd.startsWith(home + "/"))) return false;
  return /^\/(var\/)?tmp(\/|$)/.test(cwd);
}
function visibleData(d) {
  const mine = new Set(d.ade || []);
  const keep = (x) => !isTempCwd(x.cwd) || mine.has(x.sessionId) || (!!S.sel && x.sessionId === S.sel);
  return { ...d, live: d.live.filter(keep), recent: d.recent.filter(keep), jobs: (d.jobs || []).filter(keep) };
}

function buildItems() {
  const d = visibleData(S.data);
  const names = d.names || {};
  const runs = d.runs || {};
  const ours = new Set(Object.values(runs).filter((r) => r.state === "running").map((r) => r.sid));
  const adePids = new Set(d.ade_pids || []);
  const items = new Map();
  for (const s of d.live) {
    // この画面の claude（返答中・待機中とも）は、ほかで開いているセッションではなくこの画面の会話として出す
    const own = adePids.has(s.pid);
    const mine = own || ours.has(s.sessionId);
    // 表示は人が読む名前（付けた名前 → /rename 等 → 自動の題名 → 最初の指示）。送り先の名前（derived）は最後の手段
    const display = names[s.sessionId] || (s.nameSource && s.nameSource !== "derived" ? s.name : "") || s.title || s.first || s.name;
    items.set(s.sessionId, {
      sid: s.sessionId, kind: mine ? "recent" : "live", own, name: display, agent: s.name, title: s.title, pid: s.pid,
      cwd: s.cwd, start_cwd: s.start_cwd, status: s.status, updated: s.updated, rss: s.rss, entry: s.entry, bg: s.kind === "bg",
      last_user: s.last_user, last_assistant: s.last_assistant,
    });
  }
  const jobSids = new Set((d.jobs || []).map((j) => j.sessionId).filter(Boolean));
  const jobBySid = new Map((d.jobs || []).filter((j) => j.sessionId).map((j) => [j.sessionId, j]));
  for (const r of d.recent) {
    if (items.has(r.sessionId) || jobSids.has(r.sessionId)) continue;
    items.set(r.sessionId, {
      sid: r.sessionId, kind: "recent", name: names[r.sessionId] || r.title, cwd: r.cwd, start_cwd: r.start_cwd, status: "done",
      updated: r.updated, entry: r.entry, last_user: r.last_user, last_assistant: r.last_assistant,
    });
  }
  for (const [k, r] of Object.entries(runs)) {
    const sid = r.sid || k;
    if (!items.has(sid)) items.set(sid, { sid, kind: "recent", name: names[sid] || "新しい会話", cwd: "", status: "done", updated: r.started });
  }
  for (const [sid, it] of items) {
    const r = runs[sid];
    if (r && r.state === "running") { it.status = r.prompt ? "waiting" : "run"; it.activity = r.activity; it.updated = Math.max(it.updated || 0, r.started); }
    it.ade = (d.ade || []).includes(sid);
    // バックグラウンドのセッションは開いているセッションとジョブの両方に載る。一覧は1行にして、確認待ちだけジョブ側の情報を足す
    const jb = jobBySid.get(sid);
    if (it.kind === "live" && jb && jb.state === "blocked" && it.status === "idle") { it.status = "waiting"; it.needs = jb.needs || ""; }
    // 手でアーカイブしたものは、そのプロセスが続くあいだ Archive のまま（開き直したら元に戻る）
    const ap = (d.archived || {})[sid];
    // 閉じた会話は画面に覚えた時刻で決める（その後に動きがあれば Archive から出る）
    const shelved = S.shelved[sid] || 0;
    it.manual = it.kind === "live" ? !!ap && Number(ap) === Number(it.pid) : shelved > 0 && (it.updated || 0) <= shelved;
    // Active は作業の中心だけ。作業中・確認待ち・返答中か、最近まで動いていたもの。ジョブが完了・停止・失敗した会話と、しばらく動いていないものは Archive。
    // 手で Active に戻したものは、動きがなければその時刻から数える（完了したジョブの会話でも戻せる）
    const finished = !!jb && ["done", "stopped", "failed"].includes(jb.state);
    const working = it.status === "busy" || it.status === "waiting" || it.status === "run";
    const kept = S.kept[sid] || 0;
    const touched = kept > (it.updated || 0);
    const fresh = Date.now() / 1000 - Math.max(it.updated || 0, kept) < FRESH_SEC;
    it.active = !it.manual && (working || (touched ? fresh : !finished && fresh));
    it.archived = !it.active;
  }
  return items;
}

function dotClass(working, unread, asking = false) {
  return working ? (asking ? "work asking" : "work") : unread ? "fresh" : "read";   // 確認待ちはオレンジの輪（真ん中が抜ける）
}
// 未読＝最後に開いたあとで動きがあった（開いている会話は既読）。初めて見たものは既読から始める
function isUnread(key, updated) {
  return !!key && key !== S.sel && !!S.seen[key] && (updated || 0) > S.seen[key] + 1;
}

// 子を持つ行の開閉の印。押すと開閉だけして、会話は開かない
function twistHTML(sid, twist, n) {
  if (!twist) return "";
  return `<span class="twist ${twist}" data-twist="${esc(sid)}"><svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M3.5 2 7 5 3.5 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
}
const depthStyle = (depth) => (depth ? ` data-d="${Math.min(depth, 4)}"` : "");  // 深さは CSS の [data-d] で（インラインの style は CSP で使えない）

// 子の行の右端の小さな札。子セッション（別に動いている claude）とサブエージェント（会話の中の Agent）と分岐を見分ける
const KIND_TAG = { session: ["セッション", "子セッション（別に動いている claude）"], sub: ["サブ", "サブエージェント（親の会話の中で動く Agent）"], fork: ["分岐", "ADE で分岐した会話"] };
function kindTag(kind) {
  const k = KIND_TAG[kind];
  return k ? `<span class="kind-tag ${kind}" aria-label="${k[1]}">${k[0]}</span>` : "";
}

function itemHTML(it, extra = "", depth = 0, twist = "", n = 0, tkey = "", kidAsk = false, kidDots = "", kidBusy = false) {
  // kidAsk: 畳んだ親の子（孫まで）が確認待ち。親の点も確認待ちの輪にして、畳んだままでも気づけるようにする
  // kidBusy: 畳んだ親の子（サブエージェント含む）が作業中。親自身が止まっていても親の点をオレンジにする（右の子の点と合わせて「下で動いている」と分かる）
  const selfWorking = WORKING.has(it.status);
  const working = selfWorking || kidAsk || kidBusy;
  const unread = !working && isUnread(it.sid, it.updated);
  // 一覧は題名だけ（マウスを載せても説明は出さない）
  return `<button class="item ${it.sid === S.sel ? "active" : ""} ${unread ? "unread" : ""} ${twist ? "has-kids" : ""} ${extra}"${depthStyle(depth)} data-sid="${esc(it.sid)}">
    ${twistHTML(tkey || it.sid, twist, n)}<span class="dot ${dotClass(working, unread, it.status === "waiting" || kidAsk)}"></span><span class="item-name">${esc(it.name)}</span>${kidDots}${depth ? kindTag((S.data?.forks || {})[it.sid] ? "fork" : "session") : ""}${actsHTML(it)}
  </button>`;
}

// 畳んだ親の行に出す、子の状態の点（子セッション・サブエージェントを1本1点。橙＝作業中、輪＝確認待ち、緑＝未読、灰＝止まっている）。
// 多いときは点をやめて「動いている数/全部」にする。rows は { busy, ask, unread } の配列
const KID_DOTS_MAX = 6;
function kidDotsHTML(rows) {
  if (!rows.length) return "";
  const busy = rows.filter((r) => r.busy || r.ask).length, ask = rows.filter((r) => r.ask).length;
  const label = `子 ${rows.length} 本${busy ? `（作業中 ${busy}${ask ? `、うち確認待ち ${ask}` : ""}）` : "（すべて止まっている）"}`;
  if (rows.length > KID_DOTS_MAX) {
    return `<span class="kid-dots many" role="img" aria-label="${label}"><span class="dot ${dotClass(busy > 0, false, busy > 0 && busy === ask)}"></span><span class="kid-n">${busy}/${rows.length}</span></span>`;
  }
  return `<span class="kid-dots" role="img" aria-label="${label}">${rows.map((r) => `<span class="dot ${dotClass(r.busy || r.ask, r.unread, r.ask)}"></span>`).join("")}</span>`;
}

// サブエージェントの行。押すと中身を読める（読むだけ）
function subHTML(a, depth) {
  const tip = [a.type, a.model].filter(Boolean).join(" · ");
  return `<button class="item child sub ${a.sel === S.sel ? "active" : ""}"${depthStyle(depth)} data-sid="${esc(a.sel)}">
    <span class="dot ${dotClass(a.running, false)}"></span><span class="item-name">${esc(a.desc)}</span>${kindTag("sub")}
  </button>`;
}

// 止まったサブエージェントを2本以上まとめた1行。文字は出さず下向きの矢印だけ（開くと上向き）。行のどこを押しても開閉（キーは "subs:親の会話ID"）
function subPackHTML(n, key, open, depth) {
  return `<button class="item child sub sub-pack ${open ? "open" : ""}"${depthStyle(depth)} data-twist="${esc(key)}" aria-expanded="${open}" aria-label="止まっているサブエージェント ${n} 本を${open ? "畳む" : "開く"}">
    <svg class="pack-chev" viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>`;
}

const ICON = {
  unarchive: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M10 15V6M6 9.5 10 5.5l4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  archive: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><rect x="3" y="4" width="14" height="4" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4.5 8v6.5a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5V8M8.5 11h3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  delete: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M4 6h12M8 6V4.5h4V6M5.5 6l.7 9.6a1.5 1.5 0 0 0 1.5 1.4h4.6a1.5 1.5 0 0 0 1.5-1.4L14.5 6M8.5 9v5M11.5 9v5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  hide: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M1.8 10S5 4.8 10 4.8 18.2 10 18.2 10 15 15.2 10 15.2 1.8 10 1.8 10z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="10" cy="10" r="2.3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M3.8 3.8l12.4 12.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  show: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M1.8 10S5 4.8 10 4.8 18.2 10 18.2 10 15 15.2 10 15.2 1.8 10 1.8 10z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="10" cy="10" r="2.3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`,
};
// マウスを載せたときのボタン。どの会話でもアーカイブ／Active に戻せる（返答中と、元の会話の下に並ぶ分岐は除く）。削除は閉じた会話だけ
function canArchive(it) {
  return !!it && !it.nested && it.status !== "run";
}
function actsHTML(it) {
  const acts = [];
  if (it.hidden) { if (!it.nested) acts.push(["show", "表示に戻す", ""]); }
  else {
    if (canArchive(it)) acts.push(it.archived ? ["unarchive", "Active に戻す", ""] : ["archive", "アーカイブ", ""]);
    if (canHide(it)) acts.push(["hide", "非表示", ""]);
  }
  if (canDelete(it)) acts.push(["delete", "削除", " danger"]);
  return actsMarkup(acts);
}
function actsMarkup(acts) {
  return acts.length ? `<span class="item-acts">${acts.map(([k, t, c]) => `<span class="item-act${c}" data-act="${k}" aria-label="${t}">${ICON[k]}</span>`).join("")}</span>` : "";
}
// 一覧から隠すだけ（ファイルはそのまま）。Archive にあるものだけ。元の会話の下の分岐は元の会話と一緒に動く
function canHide(it) {
  return !!it && !it.nested && !!it.archived && it.status !== "run";
}

// 消せるのは Archive にある閉じた会話だけ（普段はアーカイブ、いらないと決めたものだけ削除、の2段階）。
// 開いているセッション・返答中は、プロセスが同じファイルに書き続けるので消せない
function canDelete(it) {
  return !!it && it.kind === "recent" && it.status !== "run" && !!it.archived;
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
// 非表示は画面に覚えた時刻で決める（その後に動きがあれば出てくる）。戻す操作は元の状態に書き戻す
function setHidden(keys, on, msg) {
  const t = Date.now() / 1000;
  const before = keys.map((k) => [k, S.hidden[k]]);
  const save = () => { LS.set("hidden", S.hidden); renderList(); };
  for (const k of keys) { if (on) S.hidden[k] = t; else if (S.hiddenEntries.some((e) => e.hkey === k && isTemp(e.p.path))) S.hidden[k] = -1; else delete S.hidden[k]; }
  for (const k of Object.keys(S.hidden)) if (S.hidden[k] > 0 && t - S.hidden[k] > 30 * 86400) delete S.hidden[k];
  save();
  if (!on) { toast(msg || "表示に戻した"); return; }
  toast(msg || "非表示にした", { label: "元に戻す", act: () => { for (const [k, v] of before) { if (v == null) delete S.hidden[k]; else S.hidden[k] = v; } save(); } });
}
function confirmDialog(title, body, ok = "削除") {
  return new Promise((resolve) => {
    const d = $("#dlg-confirm");
    $("#cf-title").textContent = title;
    $("#cf-body").textContent = body;
    $("#cf-ok").textContent = ok;
    const done = (v) => { d.hidden = true; d.removeEventListener("click", onClick); d._cancel = null; resolve(v); };
    const onClick = (e) => {
      if (e.target === d || e.target.closest("[data-cancel]")) done(false);
      else if (e.target.closest("#cf-ok")) done(true);
    };
    d.addEventListener("click", onClick);
    d._cancel = () => done(false);
    d.hidden = false;
    d.querySelector("[data-cancel]").focus();  // 既定は「やめる」（うっかり Enter で消さない）
  });
}
// フォルダ見出しの操作（Archive だけ）。非表示は中の全部、削除は閉じた会話だけ（開いているものとジョブは残る）
async function groupAct(id, a) {
  const g = S.grpRows.get(id);
  if (!g) return;
  if (a === "hide") { setHidden(g.rows.map((e) => e.hkey), true, `「${g.name}」の ${g.rows.length} 件を非表示にした`); return; }
  if (a === "show") { setHidden(g.rows.map((e) => e.hkey), false, `「${g.name}」の ${g.rows.length} 件を表示に戻した`); return; }
  const sids = [...new Set(g.rows.flatMap((e) => e.del))];
  const kept = g.rows.filter((e) => !e.del.length).length;
  if (!sids.length) { toast("消せる会話がない"); return; }
  if (!(await confirmDialog(`「${g.name}」の会話を削除`, `${sids.length} 件の会話を削除する。${kept ? `\n開いている会話・ジョブ ${kept} 件は残る。` : ""}`))) return;
  const done = [];
  let failed = "";
  for (const sid of sids) {
    try { await api("/api/delete", { sid }); done.push(sid); } catch (e) { failed = e.message; }
  }
  if (done.includes(S.sel)) clearSel();
  const msg = `${done.length} 件を削除した${failed ? `（${sids.length - done.length} 件は失敗: ${failed}）` : ""}`;
  if (!done.length) { toast(msg); return; }
  toast(msg, { label: "元に戻す", act: async () => {
    for (const sid of done) { try { await api("/api/restore", { sid }); } catch { /* 戻せないものは飛ばす */ } }
    toast("元に戻した");
  } });
}
function clearSel() {
  endNewChat();
  S.sel = "";
  LS.set("sel", "");
  S.entries = []; S.offset = 0; S.meta = {}; S.run = null; S.cprompt = null; S.pending = null; S.optimistic = [];
  $("#chat").hidden = true;
  $("#empty").hidden = false;
  $("#pin").hidden = true;
  renderList();
  connect();
}

// 手でアーカイブ／Active に戻した時刻を画面に覚える（未読の印と同じ持ち方）。開いているセッションのアーカイブだけは、
// プロセスが変わったら元に戻るようにサーバーが覚える
async function setArchived(sid, on) {
  const it = S.items.get(sid);
  if (!it) return;
  try {
    // この画面の claude はアーカイブでプロセスも閉じる（VSCode でタブを閉じるのと同じ）
    if ((it.kind === "live" || it.own) && (on || it.manual)) {
      await api("/api/archive", { sid, archived: on });
      const a = (S.data.archived = S.data.archived || {});
      if (on) a[sid] = it.pid; else delete a[sid];
    }
    const t = Date.now() / 1000;
    // この画面の claude は閉じるときに会話ファイルへ書く。Windows と WSL の時計のずれも見て少し先の時刻で覚える
    if (on) { if (it.kind !== "live") S.shelved[sid] = t + (it.own ? 5 : 0); delete S.kept[sid]; }
    else { S.kept[sid] = t; delete S.shelved[sid]; }
    for (const m of [S.shelved, S.kept]) for (const k of Object.keys(m)) if (t - m[k] > 8 * 86400) delete m[k];
    LS.set("shelved", S.shelved);
    LS.set("kept", S.kept);
    renderList();
    toast(on ? "アーカイブした" : "Active に戻した");
  } catch (e) { toast(e.message); }
}

function jobHTML(j, child = true, acts = false, depth = 0, twist = "", n = 0, tkey = "") {
  const sid = j.sessionId || "";
  const working = JOB_WORKING.has(j.state);
  return `<button class="item ${child ? "child" : ""} ${twist ? "has-kids" : ""} ${sid && sid === S.sel ? "active" : ""}"${depthStyle(child ? depth || 1 : 0)} data-sid="${esc(sid)}" data-job="${esc(j.id)}">
    ${twistHTML(tkey, twist, n)}<span class="dot ${dotClass(working, !working && isUnread(sid, j.updated), j.state === "blocked")}"></span><span class="item-name">${esc(j.name)}</span>${child ? kindTag("session") : ""}${acts ? actsMarkup([j.hidden ? ["show", "表示に戻す", ""] : ["hide", "非表示", ""]]) : ""}
  </button>`;
}

function section(key, title, count, body) {
  const closed = S.closed.has(key);
  return `<div class="sec ${closed ? "closed" : ""}" data-sec="${key}">
    <div class="sec-title" data-toggle="${key}"><span class="chev">▾</span><span>${esc(title)}</span>${count ? `<span class="count">${count}</span>` : ""}</div>
    <div class="sec-body">${body}</div></div>`;
}

const PLUS_SVG = '<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
// 一時フォルダ（/tmp など）。作業の途中で cd しただけの会話や、試験用の使い捨ての会話がここに入る
const isTemp = (p) => /^\/(?:var\/)?tmp(?:\/|$)/.test(p || "");
// 一覧のプロジェクトを決めるフォルダ。会話が始まった場所を使う（作業中に cd した先や、立ち上げ直したフォルダでは決めない）。
// 始まった場所が一時フォルダか分からないときだけ、いまのフォルダを使う
const placeOf = (it) => (it.start_cwd && !isTemp(it.start_cwd) ? it.start_cwd : it.cwd);

// 会話のフォルダからプロジェクトを決める。~/project/<名前>/ の下は名前ごと（ワークツリーも同じ名前に入る）、
// ほかのホーム下は一番上のフォルダ、ホームの外はそのフォルダ。フォルダが分からないものは「その他」
function projectOf(cwd) {
  const home = S.home;
  if (!cwd) return { key: "", name: "その他", path: "" };
  if (home && cwd === home) return { key: "~", name: "~", path: home };
  if (home && cwd.startsWith(home + "/")) {
    const seg = cwd.slice(home.length + 1).split("/").filter(Boolean);
    const parts = seg.slice(0, seg[0] === "project" && seg[1] ? 2 : 1);
    return { key: parts.join("/"), name: parts[parts.length - 1], path: `${home}/${parts.join("/")}` };
  }
  const path = cwd.replace(/\/+$/, "") || "/";
  return { key: path, name: path.split("/").pop() || "/", path };
}
// 一覧を描き直すとボタンが作り直されるので、キーボードで開閉したときのために同じボタンへフォーカスを戻す
function refocus(attr, val) {
  for (const b of document.querySelectorAll(`#list [${attr}], #hd-list [${attr}]`)) if (b.getAttribute(attr) === val) { b.focus({ preventScroll: true }); break; }
}
function perGroup() {
  const n = Math.round(Number(S.per));
  return n >= 3 && n <= 30 ? n : 10;
}
// プロジェクトの並びは固定。動きの新しさでは並べ替えない。初めて見たプロジェクトだけ先頭に足して、順番を覚えておく
// （Active・Archive・非表示の全部を一度に見て足す。セクションごとに足すと、先に描いたほうが下になる）
function registerGroups(entries) {
  const seen = new Map();
  for (const e of entries) seen.set(e.p.key, Math.max(seen.get(e.p.key) || 0, e.t));
  const fresh = [...seen].filter(([k]) => !S.grpOrder.includes(k)).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  if (!fresh.length) return;
  S.grpOrder = [...fresh, ...S.grpOrder].slice(0, 300);
  LS.set("grpOrder", S.grpOrder);
}
function groupOrder(groups) {
  const rank = new Map(S.grpOrder.map((k, i) => [k, i]));
  return [...groups.values()].sort((a, b) => (rank.get(a.p.key) ?? 1e9) - (rank.get(b.p.key) ?? 1e9));
}
// 1つのセクションの中身をプロジェクトの見出しで分ける。entries は { t: 新しさ, p: プロジェクト, n: 数える行数, sids, html() }
// 見出しの中は新しい順に最初の N 件だけ出し、選んでいる会話は N 件の外でも隠さない
function groupedHTML(secKey, entries, acts = false) {
  const groups = new Map();
  for (const e of entries) {
    if (!groups.has(e.p.key)) groups.set(e.p.key, { p: e.p, t: 0, n: 0, rows: [] });
    const g = groups.get(e.p.key);
    g.rows.push(e);
    g.n += e.n;
    g.t = Math.max(g.t, e.t);
  }
  const lim = perGroup();
  let html = "";
  for (const g of groupOrder(groups)) {
    const id = `${secKey}:${g.p.key}`;
    const folded = S.grpClosed.has(id);
    const all = S.grpOpen.has(id);
    let body = "";
    if (!folded) {
      g.rows.sort((a, b) => b.t - a.t);
      const shown = all ? g.rows : g.rows.filter((e, i) => i < lim || (S.sel && e.sids.includes(S.sel)));
      for (const e of shown) body += e.html();
      const rest = g.rows.length - shown.length;
      if (rest > 0) body += `<button type="button" class="more" data-more="${esc(id)}">さらに ${rest} 件</button>`;
      else if (S.grpOpen.has(id) && g.rows.length > lim) body += `<button type="button" class="more" data-more="${esc(id)}">少なく表示</button>`;
    }
    S.grpRows.set(id, { name: g.p.name, rows: g.rows });
    const gacts = acts ? actsMarkup([acts === "hidden" ? ["show", "表示に戻す", ""] : ["hide", "非表示", ""], ...(g.rows.some((e) => e.del.length) ? [["delete", "フォルダの会話を削除", " danger"]] : [])]).replace("item-acts", "grp-acts") : "";
    html += `<div class="grp ${folded ? "closed" : ""}">
      <button type="button" class="grp-title ${acts ? "has-acts" : ""}" data-grp="${esc(id)}" aria-expanded="${folded ? "false" : "true"}"><span class="chev">▾</span><span class="grp-name">${esc(g.p.name)}</span>${acts === "hidden" || !g.p.path ? `<span class="count">${g.n}</span>` : `<span class="grp-new" role="button" data-new="${esc(g.p.path)}" aria-label="${esc(g.p.name)} で新しい会話">${PLUS_SVG}</span>`}${gacts}</button>
      <div class="grp-body">${body}</div></div>`;
  }
  return html;
}

// 非表示にした会話を、Archive と同じようにプロジェクトのフォルダごとに分けて出す。設定の「非表示を見る」から開く
function renderHidden() {
  const n = S.hiddenEntries.length;
  $("#st-hid").disabled = !n;
  $("#st-hid-n").textContent = n ? `${n} 件` : "なし";
  const dlg = $("#dlg-hidden");
  if (dlg.hidden) return;
  $("#hd-n").textContent = n || "";
  const list = $("#hd-list");
  const top = list.scrollTop;
  const rows = S.hiddenEntries.slice().sort((a, b) => b.t - a.t);
  list.innerHTML = groupedHTML("hidden", rows, "hidden") || `<div class="list-empty">非表示にした会話はない</div>`;
  list.scrollTop = top;
}
function openHidden() {
  if (!S.hiddenEntries.length) return;
  closeSettings();
  $("#dlg-hidden").hidden = false;
  renderList();
  $("#dlg-hidden [data-close]").focus();
}
function closeHidden(refocus = true) {
  $("#dlg-hidden").hidden = true;
  if (refocus) $("#btn-settings").focus();
}

function renderList() {
  if (!S.data) return;
  S.home = S.data.home || S.home;
  const d = visibleData(S.data);
  S.items = buildItems();
  // 初めて見るセッションは「今の時刻まで見た」ことにする（全部が未読にならないように）
  let seenChanged = false;
  // 会話とジョブは同じ S.seen で未読を数える（キーは会話 ID）。サブエージェントは未読扱いしないので入れない
  const seenAll = new Map();
  for (const it of S.items.values()) seenAll.set(it.sid, it.updated || 0);
  for (const j of d.jobs || []) if (j.sessionId && !seenAll.has(j.sessionId)) seenAll.set(j.sessionId, j.updated || 0);
  for (const [k, u] of seenAll) {
    if (!S.seen[k]) { S.seen[k] = u || 1; seenChanged = true; }
  }
  // 開いている会話は既読にする。値が進んだときだけ書く（前は一覧を描くたびに毎回 localStorage へ書いていた）
  // 画面が隠れている（最小化など）間は既読にしない。そのあいだに終わった返答を、小窓（AdeOverlay.exe）で未読として出すため
  if (S.sel && seenAll.has(S.sel) && !document.hidden) {
    const u = seenAll.get(S.sel) || 0;
    if (u > (S.seen[S.sel] || 0)) { S.seen[S.sel] = u; seenChanged = true; }
  }
  // 一覧から消えて8日たったものは落とす（剪定しないと使うほど増え、書くたびに重くなる）。1日1回
  const nowS = Date.now() / 1000;
  if (nowS - (S.seenPruned || 0) > 86400) {
    S.seenPruned = nowS;
    for (const k of Object.keys(S.seen)) if (!seenAll.has(k) && S.seen[k] < nowS - 8 * 86400) { delete S.seen[k]; seenChanged = true; }
  }
  if (seenChanged) LS.set("seen", S.seen);

  const order = [];
  let html = "";
  const all = [...S.items.values()];
  // 親子の木。子は「ADE で分岐した会話（元の会話の下）」「子セッション（claude --bg・team スキルで起動した会話の下）」
  // 「サブエージェント（Agent ツールを使った会話の下）」。親の行の ▸ で開閉できる
  const forks = d.forks || {};
  const jp = d.job_parents || {};
  const subsOf = d.subagents || {};
  const byName = new Map(all.filter((it) => it.agent).map((it) => [it.agent, it]));
  const parentOf = (it) => {
    if (jp[it.sid] && jp[it.sid] !== it.sid && S.items.has(jp[it.sid])) return jp[it.sid];
    let root = forks[it.sid];
    if (it.kind === "live" || !root || !S.items.has(root)) return "";
    for (let i = 0; i < 20 && forks[root] && S.items.has(forks[root]); i++) root = forks[root];
    return root;
  };
  const pmap = new Map();
  for (const it of all) { const p = parentOf(it); if (p) pmap.set(it.sid, p); }
  for (const sid of [...pmap.keys()]) {  // 親子が輪になっていたら切る
    let p = pmap.get(sid);
    for (let i = 0; p && i < 20; i++) { if (p === sid) { pmap.delete(sid); break; } p = pmap.get(p); }
  }
  const kidItems = new Map();
  for (const [c, p] of pmap) { if (!kidItems.has(p)) kidItems.set(p, []); kidItems.get(p).push(S.items.get(c)); }
  const nested = new Set(pmap.keys());
  for (const it of all) it.nested = nested.has(it.sid);
  // 会話の行が無い子セッション（ジョブとしてだけ見えているもの）。会話の行があればそちらに任せる（同じ名前が2行並ばないように）
  const itemSids = new Set(all.map((it) => it.sid));
  const kidJobs = new Map();
  const freeJobs = [];
  for (const j of d.jobs) {
    if (j.sessionId && itemSids.has(j.sessionId)) continue;
    let p = j.sessionId && jp[j.sessionId] && S.items.has(jp[j.sessionId]) ? jp[j.sessionId] : "";
    if (!p) { const pi = byName.get(d.links[j.name]); p = pi ? pi.sid : ""; }  // team の状況表に書いた司令塔の名前でも引く
    j.nested = !!p;   // 親の下に出る子（玉には出さない）
    if (p) { if (!kidJobs.has(p)) kidJobs.set(p, []); kidJobs.get(p).push(j); } else freeJobs.push(j);
  }
  const kidsOf = (it) => ({
    items: (kidItems.get(it.sid) || []).slice().sort((a, b) => (b.updated || 0) - (a.updated || 0)),
    jobs: (kidJobs.get(it.sid) || []).slice().sort((a, b) => (b.updated || 0) - (a.updated || 0)),
    subs: subsOf[it.sid] || [],
  });
  S.kidsOf = kidsOf;   // 緑の吹き出し（donenote.js）が、子セッション・サブエージェントの進捗をまとめるのに使う
  const working = (it) => ["busy", "waiting", "run"].includes(it.status);
  // 子のどれかが動いているか（孫まで見る）
  const kidsBusy = (it, depth = 0) => {
    if (depth > 4) return false;
    const k = kidsOf(it);
    return k.items.some((c) => working(c) || kidsBusy(c, depth + 1)) || k.jobs.some((j) => JOB_ACTIVE.has(j.state)) || k.subs.some((a) => a.running);
  };
  const kidsActive = (it, depth = 0) => {
    if (depth > 4) return false;
    const k = kidsOf(it);
    return k.items.some((c) => c.active || kidsActive(c, depth + 1)) || k.jobs.some((j) => JOB_ACTIVE.has(j.state)) || k.subs.some((a) => a.running);
  };
  // Active: 今の作業の中心（作業中・確認待ち・返答中、または最近まで動いていたもの）。子が Active・動いているなら親も Active
  const isActive = (it) => !it.manual && (it.active || kidsActive(it));
  for (const it of all) it.archived = !isActive(it);  // ボタンとメニューは、実際に出る側に合わせる
  const descend = (it, f, depth = 0) => {  // 子孫の会話をたどる
    if (depth > 4) return;
    const k = kidsOf(it);
    for (const c of k.items) { f(c); descend(c, f, depth + 1); }
  };
  const lastOf = (it) => {  // 並びは子も含めた最後の動き
    let t = it.updated || 0;
    descend(it, (c) => { t = Math.max(t, c.updated || 0); });
    for (const j of kidsOf(it).jobs) t = Math.max(t, j.updated || 0);
    return t;
  };
  // 子（孫まで）に確認待ち（許可・質問）がいるか
  const kidsAsk = (it, depth = 0) => {
    if (depth > 4) return false;
    const k = kidsOf(it);
    return k.items.some((c) => c.status === "waiting" || kidsAsk(c, depth + 1)) || k.jobs.some((j) => j.state === "blocked");
  };
  const treeOpen = (it) => S.treeOpen.has(it.sid) || (!S.treeShut.has(it.sid) && kidsBusy(it));
  // 子の会話と子のジョブを名前で束ねる。team スキルで作り直した子は同じ名前の会話・ジョブが何本もできるので、
  // いちばん新しいものだけ並べ、古いものはその下に畳む
  const kidGroups = (it) => {
    const k = kidsOf(it);
    const rows = [...k.items.map((c) => ({ kind: "item", obj: c, name: c.name, t: c.updated || 0, key: c.sid })),
      ...k.jobs.map((j) => ({ kind: "job", obj: j, name: j.name, t: j.updated || 0, key: "job:" + j.id }))]
      .sort((a, b) => b.t - a.t);
    const byNm = new Map();
    const out = [];
    for (const r of rows) {
      const top = byNm.get(r.name);
      if (top) { top.older.push(r); continue; }
      r.older = [];
      byNm.set(r.name, r);
      out.push(r);
    }
    return out;
  };
  const rowBusy = (r) => (r.kind === "item" ? working(r.obj) : JOB_ACTIVE.has(r.obj.state));
  const openKey = (key, busy) => S.treeOpen.has(key) || (!S.treeShut.has(key) && busy);
  const kidRow = (r, depth, twist = "", n = 0) => {
    if (r.kind === "item") return tree(r.obj, depth, twist ? { twist, n, key: r.key } : null);
    if (r.obj.sessionId) order.push(r.obj.sessionId);
    return jobHTML(r.obj, true, false, depth, twist, n, r.key);
  };
  const tree = (it, depth = 0, extra = null) => {
    const groups = kidGroups(it);
    const subs = kidsOf(it).subs;
    const n = groups.length + subs.length;
    const open = n > 0 && treeOpen(it);
    order.push(it.sid);
    // 古い同名の束を持つ子は、自分の子が無ければその束の開閉を自分の印で出す
    const tw = n ? (open ? "open" : "shut") : extra ? extra.twist : "";
    // 畳んだ親には、子ごとの状態の点を出す（開いているときは子の行がそのまま見えるので出さない）
    const kidRows = n > 0 && !open ? [
      ...groups.map((g) => g.kind === "item"
        ? { busy: working(g.obj) || kidsBusy(g.obj), ask: g.obj.status === "waiting" || kidsAsk(g.obj), unread: !working(g.obj) && isUnread(g.obj.sid, g.obj.updated) }
        : { busy: JOB_ACTIVE.has(g.obj.state), ask: g.obj.state === "blocked", unread: false }),
      // サブエージェントは未読扱いしない。止まったものは2本以上なら1点にまとめる（開いたときの「止まっているサブエージェント N 本」と同じ）
      ...subs.filter((a) => a.running).map(() => ({ busy: true, ask: false, unread: false })),
      ...(subs.filter((a) => !a.running).length ? [{ busy: false, ask: false, unread: false }] : []),
    ] : [];
    let h = itemHTML(it, depth ? "child" : "", depth, tw, n || (extra ? extra.n : 0), n ? it.sid : extra ? extra.key : "", n > 0 && !open && kidsAsk(it), kidDotsHTML(kidRows), n > 0 && !open && kidsBusy(it));
    if (depth > 3) return h;
    if (open) {
      for (const g of groups) {
        const gopen = g.older.length > 0 && openKey(g.key, g.older.some(rowBusy));
        if (g.kind === "item" && kidGroups(g.obj).length + kidsOf(g.obj).subs.length) {
          h += tree(g.obj, depth + 1);  // 自分の子を持つ会話は、古い同名の束を自分の子の後ろに出す
          if (g.older.length) for (const r of g.older) h += kidRow(r, depth + 2);
          continue;
        }
        h += kidRow(g, depth + 1, g.older.length ? (gopen ? "open" : "shut") : "", g.older.length);
        if (gopen) for (const r of g.older) h += kidRow(r, depth + 2);
      }
      // サブエージェント: 動いているものは1本ずつ。止まったもの（終了・10分書き込みなし）は2本以上なら1行にまとめて、押すと開く
      const idleSubs = subs.filter((a) => !a.running);
      const packed = idleSubs.length >= 2;
      for (const a of packed ? subs.filter((a) => a.running) : subs) { order.push(a.sel); h += subHTML(a, depth + 1); }
      if (packed) {
        const pkey = "subs:" + it.sid, popen = S.treeOpen.has(pkey) || (!S.treeShut.has(pkey) && idleSubs.some((a) => a.sel === S.sel));   // 開いているサブエージェントが束の中なら、束も開いておく
        h += subPackHTML(idleSubs.length, pkey, popen, depth + 1);
        if (popen) for (const a of idleSubs) { order.push(a.sel); h += subHTML(a, depth + 2); }
      }
    }
    return h;
  };
  const treeSids = (it) => {
    const out = [it.sid];
    const add = (x) => { const k = kidsOf(x); out.push(...k.jobs.map((j) => j.sessionId).filter(Boolean), ...k.subs.map((a) => a.sel)); };
    add(it);
    descend(it, (c) => { out.push(c.sid); add(c); });
    return out;
  };
  const treeRows = (it) => { let n = 1 + kidsOf(it).jobs.length; descend(it, (c) => { n += 1 + kidsOf(c).jobs.length; }); return n; };
  const topLevel = all.filter((it) => !nested.has(it.sid));
  const live = topLevel.filter(isActive);
  const orphans = freeJobs.filter((j) => JOB_ACTIVE.has(j.state));
  const finishedJobs = freeJobs.filter((j) => !JOB_ACTIVE.has(j.state));  // 完了・停止・失敗は Archive
  // プロジェクトの見出しで分けて、中は更新の新しい順
  const jobEntry = (j, acts = false) => ({
    t: j.updated || 0, p: projectOf(j.cwd), n: 1, sids: [j.sessionId], hkey: "job:" + j.id, del: [], obj: j,
    html: () => { if (j.sessionId) order.push(j.sessionId); return jobHTML(j, false, acts); },
  });
  const liveEntries = [];
  for (const it of live) {
    liveEntries.push({ t: lastOf(it), p: projectOf(placeOf(it)), n: treeRows(it), sids: treeSids(it), html: () => tree(it) });
  }
  for (const j of orphans) liveEntries.push(jobEntry(j));
  const liveRows = liveEntries.reduce((n, e) => n + e.n, 0);
  S.grpRows = new Map();
  // Archive: しばらく動いていない会話（7日以内）、完了・停止・失敗したジョブ、手でアーカイブしたもの。非表示にしたものは一覧に出さず、設定の「非表示を見る」から開く
  const archEntries = [
    ...topLevel.filter((it) => !isActive(it)).map((it) => {
      const fam = [it];
      descend(it, (c) => fam.push(c));
      return {
        t: lastOf(it), p: projectOf(placeOf(it)), n: 1, sids: treeSids(it), hkey: it.sid, obj: it,
        del: fam.filter(canDelete).map((x) => x.sid),
        html: () => tree(it),
      };
    }),
    ...finishedJobs.map((j) => jobEntry(j, true)),
  ];
  for (const e of archEntries) {
    const h = S.hidden[e.hkey];   // 手で隠した時刻。-1 は「一時フォルダの会話を手で表示に戻した」印
    e.hidden = h === -1 ? false : h ? e.t <= h : isTemp(e.p.path);   // 一時フォルダだけの会話は、触っていなければ最初から非表示
    e.obj.hidden = e.hidden;
  }
  const shownEntries = archEntries.filter((e) => !e.hidden);
  S.hiddenEntries = archEntries.filter((e) => e.hidden);  // 全部（ダイアログ側で並べる）
  registerGroups([...liveEntries, ...archEntries])
  html += section("live", "Active", liveRows, groupedHTML("live", liveEntries) || `<div class="list-empty">今の作業はない</div>`);
  html += section("recent", "Archive", shownEntries.length, groupedHTML("recent", shownEntries, true) || `<div class="list-empty">なし</div>`);

  const list = $("#list");
  if (list._html !== html) {                     // 同じなら作り直さない（ホバー・フォーカス・回転の動きを保つ）
    const top = list.scrollTop;
    list.innerHTML = html;
    list.scrollTop = top;
    list._html = html;
  }
  S.order = order.slice();  // このあと非表示のダイアログを描くときに order へ足されても、Alt+↑↓ の並びには入れない
  renderHidden();
  renderInbox();
  applyPeek();
  if (typeof doneNoteCheck === "function") doneNoteCheck(S.items);   // 緑になった会話の吹き出し（donenote.js）

  // 返答が終わった会話があれば、使用量をすぐ取り直す
  const busyNow = new Set(d.live.filter((s) => s.status === "busy").map((s) => s.sessionId));
  // claude の返答から使用量が入ったときも取り直す（API は呼ばず、サーバーが持っている値を読むだけ）
  const usageSeq = d.usage_seq || 0;
  if ((S.busySids && [...S.busySids].some((sid) => !busyNow.has(sid))) || (S.usageSeq !== undefined && usageSeq !== S.usageSeq)) loadUsage();
  S.busySids = busyNow;
  S.usageSeq = usageSeq;

  // タブの題名と空の画面の数
  const busy = d.live.filter((s) => s.status === "busy").length;
  const waiting = d.live.filter((s) => s.status === "waiting").length + d.jobs.filter((j) => j.state === "blocked").length;
  document.title = waiting ? `(${waiting}) Claude ADE` : "Claude ADE";
  $("#empty-stats").textContent = `実行中のセッション ${d.live.length}・作業中 ${busy}・確認待ち ${waiting}`;
  if (typeof paneMarks === "function") paneMarks();   // 2枠目以降で開いている会話の行に印（panes.js）
  overlaySync(false);
}

// ---------------------------------------------------------------- 最小化したときの小窓（Windows の AdeOverlay.exe）へ送るもの

// 確認待ち（ask）＞作業中（work）＞未読（fresh）。点の色は一覧と同じ。親の会話だけを出し、子セッション（claude --bg・親の下に出るもの）と
// サブエージェントは出さない（本人指定）。いま開いている会話も入れる（隠れている間は既読にしないので、最小化中に終わった返答が未読になる）
const OVERLAY_RANK = { ask: 0, work: 1, fresh: 2 };
const OVERLAY = { sig: "", at: 0 };
function overlayItems() {
  const d = S.data;
  if (!d || !S.items) return [];
  const m = new Map();
  const unread = (sid, updated) => !!S.seen[sid] && (updated || 0) > S.seen[sid] + 1;
  const put = (sid, name, state, cwd) => {
    if (!sid || !state) return;
    const o = m.get(sid);
    if (o && OVERLAY_RANK[o.state] <= OVERLAY_RANK[state]) return;
    m.set(sid, { sid, name: name || sid.slice(0, 8), state, project: projectOf(cwd).name });
  };
  const jobSids = new Set((d.jobs || []).map((j) => j.sessionId).filter(Boolean));
  for (const it of S.items.values()) {
    if (it.hidden || it.nested || it.bg || jobSids.has(it.sid)) continue;
    const st = it.status === "waiting" ? "ask" : WORKING.has(it.status) ? "work" : unread(it.sid, it.updated) ? "fresh" : "";
    put(it.sid, it.name, st, placeOf(it));
  }
  return [...m.values()].sort((a, b) => OVERLAY_RANK[a.state] - OVERLAY_RANK[b.state]);
}
// 中身が変わったときと、60秒ごと（サーバーは150秒送られてこないと画面が止まったとみなす）に送る。分割の2枠目以降は送らない
function overlaySync(force) {
  if (EMBED || parent !== window || !S.data) return;
  const items = overlayItems();
  const sig = JSON.stringify(items);
  const now = Date.now();
  if (!force && sig === OVERLAY.sig && now - OVERLAY.at < 60000) return;
  OVERLAY.sig = sig;
  OVERLAY.at = now;
  api("/api/overlay-state", { items }).catch(() => { OVERLAY.sig = ""; });
}
if (!EMBED) {
  setInterval(() => overlaySync(false), 30000);
  // 戻ってきたら、開いている会話を既読にして送り直す
  document.addEventListener("visibilitychange", () => { if (!document.hidden && S.data) renderList(); });
}
// 小窓で押された会話を開く。サーバーが sessions に載せる focus の番号が進んだときだけ。
// 最初に受け取った番号は済んだものとして扱う。ただし15秒以内のものは、ADE の窓が無くて小窓が開き直させた直後なので開く
function overlayFocus(f) {
  if (EMBED || !f) return;
  if (S.focusSeq === undefined) {
    S.focusSeq = f.seq;
    if (f.sid && f.sid !== S.sel && Date.now() / 1000 - (f.at || 0) < 15) select(f.sid);
    return;
  }
  if (f.seq === S.focusSeq) return;
  S.focusSeq = f.seq;
  if (f.sid && f.sid !== S.sel) select(f.sid);
}

// ---------------------------------------------------------------- 待っているセッションの玉（入力欄の上）

const INBOX_MAX = 12;
// 待っているセッション: 確認待ち（ask）と、終わって未読（fresh）。いま開いている会話・非表示のもの・親の下に出る子は数えない
function inboxList() {
  const d = S.data;
  if (!d) return [];
  const m = new Map();
  const put = (sid, name, ask, fresh, t) => {
    if (!sid || sid === S.sel || (!ask && !fresh)) return;
    const o = m.get(sid);
    if (o) { o.ask = o.ask || ask; o.fresh = o.fresh || fresh; return; }
    m.set(sid, { sid, name, ask, fresh, t });
  };
  for (const it of S.items.values()) {
    if (it.hidden || it.nested) continue;
    const working = WORKING.has(it.status);
    put(it.sid, it.name, it.status === "waiting", !working && isUnread(it.sid, it.updated), it.updated || 0);
  }
  for (const j of d.jobs || []) {
    if (!j.sessionId || S.hidden["job:" + j.id] || j.nested || S.items.get(j.sessionId)?.nested) continue;
    const working = JOB_WORKING.has(j.state);
    put(j.sessionId, j.name, j.state === "blocked", !working && isUnread(j.sessionId, j.updated), j.updated || 0);
  }
  const now = Date.now() / 1000;
  for (const e of m.values()) {
    if (!S.inboxAt.has(e.sid)) S.inboxAt.set(e.sid, e.t || now);
    e.at = S.inboxAt.get(e.sid);
  }
  for (const k of [...S.inboxAt.keys()]) if (!m.has(k)) S.inboxAt.delete(k);
  return [...m.values()].sort((a, b) => a.at - b.at);
}
// 玉の描き直し。既にある玉は作り直さず（動きを保つ）、増えた玉だけぽんと出し、消える玉はふくらんで消す
function renderInbox() {
  const box = $("#inbox");
  if (!box) return;
  const all = inboxList();
  const want = all.slice(0, INBOX_MAX);
  const keep = new Set(want.map((e) => e.sid));
  for (const el of [...box.querySelectorAll(".orb")]) {
    if (!keep.has(el.dataset.orb) && !el.classList.contains("out")) {
      el.classList.add("out");
      setTimeout(() => { el.remove(); syncInboxVisible(); }, 260);
    }
  }
  const cur = [...box.querySelectorAll(".orb:not(.out)")];
  const have = new Map(cur.map((el) => [el.dataset.orb, el]));
  want.forEach((e, i) => {
    let el = have.get(e.sid);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.dataset.orb = e.sid;
    }
    const cls = `orb ${e.ask ? "orb-ask" : "orb-green"}`;
    if (el.className.replace(" out", "") !== cls) el.className = cls;
    el.style.setProperty("--i", String(i));
    const nm = (e.name || e.sid.slice(0, 8)).replace(/\s+/g, " ");
    el.setAttribute("aria-label", `${e.ask ? "確認待ち" : "終わった"}：${nm.length > 36 ? nm.slice(0, 36) + "…" : nm}`);
    have.set(e.sid, el);
  });
  // 並びが違うときだけ入れ直す（入れ直すと動きが最初からになる）
  const order = want.map((e) => have.get(e.sid));
  const now = [...box.querySelectorAll(".orb:not(.out)")];
  if (order.length !== now.length || order.some((el, i) => el !== now[i])) {
    const more = box.querySelector(".orb-more");
    for (const el of order) box.insertBefore(el, more);
  }
  let more = box.querySelector(".orb-more");
  if (all.length > INBOX_MAX) {
    if (!more) { more = document.createElement("span"); more.className = "orb-more"; box.appendChild(more); }
    more.textContent = `+${all.length - INBOX_MAX}`;
  } else if (more) more.remove();
  syncInboxVisible();
}
function syncInboxVisible() {
  const box = $("#inbox");
  box.hidden = !box.querySelector(".orb");
}
// 玉に載せたセッションの行を、左の一覧で光らせる（一覧が描き直されても付け直す）
function applyPeek() {
  document.querySelectorAll("#list .item.peek").forEach((n) => { if (n.dataset.sid !== S.peek) n.classList.remove("peek"); });
  if (!S.peek) return;
  for (const n of document.querySelectorAll("#list .item")) {
    if (n.dataset.sid === S.peek && !n.classList.contains("peek")) {
      n.classList.add("peek");
      n.scrollIntoView({ block: "nearest" });
    }
  }
}
function setPeek(sid) {
  S.peek = sid || "";
  applyPeek();
}

// ---------------------------------------------------------------- 右の見出し

function current() {
  return S.items.get(S.sel) || null;
}
function subOf(sel) {
  const parent = sel.split("~")[0];
  return ((S.data?.subagents || {})[parent] || []).find((a) => a.sel === sel) || null;
}
function jobOf(sid) {
  return (S.data?.jobs || []).find((j) => j.sessionId === sid) || null;
}

function renderHead() {
  renderCtx();
  if (!S.sel) return;
  const it = current();
  const job = jobOf(S.sel);
  const sub = S.sel.includes("~") ? subOf(S.sel) : null;
  const name = (sub && `${sub.desc}（サブエージェント）`) || (it && it.name) || (job && job.name) || S.meta.custom_title || S.meta.title || "新しい会話";
  let working = !!(it && WORKING.has(it.status));
  let asking = !!(it && it.status === "waiting");
  if (S.run && S.run.state === "running") working = true;
  if (job) { working = working || JOB_WORKING.has(job.state); asking = asking || job.state === "blocked"; }
  if (sub) { working = sub.running; asking = false; }
  if (!$("#h-title-edit").hidden) { /* 名前を変えている最中は書き換えない */ } else $("#h-title").textContent = name;
  $("#h-dot").className = `dot ${dotClass(working, false, asking)}`;
}

// ヘッダー右上のコンテキストの使用量。数字は server.py の parse_obj が meta.ctx（最新の返答の量）と meta.ctx_max（上限）に入れる
function fmtTok(n) {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}
function renderCtx() {
  const box = $("#ctx");
  const used = S.meta.ctx, max = S.meta.ctx_max || 0;
  if (!S.sel || used === undefined) { box.hidden = true; return; }
  box.hidden = false;
  const pct = max && used ? Math.min(100, (used / max) * 100) : 0;
  box.querySelector(".ctx-bar").hidden = !max;
  box.querySelector(".ctx-fill").style.width = `${pct}%`;
  box.querySelector(".ctx-num").textContent = (used ? fmtTok(used) : "—") + (max ? ` / ${fmtTok(max)}` : "");
  box.classList.toggle("high", pct >= 80);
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

// ツールを使った返答は、その文の左の点をスパナのマーク（TOOL_SVG）にし、押すと使ったツールが文字で開く（stepSay の tools・.attached）。
// 文より前に使ったツール（ターンの頭）は次の文のスパナにまとめ、文の上に開く。後に使ったツールは文の下に開く。
// 後ろに文がまだ無いツールだけ、文字なしのマークの札（TOOL_IC）を置く。失敗があるときだけ赤くする
const TOOL_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M10.2 2.3a3.3 3.3 0 0 0-3.9 4.3L2.6 10.3a1.3 1.3 0 0 0 1.9 1.9l3.7-3.7a3.3 3.3 0 0 0 4.3-3.9l-1.9 1.9-1.6-.3-.3-1.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const TOOL_IC = `<span class="tool-ic" aria-hidden="true">${TOOL_SVG}</span>`;
// ツールが返した画像（スクリーンショット・Read で開いた画像）は、ツールを畳んだままでも見えるように行の下に並べる。押すと拡大
const hasShots = (rs) => rs.some((r) => r && r.shots && r.rid);
function shotsHTML(rs) {
  const sid = encodeURIComponent(S.sel);
  let h = "";
  for (const r of rs) {
    if (!r || !r.shots || !r.rid) continue;
    for (let i = 0; i < r.shots; i++) h += `<img class="uimg shot" loading="lazy" alt="ツールの画像 ${i + 1}" src="/api/image?sid=${sid}&id=${encodeURIComponent(r.rid)}&n=${i}&r=1">`;
  }
  return h ? `<div class="uimgs shots">${h}</div>` : "";
}
function stepTool(e, r, live, inner = false, attached = false) {
  const st = r ? (r.err ? "err" : "ok") : live ? "run" : "wait";
  const peek = r ? peekOf(e, r) : "";
  // 開閉（S.open）は HTML に入れず、描いたあとに applyOpen で付ける（開閉しただけでかたまりが作り直されないように）
  return `<div class="step tool${r && r.err ? " err" : ""}${attached ? " attached" : ""}${!inner && hasShots([r]) ? " has-shots" : ""}" data-id="${esc(e.id)}">
    <span class="tl ${st}"></span>
    <button class="tool-row${inner ? "" : " compact"}" type="button" data-tool="${esc(e.id)}" aria-label="${esc(e.name)}${r && r.err ? "（失敗）" : ""}">${inner ? "" : TOOL_IC}<span class="tool-name">${esc(e.name)}</span>${e.to ? `<span class="tool-to">→ ${esc(displayOf(e.to))}</span>` : ""}<span class="tool-sum">${esc(e.sum)}</span>${r && r.err ? `<span class="tool-err">失敗</span>` : ""}<span class="chev">▶</span></button>
    <div class="tool-detail"><div class="io"><span class="io-l">IN</span><pre>${esc(e.detail || e.sum)}</pre>${r ? `<span class="io-l">OUT</span><pre class="${r.err ? "err" : ""}">${esc(r.text || "（出力なし）")}${r.more ? "\n…" : ""}</pre>` : ""}</div></div>
    ${inner ? "" : shotsHTML([r])}
  </div>`;
}

// 続けて使ったツールは1行にまとめて畳んでおく（押すと中身が出る）
function stepTools(list, results, lastTool, running, attached = false) {
  if (list.length === 1) return stepTool(list[0], results.get(list[0].tool), running && list[0] === lastTool, false, attached);
  const gid = "g:" + list[0].id;
  const rs = list.map((e) => results.get(e.tool));
  const live = running && list.includes(lastTool);
  const st = rs.some((r) => r && r.err) ? "err" : live ? "run" : rs.every(Boolean) ? "ok" : "wait";
  const count = new Map();
  for (const e of list) { const n = String(e.name).split(" · ")[0]; count.set(n, (count.get(n) || 0) + 1); }
  const names = [...count].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(" · ");
  const errs = rs.filter((r) => r && r.err).length;
  // 札はマークだけ（名前と回数は読み上げ用の aria-label）。失敗があるときだけ札ごと赤くする（.err）
  return `<div class="step tools${errs ? " err" : ""}${attached ? " attached" : ""}${hasShots(rs) ? " has-shots" : ""}">
    <span class="tl ${st}"></span>
    <button class="tool-row compact" type="button" data-tool="${esc(gid)}" aria-label="${esc(names)}${errs ? `（失敗 ${errs}）` : ""}">${TOOL_IC}<span class="tool-name tool-names">${esc(names)}</span>${errs ? `<span class="tool-err">失敗 ${errs}</span>` : ""}<span class="chev">▶</span></button>
    <div class="tools-body">${list.map((e) => stepTool(e, results.get(e.tool), running && e === lastTool, true)).join("")}</div>
    ${shotsHTML(rs)}
  </div>`;
}
// 開いているツール（S.open）に open を付ける。描き直したかたまりだけに使う
function applyOpen(root) {
  if (!S.open.size) return;
  for (const row of root.querySelectorAll("[data-tool]")) if (S.open.has(row.dataset.tool)) row.parentElement.classList.add("open");
  for (const b of root.querySelectorAll("[data-tool-for]")) if (S.open.has(b.dataset.toolFor.split(" ")[0])) b.parentElement.classList.add("tools-open");
}

// tools（[{ gid, err, live }]。文の前と後のかたまり）があれば、左の点をスパナのボタンにする。押すと前後のかたまりをまとめて開閉する
function stepSay(e, tools = []) {
  const err = tools.some((t) => t.err), live = tools.some((t) => t.live);
  const tl = tools.length
    ? `<button type="button" class="tl tl-tool${err ? " err" : live ? " run" : ""}" data-tool-for="${esc(tools.map((t) => t.gid).join(" "))}" aria-label="使ったツール${err ? "（失敗あり）" : ""}">${TOOL_SVG}</button>`
    : `<span class="tl"></span>`;
  return `<div class="step say ${e.synthetic ? "synthetic" : ""}${tools.length ? " has-tools" : ""}">${tl}<div class="md">${mdc(e.id, e.text)}</div></div>`;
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

// ---------------------------------------------------------------- 会話の巻き戻し（Claude Code の Esc 2回と同じ）

const REWIND_SVG = '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M7.5 5 4 8.5 7.5 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 8.5h7a4 4 0 0 1 0 8H9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

// 巻き戻せる会話か。サブエージェント・止まった子セッション（ジョブ）・動いている claude --bg の子は読むだけか別の送り方なので出さない
function canRewind() {
  if (!S.sel || S.sel.includes("~") || jobOf(S.sel)) return false;
  const it = current();
  return !(it && it.kind === "live" && it.bg && !it.own);
}

// 発言の「ここから戻す」。その発言とその後ろを会話から外し、発言の本文を入力欄に戻す。戻すのは会話だけでファイルは戻らない
async function rewindTo(id) {
  const sid = S.sel;
  const e = S.entries.find((x) => x.k === "user" && x.id === id);
  if (!sid || !e || S.rewinding) return;
  const running = !!(S.run && S.run.state === "running");
  const head = firstLine(e.text) || (e.images ? `画像 ${e.images} 枚` : "");
  const ok = await confirmDialog("この発言の前まで戻す",
    `「${head.length > 60 ? head.slice(0, 60) + "…" : head}」とその後ろのやりとりを会話から外す。発言の本文は入力欄に戻る。\n戻すのは会話だけで、書き換えたファイルは元に戻らない。${running ? "\n返答中なので、止めてから戻す。" : ""}`, "戻す");
  if (!ok || S.sel !== sid) return;
  S.rewinding = true;
  try {
    const r = await api("/api/rewind", { sid, id });
    if (draftTimer) flushDraft();
    const text = typeof r.text === "string" && r.text.trim() ? r.text : e.text;
    const typed = S.sel === sid ? $("#input").value : (S.drafts[sid] || "");
    // 打ちかけの文があれば消さずに後ろへ残す
    const v = typed.trim() ? `${text}\n\n${typed}` : text;
    if (v) S.drafts[sid] = v; else delete S.drafts[sid];
    LS.set("drafts", S.drafts);
    if (S.sel === sid) {
      await select(sid, true);
      const inp = $("#input");
      if (!inp.disabled) { inp.focus(); inp.setSelectionRange(text.length, text.length); }
    }
    toast(e.images ? "戻した（画像は入力欄に戻していない）" : "戻した");
  } catch (err) {
    toast(err.message);
  } finally {
    S.rewinding = false;
  }
}

// 会話を「かたまり」（1ターンぶんの返答・1つの発言・区切り）の並びにする。key はかたまりの最初の項目の id。
// ターンは中の1歩（返答の文、続けて使ったツールのまとまり）も parts に持つ（1ターンが何百歩も続く会話で、追記のたびにターン全体を作り直さないため）
function logBlocks() {
  const results = new Map();
  for (const e of S.entries) if (e.k === "result") results.set(e.tool, e);
  const running = S.run && S.run.state === "running";
  let lastTool = null;
  for (let i = S.entries.length - 1; i >= 0; i--) if (S.entries[i].k === "tool") { lastTool = S.entries[i]; break; }
  const blocks = [];
  const used = new Map();
  const uniq = (key) => { const n = used.get(key) || 0; used.set(key, n + 1); return n ? `${key}#${n}` : key; };
  const push = (key, html, parts) => blocks.push({ key: uniq(key), html, parts });
  if (S.truncated) push("trunc", `<div class="trunc">これより前は省略している</div>`);
  // 「ここから戻す」を出す発言: 人が送った発言（作業の途中で送ったもの・別セッションからの依頼は除く）のうち、
  // 最後に会話を圧縮したより後のもの（圧縮より前へは claude が戻せない）。読むだけの会話には出さない
  const rwOn = canRewind();
  let rwFrom = 0;
  if (rwOn) for (let i = S.entries.length - 1; i >= 0; i--) if (S.entries[i].k === "divider" && S.entries[i].text === "会話を圧縮した") { rwFrom = i + 1; break; }
  let parts = [], turnKey = "", tools = [];
  // 続けて使ったツールを 1 つのかたまりにする。直前が返答の文なら、その文の左の点をスパナにして、かたまりはそこから開く（after）。
  // 直前に文が無い（ターンの頭の）かたまりは lead に取っておき、次の文が来たらその文のスパナにまとめる（before）
  let lead = null;
  const info = (list) => ({ gid: list.length === 1 ? list[0].id : "g:" + list[0].id, err: list.some((t) => results.get(t.tool)?.err), live: running && list.includes(lastTool) });
  const sayHTML = (p) => stepSay(p.say, [p.before, p.after].filter(Boolean));
  const flush = () => {
    if (!tools.length) return;
    const prev = parts[parts.length - 1];
    const attach = !!prev?.say;
    const part = { key: uniq("g:" + tools[0].id), html: stepTools(tools, results, lastTool, running, attach), tools };
    if (attach) { prev.after = info(tools); prev.html = sayHTML(prev); } else lead = part;
    parts.push(part);
    tools = [];
  };
  const close = () => {
    flush();
    if (turnKey) { push(turnKey, `<div class="turn">${parts.map((p) => p.html).join("")}</div>`, parts); parts = []; turnKey = ""; }
    lead = null;
  };
  S.entries.forEach((e, idx) => {
    if (e.k === "result") return;
    if (e.k === "say" || e.k === "tool") {
      if (!turnKey) turnKey = "t:" + e.id;
      if (e.k === "tool") { tools.push(e); return; }
      flush();
      const p = { key: uniq("s:" + e.id), say: e, before: null, after: null };
      if (lead && parts[parts.length - 1] === lead) { lead.html = stepTools(lead.tools, results, lastTool, running, true); p.before = info(lead.tools); }
      lead = null;
      p.html = sayHTML(p);
      parts.push(p);
      return;
    }
    close();
    if (e.k === "user") {
      const from = e.from ? `<span class="from">${esc(displayOf(e.from))} から届いた依頼</span>` : "";
      const note = e.mid ? "作業の途中で送った · " : "";
      const pinText = (e.from ? `${displayOf(e.from)} から: ` : "") + (e.text || (e.images ? `画像 ${e.images} 枚` : ""));
      const rw = rwOn && idx >= rwFrom && !e.mid && !e.from && /^[0-9a-f-]{36}$/.test(e.id)
        ? `<button class="u-rw" type="button" data-rw="${esc(e.id)}" aria-label="この発言の前まで会話を戻す">${REWIND_SVG}<span>ここから戻す</span></button>` : "";
      const tags = (e.tags || []).length ? `<span class="utags">${e.tags.map((t) => `<span class="utag">${esc(t)}</span>`).join("")}</span>` : "";
      push("u:" + e.id, `<div class="msg user ${e.from ? "xmsg" : ""}" data-pin="${esc(pinText.slice(0, 400))}"><div class="ubox">${from}${tags}${esc(e.text)}${e.images ? thumbs(e.id, e.images) : ""}</div><div class="when">${rw}${esc(note + hm(e.ts))}</div></div>`);
    } else if (e.k === "command") {
      push("c:" + e.id, `<div class="command"><span>${esc(e.text)}</span></div>`);
    } else if (e.k === "divider") {
      push("d:" + e.id, `<div class="divider">${esc(e.text)}</div>`);
    }
  });
  close();
  if (!S.entries.length && !S.optimistic.length && !running) push("empty", `<div class="trunc">まだ会話がない</div>`);
  return blocks;
}

// 作った要素に、もとになったかたまりの key と HTML を覚えさせる（次に描くとき同じなら触らない）
function markBlock(el, b) {
  el._key = b.key;
  el._html = b.html;
  if (b.parts) [...el.children].forEach((c, i) => markBlock(c, b.parts[i]));
}
// box の子を blocks の並びに合わせる。同じ HTML の子は触らず、変わった・増えた子だけ作って入れ替える。
// ターンは中の1歩ごとに同じことをする。el を持つかたまり（確認カード）はその要素をそのまま置く
function patchBlocks(box, blocks) {
  const old = new Map();
  for (const el of box.children) if (el._key) old.set(el._key, el);
  if (!old.size && !blocks.some((b) => b.el)) {
    // 会話を開いた直後など、使い回せるものが無いときはまとめて1回で入れる
    box.innerHTML = blocks.map((b) => b.html).join("");
    [...box.children].forEach((el, i) => markBlock(el, blocks[i]));
    applyOpen(box);
    return;
  }
  const keep = new Set();
  const plan = blocks.map((b) => {
    if (b.el) { keep.add(b.el); return b.el; }
    const el = old.get(b.key);
    if (!el || keep.has(el)) return null;
    if (el._html !== b.html) {
      if (!b.parts) return null;
      patchBlocks(el, b.parts);       // 同じターンに歩みが足された・変わった
      el._html = b.html;
    }
    keep.add(el);
    return el;
  });
  const make = (b) => {
    const t = document.createElement("template");
    t.innerHTML = b.html;
    const el = t.content.firstElementChild;
    markBlock(el, b);
    applyOpen(el);
    return el;
  };
  let at = box.firstChild;
  blocks.forEach((b, i) => {
    while (at && !keep.has(at)) { const n = at.nextSibling; at.remove(); at = n; }   // 使わなくなったものは先に外す（残すものを動かさないため）
    const el = plan[i];
    if (!el) box.insertBefore(make(b), at);
    else if (el === at) at = at.nextSibling;
    else box.insertBefore(el, at);
  });
  while (at) { const n = at.nextSibling; at.remove(); at = n; }
}

// 会話ログを描く。前と同じかたまりは触らない（全部作り直すと 800 件で約 30ms かかり、読んでいる途中の文字の選択も消えるため）
function renderLog(forceBottom) {
  const stick = forceBottom || nearBottom();
  patchBlocks($("#log"), logBlocks());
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
  // かたまりごとに描いて、前と同じものは触らない（送った直後の吹き出しの画像は data URL で大きいので、返答が流れるたびに作り直さない）
  const blocks = [];
  const keys = new Map();
  for (const o of S.optimistic) {
    const k = `o:${o.at}`, n = keys.get(k) || 0;
    keys.set(k, n + 1);
    const tags = (o.tags || []).length ? `<span class="utags">${o.tags.map((t) => `<span class="utag">${esc(t)}</span>`).join("")}</span>` : "";
    blocks.push({ key: n ? `${k}#${n}` : k, html: `<div class="msg user"><div class="ubox">${tags}${esc(o.text)}${(o.images || []).length ? localThumbs(o.images) : ""}</div><div class="when">送信中</div></div>` });
  }
  let html = "";
  const r = S.run;
  const running = r && r.state === "running";
  const steps = [];
  if (S.pending) steps.push(`<div class="step say"><span class="tl"></span><div class="md">${md(S.pending.text)}</div></div>`);
  if (running && r.partial) steps.push(`<div class="step say"><span class="tl run"></span><div class="md caret">${md(r.partial)}</div></div>`);
  if (running) {
    steps.push(`<div class="step"><span class="tl run"></span><div class="live-act"><span class="spark-spin">✻</span><span>${esc(r.activity || "考え中")}…</span><span class="elapsed">${secs(Date.now() / 1000 - r.started)}</span></div></div>`);
  }
  if (steps.length) blocks.push({ key: "turn", html: `<div class="turn">${steps.join("")}</div>` });
  if (r && !running && r.ended && Date.now() / 1000 - r.ended < 600) {
    if (r.state === "error") {
      // 使用量の上限などは claude が会話に同じ文言の赤い発言（synthetic）を書き込むので、箱まで出すと二重になる
      const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const err = norm(r.error);
      let last = null;
      for (let i = S.entries.length - 1; i >= 0; i--) { if (S.entries[i].k === "say") { last = S.entries[i]; break; } }
      const dup = !!(last && last.synthetic && err && (norm(last.text) === err || norm(last.text).includes(err) || err.includes(norm(last.text))));
      if (!dup) html = `<div class="run-err">${esc(r.error || "失敗した")}</div>`;
    }
    else if (r.state === "stopped") html = `<div class="run-end">止めた</div>`;
    else if (r.result) {
      html = `<div class="run-end">完了 · ${secs((r.result.ms || 0) / 1000)}</div>`;
    }
  }
  if (html) blocks.push({ key: "end", html });
  // claude からの確認（許可・選択式の質問）。選びかけ・書きかけを消さないよう、同じ確認のあいだはカードを作り直さない
  const pr = running && r.prompt ? r.prompt : S.cprompt;
  if (pr) {
    if (!S.promptEl || S.promptEl.dataset.id !== pr.id) S.promptEl = promptCard(running && r.prompt ? r : { sid: S.sel, prompt: pr });
    blocks.push({ key: "prompt", el: S.promptEl });
  } else S.promptEl = null;
  patchBlocks($("#live"), blocks);
  if (stick) toBottom();
}

function promptCard(r) {
  const p = r.prompt;
  const el = document.createElement("div");
  el.className = `pcard pc-${p.kind}`;
  el.dataset.id = p.id;
  if (p.child) el.dataset.child = "1";
  if (p.kind === "ask") {
    const qs = p.questions || [];
    // 選択肢は番号つきの素朴な一覧にする（色の帯や見出しで飾らない）。「(Recommended)」は小さな「おすすめ」に置き換える
    const optHTML = (o, j) => {
      const rec = /\s*\((?:Recommended|recommended|推奨)\)\s*$/.test(o.label);
      const label = o.label.replace(/\s*\((?:Recommended|recommended|推奨)\)\s*$/, "");
      return `<button type="button" class="pc-opt" data-j="${j}" aria-pressed="false"><span class="pc-num">${j + 1}</span><span class="pc-ol">${esc(label)}${rec ? `<span class="pc-rec">おすすめ</span>` : ""}</span>${o.description ? `<span class="pc-od">${esc(o.description)}</span>` : ""}</button>`;
    };
    el.innerHTML = qs.map((q, i) => `
      <div class="pc-q" data-i="${i}">
        ${q.header || q.multi ? `<div class="pc-qh">${esc(q.header || "")}${q.multi ? `${q.header ? " · " : ""}いくつでも選べる` : ""}</div>` : ""}
        <div class="pc-qt">${esc(q.question)}</div>
        <div class="pc-opts">${q.options.map(optHTML).join("")}</div>
        <input class="pc-other" type="text" placeholder="ほかの答えを書く" autocomplete="off">
      </div>`).join("") + `<div class="pc-acts"><button type="button" class="ghost pc-no">答えない</button><button type="button" class="ghost pc-ok" disabled>答える</button></div>`;
    const pick = (qi) => {
      const box = el.querySelector(`.pc-q[data-i="${qi}"]`);
      const q = qs[qi];
      const sel = [...box.querySelectorAll('.pc-opt[aria-pressed="true"]')].map((b) => q.options[+b.dataset.j].label);
      const other = box.querySelector(".pc-other").value.trim();
      if (other) sel.push(other);
      return sel.join(", ");
    };
    const ready = () => qs.every((_, i) => pick(i));
    // 1問だけの1つ選ぶ質問は押したら答えるので、「答える」は複数のときと自由に書いたときだけ出す
    const needOk = qs.length > 1 || qs.some((q) => q.multi);
    const refresh = () => {
      const ok = el.querySelector(".pc-ok");
      ok.hidden = !(needOk || [...el.querySelectorAll(".pc-other")].some((x) => x.value.trim()));
      ok.disabled = !ready();
    };
    // 子セッションへは、ラベルの文字ではなく番号で渡す（子の画面は数字キーで選ぶため）
    const choice = (qi) => {
      const box = el.querySelector(`.pc-q[data-i="${qi}"]`);
      return { i: [...box.querySelectorAll('.pc-opt[aria-pressed="true"]')].map((b) => +b.dataset.j), other: box.querySelector(".pc-other").value.trim() };
    };
    const submit = () => {
      if (!ready()) return;
      const answers = {};
      qs.forEach((q, i) => { answers[q.question] = pick(i); });
      sendAnswer(r, p, true, answers, "", qs.map((_, i) => choice(i)));
    };
    el.addEventListener("click", (ev) => {
      const b = ev.target.closest(".pc-opt");
      if (b) {
        const qi = +b.closest(".pc-q").dataset.i;
        const q = qs[qi];
        const on = b.getAttribute("aria-pressed") !== "true";
        if (!q.multi) b.parentElement.querySelectorAll(".pc-opt").forEach((x) => x.setAttribute("aria-pressed", "false"));
        b.setAttribute("aria-pressed", on ? "true" : "false");
        if (!q.multi && on) b.closest(".pc-q").querySelector(".pc-other").value = "";
        refresh();
        // 1問だけの1つ選ぶ質問は、押したらそのまま答える
        if (qs.length === 1 && !q.multi && on) submit();
        return;
      }
      if (ev.target.closest(".pc-ok")) submit();
      if (ev.target.closest(".pc-no")) sendAnswer(r, p, false, null, "ユーザーは答えなかった");
    });
    el.addEventListener("input", (ev) => {
      const inp = ev.target.closest(".pc-other");
      if (!inp) return;
      const qi = +inp.closest(".pc-q").dataset.i;
      if (!qs[qi].multi && inp.value.trim()) inp.closest(".pc-q").querySelectorAll(".pc-opt").forEach((x) => x.setAttribute("aria-pressed", "false"));
      refresh();
    });
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && ev.target.closest(".pc-other")) { ev.preventDefault(); submit(); }
    });
    refresh();
  } else {
    const plan = typeof p.input.plan === "string" ? p.input.plan : "";
    const body = plan ? `<div class="pc-plan md">${md(plan)}</div>`
      : `${p.summary ? `<div class="pc-sum">${esc(p.summary)}</div>` : ""}${p.detail ? `<pre class="pc-detail">${esc(p.detail)}</pre>` : ""}`;
    el.innerHTML = `<div class="pc-head">${esc(plan ? "この計画で進めていい？" : p.tool ? `${p.label} を使っていい？` : "子セッションが確認を待っている")}</div>
      ${p.title && !plan && p.title !== p.summary ? `<div class="pc-title">${esc(p.title)}</div>` : ""}${body}
      ${p.readonly ? `<div class="pc-note">この確認は、子の画面（ターミナルで claude attach ${esc(p.job)}）で答える</div>`
        : `<div class="pc-acts">${p.child ? "" : `<input class="pc-why" type="text" placeholder="拒否する理由" autocomplete="off">`}
      <button type="button" class="ghost pc-no">拒否</button><button type="button" class="ghost pc-ok">許可</button></div>`}`;
    el.addEventListener("click", (ev) => {
      if (ev.target.closest(".pc-ok")) sendAnswer(r, p, true, null);
      if (ev.target.closest(".pc-no")) sendAnswer(r, p, false, null, el.querySelector(".pc-why")?.value.trim() || "");
    });
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && ev.target.closest(".pc-why")) { ev.preventDefault(); sendAnswer(r, p, false, null, ev.target.value.trim()); }
    });
  }
  return el;
}

// 確認カードが出ているあいだ、入力欄の外で数字キーを押すと1問目のその番号を選ぶ
document.addEventListener("keydown", (ev) => {
  const el = S.promptEl;
  if (!el || !el.isConnected || ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing || !/^[1-9]$/.test(ev.key)) return;
  if (ev.target.closest && ev.target.closest("input, textarea, select, [contenteditable]")) return;
  if (el.dataset.child) return;     // 子への答えは取り消せないので、うっかりの数字キーでは送らない（クリックで選ぶ）
  const b = el.querySelectorAll('.pc-q[data-i="0"] .pc-opt')[+ev.key - 1];
  if (b && !b.disabled) { ev.preventDefault(); b.click(); }
});

async function sendAnswer(r, p, allow, answers, message = "", choices = []) {
  const card = S.promptEl;
  if (!card) return;
  card.querySelectorAll("button, input").forEach((x) => { x.disabled = true; });
  if (p.child) toast("子セッションに答えを送っている");
  try {
    await api("/api/answer", { sid: r.sid, id: p.id, allow, answers: answers || {}, message, choices });
    if (p.child && S.cprompt && S.cprompt.id === p.id) { S.cprompt = null; renderLive(); updateComposer(); }
  } catch (e) {
    toast(e.message);
    if (card.isConnected) card.querySelectorAll("button, input").forEach((x) => { x.disabled = false; });   // 作り直された別のカードは触らない
  }
}

function tick() {
  const el = $(".live-act .elapsed");
  if (el && S.run && S.run.state === "running") el.textContent = secs(Date.now() / 1000 - S.run.started);
  let changed = false;
  if (S.pending && Date.now() - S.pending.at > 4000) { S.pending = null; changed = true; }
  // 返答中に直接渡した指示は、claude が読むまで（長いツールの実行中など）消さない。返答が終われば onRun が消す
  const opt = S.optimistic.filter((o) => o.inject || Date.now() - o.at <= 60000);
  if (opt.length !== S.optimistic.length) { S.optimistic = opt; changed = true; }
  if (changed) renderLive();
}

// ---------------------------------------------------------------- 画像（貼り付け・拡大）

const IMG_OK = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const ATTACH_MAX = 5;
const IMG_B64_MAX = 6_500_000;

const draftKey = () => S.sel || (S.newChat && !QMODE ? "new" : "");   // 新しい会話（まだ sid が無い）の下書き・添付は "new" に置く
const attached = () => S.attachBy[draftKey()] || [];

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
  box.innerHTML = list.map((a, i) => `<div class="att"><img alt="画像 ${i + 1}" src="${esc(a.url)}"><button type="button" data-rm="${i}" aria-label="外す">×</button></div>`).join("");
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

let attachChain = Promise.resolve();
function addImages(files) {
  const sid = draftKey();   // 新しい会話の下書きには "new"
  if (!sid || composerState().off) return;
  const imgs = files.filter((f) => f.type.startsWith("image/"));
  if (!imgs.length) return;
  // 貼った順に1回ずつ読み込む。続けて貼ると、前の画像を読み込んでいるあいだに枚数を数えて上限を超えてしまう
  attachChain = attachChain.then(async () => {
    for (const f of imgs) {
      if ((S.attachBy[sid] || []).length >= ATTACH_MAX) { toast(`画像は${ATTACH_MAX}枚まで`); break; }
      try {
        const a = await prepImage(f);
        (S.attachBy[sid] ||= []).push(a);
      } catch { toast("この画像は読み込めなかった"); }
    }
    if (draftKey() === sid) renderAttach();
  }).catch((e) => console.error(e));   // 1回失敗しても、次に貼った画像は読み込む
  return attachChain;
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
    if (rm) { (S.attachBy[draftKey()] || []).splice(+rm.dataset.rm, 1); renderAttach(); $("#input").focus(); return; }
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

// 積んだ画像はサーバーのメモリにあるので、サムネイルで出して押すと拡大する（取れなければ「画像 N」の文字に戻す）
function queueImgsHTML(it) {
  if (S.qImgBad.has(it.id)) return `<span class="q-i">画像 ${it.images}</span>`;
  let h = "";
  for (let i = 0; i < it.images; i++) h += `<img class="q-img" alt="画像 ${i + 1}" src="/api/queue-image?sid=${encodeURIComponent(S.sel)}&id=${encodeURIComponent(it.id)}&n=${i}">`;
  return `<span class="q-imgs" data-id="${esc(it.id)}">${h}</span>`;
}

function renderQueue() {
  const box = $("#queue");
  const run = S.run;
  const q = (run && run.queue) || [];
  box.hidden = !q.length;
  if (!q.length) { box.innerHTML = ""; box._sig = ""; return; }
  const running = run.state === "running";
  const note = !running ? (run.queue_note || "") : "";
  let h = "";
  // 見出しは出さない。止まっているときだけ、理由と「続きを送る」を1行で出す（外すと復旧できなくなる）
  if (!running) h += `<div class="q-head">${note ? `<span class="q-note">${esc(note)}</span>` : `<span class="grow"></span>`}<button type="button" class="q-btn primary" data-q="resume">続きを送る</button></div>`;
  q.forEach((it, i) => {
    const first = (stripAdePrefix(it.text).split("\n").find((l) => l.trim()) || "").trim();
    const label = first || (it.images ? "（画像だけ）" : "");
    h += `<div class="q-item"><span class="q-n">${i + 1}</span><span class="q-t">${esc(label)}</span>`
      + (it.images ? queueImgsHTML(it) : "")
      + `<button type="button" class="q-x" data-q="remove" data-id="${esc(it.id)}" aria-label="消す">×</button></div>`;
  });
  // 返答のたびに呼ばれるので、中身が同じなら作り直さない（画像のちらつきと再取得を避ける）
  if (box._sig === h) return;
  box._sig = h;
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
  if (S.sel.includes("~")) return { off: true, hint: "サブエージェントの会話は読むだけ", running: false };
  // 動いている claude --bg の子には、子の画面へ直接打ち込む（サーバーが claude attach で送る）
  if (it && it.kind === "live" && it.bg && !it.own) {
    if (it.status === "waiting") return { off: true, hint: S.cprompt && !S.cprompt.readonly ? "子セッションが確認待ち（上のカードで答える）" : "子セッションが確認待ち（ターミナルの claude attach で答える）", running: false };
    return { off: false, hint: it.status === "busy" ? "子セッションに直接送る（作業中なので子の側で順番待ちになる）" : "子セッションに直接送る（Enter）", running: false };
  }
  if (job) return { off: true, hint: "読むだけ（止まっている子セッション）", running };
  if (running) {
    // 直接渡せるのは、待ちが無く・止めている最中でなく・モデルと effort が今のままのとき。それ以外は終わってから順に送る
    const r = S.run;
    const later = (r.queue || []).length || r.stopping || (sendModel() && sendModel() !== (r.want_model || "")) || ($("#effort").value || "") !== (r.want_effort || "");
    return { off: false, hint: "追加の指示", running, later };
  }
  if (it && it.kind === "live" && it.status === "busy") return { off: true, hint: "作業中", running };
  return { off: false, hint: "", running };
}

const INPUT_HINT = "指示を入力";
function updateComposer() {
  if (!S.sel && !S.newChat) return;
  const c = composerState();
  $("#input").placeholder = S.newChat ? (QMODE ? "質問を入力" : "最初の指示を入力") : c.hint || INPUT_HINT;
  $(".box").classList.toggle("disabled", c.off);
  $("#input").disabled = c.off;
  $("#btn-send").hidden = false;
  $("#btn-send").setAttribute("aria-label", c.running ? (c.later ? "返答が終わってから送る" : "作業中に追加で送信") : "送信");
  $("#btn-send").setAttribute("aria-label", c.running ? "追加で送信" : "送信");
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
  draftTimer = setTimeout(flushDraft, 300);
}
// 入力欄の文を今の会話の下書きとして残す。会話を移る直前にも呼ぶ（打ってすぐ Alt+↓ で移ると、300ms 待ちのぶんが消えていた）
function flushDraft() {
  clearTimeout(draftTimer);
  draftTimer = 0;
  const k = draftKey();
  if (!k) return;
  const v = $("#input").value;
  if (v === (S.drafts[k] || "")) return;
  if (v) S.drafts[k] = v; else delete S.drafts[k];
  LS.set("drafts", S.drafts);
}

// 分担の指定（入力欄のボタン）。送る文の先頭に付けると、受けた claude が ade-split スキルで分担して進める
const SPLIT_LABEL = { subagent: "サブエージェント", session: "セッション分割" };
const SPLIT_MODELS = [["", "指定なし"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
const SPLIT_EFFORTS = [["", "指定なし"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"]];
const splitOptOf = (kind) => ({ model: "", effort: "", ...(S.splitOpts[kind] || {}) });
function splitPrefix(kind) {
  const o = splitOptOf(kind);
  const want = [o.model && `モデルは ${o.model}`, o.effort && `effort は ${o.effort}`].filter(Boolean).join("、");
  return `[分担: ${SPLIT_LABEL[kind]}] ade-split スキルを使い、次の依頼を${SPLIT_LABEL[kind]}で分担して進めて。${want ? `分担先の${want} にして。` : ""}\n\n`;
}
// 送った直後の仮の吹き出し。ADE が付けた前置き（分担・図解・進捗）は外してタグにする。
// 会話ファイルに載った発言はサーバーが同じように前置きを外して返すので（server.py の strip_ade_prefix）、外した文どうしで照合できる。
// 前置きの形は下の ADE_PREFIX_RE（stripAdePrefix と共用）
const ADE_TAG = { "分担: サブエージェント": "サブ", "分担: セッション分割": "分割", "図解": "図解", "進捗": "進捗" };
function optimisticOf(body, images, extra) {
  const tags = [];
  let text = body, m;
  while ((m = ADE_PREFIX_RE.exec(text))) { tags.push(ADE_TAG[m[1]]); text = text.slice(m[0].length); }
  return { text, tags, images, at: Date.now(), ...(extra || {}) };
}
// 「サブ」「分割」ボタンの表示（モデル・effort を指定してあれば小さな点）
function renderSplitBtns() {
  document.querySelectorAll(".tg[data-split]").forEach((b) => {
    const o = splitOptOf(b.dataset.split);
    b.classList.toggle("has-opt", !!(o.model || o.effort));
  });
}
// モデルと effort を選ぶパネル（横に2列）。選んでも閉じない。Esc か外を押すと閉じる。
// kind は "main"（入力欄の下のモデル名ボタン。次に送る指示のモデル・effort）か、分担先の "subagent" / "session"
let splitMenuKind = "";
const panelOpt = (kind) => (kind === "main" ? { model: $("#model").value, effort: $("#effort").value } : splitOptOf(kind));
const panelAnchor = (kind) => (kind === "main" ? $("#btn-model") : document.querySelector(`.tgd[data-split-more="${kind}"]`));
function renderSplitMenu() {
  const kind = splitMenuKind;
  const o = panelOpt(kind);
  const blank = kind === "main" ? "Default" : "指定なし";
  const col = (title, key, list) => `<div class="sm-col"><div class="menu-head">${title}</div>${list.map(([v, l]) =>
    `<button type="button" data-k="${key}" data-v="${v}"${o[key] === v ? " data-check" : ""}><span>${esc(v ? l : blank)}</span>${o[key] === v ? CHECK : ""}</button>`).join("")}</div>`;
  const title = kind === "main" ? "モデルと effort" : `${SPLIT_LABEL[kind]}の分担先`;
  // ローカルモデルはこの画面の送信にだけ使える（分担先の子セッションには環境変数を渡せない）ので、main のときだけ足す
  const models = kind === "main" && S.localModel ? [...SPLIT_MODELS, ["local", S.localModel.label]] : SPLIT_MODELS;
  $("#split-menu").innerHTML = `<div class="sm-title">${esc(title)}</div>${col("モデル", "model", models)}${col("effort", "effort", SPLIT_EFFORTS)}`;
}
function closeSplitMenu() {
  const m = $("#split-menu");
  if (m.hidden) return;
  m.hidden = true;
  splitMenuKind = "";
  document.querySelectorAll(".tgd[aria-expanded], #btn-model").forEach((b) => b.setAttribute("aria-expanded", "false"));
}
// 入力欄の下のモデル名ボタン。表に出すのはモデル名だけ（effort は押して開くパネルの中）
function renderMainBtn() {
  const b = $("#btn-model");
  if (!b) return;
  const m = $("#model");
  b.innerHTML = `<span class="dd-label">${esc(m.options[m.selectedIndex]?.textContent || "")}</span>${CHEVRON}`;
}
function openSplitMenu(kind) {
  const m = $("#split-menu");
  const btn = panelAnchor(kind);
  if (!m.hidden && splitMenuKind === kind) { closeSplitMenu(); return; }
  closeMenu();
  splitMenuKind = kind;
  renderSplitMenu();
  m.hidden = false;
  document.querySelectorAll(".tgd, #btn-model").forEach((b) => b.setAttribute("aria-expanded", String(b === btn)));
  const r = btn.getBoundingClientRect();
  const mr = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.left - 8, innerWidth - mr.width - 8)) + "px";
  m.style.top = Math.max(8, r.top - 6 - mr.height) + "px";
}
// 分担・図解・進捗のボタンが付けた前置きを外す（会話の吹き出しでは server.py の strip_ade_prefix が外して印にする）
const ADE_PREFIX_RE = /^\[(分担: サブエージェント|分担: セッション分割|図解|進捗)\][^\n]*\n\n/;   // 1つ目の括弧は ADE_TAG の引き当てに使う
function stripAdePrefix(s) {
  let t = s || "", m;
  while ((m = ADE_PREFIX_RE.exec(t))) t = t.slice(m[0].length);
  return t;
}
// 図解の指定（入力欄の「図解」ボタン）。送る文の先頭に付けると、受けた claude が zukai スキルで図にする。
// ブラウザは勝手に開かせず（--no-open）、できた図は図解の枠（panes.js）に出す。ヘッダー右上の図解の一覧からも開ける
const ZUKAI_PREFIX = "[図解] zukai スキルを使い、次の質問を動く図にして解説して。zukai.py には --no-open を付けて作る（図はできしだい claude-ade の図解の枠に出る）。\n\n";
function zukaiStarted() {
  if (EMBED) toParent({ t: "zukai" });   // 枠を並べているのは親の画面
  else if (typeof zpWait === "function") zpWait();
}
function setZukai(on) {
  S.zukai = !!on;
  $("#btn-zukai")?.setAttribute("aria-pressed", String(S.zukai));
}
// 進捗管理（入力欄の「進捗」ボタン）。分担・図解と違って1回では解除されず、会話ごとにオン・オフを覚える。
// オンの会話では、送る文の先頭に指示を付ける。受けた claude が task-intake の進め方で進捗管理表を作り、更新しながら進める。
// 表ができると、緑の吹き出し（donenote.js）とホバーのポップアップに進捗が出る。新しい会話の画面でのオンは、最初の送信でその会話に移る
function progressMap() { return (S.progressBy ||= LS.get("progress", {})); }
function progressOn(sid) { return !!progressMap()[sid || "new"]; }
function renderProgressBtn() { $("#btn-progress")?.setAttribute("aria-pressed", String(progressOn(S.newChat ? "" : S.sel))); }
function setProgress(on) {
  const k = S.newChat ? "new" : S.sel;
  if (!k) return;
  if (on) progressMap()[k] = 1; else delete progressMap()[k];
  LS.set("progress", progressMap());
  renderProgressBtn();
}
function progressPrefix(sid) {
  const idLine = sid ? `進捗管理表の「セッション: ${sid}」の行も書く。` : "";
  return `[進捗] この会話は進捗管理する。task-intake の進め方で進捗管理表を、無ければ作り、あれば開いて、今回の依頼をタスクの行に分けて、終わった行から状態を更新しながら進めて。子セッションやサブエージェントに任せた作業も、表の行に入れて、終わったら更新して。${idLine}\n\n`;
}
// 図解の一覧（サイドバー最上段のマーク）。5秒ごとに取り直し、前に一覧を開いたあとに増えた図に印を付ける
const ZK = { items: [], seen: LS.get("zukaiSeen", 0), shown: 0 };
const zkNew = (it) => it.mtime > ZK.seen;
async function loadZukai() {
  try {
    const r = await api("/api/zukai");
    ZK.items = r.items || [];
  } catch { return; }
  const top = ZK.items[0]?.mtime || 0;
  if (!ZK.seen) { ZK.seen = top || 1; LS.set("zukaiSeen", ZK.seen); }   // 初めて使うときは今ある図を新着にしない
  const n = ZK.items.filter(zkNew).length;
  const badge = $("#zk-btn .zk-badge");
  if (badge) { badge.hidden = !n; badge.textContent = n > 9 ? "9+" : String(n); }
  if (!$("#zk-menu").hidden) renderZukaiMenu();
  if (typeof zpFollow === "function") zpFollow();
}
function zkWhen(ms) {
  const d = new Date(ms);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
function renderZukaiMenu() {
  const m = $("#zk-menu");
  const rows = ZK.items.map((it) => `<button type="button" data-zk="${esc(it.name)}"><span class="${it.mtime > ZK.shown ? "zk-new" : "zk-old"}"></span>` +
    `<span class="zk-t">${esc(it.title)}</span><span class="zk-d">${zkWhen(it.mtime)}</span></button>`).join("");
  m.innerHTML = `<div class="zk-head">図解（新しい順）</div>${rows || '<div class="zk-empty">まだ図解は無い。入力欄の「図解」を押して質問を送ると増える</div>'}`;
}
function closeZukaiMenu() {
  const m = $("#zk-menu");
  if (m.hidden) return;
  m.hidden = true;
  $("#zk-btn").setAttribute("aria-expanded", "false");
}
function openZukaiMenu() {
  const m = $("#zk-menu");
  if (!m.hidden) { closeZukaiMenu(); return; }
  closeMenu();
  closeSplitMenu();
  ZK.shown = ZK.seen;   // 開いているあいだは、前に見たあとの新着に点を残す
  renderZukaiMenu();
  m.hidden = false;
  const btn = $("#zk-btn");
  btn.setAttribute("aria-expanded", "true");
  const r = btn.getBoundingClientRect();
  const mr = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - mr.width - 8)) + "px";
  m.style.top = (r.bottom + 6) + "px";
  const top = ZK.items[0]?.mtime || 0;   // 一覧を開いたら見たことにする
  if (top > ZK.seen) { ZK.seen = top; LS.set("zukaiSeen", top); }
  $("#zk-btn .zk-badge").hidden = true;
  loadZukai();
}

function setSplit(kind) {
  S.split = SPLIT_LABEL[kind] ? kind : "";
  document.querySelectorAll(".tg[data-split]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.split === S.split)));
}

async function send() {
  const raw = $("#input").value;
  const text = raw.trim();
  const imgs = attached().slice();   // 写しを取る（待つあいだに貼った画像は同じ配列に足されるので、送った分と見分ける）
  const sid = S.sel;
  if ((!text && !imgs.length) || (!S.sel && !S.newChat) || S.sending) return;
  const c = composerState();
  if (c.off) return;
  if (S.newChat) return sendNew(text, imgs);
  const side = text.match(/^\/btw(?:\s+([\s\S]+))?$/i);   // /btw 質問: 会話に残さず、中身だけで答える脇道の質問
  if (side) {
    const q = (side[1] || "").trim();
    if (!q) { toast("質問を書いて"); return; }
    $("#input").value = "";
    delete S.drafts[S.sel];
    LS.set("drafts", S.drafts);
    autosize();
    updateComposer();
    askBtw(S.sel, q);
    return;
  }
  S.sending = true;
  updateComposer();
  const split = text ? S.split : "";
  const zukai = !!(text && S.zukai);
  const body = (text && progressOn(sid) ? progressPrefix(sid) : "") + (zukai ? ZUKAI_PREFIX : "") + (split ? splitPrefix(split) : "") + text;
  try {
    const r = await api("/api/send", { sid, text: body, model: sendModel(), effort: $("#effort").value,
                                       images: imgs.map(({ media_type, data }) => ({ media_type, data })) });
    // 送った分だけを入力欄・下書き・画像から外す。返事を待つあいだに続けて打った文や貼った画像、
    // 別の会話へ移っていたらその会話の入力欄には触らない（子セッションへの送信などは数秒かかる）
    const rest = (v) => (v || "").startsWith(raw) ? v.slice(raw.length).replace(/^\s+/, "") : v || "";
    const left = (S.attachBy[sid] || []).filter((a) => !imgs.includes(a));
    if (left.length) S.attachBy[sid] = left; else delete S.attachBy[sid];
    const here = S.sel === sid;
    if (here) { $("#input").value = rest($("#input").value); clearTimeout(draftTimer); renderAttach(); autosize(); }
    const d = here ? $("#input").value : rest(S.drafts[sid]);
    if (d) S.drafts[sid] = d; else delete S.drafts[sid];
    LS.set("drafts", S.drafts);
    if (split && S.split === split) setSplit("");   // 分担の指定はその1回だけ
    if (zukai) { setZukai(false); zukaiStarted(); }   // 図解の指定もその1回だけ。図解の枠を開いて図ができるのを待つ
    if (r.queued) { if (here && S.run) S.run.queue = r.queue; if (here) renderQueue(); }
    else if (r.mode === "fork") toast("分岐した新しい会話として送った");
    else if (r.mode === "attach") toast("子セッションに直接送った");
    else if (here) { S.optimistic.push(optimisticOf(body, imgs.map((i) => i.url), { inject: r.mode === "inject" })); renderLive(); toBottom(); }
  } catch (e) {
    toast(e.message);
  } finally {
    S.sending = false;
    updateComposer();
  }
}

// /btw は会話に出さず、ウィンドウの中で脇道の相手とやりとりする。相手はサーバーに常駐していて、続けて質問できる。
// 答えは流れて出る（サーバーの GET /api/btw を version が進むまで待つ形で読む）。閉じると相手も終わる。
// 2回目以降の質問には、前の質問のあと会話に増えた発言をサーバーが足して渡す。相手が終わっていたら（10分使わなかった・
// サーバーの再起動など）、ここまでのやりとりを渡して新しい相手を立て、そのまま答えさせる。返答中でもキューには積まず、すぐ聞く
const BTW = { id: "", sid: "", name: "", seq: 0, v: -1, msgs: [], partial: "", state: "idle", error: "", warn: "", shown: 0,
  stick: false, pending: null, lastIn: false, autoAt: 0 };
function btwSendState() {
  $("#btw-send").disabled = !BTW.sid || BTW.state === "running" || !$("#btw-input").value.trim();
}
function btwRender() {
  const th = $("#btw-thread");
  const near = th.scrollHeight - th.scrollTop - th.clientHeight < 40;
  let live = $("#btw-live");
  while (BTW.shown < BTW.msgs.length) {          // 確定した発言は1回だけ作る（選択やスクロールを壊さない）
    const m = BTW.msgs[BTW.shown++];
    const el = document.createElement("div");
    if (m.role === "user") { el.className = "btw-u"; el.textContent = m.text; }
    else { el.className = "btw-a md"; el.innerHTML = md(m.text); }
    th.insertBefore(el, live);
  }
  live.className = "btw-live";
  if (BTW.state === "error") { live.classList.add("err"); live.textContent = BTW.error; }
  else if (BTW.state === "running") {
    if (BTW.warn) { live.classList.add("err"); live.textContent = BTW.warn; }
    else if (BTW.partial) { live.classList.add("md"); live.innerHTML = md(BTW.partial); }
    else { live.classList.add("wait"); live.textContent = "考え中…"; }
  } else live.textContent = "";
  live.hidden = BTW.state === "idle";
  const lastA = [...BTW.msgs].reverse().find((m) => m.role === "assistant");
  $("#btw-copy").hidden = !lastA;
  btwSendState();
  // 下にいるときだけ追いかける。上に戻って前の答えを読んでいる間は動かさない（質問を送った直後の1回だけは下へ）
  if (near || BTW.stick) th.scrollTop = th.scrollHeight;
  BTW.stick = false;
}
function btwReset(sid) {
  BTW.id = ""; BTW.v = -1; BTW.msgs = []; BTW.partial = ""; BTW.state = "idle"; BTW.error = ""; BTW.warn = ""; BTW.shown = 0;
  BTW.pending = null;
  BTW.sid = sid;
  BTW.name = $("#h-title").textContent || "この会話";
  $("#btw-thread").innerHTML = '<div id="btw-live" class="btw-live" hidden></div>';
  $("#btw-input").value = "";
}
function btwSize() {
  const t = $("#btw-input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 120) + "px";
}
// ウィンドウの位置と大きさ。開くたびに前回の場所へ置き、画面からはみ出さないよう寄せる。
// whole が真なら全体を画面に収める（開くとき・画面の大きさが変わったとき）。偽なら見出しが見えていればよい（ドラッグ中）
const BTW_MIN_W = 340, BTW_MIN_H = 340;
function btwClamp(x, y, w, h, whole) {
  const vw = window.innerWidth, vh = window.innerHeight;
  w = Math.max(BTW_MIN_W, Math.min(w, vw - 16));
  h = Math.max(BTW_MIN_H, Math.min(h, vh - 16));
  if (whole) {
    x = Math.max(8, Math.min(x, vw - w - 8));
    y = Math.max(8, Math.min(y, vh - h - 8));
  } else {
    x = Math.max(80 - w, Math.min(x, vw - 80));      // 横は80pxぶん見えていれば動かせる
    y = Math.max(0, Math.min(y, vh - 52));           // 見出し（上から約50px）は必ず画面の中
  }
  return { x, y, w, h };
}
function btwApply(p) {
  BTW.autoAt = Date.now();                         // こちらで変えた大きさは覚えない（ResizeObserver が拾わないように）
  Object.assign($("#dlg-btw .modal-card").style, { left: p.x + "px", top: p.y + "px", width: p.w + "px", height: p.h + "px" });
}
function btwPlace() {
  const sv = LS.get("btwWin", null);
  const w0 = (sv && sv.w) || 460, h0 = (sv && sv.h) || 560;
  btwApply(btwClamp(sv ? sv.x : window.innerWidth - w0 - 24, sv ? sv.y : (window.innerHeight - h0) / 2, w0, h0, true));
}
function btwSaveWin() {
  const c = $("#dlg-btw .modal-card");
  if ($("#dlg-btw").hidden || !c.offsetWidth) return;
  const r = c.getBoundingClientRect();
  LS.set("btwWin", { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
}
function btwWinInit() {
  const dlg = $("#dlg-btw"), c = $(".modal-card", dlg), head = $(".modal-head", dlg);
  head.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    const r = c.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    dlg.classList.add("dragging");
    const move = (ev) => {
      const p = btwClamp(ev.clientX - dx, ev.clientY - dy, r.width, r.height, false);
      c.style.left = p.x + "px";
      c.style.top = p.y + "px";
    };
    const up = () => {
      head.removeEventListener("pointermove", move);
      head.removeEventListener("pointerup", up);
      head.removeEventListener("pointercancel", up);
      dlg.classList.remove("dragging");
      btwSaveWin();
    };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up);
    head.addEventListener("pointercancel", up);
    e.preventDefault();
  });
  // 右下をつかんで変えた大きさを覚える。画面が狭くなって縮めたとき・開いたときに当てた大きさは覚えない
  let t = 0;
  new ResizeObserver(() => {
    clearTimeout(t);
    if (Date.now() - BTW.autoAt < 400) return;
    t = setTimeout(btwSaveWin, 200);
  }).observe(c);
  window.addEventListener("resize", () => {
    if (dlg.hidden) return;
    const r = c.getBoundingClientRect();
    btwApply(btwClamp(r.left, r.top, r.width, r.height, true));
  });
  // Esc で閉じるのは、最後に押したのがウィンドウの中のとき（文字を選んだあとなどフォーカスが body に落ちても効く）
  document.addEventListener("pointerdown", (e) => { BTW.lastIn = !dlg.hidden && c.contains(e.target); }, true);
  $("#btw-thread").addEventListener("click", (e) => {
    const cp = e.target.closest(".copy");
    if (cp) copy(cp.parentElement.querySelector("code").textContent, "コード");
  });
  // ページを閉じる・読み込み直すときは相手も終わらせる（残すと10分常駐する）
  window.addEventListener("pagehide", () => {
    if (!BTW.id) return;
    fetch("/api/btw/close", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", "X-ADE": "1" },
      body: JSON.stringify({ id: BTW.id }) }).catch(() => {});
  });
}
function btwEscTarget() {
  if ($("#dlg-btw").hidden) return false;
  const a = document.activeElement;
  return $("#dlg-btw").contains(a) || ((!a || a === document.body) && BTW.lastIn);
}
function btwDrop(id) { if (id) api("/api/btw/close", { id }).catch(() => {}); }
async function askBtw(sid, q, shown) {
  // 同じ会話について開いているウィンドウがあれば、その続きとして聞く（前のやりとりを消さない）
  if (!$("#dlg-btw").hidden && BTW.sid === sid && BTW.msgs.length) {
    if (BTW.state === "running") { BTW.pending = { q, shown }; toast("今の答えが終わったら続けて聞く"); return; }
    $("#btw-input").focus();
    btwFollow(q, shown);
    return;
  }
  btwDrop(BTW.id);                                // 別の会話のときは、開いたままの前の相手を終わらせる
  const seq = ++BTW.seq;
  btwReset(sid);
  BTW.msgs = [{ role: "user", text: shown || q }];
  BTW.state = "running";
  btwPlace();
  $("#dlg-btw").hidden = false;
  btwSize();                                      // 見えてから測る（隠れたままだと高さが 0 になる）
  $("#btw-input").focus();
  btwRender();
  try {
    const r = await api("/api/btw", { sid, text: q, shown: shown || q });
    if (seq !== BTW.seq) { btwDrop(r.id); return; }   // 待っている間に閉じた
    BTW.id = r.id;
    btwPoll(seq);
  } catch (e) {
    if (seq !== BTW.seq) return;
    BTW.state = "error"; BTW.error = e.message;
    btwRender();
  }
}
// 続けて聞く。q を渡さなければ入力欄の文を送る。shown は画面に出す文（選択部分の質問など、渡す文と違うとき）
async function btwFollow(q, shown) {
  const inp = $("#btw-input");
  const fromInput = typeof q !== "string";
  const text = fromInput ? inp.value.trim() : q;
  if (!text || !BTW.sid || BTW.state === "running") return;
  const seq = BTW.seq;
  const hist = BTW.msgs.slice();                  // 相手が終わっていたときに引き継ぐ、ここまでのやりとり
  if (fromInput) { inp.value = ""; btwSize(); }
  BTW.msgs = [...BTW.msgs, { role: "user", text: shown || text }];
  BTW.state = "running"; BTW.partial = ""; BTW.error = ""; BTW.warn = ""; BTW.stick = true;
  btwRender();
  if ($("#dlg-btw").contains(document.activeElement) || document.activeElement === document.body) inp.focus();  // 送るボタンを押すと無効になってフォーカスが外れるので戻す
  try {
    let r = null;
    if (BTW.id) {
      try { r = await api("/api/btw", { id: BTW.id, text, shown: shown || text }); }
      catch (e) { if (e.status !== 410) throw e; BTW.id = ""; }
    }
    if (!r) r = await api("/api/btw", { sid: BTW.sid, text, shown: shown || text, history: hist });
    if (seq !== BTW.seq) { if (r.id !== BTW.id) btwDrop(r.id); return; }
    BTW.id = r.id;
    btwPoll(seq);
  } catch (e) {
    if (seq !== BTW.seq) return;
    // 送れなかった質問はスレッドから外して入力欄に戻す（打ち直さなくてよいように）
    BTW.msgs = BTW.msgs.slice(0, -1);
    if (BTW.shown > BTW.msgs.length) { BTW.shown = BTW.msgs.length; $("#btw-live").previousElementSibling?.remove(); }
    if (fromInput && !inp.value.trim()) { inp.value = text; btwSize(); }
    BTW.state = "error"; BTW.error = e.message;
    btwRender();
  }
}
async function btwPoll(seq) {
  let fails = 0;
  while (seq === BTW.seq && BTW.id) {
    let b;
    try {
      const r = await fetch(`/api/btw?id=${BTW.id}&v=${BTW.v}`);
      if (!r.ok) throw new Error(r.status === 403 ? "合言葉が切れた。claude-ade で開き直して" : "");
      b = await r.json();
    } catch (e) {
      if (seq !== BTW.seq) return;
      if (++fails >= 5 && !BTW.warn) { BTW.warn = e.message || "サーバーにつながらない。つながったら続きを出す"; btwRender(); }
      await new Promise((ok) => setTimeout(ok, fails < 5 ? 1000 : 3000));
      continue;
    }
    if (seq !== BTW.seq) return;
    fails = 0;
    BTW.warn = "";
    if (b.gone) {
      BTW.id = "";
      if (BTW.state === "running") {
        BTW.state = "error"; BTW.error = "脇道の相手が途中で終わった。続けて聞けば、ここまでのやりとりを渡して新しい相手が答える";
      }
      btwRender();
      return;
    }
    BTW.v = b.version; BTW.msgs = b.msgs; BTW.partial = b.partial; BTW.state = b.state; BTW.error = b.error;
    btwRender();
    if (b.state !== "running") {
      if ($("#dlg-btw").contains(document.activeElement)) $("#btw-input").focus();
      if (BTW.pending) { const p = BTW.pending; BTW.pending = null; btwFollow(p.q, p.shown); }
      return;
    }
  }
}
function closeBtw() {
  BTW.seq++;
  btwDrop(BTW.id);
  BTW.id = ""; BTW.sid = ""; BTW.pending = null;
  $("#dlg-btw").hidden = true;
  S.btwClosedAt = Date.now();                     // 閉じた Esc の続けての Esc で、本体の返答を止めないように
  if (!$("#input").disabled) $("#input").focus();
}

// チャットの文字を選ぶと小さな入力欄が出る。質問を打って Enter で、選んだ部分について /btw と同じ脇道の質問をする。
// 入力欄にはまだ移さない（選んだ文字を Ctrl+C で写せるように）。文字を打ち始めたら入力欄に移る
const ASK_MAX = 4000;
let askText = "";
function askHide() {
  const a = $("#ask");
  if (a.hidden) return;
  a.hidden = true;
  $("#ask-q").value = "";
  askText = "";
}
function askShow() {
  // サブエージェントの会話（親の ID~agentId）は /btw の相手を立てられない（会話 ID でないので断られる）ので出さない
  if (!S.sel || S.sel.includes("~") || jobOf(S.sel)) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const r = sel.getRangeAt(0);
  if (!$("#scroller").contains(r.commonAncestorContainer)) return;
  const text = sel.toString().trim();
  if (!text) return;
  askText = text.length > ASK_MAX ? text.slice(0, ASK_MAX) + "…" : text;
  const rects = r.getClientRects();
  const first = rects[0] || r.getBoundingClientRect();
  const last = rects[rects.length - 1] || first;
  const a = $("#ask");
  $("#ask-quote").textContent = text.replace(/\s+/g, " ").slice(0, 80);
  $("#ask-q").value = "";
  a.hidden = false;
  const w = a.offsetWidth, h = a.offsetHeight;
  const x = Math.min(Math.max(8, last.left), window.innerWidth - w - 8);
  let y = last.bottom + 8;
  if (y + h > window.innerHeight - 8) y = Math.max(8, first.top - h - 8);
  a.style.left = x + "px";
  a.style.top = y + "px";
}
function askSubmit() {
  const q = $("#ask-q").value.trim();
  if (!q || !askText || !S.sel) return;
  const quote = askText;
  const body = quote.split("\n").map((l) => "> " + l).join("\n");
  const shown = `「${quote.replace(/\s+/g, " ").slice(0, 80)}${quote.length > 80 ? "…" : ""}」\n${q}`;
  askHide();
  window.getSelection().removeAllRanges();
  askBtw(S.sel, `会話の中の次の部分について質問する。\n\n${body}\n\n${q}`, shown);
}

async function stop() {
  if (!S.sel) return;
  try { await api("/api/stop", { sid: S.sel }); } catch (e) { toast(e.message); }
}

// 入力欄の Esc: 返答を中断する。待ちの指示があれば、止まったあとにそのまま続けて読み込ませる
async function escStop() {
  const r = S.run;
  if (!S.sel || !r || r.state !== "running") return;
  try {
    const res = await api("/api/stop", { sid: S.sel, next: true });
    if (res.resume) toast("中断して、待ちの指示を読み込ませる");
    else if (res.injected) toast("中断した。直前に直接渡した指示は claude に届いているので、続けて読まれることがある");
  } catch (e) { if (e.status !== 409) toast(e.message); }   // 409 は止める直前に返答が終わっただけ
}

// ---------------------------------------------------------------- 選ぶ・つなぐ

// 1会話モードでは自分で SSE を張らず、親の画面（panes.js）にまとめて受けてもらう。
// Chrome は同じホストへの同時接続が 6 本までで、枠ごとに張ると枠が増えたときに API の要求が詰まるため。
// EventSource と同じ形（addEventListener・onerror・close）で、親から届いたイベントを流す
function parentStream(sid, offset) {
  const key = Math.random().toString(36).slice(2, 12);
  const fns = {};
  const es = {
    onerror: null,
    addEventListener(t, fn) { (fns[t] ||= []).push(fn); },
    close() { window.removeEventListener("message", onMsg); toParent({ t: "unsub", key }); },
  };
  function onMsg(e) {
    if (e.origin !== location.origin || e.source !== parent || !e.data || e.data.t !== "ev" || e.data.key !== key) return;
    if (e.data.event === "error") { es.onerror?.(); return; }
    for (const fn of fns[e.data.event] || []) fn({ data: e.data.data });
  }
  window.addEventListener("message", onMsg);
  toParent({ t: "sub", key, sid, offset });
  setTimeout(() => { for (const fn of fns.open || []) fn({}); }, 0);
  return es;
}

function connect() {
  if (S.es) S.es.close();
  const url = S.sel ? `/api/stream?sid=${encodeURIComponent(S.sel)}&offset=${S.offset}` : "/api/stream";
  const es = EMBED && !QMODE && S.sel && parent !== window ? parentStream(S.sel, S.offset) : new EventSource(url);
  S.es = es;
  es.addEventListener("open", () => { S.esFails = 0; });
  es.addEventListener("sessions", (ev) => {
    S.data = JSON.parse(ev.data);
    overlayFocus(S.data.focus);
    // サーバーが落ちて立ち上げ直したなどで、返答中のはずの返答がサーバーに無い。返答中の表示（経過の秒数・止めるボタン）を消す。
    // 本当に返答中なら同じ流れの直後に run が届いて戻る（runs は毎回その時点の状態で作られる）
    const r = S.run;
    if (r && r.state === "running" && !Object.values(S.data.runs || {}).some((x) => x.state === "running" && (x.sid === r.sid || x.sid === S.sel))) {
      S.run = null;
      S.optimistic = [];
      renderQueue(); renderLive(); renderLog();
    }
    renderList();
    renderHead();
    updateComposer();
  });
  es.addEventListener("entries", (ev) => {
    const d = JSON.parse(ev.data);
    S.offset = d.offset;
    Object.assign(S.meta, d.meta || {});
    renderCtx();
    if (!d.entries.length) return;
    S.entries.push(...d.entries);
    if (S.entries.length > 1200) {
      S.entries = S.entries.slice(-1000);
      S.truncated = true;
      // 省いた発言の変換結果は捨てる（長く開いたままの会話で増え続けないように）
      const ids = new Set(S.entries.map((e) => e.id));
      for (const k of mdCache.keys()) if (!ids.has(k)) mdCache.delete(k);
    }
    if (S.pending && d.entries.some((e) => e.k === "say" && e.text.trim().startsWith(S.pending.text.trim().slice(0, 30)))) S.pending = null;
    // 会話ファイルに載った発言の仮表示を、1件ずつ対応させて消す（同じ文を2回送ったときに両方消さない）
    for (const e of d.entries) {
      if (e.k !== "user") continue;
      const i = S.optimistic.findIndex((o) => e.text.trim() === o.text.trim() && (e.images || 0) === (o.images || []).length);
      if (i >= 0) S.optimistic.splice(i, 1);
    }
    renderLog();
    renderLive();
    renderHead();
  });
  es.addEventListener("run", (ev) => onRun(JSON.parse(ev.data)));
  es.addEventListener("cprompt", (ev) => {           // 確認待ちの子セッションが聞いていること
    if (S.es !== es) return;                          // 切り替えた前の会話の分
    const next = JSON.parse(ev.data).prompt || null;
    if ((S.cprompt && S.cprompt.id) === (next && next.id)) return;
    S.cprompt = next;
    renderLive();
    updateComposer();
  });
  es.addEventListener("reset", () => select(S.sel, true));
  es.onerror = () => {
    es.close();
    if (S.es !== es) return;
    S.esFails++;
    if (S.esFails === 4) toast("サーバーに繋がらない。claude-ade で開き直して");
    setTimeout(() => { if (S.es === es) connect(); }, Math.min(10000, 1000 * S.esFails));
  };
}

// 返答の途中の文を、会話ファイルに載るまで下に残す。サーバーは会話ファイルの追記を返答の状態より先に流すので、
// もう今のターンに載っていれば残さない（残すと同じ文が4秒ほど2つ並ぶ）
function keepPending(text) {
  const head = text.trim().slice(0, 30);
  for (let i = S.entries.length - 1; i >= 0; i--) {
    const e = S.entries[i];
    if (e.k === "user") break;
    if (e.k === "say" && e.text.trim().startsWith(head)) return;
  }
  S.pending = { text, at: Date.now() };
}

function onRun(r) {
  if (r.forked_to && r.key === S.sel && r.forked_to !== S.sel && r.state === "running") {
    toast("分岐した新しい会話に移った");
    select(r.forked_to);
    return;
  }
  if (r.sid !== S.sel && r.key !== S.sel) return;
  const prev = S.run;
  if (prev && prev.partial && (!r.partial || r.state !== "running")) keepPending(prev.partial);
  const stateChanged = !prev || prev.state !== r.state;
  S.run = r;
  if (r.state !== "running") S.optimistic = [];
  if (stateChanged) { renderQueue(); renderLive(); renderLog(); renderHead(); updateComposer(); return; }
  // 流れている途中の更新は1コマに1回だけ描く（届くたびに全文を描き直すと重い）
  if (!S.liveRaf) S.liveRaf = requestAnimationFrame(() => { S.liveRaf = 0; renderQueue(); renderLive(); updateComposer(); });
}

// 入力欄のモデル・effort は、会話ごとに持つ。入力欄の選択は1つしかないので、そのままだと
// ある会話で選んだモデルが、別の会話へ移ったあとの送信に付いて行き、その会話のモデルを変えてしまう。
// 選んだ会話にだけ覚えさせる。選んでいない会話は、その会話でいま使っているモデルを出し、送るときはモデルを付けない
// （既定のモデルを付けて送ると、サーバーが set_model でその会話のモデルを既定に変えてしまう）
const modelAlias = (id) => (S.localModel && id === S.localModel.model ? "local" : /opus/i.test(id || "") ? "opus" : /sonnet/i.test(id || "") ? "sonnet" : /haiku/i.test(id || "") ? "haiku" : "");
// ローカルモデル（社内サーバー）の設定ファイルがあるときだけ、モデルの選択肢に足す
function syncLocalOption() {
  const sel = $("#model");
  if (!sel) return;
  const cur = [...sel.options].find((o) => o.value === "local");
  if (!S.localModel) { if (cur) cur.remove(); return; }
  if (cur) { cur.textContent = S.localModel.label; return; }
  const o = document.createElement("option");
  o.value = "local";
  o.textContent = S.localModel.label;
  sel.append(o);
}
// 送信に付けるモデル。この会話で利用者が選んだときだけ付け、それ以外は空（その会話のモデルのまま）
// 返答中に、動いているのと同じモデルを選んだだけなら付けない（付けると「変えた」扱いで待ちに回る）
const sendModel = () => {
  const m = ((S.optBy || {})[S.sel] || {}).model ?? "";
  const r = S.run;
  return m && m !== "local" && r && r.state === "running" && !r.want_model && modelAlias(r.model) === m ? "" : m;
};
function applyOpts(sid, curModel = "", run = null) {
  const o = (S.optBy || {})[sid] || {};
  // この画面で選んでいない会話の返答中は、動いている effort のままにする（読み込み直しで既定に戻ると、送った指示が待ちに回る）
  // run は読み込んだ会話のもの。まだ返答が無いうちは、そのプロセスのモデルを出す
  const running = run && run.state === "running";
  const cur = curModel || (run && (run.model || run.want_model)) || "";
  S.applyingOpts = true;
  try {
    for (const [id, v] of [["#model", o.model ?? modelAlias(cur)], ["#effort", o.effort ?? (running ? run.want_effort : S.defEffort) ?? ""]]) {
      const el = $(id);
      el.value = v || "";
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  } finally { S.applyingOpts = false; }
}

async function select(sid, keepState) {
  if (!sid) return;
  if (typeof paneTake === "function" && paneTake(sid)) return;   // 1枠目を閉じているときは、ほかの枠に入れる（panes.js）
  if (draftTimer) flushDraft();       // 打ちかけの下書きを、移る前の会話に残す
  askHide();
  endNewChat();
  if (S.sel !== sid || !keepState) {
    S.open.clear();
    S.pending = null;
    S.optimistic = [];
    mdCache.clear();
  }
  S.sel = sid;
  LS.set("sel", sid);
  toParent({ t: "sel", sid });
  applyOpts(sid);
  renderProgressBtn();
  if (S.es) { S.es.close(); S.es = null; }        // 読み込みを待つあいだに前の会話のイベント（確認カードなど）が混ざらないように
  S.entries = []; S.offset = 0; S.meta = {}; S.truncated = false; S.run = null; S.cprompt = null;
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
    applyOpts(sid, S.meta.cur_model, S.run); // 会話のモデルが分かったので入力欄に出し直す
  } catch (e) {
    if (S.sel !== sid) return;
    toast(e.message);
  }
  renderHead();
  renderLog(true);
  renderLive();
  updateComposer();
  connect();
  if (!$("#input").disabled && !$("#dlg-btw").contains(document.activeElement)) $("#input").focus();
}

function move(delta) {
  if (!S.order.length) return;
  const other = (sid) => !EMBED && typeof pnShowing === "function" && pnShowing(sid, PN.panes[0]);   // 2 枠目以降で出している会話は飛ばす
  let i = S.order.indexOf((typeof paneCurSid === "function" && paneCurSid()) || S.sel);
  for (let n = 0; n < S.order.length; n++) {
    i = i < 0 ? 0 : (i + delta + S.order.length) % S.order.length;
    if (!other(S.order[i])) break;
  }
  if (other(S.order[i])) return;
  select(S.order[i]);
  const el = $(`#list .item[data-sid="${CSS.escape(S.order[i])}"]`);
  if (el) el.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------- 名前を変える

function startRename() {
  if (!S.sel || S.sel.includes("~")) return;  // サブエージェントには名前を付けない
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
  if (name && name === t.textContent) return;   // 変えていなければ何もしない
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
    { label: "名前を変える", act: () => { if (typeof paneShowMain === "function") paneShowMain(); return S.sel === sid ? startRename() : select(sid).then(startRename); } },
    { label: "タイトルを作り直す", act: () => api("/api/retitle", { sid }).then(() => toast("タイトルを作っている（数秒）"), (e) => toast(e.message)) },
    "-",
    { label: "セッション ID をコピー", val: sid.slice(0, 8) + "…", act: () => copy(sid, "セッション ID") },
  ];
  if (agent) list.push({ label: "送り先の名前をコピー", val: agent, act: () => copy(agent, "送り先の名前") });
  list.push({ label: "続けるコマンドをコピー", val: "claude --resume", act: () => copy(`${cwd ? `cd ${JSON.stringify(cwd)} && ` : ""}claude --resume ${sid}`, "続けるコマンド") });
  if (cwd) list.push({ label: "フォルダのパスをコピー", val: short(cwd), act: () => copy(cwd, "フォルダのパス") });
  if (canArchive(it) && S.items.has(sid)) {
    list.push("-");
    list.push(it.archived ? { label: "Active に戻す", act: () => setArchived(sid, false) } : { label: "アーカイブ", act: () => setArchived(sid, true) });
    if (it.hidden) list.push({ label: "表示に戻す", act: () => setHidden([sid], false) });
    else if (canHide(it)) list.push({ label: "非表示", act: () => setHidden([sid], true) });
  }
  if (canDelete(it)) {
    list.push("-");
    list.push({ label: "削除", danger: true, act: () => deleteSession(sid) });
  }
  return list;
}
function openMenu(sid, x, y) {
  if (sid) showMenu(menuItems(sid), x, y);
}
const CHECK = `<svg class="chk" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M4.5 10.5 8.5 14.5 15.5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHEVRON = `<svg class="chev" viewBox="0 0 10 10" width="9" height="9" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function showMenu(items, x, y, { alignRight = false, above = false, kind = "session", minWidth = 0 } = {}) {
  const m = $("#menu");
  MENU = items;
  m.dataset.kind = kind;
  m.dataset.anchor = "";
  m.style.minWidth = minWidth ? `${minWidth}px` : "";
  document.querySelectorAll(".dd[aria-expanded]").forEach((b) => b.removeAttribute("aria-expanded"));
  m.innerHTML = MENU.map((it, i) => (it === "-" ? "<hr>"
    : `<button type="button" role="menuitem" data-i="${i}"${it.danger ? ' class="danger"' : ""}${it.check ? " data-check" : ""}><span>${esc(it.label)}</span>${it.val ? `<span class="val">${esc(it.val)}</span>` : ""}${it.check ? CHECK : ""}</button>`)).join("");
  m.hidden = false;
  const r = m.getBoundingClientRect();
  const left = alignRight ? x - r.width : x;
  const top = above ? y - r.height : y;
  m.style.left = Math.max(8, Math.min(left, innerWidth - r.width - 8)) + "px";
  m.style.top = Math.max(8, Math.min(top, innerHeight - r.height - 8)) + "px";
  const first = m.querySelector("button[data-check]") || m.querySelector("button");
  if (first) first.focus();
}

// OS 標準の <select> は出さず、自前のメニューで選ばせる。<select> は値の入れ物として隠して残す
// （既存の value の読み書きと change の購読はそのまま動く。value を代入したら表示も追従する）
function enhanceSelect(sel) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "dd";
  btn.setAttribute("aria-haspopup", "menu");
  sel.hidden = true;
  sel.after(btn);
  const sync = () => {
    const o = sel.options[sel.selectedIndex];
    btn.innerHTML = `<span class="dd-label">${esc(o ? o.textContent : "")}</span>${CHEVRON}`;
    if (sel._onSync) sel._onSync();
  };
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  Object.defineProperty(sel, "value", { configurable: true, get() { return desc.get.call(this); }, set(v) { desc.set.call(this, v); sync(); } });
  sel.addEventListener("change", sync);
  new MutationObserver(sync).observe(sel, { childList: true, characterData: true, subtree: true });
  sync();
  const open = () => {
    const m = $("#menu");
    if (!m.hidden && m.dataset.anchor === sel.id) { closeMenu(); return; }
    const r = btn.getBoundingClientRect();
    const items = [...sel.options].map((o) => ({
      label: o.textContent, check: o.value === sel.value,
      act: () => { sel.value = o.value; sel.dispatchEvent(new Event("change", { bubbles: true })); btn.focus(); },
    }));
    const need = items.length * 32 + 20;
    const above = innerHeight - r.bottom < need + 12 && r.top > need;
    showMenu(items, r.left, above ? r.top - 6 : r.bottom + 6, { above, kind: "select", minWidth: r.width });
    m.dataset.anchor = sel.id;
    btn.setAttribute("aria-expanded", "true");
  };
  btn.addEventListener("click", open);
  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); open(); }
  });
}
function closeMenu() {
  $("#menu").hidden = true;
  document.querySelectorAll(".dd[aria-expanded]").forEach((b) => b.removeAttribute("aria-expanded"));
}

// ---------------------------------------------------------------- 新しい会話

// 「＋」は会話画面を開く（ダイアログは使わない）。まだ sid が無い下書きの状態で、入力欄から送ると新しい会話ができる。
// 作業フォルダは画面の中で選ぶ（パスを打つと下のフォルダが絞られ、押すと中へ入れる。よく使うフォルダも押せる）
const NEW = { full: "", ok: false, base: "", parent: "", seq: 0, timer: 0, cands: [] };
const FOLDER_SVG = '<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M2.5 6.5a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8H16a1.5 1.5 0 0 1 1.5 1.5v6.2A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
const joinPath = (base, name) => (base === "/" ? "" : base) + "/" + name;

function endNewChat() {
  if (!S.newChat) return;
  S.newChat = false;
  clearTimeout(NEW.timer);
  $("#newbox").hidden = true;
  $("#scroller").hidden = false;
}
async function startNewChat(folder = "") {
  if (typeof folder !== "string") folder = "";   // ボタンの click イベントが渡ってきたとき
  if (typeof paneShowMain === "function") paneShowMain();   // 閉じている1枠目を戻す
  if (S.newChat) { if (folder) setNewPath(short(folder)); $("#input").focus(); return; }
  if (draftTimer) flushDraft();       // 打ちかけの下書きを、移る前の会話に残す
  askHide();
  S.open.clear(); S.pending = null; S.optimistic = [];
  mdCache.clear();
  if (S.es) { S.es.close(); S.es = null; }
  S.sel = "";
  LS.set("sel", "");
  S.entries = []; S.offset = 0; S.meta = {}; S.truncated = false; S.run = null; S.cprompt = null;
  renderCtx();
  S.newChat = true;
  renderProgressBtn();
  $("#empty").hidden = true;
  $("#chat").hidden = false;
  $("#pin").hidden = true;
  $("#to-bottom").hidden = true;
  $("#scroller").hidden = true;
  $("#newbox").hidden = false;
  $("#log").innerHTML = "";
  $("#live").innerHTML = "";
  $("#h-title").textContent = "新しい会話";
  $("#h-dot").className = `dot ${dotClass(false, false)}`;
  S.applyingOpts = true;
  ["#model", "#effort"].forEach((id) => { const el = $(id); el.value = id === "#model" ? S.defModel || "" : S.defEffort || ""; el.dispatchEvent(new Event("change", { bubbles: true })); });
  S.applyingOpts = false;
  $("#nb-name").value = "";
  $("#input").value = S.drafts.new || "";
  autosize();
  renderAttach();
  renderList();
  connect();
  updateComposer();
  $("#input").focus();
  NEW.ok = false;
  const last = folder || LS.get("lastFolder", "");   // 指定が無ければ、前回の会話を作ったフォルダから始める
  setNewPath(short(folder || NEW.full || last) || "~/project");
  try {
    const r = await api("/api/folders");
    S.home = r.home || S.home;
    NEW.cands = r.folders || [];
    if (!NEW.full && !last && r.default) setNewPath(short(r.default));
    renderNewCands();
  } catch { /* 候補が無くてもパスは打てる */ }
}
// 欄を書き換えてフォルダの中身を取り直す（欄を打ったときは input イベントから newLs を直接呼ぶ）
function setNewPath(v) {
  $("#nb-path").value = v;
  newLs(v);
}
async function newLs(raw) {
  const seq = ++NEW.seq;
  let r;
  try { r = await api(`/api/ls?path=${encodeURIComponent(raw)}`); } catch {
    if (seq !== NEW.seq || !S.newChat) return;
    // 中身が読めないとき（古いサーバーなど）は何も出さない。打ったパスはそのまま使える
    NEW.ok = true; NEW.full = raw.trim().replace(/^~/, S.home || "~"); NEW.parent = ""; NEW.base = "";
    $("#nb-path").parentElement.classList.remove("bad");
    $("#nb-up").disabled = true;
    $("#nb-h2").textContent = "";
    $("#nb-dirs").innerHTML = "";
    $(".nb-cols").classList.add("solo");   // 右の列が空になるので、左の1列だけにする
    renderNewCands();
    return;
  }
  if (seq !== NEW.seq || !S.newChat) return;
  $(".nb-cols").classList.remove("solo");
  NEW.ok = !!r.ok; NEW.base = r.base; NEW.parent = r.parent;
  if (r.ok) NEW.full = r.path;
  $("#nb-up").disabled = !r.parent;
  $("#nb-path").parentElement.classList.toggle("bad", !r.ok && !r.dirs.length);   // 打っている途中（候補がある）は赤くしない
  $("#nb-h2").textContent = r.base === "/" ? "/" : r.base.split("/").pop();
  $("#nb-dirs").innerHTML = r.dirs.map((d) => `<button type="button" class="nb-d" role="option" data-d="${esc(d)}">${FOLDER_SVG}<span>${esc(d)}</span></button>`).join("");
  renderNewCands();
}
function renderNewCands() {
  const cur = NEW.ok ? NEW.full : "";
  $("#nb-cands").innerHTML = NEW.cands.map((f) => {
    const i = f.lastIndexOf("/");
    const name = f === S.home ? "~" : f.slice(i + 1) || "/";
    return `<button type="button" class="${f === cur ? "sel" : ""}" data-folder="${esc(f)}"><span class="nb-n">${esc(name)}</span><span class="nb-p">${esc(short(f.slice(0, i)) || "/")}</span></button>`;
  }).join("");
}
// 質問モード: フォルダ選びの画面は出さず、入力欄だけの新しい会話にする。フォルダは ~/question 固定
function startQuestion() {
  startNewChat(Q_FOLDER);   // 最初の await までは同期で動くので、続けて見た目を直せる
  $("#newbox").hidden = true;
  $("#scroller").hidden = false;
  $("#h-title").textContent = "質問";
  $("#input").value = "";
  autosize();
}
async function sendNew(text, imgs) {
  if (!text) { toast("最初の指示を書いて"); return; }
  clearTimeout(NEW.timer);
  await newLs($("#nb-path").value);          // 打った直後でも、送る時点の欄で確かめる
  if (!NEW.ok) { toast("このフォルダは無い"); $("#nb-path").focus(); return; }
  const split = S.split, zukai = S.zukai, progress = progressOn("new");
  const body = (progress ? progressPrefix("") : "") + (zukai ? ZUKAI_PREFIX : "") + (split ? splitPrefix(split) : "") + text;
  S.sending = true;
  updateComposer();
  const model = $("#model").value, effort = $("#effort").value;
  try {
    const r = await api("/api/new", { cwd: NEW.full, text: body, name: $("#nb-name").value.trim(), model, effort,
                                      images: imgs.map(({ media_type, data }) => ({ media_type, data })) });
    if (typeof todoLinkCreated === "function") todoLinkCreated(r.sid, body);   // Todo から始めた会話なら、その項目に紐づける（todolink.js）
    if (!QMODE) { LS.set("lastFolder", NEW.full); delete S.drafts.new; LS.set("drafts", S.drafts); }
    delete S.attachBy.new;
    $("#input").value = "";
    if (split) setSplit("");
    if (zukai) { setZukai(false); zukaiStarted(); }
    if (progress) { progressMap()[r.sid] = 1; delete progressMap().new; LS.set("progress", progressMap()); }   // 新しい会話でのオンは、できた会話へ引き継ぐ
    // 新しい会話の画面で選んだモデル・effort を、できた会話の選択として引き継ぐ（モデルは指定したときだけ）
    (S.optBy ||= {})[r.sid] = { effort, ...(model && { model }) };
    await select(r.sid, true);
    S.optimistic = [optimisticOf(body, imgs.map((i) => i.url))];
    renderLive();
  } catch (e) {
    toast(e.message);
  } finally {
    S.sending = false;
    updateComposer();
  }
}

// ---------------------------------------------------------------- 明るさ

const THEMES = ["auto", "light", "dark"];
function applyTheme(t) {
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}
let openSettings = () => {};
let closeSettings = () => {};
const EFFORT_CHOICES = ["", "low", "medium", "high", "xhigh", "max"];
const MODEL_CHOICES = [["", "Claude の設定に従う"], ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]];


// ---------------------------------------------------------------- つなぎこみ

// ---- Todo（自分用のメモ）。サイドバーの一番上のバーで開閉する。日付ごとに持ち、2日分（既定は今日と明日）を並べて出す。保存先はこのブラウザの localStorage ----
const TODO = { items: [], daily: [], open: true, noteId: null, noteAt: 0, noteStub: null, edit: new Set(), drafts: {}, off: 0, day: "" };   // edit: 編集状態の日（追加の欄が出て名前を直接書き換えられる）、drafts: 日ごとの追加欄の書きかけ   // off: 今日から数えた、左に出す日の位置（0 なら今日と明日）
const DOW = "日月火水木金土";
const TODO_DEL = '<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const TODO_COPY = '<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><rect x="7.5" y="7.5" width="8" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M12.5 7.5v-1a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const TODO_LINK = '<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-.9.9M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l.9-.9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const TODO_PENCIL = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_PREV = '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M12.5 4.5 7 10l5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_NEXT = '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M7.5 4.5 13 10l-5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_FOLD = '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M5 12.5l5-5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_SWEEP = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_NOTE = '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M4 5.5h12M4 10h12M4 14.5h7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
const TODO_REPEAT = '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M4 9.5V8a3 3 0 0 1 3-3h8M12.5 2.5 15 5l-2.5 2.5M16 10.5V12a3 3 0 0 1-3 3H5M7.5 17.5 5 15l2.5-2.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_CHECK ='<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const todoId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const dayObj = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); };
const todayKey = () => dayKey(new Date());
const addDays = (k, n) => { const d = dayObj(k); d.setDate(d.getDate() + n); return dayKey(d); };
function dayDate(k) {
  const d = dayObj(k), y = d.getFullYear() === new Date().getFullYear() ? "" : `${d.getFullYear()}/`;
  return `${y}${d.getMonth() + 1}/${d.getDate()}（${DOW[d.getDay()]}）`;
}
function dayName(k) {
  const diff = Math.round((dayObj(k) - dayObj(todayKey())) / 86400000);
  return { "-2": "一昨日", "-1": "昨日", "0": "今日", "1": "明日", "2": "明後日" }[diff] || "";
}

// Todo に付ける URL。http / https だけ・空白なし・2000文字まで。scheme を省いて「example.com/x」と入れたら https:// を補う
function todoUrlOk(u) {
  if (!u || u.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(u)) return false;
  try { const x = new URL(u); return (x.protocol === "http:" || x.protocol === "https:") && !!x.hostname; } catch { return false; }
}
function todoUrlNormalize(v) {
  v = (v || "").trim();
  if (v && !/^[a-z][a-z0-9+.-]*:/i.test(v) && /^[^\s/]+\.[^\s/]+/.test(v)) v = "https://" + v;
  return v;
}
function todoLoad() {
  const v = LS.get("todos", []), t = todayKey();
  let fixed = false;
  TODO.items = (Array.isArray(v) ? v : [])
    .filter((x) => x && typeof x.id === "string" && typeof x.text === "string")
    .map((x) => {
      const ok = typeof x.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.date);
      if (!ok) fixed = true;
      const o = { id: x.id, text: x.text, done: !!x.done, date: ok ? x.date : t };   // 日付が無い古い項目は今日のものにする
      if (typeof x.note === "string" && x.note) o.note = x.note;
      if (typeof x.url === "string" && todoUrlOk(x.url)) o.url = x.url;   // 吹き出しで付けた URL（http / https のみ）
      if (o.url && typeof x.urlTitle === "string" && x.urlTitle) o.urlTitle = x.urlTitle.slice(0, 60);   // リンクの表示名（なければホスト名）
      if (typeof x.noteDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.noteDay)) o.noteDay = x.noteDay;   // メモに最後に書いた日
      if (typeof x.daily === "string" && x.daily) o.daily = x.daily;   // 毎日くり返す項目の元（TODO.daily）の id
      return o;
    });
  if (fixed) todoSave();
}
function todoSave() { LS.set("todos", TODO.items); }

// 毎日くり返す項目の元。{ id, text, last }（last: 最後に一覧へ入れた日。同じ日に2回入れない・消した項目を戻さないため）
function todoDailyLoad() {
  const v = LS.get("todoDaily", []);
  TODO.daily = (Array.isArray(v) ? v : []).filter((x) => x && typeof x.id === "string" && typeof x.text === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.last || ""));
}
function todoDailySave() { LS.set("todoDaily", TODO.daily); }
const todoIsDaily = (it) => !!(it && it.daily && TODO.daily.some((d) => d.id === it.daily));
// 毎日の項目の名前を直したら、次の日からの名前も変える
function todoDailyRename(it) {
  const d = it && it.daily && TODO.daily.find((x) => x.id === it.daily);
  if (d && d.text !== it.text) { d.text = it.text; todoDailySave(); }
}

// 日付が変わったときの持ち越し。前の日までに終わらなかった項目を今日へ移し、毎日の項目を今日の分だけ先頭に入れる。
// 毎日の項目は今日の分が新しく入るので、前の日の終わらなかった分は移さない（2つにならないように）。
// 別の窓や枠も同じことをするので、直前に保存済みの中身を読み直してから行う（何度呼んでも結果は同じ）
function todoRollover() {
  todoLoad(); todoDailyLoad();
  const t = todayKey();
  let moved = false, added = false;
  for (const x of TODO.items) {
    if (x.done || x.date >= t || todoIsDaily(x)) continue;
    x.date = t; moved = true;
  }
  const fresh = [];
  for (const d of TODO.daily) {
    if (d.last >= t) continue;
    d.last = t; added = true;
    if (!TODO.items.some((x) => x.daily === d.id && x.date === t)) fresh.push({ id: todoId(), text: d.text, done: false, date: t, daily: d.id });
  }
  if (fresh.length) TODO.items = [...fresh, ...TODO.items];
  if (added) todoDailySave();
  if (moved || fresh.length) todoSave();
}

// 畳んでいるときは上のバーだけ、開いているときは下のカードだけを見せる（開くとバーは隠れ、閉じるとカードが隠れる）
function todoSetOpen(on) {
  TODO.open = on;
  const panel = $("#todo-panel"), btn = $("#todo-btn");
  const hadFocus = $("#todo").contains(document.activeElement);   // 押したボタンが隠れる側にあるので、フォーカスを向こう側へ移す
  TODO.edit.clear(); TODO.drafts = {};
  if (on) { TODO.off = 0; renderTodo(); }
  $("#todo").classList.toggle("open", on);
  panel.inert = !on;
  $(".todo-head").inert = on;
  btn.setAttribute("aria-expanded", on ? "true" : "false");
  if (hadFocus) (on ? $(".todo-fold", panel) : btn).focus({ preventScroll: true });
}

// 開いているときの1行目（先頭の日の見出し）に、バーにあった前後の日への移動と、閉じるボタンも入れる
function todoDay(k, today, first) {
  const items = TODO.items.filter((x) => x.date === k);
  const open = items.filter((x) => !x.done), done = items.filter((x) => x.done);
  const next = addDays(k, 1), tip = esc(`${dayName(next) || dayDate(next)}にも入れる`), label = dayName(k) || dayDate(k);
  const editing = TODO.edit.has(k);
  const rows = [...open, ...done].map((x) => {
    const text = editing
      ? `<input class="todo-name" data-id="${esc(x.id)}" value="${esc(x.text)}" maxlength="200" autocomplete="off" spellcheck="false" aria-label="名前を直す">`
      : `<span class="todo-text">${esc(x.text)}</span>`;
    return `<li class="todo-item${x.done ? " done" : ""}" data-id="${esc(x.id)}"${editing ? "" : ' draggable="true"'}><input type="checkbox"${x.done ? " checked" : ""} aria-label="完了">${text}${todoIsDaily(x) && !editing ? `<span class="todo-note-mark todo-daily-mark" aria-label="繰り返し">${TODO_REPEAT}</span>` : ""}${editing ? `<span class="todo-acts">${x.done ? "" : `<button type="button" class="icon-btn todo-act todo-copy" aria-label="${tip}">${TODO_COPY}</button>`}<button type="button" class="icon-btn todo-act todo-del" aria-label="消す">${TODO_DEL}</button></span>` : ""}</li>`;   // 複製と消すは編集状態のときだけ（普段は出さず、幅も取らない）
  }).join("");
  const add = editing ? `<div class="todo-add"><input class="todo-in" data-date="${k}" value="${esc(TODO.drafts[k] || "")}" autocomplete="off" spellcheck="false" maxlength="200" placeholder="やることを追加" aria-label="${esc(label)}にやることを追加"></div>` : "";
  const tipEdit = editing ? "編集を終える" : "編集";
  const goPrev = first ? `<button type="button" class="icon-btn todo-prev" aria-label="1日前">${TODO_PREV}</button>` : "";
  const goNext = first ? `<button type="button" class="icon-btn todo-next" aria-label="1日後">${TODO_NEXT}</button>` : "";
  const sweep = done.length ? `<button type="button" class="icon-btn todo-sweep" aria-label="${esc(label)}の完了したものを消す">${TODO_SWEEP}</button>` : "";
  const fold = first ? `<button type="button" class="icon-btn todo-fold" aria-label="Todo を閉じる">${TODO_FOLD}</button>` : "";
  const named = k === today ? dayName(k) : "";   // 「今日」の名前を出すのは今日だけ。ほかの日は日付だけ
  const when = named ? `<span class="todo-day-name todo-day-word">${named}</span><span class="todo-day-date">${dayDate(k)}</span>` : `<span class="todo-day-name">${dayDate(k)}</span>`;   // 「今日」の語は狭いときに消せるよう別のクラスにしておく（日付だけでもオレンジで今日と分かる）
  const pad = '<span class="todo-pad"></span>';   // ボタンが無い行は同じ幅の空きを置いて、ごみ箱の位置をそろえる
  // 見出しは 左=閉じる（先頭の日だけ）・真ん中=‹ 日付 ›（先頭の日だけ矢印）・右=完了を消す・編集（編集は先頭の日の1つだけ。見えている日がまとめて編集状態になる）。先頭の日が今日でないときは、日付を押すと今日に戻る
  const mid = first && TODO.off !== 0 ? `<button type="button" class="todo-label todo-today" aria-label="今日に戻る">${when}</button>` : `<span class="todo-label">${when}</span>`;
  return `<section class="todo-day${k === today ? " is-today" : ""}" data-date="${k}">
    <div class="todo-day-head${first ? " first" : ""}"><span class="todo-side">${fold}</span><span class="todo-mid">${goPrev}${mid}${goNext}</span><span class="todo-tools">${sweep}${first ? `<button type="button" class="icon-btn todo-edit-btn${editing ? " on" : ""}" aria-label="${tipEdit}" aria-pressed="${editing}">${editing ? TODO_CHECK : TODO_PENCIL}</button>` : pad}</span></div>
    <ul class="todo-list">${rows || '<li class="todo-empty">なし</li>'}</ul>${add}
  </section>`;
}

function renderTodo() {
  const today = todayKey();
  TODO.day = today;
  const rest = TODO.items.filter((x) => x.date === today && !x.done).length;
  const badge = $("#todo-badge");
  badge.hidden = !rest;
  badge.textContent = rest > 99 ? "99+" : String(rest);
  const left = addDays(today, TODO.off), body = $("#todo-body");
  // 追加の欄や名前の欄で打っている最中なら、作り直したあともそこへ戻す。前後の日への移動ボタンも同じ（キーボードで続けて押せるように）
  const ae = document.activeElement, mine = ae && body.contains(ae);
  const ctl = mine && ["todo-prev", "todo-today", "todo-next"].find((c) => ae.classList.contains(c));
  const focus = mine && ae.classList.contains("todo-in") ? { add: ae.dataset.date } : mine && ae.classList.contains("todo-name") ? { name: ae.dataset.id } : ctl ? { ctl } : null;
  body.innerHTML = todoDay(left, today, true);   // 見ている日だけ（次の日へは右クリックの「次の日に送る」で移す）
  if (typeof todoLinkDecorate === "function") todoLinkDecorate(body);   // 会話に紐づいた項目に印を付ける（todolink.js）
  if (TODO.noteId) placeTodoNote();   // 並びが変わっても、開いているメモの吹き出しは項目についていく
  if (focus && focus.ctl) { (body.querySelector("." + focus.ctl) || body.querySelector(".todo-next")).focus({ preventScroll: true }); return; }   // 今日に戻ると「今日」ボタンは消える
  const inp = !focus ? null : focus.add ? [...body.querySelectorAll(".todo-in")].find((n) => n.dataset.date === focus.add) : [...body.querySelectorAll(".todo-name")].find((n) => n.dataset.id === focus.name);
  if (inp) { inp.focus({ preventScroll: true }); inp.setSelectionRange(inp.value.length, inp.value.length); }
}

// 追加の欄や名前の欄に文字を打っている最中か（別の窓の変更や日付の確認で作り直して、書きかけを消さないため）
const todoTyping = () => !$("#dlg-todo").hidden || (document.activeElement && $("#todo-body").contains(document.activeElement) && document.activeElement.tagName === "INPUT" && document.activeElement.type !== "checkbox");

// ---- 項目のメモ。項目をクリックすると、その項目のすぐ右に吹き出しのように開き、書いたぶんは自動で保存する（名前も上の欄で直せる）
const todoNoteItem = () => (TODO.noteId ? TODO.items.find((x) => x.id === TODO.noteId) : null);   // 別の窓で読み込み直されても、最新の項目を引く
// メモの日付見出し。その日に初めて書くとき、メモの末尾に「【12/3（木）】」を足してから書き始める（何日の記録か分かるように）
const todoNoteHead = (k) => `【${dayDate(k)}】\n`;
// 開いたときに足した見出しの後ろに何も書かずに閉じたら、見出しを取り除く（見ただけで見出しが増えないように）
function todoNoteStripStub() {
  const st = TODO.noteStub;
  TODO.noteStub = null;
  const it = st && TODO.items.find((x) => x.id === st.id);
  if (!it) return;
  const v = $("#tn-note").value;
  if (!v.endsWith(st.head)) return;
  const rest = v.slice(0, v.length - st.head.length).replace(/\n+$/, "");
  if (rest) it.note = rest; else delete it.note;
  if (st.prevDay) it.noteDay = st.prevDay; else delete it.noteDay;
  todoSave();
}
function openTodoNote(id) {
  const it = TODO.items.find((x) => x.id === id);
  if (!it) return;
  if (TODO.noteId) { todoNoteCommitTitle(); todoUrlConfirm(true); todoNoteStripStub(); }   // 別の項目のメモを開いていたら、その名前を確定し、書かなかった見出しを取り除いてから移る
  
  TODO.noteId = id;
  TODO.noteAt = performance.now();
  $("#tn-day").textContent = `${dayName(it.date) ? dayName(it.date) + " " : ""}${dayDate(it.date)}`;
  $("#tn-title").value = it.text;
  const note = $("#tn-note");
  note.value = it.note || "";
  const t = todayKey();
  if (it.noteDay !== t) {   // 今日まだ書いていなければ、今日の見出しを末尾に用意しておく
    const head = todoNoteHead(t);
    note.value = (note.value ? note.value.replace(/\n+$/, "") + "\n\n" : "") + head;
    TODO.noteStub = { id, head, prevDay: it.noteDay || "" };
  }
  $("#tn-daily").checked = todoIsDaily(it);
  todoUrlShow(it);
  if (typeof todoLinkNote === "function") todoLinkNote(it);   // 紐づいた会話と「会話を始める」（todolink.js）
  $("#dlg-todo").hidden = false;
  placeTodoNote();
  if ($("#dlg-todo").hidden) return;   // 置く場所が無ければ（項目が見えない）閉じている
  note.focus({ preventScroll: true });
  note.setSelectionRange(note.value.length, note.value.length);
  note.scrollTop = note.scrollHeight;
}
// 吹き出しを、開いている項目の右に置く。吹き出しの角（--ty）は項目の高さの真ん中に向ける。項目が見えなくなったら閉じる
function placeTodoNote() {
  const pop = $("#dlg-todo");
  if (pop.hidden) return;
  const body = $("#todo-body"), side = $("#side").getBoundingClientRect(), br = body.getBoundingClientRect();
  const li = [...body.querySelectorAll(".todo-item")].find((n) => n.dataset.id === TODO.noteId);
  const r = li && li.getBoundingClientRect();
  if (!li || !side.width || r.bottom < br.top + 4 || r.top > br.bottom - 4) { closeTodoNote(false); return; }
  body.querySelectorAll(".todo-item.noting").forEach((n) => n !== li && n.classList.remove("noting"));
  li.classList.add("noting");   // 開いている項目に色を残す
  const vw = window.innerWidth, vh = window.innerHeight, card = $(".todo-card").getBoundingClientRect();
  const left = Math.max(card.right + 10, side.right + 4), width = Math.max(240, Math.min(380, vw - left - 12));
  pop.style.left = `${left}px`;
  pop.style.width = `${width}px`;
  const h = pop.offsetHeight, cy = r.top + r.height / 2, top = Math.min(Math.max(8, cy - 28), Math.max(8, vh - h - 8));
  pop.style.top = `${top}px`;
  pop.style.setProperty("--ty", `${Math.min(Math.max(18, cy - top), Math.max(18, h - 18))}px`);
}
// リンクは「タイトル（なければホスト名）」のボタンで見せ、URL そのものは出さない。押すと別タブで開く。鉛筆を押すと、タイトルと URL を直す欄が開く
function todoUrlName(it) {
  if (it.urlTitle) return it.urlTitle;
  try { return new URL(it.url).hostname.replace(/^www\./, ""); } catch { return it.url; }
}
function todoUrlShow(it) {
  const go = $("#tn-url-go"), ed = $("#tn-url-edit");
  go.hidden = !it.url;
  go.title = it.url || "";
  $("#tn-url-name").textContent = it.url ? todoUrlName(it) : "";
  ed.className = it.url ? "tn-url-edit icon-btn" : "tn-url-edit add";
  ed.innerHTML = it.url ? TODO_PENCIL : `${TODO_LINK}<span>リンクを追加</span>`;
  ed.setAttribute("aria-label", it.url ? "リンクを編集" : "リンクを追加");
  $("#tn-url-form").hidden = true;
  $("#tn-url-view").hidden = false;
}
function todoUrlFormOpen() {
  const it = todoNoteItem();
  if (!it) return;
  $("#tn-url-title").value = it.urlTitle || "";
  $("#tn-url-in").value = it.url || "";
  $("#tn-url-view").hidden = true;
  $("#tn-url-form").hidden = false;
  placeTodoNote();
  (it.url ? $("#tn-url-title") : $("#tn-url-in")).focus();
}
// 確定。URL を空にして確定するとリンクを外す。ok=false のときは欄を開いたまま直させる
function todoUrlConfirm(quiet = false) {
  const it = todoNoteItem();
  if (!it || $("#tn-url-form").hidden) return true;
  const v = todoUrlNormalize($("#tn-url-in").value), title = $("#tn-url-title").value.trim().slice(0, 60);
  if (v.length > 2000) { if (!quiet) toast("URL が長すぎる（2000文字まで）"); return false; }
  if (v && !todoUrlOk(v)) { if (!quiet) toast("URL が正しくない"); return false; }
  if (v) { it.url = v; if (title) it.urlTitle = title; else delete it.urlTitle; } else { delete it.url; delete it.urlTitle; }
  todoSave();
  todoUrlShow(it);
  placeTodoNote();
  return true;
}
function todoUrlCancel() {
  const it = todoNoteItem();
  if (it) todoUrlShow(it);
  placeTodoNote();
}
function todoNoteCommitTitle() {
  const it = todoNoteItem(), inp = $("#tn-title"), v = inp.value.trim();
  if (!it) return;
  if (v && v !== it.text) { it.text = v; todoSave(); todoDailyRename(it); renderTodo(); }   // 一覧の名前もその場で変わる
  inp.value = it.text;   // 空にしたときは元のまま
}
function closeTodoNote(refocus = true) {
  if ($("#dlg-todo").hidden) return;
  todoNoteCommitTitle();
  todoUrlConfirm(true);   // 書きかけは、URL として正しければ確定する。直っていなければ捨てる
  todoNoteStripStub();
  const id = TODO.noteId;
  TODO.noteId = null;
  $("#dlg-todo").hidden = true;
  renderTodo();   // メモの有無の印を一覧に反映する
  if (!refocus) return;
  const li = [...$("#todo-body").querySelectorAll(".todo-item")].find((n) => n.dataset.id === id);
  if (li) $("input", li).focus({ preventScroll: true });
}

function wireTodo() {
  todoRollover();
  renderTodo();
  const body = $("#todo-body");
  const itemOf = (el) => { const li = el.closest(".todo-item"); return li ? TODO.items.find((x) => x.id === li.dataset.id) : null; };
  const change = () => { todoSave(); renderTodo(); };
  const pencil = () => body.querySelector(".todo-edit-btn");
  // 下端のつまみ: 上下にドラッグで高さを変えて覚える（ade:todoH）。ダブルクリックで中身に合わせた高さに戻す
  const grip = $("#todo-grip"), TODO_H = "ade:todoH";
  const setH = (h) => {
    if (h) { body.style.height = `${Math.round(h)}px`; body.classList.add("sized"); }
    else { body.style.height = ""; body.classList.remove("sized"); }
    if (TODO.noteId) placeTodoNote();
  };
  setH(Number(localStorage.getItem(TODO_H)) || 0);
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y0 = e.clientY, h0 = body.getBoundingClientRect().height;
    grip.setPointerCapture(e.pointerId); grip.classList.add("dragging"); document.body.classList.add("todo-resizing");
    const move = (ev) => setH(Math.max(60, Math.min(innerHeight * 0.8, h0 + ev.clientY - y0)));
    const up = () => {
      grip.removeEventListener("pointermove", move); grip.removeEventListener("pointerup", up); grip.removeEventListener("pointercancel", up);
      grip.classList.remove("dragging"); document.body.classList.remove("todo-resizing");
      if (body.style.height) localStorage.setItem(TODO_H, String(parseInt(body.style.height, 10)));
    };
    grip.addEventListener("pointermove", move); grip.addEventListener("pointerup", up); grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("dblclick", () => { localStorage.removeItem(TODO_H); setH(0); });
  // メモの吹き出し: 書いたら自動で保存。閉じるのは×・もう一度同じ項目を押す・外側を押す・Esc。別の項目を押すとそちらに移る
  $("#dlg-todo").addEventListener("click", (e) => { if (e.target.closest("[data-close]")) closeTodoNote(); });
  document.addEventListener("mousedown", (e) => {
    if ($("#dlg-todo").hidden) return;
    const t = e.target;
    if (t.closest("#dlg-todo") || (t.closest(".todo-item") && !t.closest("input, button"))) return;   // 項目を押したときの開閉・移動は click 側で決める
    closeTodoNote(false);
  }, true);
  window.addEventListener("resize", placeTodoNote);
  body.addEventListener("scroll", placeTodoNote);
  $("#tn-note").addEventListener("input", () => {
    const it = todoNoteItem();
    if (!it) return;
    const v = $("#tn-note").value;
    if (v) { it.note = v; it.noteDay = todayKey(); } else delete it.note;
    todoSave();
  });
  $("#tn-title").addEventListener("change", todoNoteCommitTitle);
  $("#tn-url-edit").addEventListener("click", todoUrlFormOpen);
  $("#tn-url-ok").addEventListener("click", () => { if (todoUrlConfirm()) $("#tn-note").focus(); });
  $("#tn-url-cancel").addEventListener("click", todoUrlCancel);
  $("#tn-url-form").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); if (todoUrlConfirm()) $("#tn-note").focus(); }
  });
  $("#tn-url-go").addEventListener("click", () => {
    const it = todoNoteItem();
    if (it?.url && todoUrlOk(it.url)) window.open(it.url, "_blank", "noopener,noreferrer");
  });
  // 「毎日くり返す」: オンにすると次の日から毎日、同じ名前の項目が今日の先頭に入る。オフにすると次の日から入らない（今ある項目は残る）
  $("#tn-daily").addEventListener("change", (e) => {
    const it = todoNoteItem();
    if (!it) return;
    todoNoteCommitTitle();
    if (e.target.checked) {
      const t = todayKey(), d = { id: todoId(), text: it.text, last: it.date > t ? it.date : t };
      TODO.daily.push(d);
      it.daily = d.id;
    } else {
      const id = it.daily;
      TODO.daily = TODO.daily.filter((d) => d.id !== id);
      TODO.items.forEach((x) => { if (x.daily === id) delete x.daily; });
    }
    todoDailySave(); todoSave(); renderTodo();
  });
  $("#tn-title").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); todoNoteCommitTitle(); $("#tn-note").focus(); }
  });
  $("#todo-btn").addEventListener("click", () => { todoSetOpen(!TODO.open); });
  const go = (off) => { TODO.edit.clear(); TODO.drafts = {}; TODO.off = off; renderTodo(); };
  // 追加の欄の書きかけを項目にする
  const addDraft = (date) => {
    const v = (TODO.drafts[date] || "").trim();
    delete TODO.drafts[date];
    if (v) TODO.items.push({ id: todoId(), text: v, done: false, date });
    return !!v;
  };
  body.addEventListener("change", (e) => {
    if (e.target.classList.contains("todo-name")) {   // 編集状態での名前の書き換え。空にしたときは元のまま
      const it = itemOf(e.target), v = e.target.value.trim();
      if (!it) return;
      if (v) it.text = v;
      e.target.value = it.text;
      todoSave(); todoDailyRename(it);
      return;
    }
    const it = e.target.type === "checkbox" ? itemOf(e.target) : null;
    if (!it) return;
    it.done = e.target.checked;
    todoSave(); renderTodo();
    const li = [...body.querySelectorAll(".todo-item")].find((n) => n.dataset.id === it.id);
    if (li) $("input", li).focus({ preventScroll: true });
  });
  body.addEventListener("click", (e) => {
    const t = e.target;
    if (t.closest(".todo-edit-btn")) {
      // 編集マーク（先頭の日の右上に1つだけ）: 見えている日をまとめて編集状態にする（追加の欄が出て、名前を直接書き換えられる）。もう一度押すと終える
      
      const dates = [...body.querySelectorAll(".todo-day")].map((d) => d.dataset.date);
      if (dates.some((d) => TODO.edit.has(d))) { dates.forEach((d) => { TODO.edit.delete(d); addDraft(d); }); todoSave(); renderTodo(); pencil()?.focus({ preventScroll: true }); return; }
      dates.forEach((d) => TODO.edit.add(d));
      renderTodo();
      const inp = body.querySelector(".todo-in");
      if (inp) { inp.focus({ preventScroll: true }); inp.scrollIntoView({ block: "nearest" }); }
    } else if (t.closest(".todo-fold")) {
      todoSetOpen(false);
    } else if (t.closest(".todo-prev")) {
      go(TODO.off - 1);
    } else if (t.closest(".todo-next")) {
      go(TODO.off + 1);
    } else if (t.closest(".todo-today")) {
      go(0);
    } else if (t.closest(".todo-sweep")) {
      const date = t.closest(".todo-day").dataset.date;
      TODO.items = TODO.items.filter((x) => !(x.date === date && x.done));
      change();
    } else if (t.closest(".todo-copy")) {
      // 終わらなかったものを次の日にも入れる（元は残す）
      const it = itemOf(t), to = it && addDays(it.date, 1);
      if (!it) return;
      if (TODO.items.some((x) => x.date === to && !x.done && x.text === it.text)) { toast(`${dayName(to) || dayDate(to)}にもう入ってる`); return; }
      TODO.items.push({ id: todoId(), text: it.text, done: false, date: to, ...(it.note ? { note: it.note, ...(it.noteDay ? { noteDay: it.noteDay } : {}) } : {}), ...(it.url ? { url: it.url, ...(it.urlTitle ? { urlTitle: it.urlTitle } : {}) } : {}) });   // メモとリンクも一緒に写す
      change();
    } else if (t.closest(".todo-del")) {
      const it = itemOf(t);
      if (it) { TODO.items = TODO.items.filter((x) => x !== it); change(); }
    } else if (t.closest(".todo-item") && !t.closest("input, button")) {
      // 項目（文字や余白）をクリックすると、その項目のメモが右に開く。編集状態の日は名前を直す欄なので開かない
      const li = t.closest(".todo-item");
      if (li.querySelector(".todo-name")) return;
      if (TODO.noteId !== li.dataset.id) openTodoNote(li.dataset.id);
      else if (performance.now() - TODO.noteAt > 400) closeTodoNote();   // 開いている項目をもう一度押すと閉じる（開いた直後のダブルクリックは無視）
    }
  });
  // 項目の右クリック: 未完了の項目を次の日へ送る（日付を1日進める。元の日には残さない）
  body.addEventListener("contextmenu", (e) => {
    const it = itemOf(e.target);
    if (!it || it.done || e.target.closest("input:not([type=checkbox])")) return;
    e.preventDefault();
    const to = addDays(it.date, 1), name = dayName(to) || dayDate(to);
    showMenu([{ label: "次の日に送る", act: () => {
      if (TODO.noteId === it.id) closeTodoNote();
      it.date = to;
      change();
      toast(`${name}に送った`);
    } }], e.clientX, e.clientY, { kind: "todo" });
  });
  // 追加の欄: Enter で足して、欄は残るので次々打てる。Esc で編集を終える（見えている日すべての書きかけは捨てる）
  body.addEventListener("input", (e) => { if (e.target.classList.contains("todo-in")) TODO.drafts[e.target.dataset.date] = e.target.value; });
  body.addEventListener("keydown", (e) => {
    const inp = e.target;
    const isAdd = inp.classList.contains("todo-in"), isName = inp.classList.contains("todo-name");
    if (!isAdd && !isName) return;
    const date = isAdd ? inp.dataset.date : inp.closest(".todo-day").dataset.date;
    if (e.key === "Escape") {
      e.preventDefault(); e.stopPropagation();
      if (isName) { const it = itemOf(inp); if (it) inp.value = it.text; }   // 書きかけの書き換えは戻す
      TODO.edit.clear(); TODO.drafts = {};
      renderTodo();
      pencil()?.focus({ preventScroll: true });
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (isName) { inp.dispatchEvent(new Event("change", { bubbles: true })); [...body.querySelectorAll(".todo-in")].find((n) => n.dataset.date === date)?.focus({ preventScroll: true }); return; }
    if (!addDraft(date)) return;
    todoSave(); renderTodo();
    [...body.querySelectorAll(".todo-in")].find((n) => n.dataset.date === date)?.scrollIntoView({ block: "nearest" });
  });
  // 項目をドラッグして、落とした位置に入れる。同じ日の並び替えも、別の日へ移すのも同じ操作。
  // 項目の上半分なら手前、下半分なら後ろに入り、その位置に線が出る。別の日の何もないところに落とすとその日の末尾に入る。
  // 未完了と完了済みは一覧で分かれて出るので、グループが違う項目の上は「項目に落とした」扱いにしない（同じ日なら何も起きない）
  let dragId = null;
  const dragged = () => (dragId ? TODO.items.find((x) => x.id === dragId) : null);
  const spot = (e) => {
    const it = dragged(), day = e.target.closest ? e.target.closest(".todo-day") : null;
    if (!it || !day) return null;
    const li = e.target.closest(".todo-item"), t = li && li.dataset.id !== it.id ? TODO.items.find((x) => x.id === li.dataset.id) : null;
    if (!t || t.done !== it.done) return { day, li: null, target: null, before: false };
    const r = li.getBoundingClientRect();
    return { day, li, target: t, before: e.clientY < r.top + r.height / 2 };
  };
  const markDrop = (s) => {
    const it = dragged();
    body.querySelectorAll(".todo-day").forEach((d) => d.classList.toggle("drop", !!(s && it && !s.target && d === s.day && d.dataset.date !== it.date)));
    body.querySelectorAll(".drop-before, .drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after"));
    if (s && s.li) s.li.classList.add(s.before ? "drop-before" : "drop-after");
  };
  body.addEventListener("dragstart", (e) => {
    const li = e.target.closest ? e.target.closest(".todo-item") : null;
    if (!li) { e.preventDefault(); return; }
    dragId = li.dataset.id;
    
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
    li.classList.add("dragging");
  });
  body.addEventListener("dragover", (e) => {
    const s = spot(e);
    if (!s) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    markDrop(s);
  });
  body.addEventListener("dragleave", (e) => { if (!body.contains(e.relatedTarget)) markDrop(null); });
  body.addEventListener("drop", (e) => {
    const s = spot(e), it = dragged();
    markDrop(null);
    if (!s || !it) return;
    e.preventDefault();
    dragId = null;
    const date = s.day.dataset.date;
    if (!s.target && date === it.date) return;   // 同じ日の何もないところに落としても動かさない
    TODO.items = TODO.items.filter((x) => x !== it);
    it.date = date;
    if (s.target) { const i = TODO.items.indexOf(s.target); TODO.items.splice(s.before ? i : i + 1, 0, it); }
    else TODO.items.push(it);
    change();
  });
  body.addEventListener("dragend", () => {
    dragId = null;
    markDrop(null);
    body.querySelectorAll(".dragging").forEach((n) => n.classList.remove("dragging"));
  });
  // 別の窓で変えたら、こちらにも反映する。日付をまたいだら今日の位置を取り直す
  window.addEventListener("storage", (e) => {
    if ((e.key === "ade:todos" || e.key === "ade:todoDaily") && !todoTyping()) { todoLoad(); todoDailyLoad(); renderTodo(); }
  });
  setInterval(() => { if (todayKey() !== TODO.day && !todoTyping()) { todoRollover(); renderTodo(); } }, 30000);
}

function wire() {
  const listClick = (e) => {
    const nw = e.target.closest(".grp-new");
    if (nw) { startNewChat(nw.dataset.new); return; }   // プロジェクト見出しの「＋」: そのフォルダで新しい会話
    const act = e.target.closest(".item-act");
    if (act) {
      const gh = act.closest("[data-grp]");
      if (gh) { groupAct(gh.dataset.grp, act.dataset.act); return; }
      const row = act.closest(".item");
      const a = act.dataset.act;
      const key = row.dataset.job ? "job:" + row.dataset.job : row.dataset.sid;
      if (a === "delete") deleteSession(row.dataset.sid);
      else if (a === "hide" || a === "show") setHidden([key], a === "hide");
      else setArchived(row.dataset.sid, a === "archive");
      return;
    }
    const tw = e.target.closest("[data-twist]");
    if (tw) {
      const k = tw.dataset.twist;
      const open = tw.classList.contains("open");
      S.treeOpen.delete(k); S.treeShut.delete(k);
      (open ? S.treeShut : S.treeOpen).add(k);
      for (const [n, set] of [["treeOpen", S.treeOpen], ["treeShut", S.treeShut]]) LS.set(n, [...set].slice(-300));
      renderList();
      return;
    }
    const gt = e.target.closest("[data-grp]");
    if (gt) {
      const k = gt.dataset.grp;
      if (S.grpClosed.has(k)) S.grpClosed.delete(k); else S.grpClosed.add(k);
      LS.set("grpClosed", [...S.grpClosed]);
      renderList();
      refocus("data-grp", k);
      return;
    }
    const more = e.target.closest("[data-more]");
    if (more) {
      const k = more.dataset.more;
      if (S.grpOpen.has(k)) S.grpOpen.delete(k); else S.grpOpen.add(k);
      renderList();
      refocus("data-more", k);
      return;
    }
    const tg = e.target.closest("[data-toggle]");
    if (tg) {
      const k = tg.dataset.toggle;
      if (S.closed.has(k)) S.closed.delete(k); else S.closed.add(k);
      LS.set("closed", [...S.closed]);
      tg.parentElement.classList.toggle("closed");
      return;
    }
    const it = e.target.closest(".item");
    if (!it) return;
    if (!it.dataset.sid) { toast("このセッションの会話ファイルは分からない"); return; }
    if (typeof paneReveal === "function" && paneReveal(it.dataset.sid)) {   // ほかの枠で出している会話は、その枠へ移る（同じ会話を 2 つ出さない。panes.js）
      if (e.currentTarget.id === "hd-list") closeHidden(false);
      return;
    }
    if (typeof paneRoute === "function" && paneRoute(it.dataset.sid)) return;   // 2枠目以降を選んでいれば、その枠に入れる（panes.js）
    select(it.dataset.sid);
    if (e.currentTarget.id === "hd-list") closeHidden(false);  // 非表示のダイアログからは、開いたらダイアログを閉じて会話を見せる
  };
  const inbox = $("#inbox");
  inbox.addEventListener("click", (e) => {
    const o = e.target.closest(".orb");
    if (!o) return;
    setPeek("");
    if (typeof paneReveal === "function" && paneReveal(o.dataset.orb)) return;   // ほかの枠で出していれば、その枠へ
    select(o.dataset.orb);
  });
  inbox.addEventListener("mouseover", (e) => { const o = e.target.closest(".orb"); if (o && !o.classList.contains("out")) setPeek(o.dataset.orb); });
  inbox.addEventListener("mouseleave", () => setPeek(""));
  inbox.addEventListener("focusin", (e) => { const o = e.target.closest(".orb"); if (o) setPeek(o.dataset.orb); });
  inbox.addEventListener("focusout", () => setPeek(""));
  $("#list").addEventListener("click", listClick);
  $("#hd-list").addEventListener("click", listClick);
  $("#log").addEventListener("click", (e) => {
    const cp = e.target.closest(".copy");
    if (cp) { copy(cp.parentElement.querySelector("code").textContent, "コード"); return; }
    const rw = e.target.closest("[data-rw]");
    if (rw) { rewindTo(rw.dataset.rw); return; }
    const tf = e.target.closest("[data-tool-for]");
    if (tf) {   // 返答の左のスパナ。文の前（上）と後（下）のツールのかたまりをまとめて開閉する
      const ids = tf.dataset.toolFor.split(" ");
      const open = !S.open.has(ids[0]);
      for (const id of ids) if (open) S.open.add(id); else S.open.delete(id);
      const say = tf.parentElement;
      say.classList.toggle("tools-open", open);
      for (const sib of [say.previousElementSibling, say.nextElementSibling]) {
        if (ids.includes(sib?.querySelector(":scope > [data-tool]")?.dataset.tool)) sib.classList.toggle("open", open);
      }
      return;
    }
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
  // 一番下を見ているときに、入力欄が伸びる・待ちの行が出る・窓が縮むと、会話の欄が縮んで最後が下に隠れる。下に付いたままにする
  let atBottom = true;
  $("#scroller").addEventListener("scroll", () => { atBottom = nearBottom(); if (atBottom) $("#to-bottom").hidden = true; queuePin(); });
  new ResizeObserver(() => { if (atBottom) toBottom(); }).observe($("#scroller"));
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
    } else if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229 && !e.repeat) {
      // 日本語入力の変換を取り消す Esc では止めない。打ちかけの文は残す
      if (S.run && S.run.state === "running" && Date.now() - (S.btwClosedAt || 0) > 800) { e.preventDefault(); escStop(); }
    }
  });
  setupImages();
  $("#queue").addEventListener("click", (e) => {
    const im = e.target.closest("img.q-img");
    if (im) { openLightbox(im.src); return; }
    const b = e.target.closest("[data-q]");
    if (b) queueAct(b.dataset.q, b.dataset.id || "");
  });
  $("#queue").addEventListener("error", (e) => {
    const im = e.target;
    if (!(im.matches && im.matches("img.q-img"))) return;
    const g = im.closest(".q-imgs");
    if (!g) return;
    S.qImgBad.add(g.dataset.id);
    renderQueue();
  }, true);
  $("#btn-send").addEventListener("click", send);
  $("#btn-stop").addEventListener("click", stop);
  ["#model", "#effort"].forEach((id) => enhanceSelect($(id)));
  $("#model")._onSync = $("#effort")._onSync = renderMainBtn;   // 値が変わるたびにモデル名ボタンの表示を合わせる
  renderMainBtn();
  $("#btn-model").addEventListener("click", () => openSplitMenu("main"));
  // デフォルトモデルは設定で決める。入力欄で変えた分はその場だけ（前の版で残していた値は、未設定のときの初期値に引き継ぐ）
  const known = (v) => MODEL_CHOICES.some(([k]) => k === v);
  let defModel = LS.get("defaultModel", LS.get("model", ""));
  if (!known(defModel)) defModel = "";
  S.defModel = defModel;
  const setModel = (v) => { defModel = S.defModel = v; LS.set("defaultModel", v); $("#model").value = v; };
  $("#model").value = defModel;
  let defEffort = LS.get("defaultEffort", LS.get("effort", ""));
  if (!EFFORT_CHOICES.includes(defEffort)) defEffort = "";
  S.defEffort = defEffort;
  const setEffort = (v) => { defEffort = S.defEffort = v; LS.set("defaultEffort", v); $("#effort").value = v; };
  $("#effort").value = defEffort;
  ["#model", "#effort"].forEach((id) => $(id).addEventListener("change", () => {
    if (S.sel && !S.newChat && !S.applyingOpts) (S.optBy ||= {})[S.sel] = { model: $("#model").value, effort: $("#effort").value };
    updateComposer();
  }));
  setSplit("");
  renderSplitBtns();
  document.querySelectorAll(".tg[data-split]").forEach((b) => {
    b.addEventListener("click", () => setSplit(S.split === b.dataset.split ? "" : b.dataset.split));
    b.addEventListener("contextmenu", (e) => { e.preventDefault(); openSplitMenu(b.dataset.split); });
  });
  document.querySelectorAll(".tgd[data-split-more]").forEach((b) => b.addEventListener("click", () => openSplitMenu(b.dataset.splitMore)));
  $("#split-menu").addEventListener("click", (e) => {
    const x = e.target.closest("button[data-k]");
    if (!x) return;
    const kind = splitMenuKind;
    if (kind === "main") {   // 次に送る指示のモデル・effort（その場だけ。既定は設定で決める）
      const sel = $(x.dataset.k === "model" ? "#model" : "#effort");
      sel.value = x.dataset.v;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      S.splitOpts = { ...S.splitOpts, [kind]: { ...splitOptOf(kind), [x.dataset.k]: x.dataset.v } };
      LS.set("splitOpts", S.splitOpts);
      renderSplitBtns();
    }
    renderSplitMenu();
    if (e.detail === 0) $("#split-menu").querySelector(`button[data-k="${x.dataset.k}"][data-v="${x.dataset.v}"]`)?.focus();   // キーボードで選んだときだけフォーカスを戻す
  });
  setZukai(false);
  $("#btn-zukai").addEventListener("click", () => setZukai(!S.zukai));
  $("#btn-progress").addEventListener("click", () => setProgress(!progressOn(S.newChat ? "" : S.sel)));
  renderProgressBtn();
  $("#zk-btn").addEventListener("click", openZukaiMenu);
  $("#zk-menu").addEventListener("click", (e) => {
    const x = e.target.closest("button[data-zk]");
    if (!x) return;
    const it = ZK.items.find((i) => i.name === x.dataset.zk);
    if (it) zpShow(it);   // 図解の枠に出す（別のタブは枠の右上から）
    closeZukaiMenu();
  });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#zk-menu, #zk-btn")) closeZukaiMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeZukaiMenu(); });
  window.addEventListener("blur", closeZukaiMenu);
  if (!EMBED) {
    loadZukai();
    setInterval(() => { if (!document.hidden) loadZukai(); }, 5000);   // ADE の会話で作った図をすぐ枠に出すため短め（一覧を読むだけ）
    document.addEventListener("visibilitychange", () => { if (!document.hidden) loadZukai(); });
  }
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#split-menu, .tgd, #btn-model")) closeSplitMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSplitMenu(); });
  window.addEventListener("blur", closeSplitMenu);
  $("#h-title-edit").addEventListener("blur", () => endRename(true));
  $("#h-title-edit").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;   // 日本語の変換中の Enter・Esc は変換の操作
    if (e.key === "Enter") { e.preventDefault(); endRename(true); $("#input").focus(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endRename(false); $("#input").focus(); }
  });
  // タイトルを押すと名前を変えられる（新しい会話の画面では、下の「名前」欄へ）
  $("#h-title").addEventListener("click", () => { if (S.newChat) $("#nb-name").focus(); else startRename(); });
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
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#menu") && !e.target.closest("#btn-settings, .dd")) closeMenu(); });
  window.addEventListener("blur", closeMenu);
  window.addEventListener("resize", closeMenu);
  $("#list").addEventListener("scroll", closeMenu);
  $("#scroller").addEventListener("scroll", closeMenu);

  $("#btn-new").addEventListener("click", startNewChat);
  $("#btn-new2").addEventListener("click", startNewChat);
  $("#nb-path").addEventListener("input", () => { clearTimeout(NEW.timer); const v = $("#nb-path").value; NEW.timer = setTimeout(() => newLs(v), 150); });
  $("#nb-path").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    const only = !NEW.ok && $("#nb-dirs").querySelectorAll("button[data-d]");
    if (only && only.length === 1) { setNewPath(short(joinPath(NEW.base, only[0].dataset.d)) + "/"); return; }   // 候補が1つなら補完する
    $("#input").focus();
  });
  $("#nb-up").addEventListener("click", () => { if (NEW.parent) setNewPath(short(NEW.parent) + (NEW.parent === "/" ? "" : "/")); $("#nb-path").focus(); });
  $("#nb-dirs").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-d]");
    if (b) setNewPath(short(joinPath(NEW.base, b.dataset.d)) + "/");
  });
  $("#nb-cands").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-folder]");
    if (!b) return;
    NEW.full = b.dataset.folder;
    setNewPath(short(b.dataset.folder));
    $("#input").focus();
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
  if (!EMBED) {
    loadUsage();
    setInterval(() => { if (!document.hidden) loadUsage(); }, 30000);
    window.addEventListener("focus", () => loadUsage());
    loadLocalLoad();
    setInterval(() => { if (!document.hidden) loadLocalLoad(); }, 5000);
    window.addEventListener("focus", () => loadLocalLoad());
  } else {
    // 埋め込みの窓は usage を読まないので、ローカルモデルの選択肢だけ取ってくる
    api("/api/local-model").then((u) => { S.localModel = u.local_model || null; syncLocalOption(); }).catch(() => {});
  }

  let theme = LS.get("theme", "auto");
  applyTheme(theme);
  const setTheme = (t) => { theme = t; LS.set("theme", t); applyTheme(t); };
  const dlgSet = $("#dlg-settings");
  const renderSettings = () => {
    $("#st-model-def").textContent = S.claudeModel ? `Claude の設定（${S.claudeModel}）` : "Claude の設定";
    $("#st-effort-def").textContent = S.claudeEffort ? `Claude の設定（${S.claudeEffort}）` : "Claude の設定";
    for (const g of dlgSet.querySelectorAll("[data-seg]")) {
      const cur = { theme, model: defModel, effort: defEffort }[g.dataset.seg];
      for (const b of g.querySelectorAll("button")) {
        const on = b.dataset.v === cur;
        b.classList.toggle("on", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
        b.tabIndex = on ? 0 : -1;
      }
    }
  };
  const perInput = $("#st-per");
  const showPer = () => {
    perInput.value = perGroup();
    perInput.style.setProperty("--p", `${((perGroup() - perInput.min) / (perInput.max - perInput.min)) * 100}%`);
    $("#st-per-v").textContent = `${perGroup()} 件`;
  };
  perInput.addEventListener("input", () => {
    S.per = Number(perInput.value);
    LS.set("perGroup", S.per);
    showPer();
    renderList();
  });
  openSettings = () => { closeMenu(); renderSettings(); showPer(); dlgSet.hidden = false; dlgSet.querySelector("button.on").focus(); };
  closeSettings = () => { dlgSet.hidden = true; $("#btn-settings").focus(); };
  dlgSet.addEventListener("click", (e) => {
    if (e.target === dlgSet || e.target.closest("[data-close]")) { closeSettings(); return; }
    const b = e.target.closest(".seg button");
    if (!b) return;
    const kind = b.parentElement.dataset.seg;
    if (kind === "theme") setTheme(b.dataset.v);
    else if (kind === "model") setModel(b.dataset.v);
    else setEffort(b.dataset.v);
    renderSettings();
  });
  // 矢印キーで隣の選択肢へ
  dlgSet.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const b = e.target.closest(".seg button");
    if (!b) return;
    const all = [...b.parentElement.querySelectorAll("button")];
    const next = all[(all.indexOf(b) + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
    e.preventDefault();
    next.click();
    next.focus();
  });
  $("#btn-settings").addEventListener("click", (e) => { e.stopPropagation(); if (dlgSet.hidden) openSettings(); else closeSettings(); });
  $("#st-hid").addEventListener("click", openHidden);
  $("#dlg-hidden").addEventListener("click", (e) => {
    if (e.target === $("#dlg-hidden") || e.target.closest("[data-close]")) closeHidden();
  });

  $("#dlg-btw").addEventListener("click", (e) => {
    if (e.target === $("#dlg-btw") || e.target.closest("[data-close]")) closeBtw();
  });
  $("#btw-copy").addEventListener("click", () => {
    const last = [...BTW.msgs].reverse().find((m) => m.role === "assistant");
    if (last) copy(last.text, "答え");
  });
  btwWinInit();
  $("#btw-send").addEventListener("click", () => btwFollow());
  $("#btw-input").addEventListener("input", () => { btwSize(); btwSendState(); });
  $("#btw-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); btwFollow(); }
  });

  $("#scroller").addEventListener("mouseup", () => setTimeout(askShow, 0));
  $("#scroller").addEventListener("scroll", () => {
    if (document.activeElement !== $("#ask-q") && !$("#ask-q").value) askHide();
  });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#ask")) askHide(); });
  $("#ask-q").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); askSubmit(); }
  });
  document.addEventListener("keydown", (e) => {
    // 質問欄が出ているとき、文字を打ち始めたらそのまま質問欄に入る（日本語入力の最初のキーも含む）
    if ($("#ask").hidden || document.activeElement === $("#ask-q")) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.key.length === 1 || e.key === "Process" || e.keyCode === 229) $("#ask-q").focus();
  }, true);

  document.addEventListener("keydown", (e) => {
    if (QMODE && e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "q") { e.preventDefault(); toParent({ t: "qnew" }); return; }   // 小窓の中から新しい質問へ（qwin.js が受ける）
    if (QMODE && e.altKey && (e.key.toLowerCase() === "n" || e.key === "ArrowUp" || e.key === "ArrowDown")) return;   // 小窓の中では会話を移らない
    if (e.key === "Escape" && !$("#dlg-confirm").hidden) { $("#dlg-confirm")._cancel(); return; }
    if (e.key === "Escape" && !$("#dlg-todo").hidden) { if (!e.isComposing) { if (!$("#tn-url-form").hidden) todoUrlCancel(); else closeTodoNote(); } return; }   // リンクを直している最中の Esc は、その欄だけ閉じる
    if (e.key === "Escape" && !$("#lightbox").hidden) { closeLightbox(); return; }
    if (e.key === "Escape" && btwEscTarget()) { if (!e.isComposing && e.keyCode !== 229) closeBtw(); return; }
    if (e.key === "Escape" && !$("#ask").hidden) { askHide(); return; }
    if (e.key === "Escape" && !$("#dlg-hidden").hidden) { closeHidden(); return; }
    if (e.key === "Escape" && !$("#dlg-settings").hidden) { closeSettings(); return; }
    if (e.key === "Escape" && !$("#menu").hidden) { closeMenu(); return; }
    if (e.key === "Escape" && !$("#dlg-login").hidden) { closeLogin(); return; }
    if (e.key === "Escape" && TODO.open && $("#todo").contains(document.activeElement)) { todoSetOpen(false); return; }   // 最初から開いているので、Todo の中にいるときだけ閉じる
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); setSideOpen($("#app").classList.contains("side-closed")); return; }
    if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); move(-1); return; }
    if (e.altKey && e.key === "ArrowDown") { e.preventDefault(); move(1); return; }
    if (e.altKey && e.key.toLowerCase() === "n") { e.preventDefault(); startNewChat(); }
  });
  wireTodo();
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
  if (EMBED) {
    // 親から会話を切り替える。触られたら親に知らせて、その枠を選んでいることにする
    window.addEventListener("message", (e) => {
      if (e.origin !== location.origin || e.source !== parent || !e.data || !e.data.ade) return;
      if (e.data.t === "select" && e.data.sid && e.data.sid !== S.sel) select(e.data.sid);
      if (e.data.t === "align") {
        const v = Number(e.data.v), h = document.documentElement;
        if (v > 0 && v < 1) { h.dataset.align = "1"; h.style.setProperty("--al", String(v)); } else { delete h.dataset.align; h.style.removeProperty("--al"); }
      }   // 分割で並んだときの中身の寄せ方（panes.js）
    });
    toParent({ t: "align?" });   // 分割で並んだときの寄せ方を親に聞く
    const touched = () => toParent({ t: "focus" });
    document.addEventListener("pointerdown", touched, true);
    document.addEventListener("focusin", touched);
    if (QMODE) { startQuestion(); return; }
    const sid = new URLSearchParams(location.search).get("sid");
    if (sid) select(sid); else connect();
    return;
  }
  const last = LS.get("sel", null);
  if (last && S.items.has(last)) select(last);
  else connect();
  if (typeof initPanes === "function") initPanes();
}

boot();
