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
// 状態の色は3つだけ: オレンジ＝作業中（返答中・確認待ちも含む）、緑＝終わっていて未読、グレー＝終わっていて既読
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

// ---------------------------------------------------------------- ツールチップ
// OS 標準の title の代わり。data-tip を持つ要素にマウスを載せる（またはキーボードで寄る）と、1つの #tip を位置合わせして出す。
// 最初は少し待ってから出し、隣の要素へ移るときはすぐ切り替える。クリック・スクロール・キー入力・一覧の描き直しで消える
const TIP = { target: null, pending: null, timer: 0, watch: 0, lastHide: 0 };
function hideTip() {
  clearTimeout(TIP.timer);
  clearInterval(TIP.watch);
  const el = $("#tip");
  if (TIP.target) TIP.lastHide = Date.now();
  el.classList.remove("show");
  el.hidden = true;
  TIP.target = TIP.pending = null;
}
function showTip(t) {
  const text = t.dataset.tip;
  if (!text || !t.isConnected) { TIP.pending = null; return; }
  const el = $("#tip");
  el.textContent = text;
  el.hidden = false;
  el.style.left = "0px";   // 前の位置が右端寄りだと幅が狭く測れて、文が折り返されるので、測る前に左端へ戻す
  const r = t.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  const x = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8);
  let y = r.bottom + 8;
  if (y + h > innerHeight - 8) y = r.top - h - 8;
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(Math.max(8, y))}px`;
  requestAnimationFrame(() => el.classList.add("show"));
  TIP.target = t;
  TIP.pending = null;
  clearInterval(TIP.watch);
  TIP.watch = setInterval(() => { if (!TIP.target || !TIP.target.isConnected) hideTip(); }, 400);  // 一覧が描き直されて要素が消えたら一緒に消す
}
function wireTips() {
  const tipOf = (n) => (n && n.closest ? n.closest("[data-tip]") : null);
  document.addEventListener("mouseover", (e) => {
    // title が残っていても OS 標準の表示は出さない（付け替える）
    const nt = e.target.closest ? e.target.closest("[title]") : null;
    if (nt && nt.title) { nt.dataset.tip = nt.title; nt.removeAttribute("title"); }
    const t = tipOf(e.target);
    if (t && (t === TIP.target || t === TIP.pending)) return;
    const quick = !!TIP.target || Date.now() - TIP.lastHide < 300;
    hideTip();
    if (!t) return;
    TIP.pending = t;
    TIP.timer = setTimeout(() => showTip(t), quick ? 0 : 450);
  });
  document.addEventListener("mouseout", (e) => { if (!e.relatedTarget) hideTip(); });
  document.addEventListener("focusin", (e) => {
    const t = tipOf(e.target);
    if (t && e.target.matches(":focus-visible")) { hideTip(); showTip(t); }
  });
  document.addEventListener("focusout", hideTip);
  for (const ev of ["mousedown", "keydown", "wheel", "contextmenu"]) document.addEventListener(ev, hideTip, true);
  window.addEventListener("scroll", hideTip, true);
  window.addEventListener("blur", hideTip);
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
    S.claudeModel = u.claude_model || "";
    S.claudeEffort = u.claude_effort || "";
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
      cwd: s.cwd, status: s.status, updated: s.updated, rss: s.rss, entry: s.entry, bg: s.kind === "bg",
      last_user: s.last_user, last_assistant: s.last_assistant,
    });
  }
  const jobSids = new Set((d.jobs || []).map((j) => j.sessionId).filter(Boolean));
  const jobBySid = new Map((d.jobs || []).filter((j) => j.sessionId).map((j) => [j.sessionId, j]));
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
  return `<span class="twist ${twist}" data-twist="${esc(sid)}" data-tip="${twist === "open" ? "子を畳む" : `子を開く（${n}）`}"><svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M3.5 2 7 5 3.5 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
}
const depthStyle = (depth) => (depth ? ` data-d="${Math.min(depth, 4)}"` : "");  // 深さは CSS の [data-d] で（インラインの style は CSP で使えない）

