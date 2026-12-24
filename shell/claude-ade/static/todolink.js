"use strict";
// サイドバーの Todo（本人が書くやること）を入口にして会話を始め、項目にその会話を紐づける。
// 紐づけは Todo 本体（LS "todos"）とは別の LS "todoLinks"（Todo の id → 会話 ID）に持つ。
// todoLoad が知らない項目を落とすので、本体に足すと消えるため。
//
// 流れ:
//   1. メモの吹き出し（項目を押すと開く）の「開始」→ 新しい会話の画面。
//      入力欄には Todo の文・メモと、目印「ADE Todo: <id>」が入る
//   2. 送ると app.js が todoLinkCreated(会話 ID, 送った文) を呼ぶ。目印から項目を引いて紐づける
//      （目印は文に入っているので、送る前に再読み込みしても紐づく）
//   3. 紐づいた項目の行に、会話の状態の点・T 番号・進み具合を出す。押すとその会話を開く。
//      T 番号と進み具合は /api/timeline のタスク（会話が書いた進捗管理表、または「セッション:」行）から
//
// app.js の S・TODO・api・esc・select・startNewChat・autosize・closeTodoNote・WORKING・LS・$ を使う（app.js の後に読み込む）。

const TDL = {
  links: LS.get("todoLinks", {}),   // Todo の id → 会話 ID
  info: new Map(),                  // 会話 ID → { at, task }（/api/timeline のタスク部分）
  loading: new Set(),
};
const TDL_FRESH = 20000;            // 会話のタスク情報を取り直す間隔（ms）
const TDL_MARK_RE = /（ADE Todo: ([a-z0-9]{4,40})）/;
const TDL_CHAT = `<svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

const TDL_GO = `<svg viewBox="0 0 20 20" width="12" height="12" aria-hidden="true"><path d="M7.5 5l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function tdlSave() { LS.set("todoLinks", TDL.links); }

function tdlStatus(sid) {
  const st = S.items?.get(sid)?.status || "";
  if (st === "waiting") return "ask";
  return WORKING.has(st) ? "busy" : "";
}

function tdlStatusWord(sid) {
  const c = tdlStatus(sid);
  return c === "ask" ? "確認待ち" : c === "busy" ? "作業中" : "止まっている";
}

// 会話のタスク情報（T 番号・進捗・今の行）。古ければ裏で取り直し、届いたら印と吹き出しを描き直す
function tdlTask(sid) {
  const hit = TDL.info.get(sid);
  if ((!hit || Date.now() - hit.at > TDL_FRESH) && !TDL.loading.has(sid)) {
    TDL.loading.add(sid);
    api(`/api/timeline?sid=${encodeURIComponent(sid)}`)
      .then((d) => { TDL.info.set(sid, { at: Date.now(), task: d.task || null }); })
      .catch(() => { TDL.info.set(sid, { at: Date.now(), task: hit ? hit.task : null }); })
      .finally(() => {
        TDL.loading.delete(sid);
        const body = $("#todo-body");
        if (body) todoLinkDecorate(body);
        const it = TODO.noteId && TODO.items.find((x) => x.id === TODO.noteId);
        if (it && TDL.links[it.id] === sid && !$("#dlg-todo").hidden) todoLinkNote(it);
      });
  }
  return hit ? hit.task : null;
}

function tdlProg(t) {
  if (!t) return "";
  return t.total ? `${t.done}/${t.total}` : "";
}

// renderTodo のあとに呼ばれる。消えた項目の紐づけを落とす（行の右の印は出さない）
function todoLinkDecorate(body) {
  // 消えた項目の紐づけは落とす
  const ids = new Set(TODO.items.map((x) => x.id));
  let pruned = false;
  for (const k of Object.keys(TDL.links)) if (!ids.has(k)) { delete TDL.links[k]; pruned = true; }
  if (pruned) tdlSave();
  // 行の右には会話の印（点・T 番号・進捗）を出さない。Todo はタイトルだけ。会話への道はメモの吹き出し（todoLinkNote）に残る
  for (const old of body.querySelectorAll(".tdl-chip")) old.remove();
}

