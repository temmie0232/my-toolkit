"use strict";
// タスク一覧（task-intake の TODO）。サイドバー上部の「タスク」ボタンか Alt+T で、会話エリアの上にかぶせて開く。
// 中身は GET /api/tasks（~/work/todo/<日付>.md とタスクフォルダの md を読んだもの）。正本は md のままで、
// 状態の変更は POST /api/task-state が TODO の「状態:」行を書き換える。
// 「会話を始める」は app.js の startNewChat で新しい会話の画面を開き、指示を入力欄に置く（送るのは本人）。
// app.js の S・api・esc・toast・select・startNewChat・autosize・WORKING・$ を使う（app.js の後に読み込む）。

const TK = {
  el: null,
  open: false,
  data: null,
  anken: LS.get("tasksAnken", ""),        // 絞り込み中の案件（空＝すべて）
  fold: LS.get("tasksFold", { stale: true, done: true }),   // 畳んでいる群
  timer: 0,
  busy: false,
  urlEdit: "",                            // URL の入力欄を開いているタスク（T 番号）
  urlDraft: "",                           // その入力欄の書きかけ（再描画で消えないように持つ）
};
const TK_REFRESH = 15000;   // 開いている間に取り直す間隔（ms）
const TK_GROUPS = [
  ["doing", "進行中"],
  ["wait", "待ち"],
  ["todo", "未着手"],
  ["stale", "止まってる（3日以上さわっていない進行中）"],
  ["done", "完了"],
];
const TK_ICON = {
  chat: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10 6v4M8 8h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  copy: `<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><rect x="7" y="7" width="9" height="9" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`,
  link: `<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-.9.9M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l.9-.9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  x: `<svg viewBox="0 0 20 20" width="11" height="11" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  close: `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  twist: `<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M7.5 5.5 12 10l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

function tkEl() {
  if (TK.el) return TK.el;
  const el = document.createElement("section");
  el.id = "tasks-panel";
  el.className = "tk-panel";
  el.hidden = true;
  el.setAttribute("aria-label", "タスク");
  el.innerHTML = `<div class="tk-inner">
    <header class="tk-head">
      <h2 class="tk-title">タスク</h2><span class="tk-date"></span>
      <span class="tk-spacer"></span>
      <button type="button" class="icon-btn tk-close" aria-label="閉じる（Esc）">${TK_ICON.close}</button>
    </header>
    <div class="tk-filter" role="group" aria-label="案件で絞り込む"></div>
    <div class="tk-body"><div class="tk-empty">読み込み中…</div></div>
  </div>`;
  document.body.appendChild(el);
  el.querySelector(".tk-close").addEventListener("click", tkClose);
  el.addEventListener("click", tkClick);
  el.addEventListener("change", tkChange);
  el.addEventListener("input", tkInput);
  el.addEventListener("keydown", tkKey);
  TK.el = el;
  return el;
}

function tkPlace() {
  const side = document.getElementById("side");
  const r = side && !side.hidden ? side.getBoundingClientRect() : null;
  TK.el.style.left = `${r && r.width ? Math.round(r.right) : 0}px`;
}

async function tkOpen() {
  const el = tkEl();
  TK.open = true;
  el.hidden = false;
  tkPlace();
  document.getElementById("btn-tasks")?.setAttribute("aria-pressed", "true");
  if (TK.data) tkRender();
  await tkLoad();
  clearInterval(TK.timer);
  TK.timer = setInterval(() => { if (TK.open && !TK.busy && !el.contains(document.activeElement?.closest("select")) && !document.activeElement?.closest(".tk-urlform")) tkLoad(); }, TK_REFRESH);
  el.querySelector(".tk-close").focus({ preventScroll: true });
}

function tkClose() {
  if (!TK.el) return;
  TK.open = false;
  TK.el.hidden = true;
  clearInterval(TK.timer);
  document.getElementById("btn-tasks")?.setAttribute("aria-pressed", "false");
}

function tkToggle() { if (TK.open) tkClose(); else tkOpen(); }

async function tkLoad() {
  try {
    TK.data = await api("/api/tasks");
  } catch (e) {
    if (!TK.data) TK.el.querySelector(".tk-body").innerHTML = `<div class="tk-empty">${esc(e.message)}</div>`;
    return;
  }
  if (TK.open) tkRender();
}

function tkSessionChip(sid) {
  const it = S.items && S.items.get(sid);
  const name = it?.name || `会話 ${sid.slice(0, 8)}`;
  const st = it?.status || "";
  const cls = st === "waiting" ? "ask" : WORKING.has(st) ? "busy" : "";
  return `<button type="button" class="tk-sess ${cls}" data-sid="${esc(sid)}" title="この会話を開く"><span class="tk-sess-dot" aria-hidden="true"></span><span class="tk-sess-name">${esc(name)}</span></button>`;
}

// URL の見出し: ホスト名＋パス（長ければ切る）。全文は title に出す
function tkUrlLabel(u) {
  try {
    const x = new URL(u);
    const path = (x.pathname === "/" ? "" : x.pathname) + x.search;
    return x.hostname.replace(/^www\./, "") + (path.length > 36 ? path.slice(0, 35) + "…" : path);
  } catch { return u; }
}

function tkUrlsHTML(t) {
  const chips = (t.urls || []).map((u) => `<span class="tk-url"><a class="tk-url-a" href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="${esc(u)}">${TK_ICON.link}<span>${esc(tkUrlLabel(u))}</span></a><button type="button" class="tk-url-x" data-url="${esc(u)}" aria-label="この URL を外す" title="外す">${TK_ICON.x}</button></span>`).join("");
  const form = TK.urlEdit === t.id
    ? `<span class="tk-urlform"><input type="text" class="tk-url-in" inputmode="url" spellcheck="false" autocomplete="off" placeholder="https://…" aria-label="${esc(t.id)} に付ける URL" value="${esc(TK.urlDraft)}"><button type="button" class="tk-url-ok">追加</button><button type="button" class="tk-url-no">やめる</button></span>`
    : `<button type="button" class="tk-url-add" title="このタスクに URL を付ける">${TK_ICON.link}<span>URL</span></button>`;
  return `<div class="tk-urls">${chips}${form}</div>`;
}

function tkCardHTML(t) {
  const pct = t.total ? Math.round((t.done / t.total) * 100) : 0;
  const prog = t.total ? `<span class="tk-prog" title="進捗管理表 ${t.done} / ${t.total} 済"><span class="tk-bar"><span data-pct="${pct}"></span></span>${t.done}/${t.total}</span>` : "";
  const sub = t.group === "wait" && t.wait ? `<span class="tk-k">待ち</span>${esc(t.wait)}` : t.now ? `<span class="tk-k">今</span>${esc(t.now)}` : "";
  const logs = (t.log || []).slice().reverse().map((l) => `<li><span class="tk-log-time">${esc(l.time)}</span>${l.row ? `<span class="tk-log-row">${esc(l.row)}</span>` : ""}${esc(l.title)}</li>`).join("");
  const opts = (TK.data?.states || []).map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
  const tip = [t.purpose && `目的: ${t.purpose}`, t.done_when && `完了条件: ${t.done_when}`, t.est && `目安: ${t.est}`].filter(Boolean).join("\n");
  return `<article class="tk-card g-${esc(t.group)}" data-id="${esc(t.id)}">
    <div class="tk-row1">
      <span class="tk-no">${esc(t.id)}</span>
      <span class="tk-name" title="${esc(tip || t.title)}">${esc(t.title)}</span>
      ${prog}
    </div>
    <div class="tk-row2">
      <span class="tk-anken">${esc(t.anken)}</span>
      <span class="tk-state" title="${esc(t.state)}">${esc(t.state || "状態なし")}</span>
      ${t.est ? `<span class="tk-est">目安 ${esc(t.est)}</span>` : ""}
    </div>
    ${sub ? `<div class="tk-now">${sub}</div>` : ""}
    ${logs ? `<ul class="tk-log">${logs}</ul>` : ""}
    ${tkUrlsHTML(t)}
    <div class="tk-row3">
      <div class="tk-sessions">${(t.sessions || []).map(tkSessionChip).join("")}</div>
      <div class="tk-acts">
        <label class="tk-select"><select aria-label="${esc(t.id)} の状態を変える"><option value="">状態を変える</option>${opts}</select></label>
        ${t.folder ? `<button type="button" class="icon-btn tk-copy" aria-label="タスクフォルダのパスをコピー" title="${esc(t.folder)}">${TK_ICON.copy}</button>` : ""}
        <button type="button" class="tk-start" title="${esc(t.cwd)} で新しい会話の画面を開く">${TK_ICON.chat}<span>会話を始める</span></button>
      </div>
    </div>
  </article>`;
}

function tkRender() {
  const el = tkEl(), d = TK.data;
  if (!d) return;
  el.querySelector(".tk-date").textContent = d.file ? `${d.date}　${d.file}` : "TODO のファイルが無い";
  const all = d.tasks || [];
  if (TK.anken && !(d.anken || []).some(([a]) => a === TK.anken) && !all.some((t) => t.anken === TK.anken)) TK.anken = "";
  const chips = [["", "すべて", all.filter((t) => t.group !== "done").length], ...(d.anken || []).map(([a, n]) => [a, a, n])];
  el.querySelector(".tk-filter").innerHTML = chips.map(([v, label, n]) =>
    `<button type="button" class="tk-chip${TK.anken === v ? " on" : ""}" data-anken="${esc(v)}" aria-pressed="${TK.anken === v}">${esc(label)}<span class="tk-chip-n">${n}</span></button>`).join("");
  const list = all.filter((t) => !TK.anken || t.anken === TK.anken);
  let html = "";
  for (const [g, label] of TK_GROUPS) {
    const items = list.filter((t) => t.group === g);
    if (!items.length) continue;
    const folded = !!TK.fold[g];
    html += `<section class="tk-group${folded ? " folded" : ""}" data-group="${g}">
      <button type="button" class="tk-group-head" aria-expanded="${!folded}"><span class="tk-twist">${TK_ICON.twist}</span>${esc(label)}<span class="tk-chip-n">${items.length}</span></button>
      ${folded ? "" : `<div class="tk-cards">${items.map(tkCardHTML).join("")}</div>`}
    </section>`;
  }
  const body = el.querySelector(".tk-body");
  const top = body.scrollTop;
  body.innerHTML = html || `<div class="tk-empty">タスクが無い</div>`;
  body.scrollTop = top;
  // 進捗バーの幅は CSSOM で入れる（style 属性は CSP で弾かれる）
  for (const b of body.querySelectorAll(".tk-bar > span[data-pct]")) b.style.width = `${b.dataset.pct}%`;
  if (TK.urlFocus) {
    TK.urlFocus = false;
    const inp = body.querySelector(".tk-url-in");
    if (inp) { inp.focus({ preventScroll: false }); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }
}

function tkTask(id) { return (TK.data?.tasks || []).find((t) => t.id === id); }

function tkPrompt(t) {
  const todo = TK.data?.file ? `${TK.data.file} の ${t.id}` : `TODO の ${t.id}`;
  if (!t.folder) {
    return `${t.id}「${t.title}」をやる。\nTODO: ${todo}\n\nタスクフォルダがまだ無いので、task-intake の手順でフォルダ（進捗管理表.md・作業ログ.md）を作ってから始めて。`;
  }
  return `${t.id}「${t.title}」の続きをやる。\nTODO: ${todo}\nフォルダ: ${t.folder}/\n\n進捗管理表.md と作業ログ.md を読んで、状態が「中」か「未」の行から進めて。始める前に、進捗管理表の「セッション:」にこの会話の ID（echo $CLAUDE_CODE_SESSION_ID）を足して。`;
}

async function tkStart(t) {
  const draft = S.newChat ? $("#input").value.trim() : "";
  if (draft && !confirm("新しい会話の入力欄に書きかけがある。タスクの指示で置き換える？")) return;
  tkClose();
  await startNewChat(t.cwd || "");
  const input = $("#input");
  input.value = tkPrompt(t);
  input.dispatchEvent(new Event("input", { bubbles: true }));   // 下書きの保存・送信ボタンの有効化は app.js の input の処理に任せる
  autosize();
  const name = $("#nb-name");
  if (name && !name.value) name.value = `${t.id} ${t.title}`.slice(0, 40);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

async function tkSetState(t, state, sel) {
  TK.busy = true;
  sel.disabled = true;
  try {
    const r = await api("/api/task-state", { date: TK.data?.date || "", id: t.id, state });
    toast(r.archive_hint ? `${t.id} を完了にした。フォルダの archive への移動は会話でやってね` : `${t.id} を「${state}」にした`);
    await tkLoad();
  } catch (e) {
    toast(e.message);
    sel.value = "";
  } finally {
    TK.busy = false;
    sel.disabled = false;
  }
}

function tkUrlOpen(t) {
  TK.urlEdit = t.id;
  TK.urlDraft = "";
  TK.urlFocus = true;
  tkRender();
}

function tkUrlCancel() {
  TK.urlEdit = "";
  TK.urlDraft = "";
  tkRender();
}

async function tkUrlSubmit(t, card) {
  const inp = card.querySelector(".tk-url-in");
  const url = (inp ? inp.value : TK.urlDraft).trim();
  if (!url) { tkUrlCancel(); return; }
  TK.busy = true;
  try {
    await api("/api/task-url-add", { date: TK.data?.date || "", id: t.id, url });
    TK.urlEdit = "";
    TK.urlDraft = "";
    toast(`${t.id} に URL を付けた`);
    await tkLoad();
  } catch (e) {
    toast(e.message);
    inp?.focus();
  } finally {
    TK.busy = false;
  }
}

async function tkUrlRemove(t, url) {
  TK.busy = true;
  try {
    await api("/api/task-url-remove", { date: TK.data?.date || "", id: t.id, url });
    toast(`${t.id} から URL を外した`);
    await tkLoad();
  } catch (e) {
    toast(e.message);
  } finally {
    TK.busy = false;
  }
}

function tkClick(e) {
  const chip = e.target.closest(".tk-chip");
  if (chip) {
    TK.anken = chip.dataset.anken || "";
    LS.set("tasksAnken", TK.anken);
    tkRender();
    return;
  }
  const gh = e.target.closest(".tk-group-head");
  if (gh) {
    const g = gh.parentElement.dataset.group;
    TK.fold[g] = !TK.fold[g];
    LS.set("tasksFold", TK.fold);
    tkRender();
    return;
  }
  const sess = e.target.closest(".tk-sess");
  if (sess) {
    tkClose();
    select(sess.dataset.sid);
    return;
  }
  const card = e.target.closest(".tk-card");
  const t = card && tkTask(card.dataset.id);
  if (!t) return;
  if (e.target.closest(".tk-start")) { tkStart(t); return; }
  if (e.target.closest(".tk-url-add")) { tkUrlOpen(t); return; }
  if (e.target.closest(".tk-url-no")) { tkUrlCancel(); return; }
  if (e.target.closest(".tk-url-ok")) { tkUrlSubmit(t, card); return; }
  const ux = e.target.closest(".tk-url-x");
  if (ux) { tkUrlRemove(t, ux.dataset.url); return; }
  if (e.target.closest(".tk-copy")) { copy(t.folder, "フォルダのパス"); return; }
}

function tkChange(e) {
  const sel = e.target.closest(".tk-select select");
  if (!sel || !sel.value) return;
  const card = sel.closest(".tk-card");
  const t = card && tkTask(card.dataset.id);
  if (t) tkSetState(t, sel.value, sel);
}

function tkInput(e) {
  if (e.target.closest(".tk-url-in")) TK.urlDraft = e.target.value;
}

function tkKey(e) {
  const inp = e.target.closest(".tk-url-in");
  if (!inp || e.isComposing) return;
  const card = inp.closest(".tk-card");
  const t = card && tkTask(card.dataset.id);
  if (e.key === "Enter" && t) { e.preventDefault(); tkUrlSubmit(t, card); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); tkUrlCancel(); }
}

(function tkInit() {
  document.getElementById("btn-tasks")?.addEventListener("click", tkToggle);
  document.addEventListener("keydown", (e) => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "t") { e.preventDefault(); tkToggle(); return; }
    if (e.key === "Escape" && TK.open && !e.isComposing) {
      if (document.activeElement?.closest?.(".tk-select")) return;   // 開いた選択肢を閉じる Esc はそちらに任せる
      e.preventDefault();
      tkClose();
    }
  });
  window.addEventListener("resize", () => { if (TK.open) tkPlace(); });
})();