// 子の行の右端の小さな札。子セッション（別に動いている claude）とサブエージェント（会話の中の Agent）と分岐を見分ける
const KIND_TAG = { session: ["セッション", "子セッション（別に動いている claude）"], sub: ["サブ", "サブエージェント（親の会話の中で動く Agent）"], fork: ["分岐", "ADE で分岐した会話"] };
function kindTag(kind) {
  const k = KIND_TAG[kind];
  return k ? `<span class="kind-tag ${kind}" aria-label="${k[1]}">${k[0]}</span>` : "";
}

function itemHTML(it, extra = "", depth = 0, twist = "", n = 0, tkey = "") {
  const working = WORKING.has(it.status);
  const unread = !working && isUnread(it.sid, it.updated);
  // 一覧は題名だけ（マウスを載せても説明は出さない）
  return `<button class="item ${it.sid === S.sel ? "active" : ""} ${unread ? "unread" : ""} ${twist ? "has-kids" : ""} ${extra}"${depthStyle(depth)} data-sid="${esc(it.sid)}">
    ${twistHTML(tkey || it.sid, twist, n)}<span class="dot ${dotClass(working, unread, it.status === "waiting")}"></span><span class="item-name">${esc(it.name)}</span>${depth ? kindTag((S.data?.forks || {})[it.sid] ? "fork" : "session") : ""}${actsHTML(it)}
  </button>`;
}