// openTodoNote から呼ばれる。吹き出しの下に、紐づいた会話の情報か「開始」を出す
function todoLinkNote(it) {
  const pop = $("#dlg-todo");
  let box = pop.querySelector(".tdl-note");
  if (!box) {
    box = document.createElement("div");
    box.className = "tdl-note";
    pop.appendChild(box);
  }
  box.dataset.id = it.id;
  const sid = TDL.links[it.id];
  if (!sid) {
    box.innerHTML = `<button type="button" class="tdl-start">${TDL_CHAT}<span>開始</span></button>`;
    return;
  }
  // 会話のタイトルと「開始」だけ。T 番号・進み具合・今やっている行は出さない
  const name = S.items?.get(sid)?.name || `会話 ${sid.slice(0, 8)}`;
  const tip = `${name}（${tdlStatusWord(sid)}）— 押すと開く`;
  box.innerHTML = `<button type="button" class="tdl-open" title="${esc(tip)}"><span class="tdl-dot ${tdlStatus(sid)}" aria-hidden="true"></span><span class="tdl-open-name">${esc(name)}</span><span class="tdl-open-go" aria-hidden="true">${TDL_GO}</span></button>
    <button type="button" class="tdl-start">${TDL_CHAT}<span>開始</span></button>`;
}

function tdlPrompt(it) {
  const note = (it.note || "").trim();
  return `Todo「${it.text}」をやる。（ADE Todo: ${it.id}）${note ? `\n\nメモ:\n${note}` : ""}`;
}

async function tdlStart(it) {
  const draft = S.newChat ? $("#input").value.trim() : "";
  if (draft && !draft.includes(`（ADE Todo: ${it.id}）`) && !confirm("新しい会話の入力欄に書きかけがある。この Todo の指示で置き換える？")) return;
  closeTodoNote(false);
  await startNewChat("");
  const input = $("#input");
  input.value = tdlPrompt(it);
  input.dispatchEvent(new Event("input", { bubbles: true }));   // 下書きの保存・送信ボタンの有効化は app.js に任せる
  autosize();
  const name = $("#nb-name");
  if (name && !name.value) name.value = it.text.slice(0, 40);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// app.js の新しい会話の送信（/api/new）のあとに呼ばれる
function todoLinkCreated(sid, text) {
  const m = TDL_MARK_RE.exec(text || "");
  if (!m || !sid) return;
  const id = m[1];
  if (!TODO.items.some((x) => x.id === id)) return;
  TDL.links[id] = sid;
  tdlSave();
  TDL.info.delete(sid);
  renderTodo();
}

(function tdlInit() {
  const body = $("#todo-body");
  body?.addEventListener("click", (e) => {
    const chip = e.target.closest(".tdl-chip");
    if (!chip) return;
    e.stopPropagation();
    closeTodoNote(false);
    select(chip.dataset.sid);
  });
  $("#dlg-todo")?.addEventListener("click", (e) => {
    const box = e.target.closest(".tdl-note");
    if (!box) return;
    const it = TODO.items.find((x) => x.id === box.dataset.id);
    if (!it) return;
    if (e.target.closest(".tdl-start")) { tdlStart(it); return; }
    if (e.target.closest(".tdl-open")) { const sid = TDL.links[it.id]; closeTodoNote(false); if (sid) select(sid); return; }
  });
  // 別の窓で紐づけが変わったら取り込む
  window.addEventListener("storage", (e) => {
    if (e.key !== "ade:todoLinks") return;
    TDL.links = LS.get("todoLinks", {});
    if (body) todoLinkDecorate(body);
  });
  // 会話の状態（点の色）は一覧の取り直しで変わるので、ときどき印だけ描き直す（作り直さないので打っている最中でも邪魔しない）
  setInterval(() => { if (body && Object.keys(TDL.links).length) todoLinkDecorate(body); }, 5000);
  if (body) todoLinkDecorate(body);
})();
