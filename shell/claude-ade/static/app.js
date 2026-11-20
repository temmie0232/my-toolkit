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
  shelved: LS.get("shelved", {}),  // sid -> 手でアーカイブした時刻。その後に動きがなければ Archive のまま
  kept: LS.get("kept", {}),        // sid -> 手で Active に戻した時刻。そこから12時間は Active
  drafts: LS.get("drafts", {}),
  open: new Set(),
  closed: new Set(LS.get("closed", [])),
  hidden: LS.get("hidden", {}),                  // 会話の sid（ジョブは "job:<id>"）-> 非表示にした時刻。その後に動きがあれば出てくる
  hiddenEntries: [],                             // 非表示にしてある行（設定の「非表示を見る」で出す。一覧の描き直しのたびに作る）
  grpRows: new Map(),                            // "セクション:プロジェクト" -> { name, rows }（フォルダごとの操作用）
  grpClosed: new Set(LS.get("grpClosed", [])),  // 折りたたんだプロジェクト（"セクション:プロジェクト"）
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
const JOB_DOT = { working: "busy", running: "busy", blocked: "waiting", failed: "failed", done: "hollow", stopped: "hollow" };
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
    if (r && r.state === "running") { it.status = "run"; it.activity = r.activity; it.updated = Math.max(it.updated || 0, r.started); }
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

function statusDot(st) {
  return { busy: "busy", waiting: "waiting", run: "run", idle: "idle", failed: "failed", done: "hollow" }[st] || "idle";
}