// サブエージェントの行。押すと中身を読める（読むだけ）
function subHTML(a, depth) {
  const tip = [a.type, a.model].filter(Boolean).join(" · ");
  return `<button class="item child sub ${a.sel === S.sel ? "active" : ""}"${depthStyle(depth)} data-sid="${esc(a.sel)}" data-tip="${esc(tip ? `サブエージェント（${tip}）` : "サブエージェント")}">
    <span class="dot ${dotClass(a.running, !a.running && isUnread(a.sel, a.updated))}"></span><span class="item-name">${esc(a.desc)}</span>${kindTag("sub")}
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
  return acts.length ? `<span class="item-acts">${acts.map(([k, t, c]) => `<span class="item-act${c}" data-act="${k}" data-tip="${t}" aria-label="${t}">${ICON[k]}</span>`).join("")}</span>` : "";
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
  for (const k of keys) { if (on) S.hidden[k] = t; else delete S.hidden[k]; }
  for (const k of Object.keys(S.hidden)) if (t - S.hidden[k] > 30 * 86400) delete S.hidden[k];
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
  S.sel = "";
  LS.set("sel", "");
  S.entries = []; S.offset = 0; S.meta = {}; S.run = null; S.pending = null; S.optimistic = null;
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
  for (const g of [...groups.values()].sort((a, b) => b.t - a.t)) {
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
      <button type="button" class="grp-title ${acts ? "has-acts" : ""}" data-grp="${esc(id)}" data-tip="${esc(short(g.p.path))}" aria-expanded="${folded ? "false" : "true"}"><span class="chev">▾</span><span class="grp-name">${esc(g.p.name)}</span><span class="count">${g.n}</span>${gacts}</button>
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
  // 会話・ジョブ・サブエージェントは同じ S.seen で未読を数える（キーは会話 ID、サブエージェントは「親~a…」）
  const seenAll = new Map();
  for (const it of S.items.values()) seenAll.set(it.sid, it.updated || 0);
  for (const j of d.jobs || []) if (j.sessionId && !seenAll.has(j.sessionId)) seenAll.set(j.sessionId, j.updated || 0);
  for (const list of Object.values(d.subagents || {})) for (const a of list) seenAll.set(a.sel, a.updated || 0);
  for (const [k, u] of seenAll) {
    if (!S.seen[k]) { S.seen[k] = u || 1; seenChanged = true; }
  }
  if (S.sel && seenAll.has(S.sel)) { S.seen[S.sel] = Math.max(S.seen[S.sel] || 0, seenAll.get(S.sel) || 0); seenChanged = true; }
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
    if (p) { if (!kidJobs.has(p)) kidJobs.set(p, []); kidJobs.get(p).push(j); } else freeJobs.push(j);
  }
  const kidsOf = (it) => ({
    items: (kidItems.get(it.sid) || []).slice().sort((a, b) => (b.updated || 0) - (a.updated || 0)),
    jobs: (kidJobs.get(it.sid) || []).slice().sort((a, b) => (b.updated || 0) - (a.updated || 0)),
    subs: subsOf[it.sid] || [],
  });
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
    let h = itemHTML(it, depth ? "child" : "", depth, tw, n || (extra ? extra.n : 0), n ? it.sid : extra ? extra.key : "");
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
      for (const a of subs) { order.push(a.sel); h += subHTML(a, depth + 1); }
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
    liveEntries.push({ t: lastOf(it), p: projectOf(it.cwd), n: treeRows(it), sids: treeSids(it), html: () => tree(it) });
  }
  for (const j of orphans) liveEntries.push(jobEntry(j));
  const liveRows = liveEntries.reduce((n, e) => n + e.n, 0);
  S.grpRows = new Map();
  html += section("live", "Active", liveRows, groupedHTML("live", liveEntries) || `<div class="list-empty">今の作業はない</div>`);
  // Archive: しばらく動いていない会話（7日以内）、完了・停止・失敗したジョブ、手でアーカイブしたもの。非表示にしたものは一覧に出さず、設定の「非表示を見る」から開く
  const archEntries = [
    ...topLevel.filter((it) => !isActive(it)).map((it) => {
      const fam = [it];
      descend(it, (c) => fam.push(c));
      return {
        t: lastOf(it), p: projectOf(it.cwd), n: 1, sids: treeSids(it), hkey: it.sid, obj: it,
        del: fam.filter(canDelete).map((x) => x.sid),
        html: () => tree(it),
      };
    }),
    ...finishedJobs.map((j) => jobEntry(j, true)),
  ];
  for (const e of archEntries) { e.hidden = !!S.hidden[e.hkey] && e.t <= S.hidden[e.hkey]; e.obj.hidden = e.hidden; }
  const shownEntries = archEntries.filter((e) => !e.hidden);
  S.hiddenEntries = archEntries.filter((e) => e.hidden);  // 全部（ダイアログ側で並べる）
  html += section("recent", "Archive", shownEntries.length, groupedHTML("recent", shownEntries, true) || `<div class="list-empty">なし</div>`);

  const list = $("#list");
  const top = list.scrollTop;
  list.innerHTML = html;
  list.scrollTop = top;
  S.order = order.slice();  // このあと非表示のダイアログを描くときに order へ足されても、Alt+↑↓ の並びには入れない
  renderHidden();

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
function subOf(sel) {
  const parent = sel.split("~")[0];
  return ((S.data?.subagents || {})[parent] || []).find((a) => a.sel === sel) || null;
}
function jobOf(sid) {
  return (S.data?.jobs || []).find((j) => j.sessionId === sid) || null;
}

function renderHead() {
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
    <button class="tool-row" type="button" data-tool="${esc(e.id)}" data-tip="${esc(peek.slice(0, 240))}"><span class="tool-name">${esc(e.name)}</span>${e.to ? `<span class="tool-to" data-tip="送り先の名前: ${esc(e.to)}">→ ${esc(displayOf(e.to))}</span>` : ""}<span class="tool-sum">${esc(e.sum)}</span>${r && r.err ? `<span class="tool-err">失敗</span>` : ""}<span class="chev">▶</span></button>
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
      const from = e.from ? `<span class="from" data-tip="送り先の名前: ${esc(e.from)}">${esc(displayOf(e.from))} から届いた依頼</span>` : "";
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
      html += `<div class="run-end">完了 · ${secs((r.result.ms || 0) / 1000)}</div>`;
    }
  }
  $("#live").innerHTML = html;
  // claude からの確認（許可・選択式の質問）。選びかけ・書きかけを消さないよう、同じ確認のあいだはカードを作り直さない
  const pr = running && r.prompt;
  if (pr) {
    if (!S.promptEl || S.promptEl.dataset.id !== pr.id) S.promptEl = promptCard(r);
    $("#live").appendChild(S.promptEl);
  } else S.promptEl = null;
  if (stick) toBottom();
}

function promptCard(r) {
  const p = r.prompt;
  const el = document.createElement("div");
  el.className = `pcard pc-${p.kind}`;
  el.dataset.id = p.id;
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
    const submit = () => {
      if (!ready()) return;
      const answers = {};
      qs.forEach((q, i) => { answers[q.question] = pick(i); });
      sendAnswer(r, p, true, answers);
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
    el.innerHTML = `<div class="pc-head">${esc(plan ? "この計画で進めていい？" : `${p.label} を使っていい？`)}</div>
      ${p.title && !plan && p.title !== p.summary ? `<div class="pc-title">${esc(p.title)}</div>` : ""}${body}
      <div class="pc-acts"><input class="pc-why" type="text" placeholder="拒否する理由（書かなくてもよい）" autocomplete="off">
      <button type="button" class="ghost pc-no">拒否</button><button type="button" class="ghost pc-ok">許可</button></div>`;
    el.addEventListener("click", (ev) => {
      if (ev.target.closest(".pc-ok")) sendAnswer(r, p, true, null);
      if (ev.target.closest(".pc-no")) sendAnswer(r, p, false, null, el.querySelector(".pc-why").value.trim());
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
  const b = el.querySelectorAll('.pc-q[data-i="0"] .pc-opt')[+ev.key - 1];
  if (b && !b.disabled) { ev.preventDefault(); b.click(); }
});

async function sendAnswer(r, p, allow, answers, message = "") {
  if (!S.promptEl) return;
  S.promptEl.querySelectorAll("button, input").forEach((x) => { x.disabled = true; });
  try {
    await api("/api/answer", { sid: r.sid, id: p.id, allow, answers: answers || {}, message });
  } catch (e) {
    toast(e.message);
    if (S.promptEl) S.promptEl.querySelectorAll("button, input").forEach((x) => { x.disabled = false; });
  }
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
  box.innerHTML = list.map((a, i) => `<div class="att"><img alt="画像 ${i + 1}" src="${esc(a.url)}"><button type="button" data-rm="${i}" aria-label="外す" data-tip="外す">×</button></div>`).join("");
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
  if (!running) h += `<div class="q-head">${note ? `<span class="q-note" data-tip="${esc(note)}">${esc(note)}</span>` : `<span class="grow"></span>`}<button type="button" class="q-btn primary" data-q="resume">続きを送る</button></div>`;
  q.forEach((it, i) => {
    const first = (it.text.split("\n").find((l) => l.trim()) || "").trim();
    const label = first || (it.images ? "（画像だけ）" : "");
    h += `<div class="q-item"><span class="q-n">${i + 1}</span><span class="q-t" data-tip="${esc(it.text)}">${esc(label)}</span>`
      + (it.images ? queueImgsHTML(it) : "")
      + `<button type="button" class="q-x" data-q="remove" data-id="${esc(it.id)}" aria-label="消す" data-tip="消す">×</button></div>`;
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
    if (it.status === "waiting") return { off: true, hint: "子セッションが確認待ち（ターミナルの claude attach で答える）", running: false };
    return { off: false, hint: it.status === "busy" ? "子セッションに直接送る（作業中なので子の側で順番待ちになる）" : "子セッションに直接送る（Enter）", running: false };
  }
  if (job) return { off: true, hint: "読むだけ（止まっている子セッション）", running };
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
  $("#btn-send").dataset.tip = c.running ? "キューに追加（Enter）" : "送信（Enter）";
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
    else if (r.mode === "attach") toast("子セッションに直接送った");
    else { S.optimistic = { text, images: imgs.map((i) => i.url), at: Date.now() }; renderLive(); toBottom(); }
  } catch (e) {
    toast(e.message);
  } finally {
    S.sending = false;
    updateComposer();
  }
}

// /btw の答えは会話に出さず、ダイアログに出す。返答中でもキューには積まず、すぐ聞く
let btwSeq = 0;
async function askBtw(sid, q, shown) {
  const seq = ++btwSeq;
  const a = $("#btw-a");
  $("#btw-q").textContent = shown || q;
  a.textContent = "考え中…";
  a.classList.add("wait");
  $("#btw-copy").hidden = true;
  $("#dlg-btw")._answer = "";
  $("#dlg-btw").hidden = false;
  try {
    const r = await api("/api/btw", { sid, text: q });
    if (seq !== btwSeq) return;
    a.classList.remove("wait");
    a.innerHTML = md(r.answer);
    $("#dlg-btw")._answer = r.answer;
    $("#btw-copy").hidden = false;
  } catch (e) {
    if (seq !== btwSeq) return;
    a.classList.remove("wait");
    a.textContent = e.message;
  }
}
function closeBtw() {
  btwSeq++;
  $("#dlg-btw").hidden = true;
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
  if (!S.sel || jobOf(S.sel)) return;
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
  askHide();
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
  if (sel.dataset.tip) btn.dataset.tip = sel.dataset.tip;
  btn.setAttribute("aria-haspopup", "menu");
  sel.hidden = true;
  sel.after(btn);
  const sync = () => {
    const o = sel.options[sel.selectedIndex];
    btn.innerHTML = `<span class="dd-label">${esc(o ? o.textContent : "")}</span>${CHEVRON}`;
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

let folderList = [];
let folderTouched = false;   // 欄に打ち込んだあとだけ候補を絞る（最初と候補を選んだ直後は全部出す）
async function openNew() {
  const dlg = $("#dlg-new");
  dlg.hidden = false;
  folderTouched = false;
  $("#n-folder").value = "~/project";
  $("#n-name").value = "";
  $("#n-text").value = "";
  $("#n-model").value = S.defModel || "";
  $("#n-effort").value = S.defEffort || "";
  renderFolders();
  $("#n-text").focus();
  try {
    const r = await api("/api/folders");
    S.home = r.home || S.home;
    folderList = r.folders || [];
    if (!folderTouched && r.default) $("#n-folder").value = short(r.default);
    renderFolders();
  } catch (e) { toast(e.message); }
}
function renderFolders() {
  const cur = $("#n-folder").value.trim();
  const v = folderTouched ? cur.toLowerCase() : "";
  const list = folderList.map(short).filter((f) => !v || f.toLowerCase().includes(v.replace(/^~\/?/, "")) || f.toLowerCase().startsWith(v)).slice(0, 40);
  $("#n-folders").innerHTML = list.map((f) => `<button type="button" class="${f === cur ? "sel" : ""}" data-folder="${esc(f)}">${esc(f)}</button>`).join("")
    || `<div class="list-empty">候補なし</div>`;
}
function closeNew() { $("#dlg-new").hidden = true; }
async function goNew() {
  const text = $("#n-text").value.trim();
  if (!text) { $("#n-text").focus(); toast("最初の指示を書いて"); return; }
  let cwd = $("#n-folder").value.trim() || "~/project";
  if (cwd.startsWith("~")) cwd = S.home + cwd.slice(1);
  $("#n-go").disabled = true;
  try {
    const r = await api("/api/new", { cwd, text, name: $("#n-name").value.trim(), model: $("#n-model").value, effort: $("#n-effort").value });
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
const TODO = { items: [], open: true, noteId: null, noteAt: 0, edit: new Set(), drafts: {}, off: 0, day: "" };   // edit: 編集状態の日（追加の欄が出て名前を直接書き換えられる）、drafts: 日ごとの追加欄の書きかけ   // off: 今日から数えた、左に出す日の位置（0 なら今日と明日）
const DOW = "日月火水木金土";
const TODO_DEL = '<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const TODO_COPY = '<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><rect x="7.5" y="7.5" width="8" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M12.5 7.5v-1a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const TODO_PENCIL = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_PREV = '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M12.5 4.5 7 10l5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_NEXT = '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M7.5 4.5 13 10l-5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_FOLD = '<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M5 12.5l5-5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_SWEEP = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TODO_NOTE = '<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M4 5.5h12M4 10h12M4 14.5h7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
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
      return o;
    });
  if (fixed) todoSave();
}
function todoSave() { LS.set("todos", TODO.items); }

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
    return `<li class="todo-item${x.done ? " done" : ""}" data-id="${esc(x.id)}"${editing ? "" : ' draggable="true"'}><input type="checkbox"${x.done ? " checked" : ""} aria-label="完了">${text}${x.note && !editing ? `<span class="todo-note-mark" data-tip="メモあり">${TODO_NOTE}</span>` : ""}${editing ? `<span class="todo-acts">${x.done ? "" : `<button type="button" class="icon-btn todo-act todo-copy" data-tip="${tip}" aria-label="${tip}">${TODO_COPY}</button>`}<button type="button" class="icon-btn todo-act todo-del" data-tip="消す" aria-label="消す">${TODO_DEL}</button></span>` : ""}</li>`;   // 複製と消すは編集状態のときだけ（普段は出さず、幅も取らない）
  }).join("");
  const add = editing ? `<div class="todo-add"><input class="todo-in" data-date="${k}" value="${esc(TODO.drafts[k] || "")}" autocomplete="off" spellcheck="false" maxlength="200" placeholder="やることを追加" aria-label="${esc(label)}にやることを追加"></div>` : "";
  const tipEdit = editing ? "編集を終える" : "編集";
  const goPrev = first ? `<button type="button" class="icon-btn todo-prev" data-tip="1日前" aria-label="1日前">${TODO_PREV}</button>` : "";
  const goNext = first ? `<button type="button" class="icon-btn todo-next" data-tip="1日後" aria-label="1日後">${TODO_NEXT}</button>` : "";
  const sweep = done.length ? `<button type="button" class="icon-btn todo-sweep" data-tip="完了したものを消す" aria-label="${esc(label)}の完了したものを消す">${TODO_SWEEP}</button>` : "";
  const fold = first ? `<button type="button" class="icon-btn todo-fold" data-tip="閉じる（Esc）" aria-label="Todo を閉じる">${TODO_FOLD}</button>` : "";
  const named = k === today ? dayName(k) : "";   // 「今日」の名前を出すのは今日だけ。ほかの日は日付だけ
  const when = named ? `<span class="todo-day-name todo-day-word">${named}</span><span class="todo-day-date">${dayDate(k)}</span>` : `<span class="todo-day-name">${dayDate(k)}</span>`;   // 「今日」の語は狭いときに消せるよう別のクラスにしておく（日付だけでもオレンジで今日と分かる）
  const pad = '<span class="todo-pad"></span>';   // ボタンが無い行は同じ幅の空きを置いて、ごみ箱の位置をそろえる
  // 見出しは 左=閉じる（先頭の日だけ）・真ん中=‹ 日付 ›（先頭の日だけ矢印）・右=完了を消す・編集（編集は先頭の日の1つだけ。見えている日がまとめて編集状態になる）。先頭の日が今日でないときは、日付を押すと今日に戻る
  const mid = first && TODO.off !== 0 ? `<button type="button" class="todo-label todo-today" data-tip="今日に戻る" aria-label="今日に戻る">${when}</button>` : `<span class="todo-label">${when}</span>`;
  return `<section class="todo-day${k === today ? " is-today" : ""}" data-date="${k}">
    <div class="todo-day-head${first ? " first" : ""}"><span class="todo-side">${fold}</span><span class="todo-mid">${goPrev}${mid}${goNext}</span><span class="todo-tools">${sweep}${first ? `<button type="button" class="icon-btn todo-edit-btn${editing ? " on" : ""}" data-tip="${tipEdit}" aria-label="${tipEdit}" aria-pressed="${editing}">${editing ? TODO_CHECK : TODO_PENCIL}</button>` : pad}</span></div>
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
  body.innerHTML = [left, addDays(left, 1)].map((k, i) => todoDay(k, today, i === 0)).join("");
  if (TODO.noteId) placeTodoNote();   // 並びが変わっても、開いているメモの吹き出しは項目についていく
  if (focus && focus.ctl) { (body.querySelector("." + focus.ctl) || body.querySelector(".todo-next")).focus({ preventScroll: true }); return; }   // 今日に戻ると「今日」ボタンは消える
  const inp = !focus ? null : focus.add ? [...body.querySelectorAll(".todo-in")].find((n) => n.dataset.date === focus.add) : [...body.querySelectorAll(".todo-name")].find((n) => n.dataset.id === focus.name);
  if (inp) { inp.focus({ preventScroll: true }); inp.setSelectionRange(inp.value.length, inp.value.length); }
}

// 追加の欄や名前の欄に文字を打っている最中か（別の窓の変更や日付の確認で作り直して、書きかけを消さないため）
const todoTyping = () => !$("#dlg-todo").hidden || (document.activeElement && $("#todo-body").contains(document.activeElement) && document.activeElement.tagName === "INPUT" && document.activeElement.type !== "checkbox");

// ---- 項目のメモ。項目をクリックすると、その項目のすぐ右に吹き出しのように開き、書いたぶんは自動で保存する（名前も上の欄で直せる）
const todoNoteItem = () => (TODO.noteId ? TODO.items.find((x) => x.id === TODO.noteId) : null);   // 別の窓で読み込み直されても、最新の項目を引く
function openTodoNote(id) {
  const it = TODO.items.find((x) => x.id === id);
  if (!it) return;
  if (TODO.noteId) todoNoteCommitTitle();   // 別の項目のメモを開いていたら、その名前を確定してから移る
  hideTip();
  TODO.noteId = id;
  TODO.noteAt = performance.now();
  $("#tn-day").textContent = `${dayName(it.date) ? dayName(it.date) + " " : ""}${dayDate(it.date)}`;
  $("#tn-title").value = it.text;
  const note = $("#tn-note");
  note.value = it.note || "";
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
function todoNoteCommitTitle() {
  const it = todoNoteItem(), inp = $("#tn-title"), v = inp.value.trim();
  if (!it) return;
  if (v && v !== it.text) { it.text = v; todoSave(); renderTodo(); }   // 一覧の名前もその場で変わる
  inp.value = it.text;   // 空にしたときは元のまま
}
function closeTodoNote(refocus = true) {
  if ($("#dlg-todo").hidden) return;
  todoNoteCommitTitle();
  const id = TODO.noteId;
  TODO.noteId = null;
  $("#dlg-todo").hidden = true;
  renderTodo();   // メモの有無の印を一覧に反映する
  if (!refocus) return;
  const li = [...$("#todo-body").querySelectorAll(".todo-item")].find((n) => n.dataset.id === id);
  if (li) $("input", li).focus({ preventScroll: true });
}

function wireTodo() {
  todoLoad();
  renderTodo();
  const body = $("#todo-body");
  const itemOf = (el) => { const li = el.closest(".todo-item"); return li ? TODO.items.find((x) => x.id === li.dataset.id) : null; };
  const change = () => { hideTip(); todoSave(); renderTodo(); };
  const pencil = () => body.querySelector(".todo-edit-btn");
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
    if (v) it.note = v; else delete it.note;
    todoSave();
  });
  $("#tn-title").addEventListener("change", todoNoteCommitTitle);
  $("#tn-title").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); todoNoteCommitTitle(); $("#tn-note").focus(); }
  });
  $("#todo-btn").addEventListener("click", () => { hideTip(); todoSetOpen(!TODO.open); });
  const go = (off) => { hideTip(); TODO.edit.clear(); TODO.drafts = {}; TODO.off = off; renderTodo(); };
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
      todoSave();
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
      hideTip();
      const dates = [...body.querySelectorAll(".todo-day")].map((d) => d.dataset.date);
      if (dates.some((d) => TODO.edit.has(d))) { dates.forEach((d) => { TODO.edit.delete(d); addDraft(d); }); todoSave(); renderTodo(); pencil()?.focus({ preventScroll: true }); return; }
      dates.forEach((d) => TODO.edit.add(d));
      renderTodo();
      const inp = body.querySelector(".todo-in");
      if (inp) { inp.focus({ preventScroll: true }); inp.scrollIntoView({ block: "nearest" }); }
    } else if (t.closest(".todo-fold")) {
      hideTip(); todoSetOpen(false);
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
      TODO.items.push({ id: todoId(), text: it.text, done: false, date: to, ...(it.note ? { note: it.note } : {}) });   // メモも一緒に写す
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
    hideTip();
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
    if (e.key === "ade:todos" && !todoTyping()) { todoLoad(); renderTodo(); }
  });
  setInterval(() => { if (todayKey() !== TODO.day && !todoTyping()) renderTodo(); }, 30000);
}