function itemHTML(it, extra = "") {
  const unread = it.sid !== S.sel && it.status !== "busy" && it.status !== "run" && S.seen[it.sid] && it.updated > S.seen[it.sid] + 1;
  // 一覧は題名だけ（マウスを載せても説明は出さない）
  return `<button class="item ${it.sid === S.sel ? "active" : ""} ${unread ? "unread" : ""} ${extra}" data-sid="${esc(it.sid)}">
    <span class="dot ${statusDot(it.status)}"></span><span class="item-name">${esc(it.name)}</span>${actsHTML(it)}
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
    if (it.kind === "live" && (on || it.manual)) {
      await api("/api/archive", { sid, archived: on });
      const a = (S.data.archived = S.data.archived || {});
      if (on) a[sid] = it.pid; else delete a[sid];
    }
    const t = Date.now() / 1000;
    if (on) { if (it.kind !== "live") S.shelved[sid] = t; delete S.kept[sid]; }
    else { S.kept[sid] = t; delete S.shelved[sid]; }
    for (const m of [S.shelved, S.kept]) for (const k of Object.keys(m)) if (t - m[k] > 8 * 86400) delete m[k];
    LS.set("shelved", S.shelved);
    LS.set("kept", S.kept);
    renderList();
    toast(on ? "アーカイブした" : "Active に戻した");
  } catch (e) { toast(e.message); }
}

function jobHTML(j, child = true, acts = false) {
  const sid = j.sessionId || "";
  return `<button class="item ${child ? "child" : ""} ${sid && sid === S.sel ? "active" : ""}" data-sid="${esc(sid)}" data-job="${esc(j.id)}">
    <span class="dot ${JOB_DOT[j.state] || "hollow"}"></span><span class="item-name">${esc(j.name)}</span>${acts ? actsMarkup([j.hidden ? ["show", "表示に戻す", ""] : ["hide", "非表示", ""]]) : ""}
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
// 見出しの中は新しい順に最初の N 件だけ出す。検索中は全部出し、選んでいる会話は N 件の外でも隠さない
function groupedHTML(secKey, entries, q, acts = false) {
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
    const folded = !q && S.grpClosed.has(id);
    const all = !!q || S.grpOpen.has(id);
    let body = "";
    if (!folded) {
      g.rows.sort((a, b) => b.t - a.t);
      const shown = all ? g.rows : g.rows.filter((e, i) => i < lim || (S.sel && e.sids.includes(S.sel)));
      for (const e of shown) body += e.html();
      const rest = g.rows.length - shown.length;
      if (rest > 0) body += `<button type="button" class="more" data-more="${esc(id)}">さらに ${rest} 件</button>`;
      else if (!q && S.grpOpen.has(id) && g.rows.length > lim) body += `<button type="button" class="more" data-more="${esc(id)}">少なく表示</button>`;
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
  list.innerHTML = groupedHTML("hidden", rows, "", "hidden") || `<div class="list-empty">非表示にした会話はない</div>`;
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
  for (const it of all) it.nested = nested.has(it.sid);
  const branchesOf = (it) => (branches.get(it.sid) || []).slice().sort((a, b) => b.updated - a.updated);
  const withBranches = (it) => {
    let h = itemHTML(it);
    order.push(it.sid);
    for (const c of branchesOf(it)) { order.push(c.sid); h += itemHTML(c, "child"); }
    return h;
  };
  // Active: 今の作業の中心（作業中・確認待ち・返答中、または最近まで動いていたもの）。分岐が Active なら元の会話も Active
  const isActive = (it) => !it.manual && (it.active || branchesOf(it).some((c) => c.active));
  for (const it of all) it.archived = !isActive(it);  // ボタンとメニューは、実際に出る側に合わせる
  const lastOf = (it) => Math.max(it.updated || 0, ...branchesOf(it).map((c) => c.updated || 0));  // 並びは分岐も含めた最後の動き
  const topLevel = all.filter((it) => !nested.has(it.sid));
  const live = topLevel.filter(isActive);
  const byName = new Map(all.filter((it) => it.agent).map((it) => [it.agent, it]));
  const kids = new Map();
  const orphans = [];
  const finishedJobs = [];
  // 開いているセッションと同じ会話のジョブは、開いているセッションの行に任せる（同じ名前が2行並ばないように）
  const liveSids = new Set(all.filter((it) => it.kind === "live").map((it) => it.sid));
  for (const j of d.jobs.filter((j) => !liveSids.has(j.sessionId))) {
    if (!JOB_ACTIVE.has(j.state)) { finishedJobs.push(j); continue; }  // 完了・停止・失敗は Archive
    const parent = byName.get(d.links[j.name]);
    if (parent && isActive(parent)) { if (!kids.has(parent.sid)) kids.set(parent.sid, []); kids.get(parent.sid).push(j); }
    else if (!(parent && parent.manual)) orphans.push(j);  // 親を手でアーカイブしたときは子も隠す
  }
  // プロジェクトの見出しで分けて、中は更新の新しい順。バックグラウンドの子は親の下、分岐は元の会話の下
  const jobHit = (j) => !q || j.name.toLowerCase().includes(q);
  const jobEntry = (j, acts = false) => ({
    t: j.updated || 0, p: projectOf(j.cwd), n: 1, sids: [j.sessionId], hkey: "job:" + j.id, del: [], obj: j,
    html: () => { if (j.sessionId) order.push(j.sessionId); return jobHTML(j, false, acts); },
  });
  const liveEntries = [];
  for (const it of live) {
    const mine = kids.get(it.sid) || [];
    if (!hit(it) && !mine.some(jobHit) && !branchesOf(it).some(hit)) continue;
    liveEntries.push({
      t: lastOf(it), p: projectOf(it.cwd), n: 1 + mine.length,
      sids: [it.sid, ...branchesOf(it).map((c) => c.sid), ...mine.map((j) => j.sessionId)],
      html: () => { let h = withBranches(it); for (const j of mine) { if (j.sessionId) order.push(j.sessionId); h += jobHTML(j); } return h; },
    });
  }
  for (const j of orphans.filter(jobHit)) liveEntries.push(jobEntry(j));
  const liveRows = live.length + orphans.length + [...kids.values()].reduce((n, a) => n + a.length, 0);
  S.grpRows = new Map();
  html += section("live", "Active", liveRows, groupedHTML("live", liveEntries, q) || `<div class="list-empty">${q ? "見つからない" : "今の作業はない"}</div>`);
  // Archive: しばらく動いていない会話（7日以内）、完了・停止・失敗したジョブ、手でアーカイブしたもの。非表示にしたものは一覧に出さず、設定の「非表示を見る」から開く
  const archEntries = [
    ...topLevel.filter((it) => !isActive(it)).map((it) => ({
      t: lastOf(it), p: projectOf(it.cwd), n: 1, sids: [it.sid, ...branchesOf(it).map((c) => c.sid)], hkey: it.sid, obj: it,
      match: hit(it) || branchesOf(it).some(hit),
      del: [it, ...branchesOf(it)].filter(canDelete).map((x) => x.sid),
      html: () => withBranches(it),
    })),
    ...finishedJobs.map((j) => ({ ...jobEntry(j, true), match: jobHit(j) })),
  ];
  for (const e of archEntries) { e.hidden = !!S.hidden[e.hkey] && e.t <= S.hidden[e.hkey]; e.obj.hidden = e.hidden; }
  const shownEntries = archEntries.filter((e) => !e.hidden && e.match);
  S.hiddenEntries = archEntries.filter((e) => e.hidden);  // 検索の絞り込みには関係なく全部（ダイアログ側で並べる）
  html += section("recent", "Archive", shownEntries.length, groupedHTML("recent", shownEntries, q, true) || `<div class="list-empty">${q ? "見つからない" : "なし"}</div>`);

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
function openMenu(sid, x, y, alignRight) {
  if (sid) showMenu(menuItems(sid), x, y, { alignRight });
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
async function openNew() {
  const dlg = $("#dlg-new");
  dlg.hidden = false;
  const it = current();
  $("#n-folder").value = short((it && it.cwd) || S.meta.cwd || "") || "~";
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
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#menu") && !e.target.closest("#btn-more, #btn-settings, .dd")) closeMenu(); });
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

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#dlg-confirm").hidden) { $("#dlg-confirm")._cancel(); return; }
    if (e.key === "Escape" && !$("#lightbox").hidden) { closeLightbox(); return; }
    if (e.key === "Escape" && !$("#dlg-hidden").hidden) { closeHidden(); return; }
    if (e.key === "Escape" && !$("#dlg-settings").hidden) { closeSettings(); return; }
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