function wire() {
  wireTips();
  const listClick = (e) => {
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
    select(it.dataset.sid);
    if (e.currentTarget.id === "hd-list") closeHidden(false);  // 非表示のダイアログからは、開いたらダイアログを閉じて会話を見せる
  };
  $("#list").addEventListener("click", listClick);
  $("#hd-list").addEventListener("click", listClick);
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
  ["#model", "#effort", "#n-model", "#n-effort"].forEach((id) => enhanceSelect($(id)));
  // デフォルトモデルは設定で決める。入力欄で変えた分はその場だけ（前の版で残していた値は、未設定のときの初期値に引き継ぐ）
  const known = (v) => MODEL_CHOICES.some(([k]) => k === v);
  let defModel = LS.get("defaultModel", LS.get("model", ""));
  if (!known(defModel)) defModel = "";
  S.defModel = defModel;
  const setModel = (v) => { defModel = S.defModel = v; LS.set("defaultModel", v); $("#model").value = v; $("#n-model").value = v; };
  $("#model").value = defModel;
  let defEffort = LS.get("defaultEffort", LS.get("effort", ""));
  if (!EFFORT_CHOICES.includes(defEffort)) defEffort = "";
  S.defEffort = defEffort;
  const setEffort = (v) => { defEffort = S.defEffort = v; LS.set("defaultEffort", v); $("#effort").value = v; $("#n-effort").value = v; };
  $("#effort").value = defEffort;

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

  $("#btn-new").addEventListener("click", openNew);
  $("#btn-new2").addEventListener("click", openNew);
  $("#dlg-new").addEventListener("click", (e) => {
    if (e.target === $("#dlg-new") || e.target.closest("[data-close]")) { closeNew(); return; }
    const f = e.target.closest("[data-folder]");
    if (f) { $("#n-folder").value = f.dataset.folder; folderTouched = false; renderFolders(); $("#n-text").focus(); }
  });
  $("#n-folder").addEventListener("input", () => { folderTouched = true; renderFolders(); });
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
  $("#btw-copy").addEventListener("click", () => copy($("#dlg-btw")._answer || "", "答え"));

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
    if (e.key === "Escape" && !$("#dlg-confirm").hidden) { $("#dlg-confirm")._cancel(); return; }
    if (e.key === "Escape" && !$("#dlg-todo").hidden) { if (!e.isComposing) closeTodoNote(); return; }
    if (e.key === "Escape" && !$("#lightbox").hidden) { closeLightbox(); return; }
    if (e.key === "Escape" && !$("#dlg-btw").hidden) { closeBtw(); return; }
    if (e.key === "Escape" && !$("#ask").hidden) { askHide(); return; }
    if (e.key === "Escape" && !$("#dlg-hidden").hidden) { closeHidden(); return; }
    if (e.key === "Escape" && !$("#dlg-settings").hidden) { closeSettings(); return; }
    if (e.key === "Escape" && !$("#menu").hidden) { closeMenu(); return; }
    if (e.key === "Escape" && !$("#dlg-new").hidden) { closeNew(); return; }
    if (e.key === "Escape" && !$("#dlg-login").hidden) { closeLogin(); return; }
    if (e.key === "Escape" && TODO.open && $("#todo").contains(document.activeElement)) { todoSetOpen(false); return; }   // 最初から開いているので、Todo の中にいるときだけ閉じる
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); setSideOpen($("#app").classList.contains("side-closed")); return; }
    if (e.altKey && e.key === "ArrowUp") { e.preventDefault(); move(-1); return; }
    if (e.altKey && e.key === "ArrowDown") { e.preventDefault(); move(1); return; }
    if (e.altKey && e.key.toLowerCase() === "n") { e.preventDefault(); openNew(); }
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
  const last = LS.get("sel", null);
  if (last && S.items.has(last)) select(last);
  else connect();
}

boot();
