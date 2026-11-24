"use strict";
// サイドバーの会話の行にマウスを載せると、その会話の「これまでの流れ」と「今」をポップアップで出す。
// 中身は GET /api/timeline?sid=…（会話ログを指示ごとにまとめたもの＋紐づく task-intake のタスクフォルダ）。
// app.js の S・api・esc・WORKING を使う（app.js の後に読み込む）。

const TL = {
  el: null,          // ポップアップ
  sid: "",           // 出している会話
  row: null,         // 載っている行
  timer: 0,          // 出すまでの待ち
  hideTimer: 0,
  cache: new Map(),  // sid → { at, data }
  seq: 0,
  x: -1, y: -1,      // 最後のマウス位置（一覧は数秒おきに描き直され、行の要素が入れ替わるため、位置から行を引き直す）
};
const TL_DELAY = 450;      // 行に載せてから出すまで（ms）。通り過ぎただけでは出さない
const TL_FRESH = 4000;     // この間は取り直さない（ms）
const TL_SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(~a[0-9a-f]+)?$/;

function tlEl() {
  if (TL.el) return TL.el;
  const el = document.createElement("div");
  el.className = "tl-pop";
  el.id = "tl-pop";
  el.hidden = true;
  el.setAttribute("role", "tooltip");
  el.addEventListener("mouseenter", () => clearTimeout(TL.hideTimer));
  el.addEventListener("mouseleave", (e) => { if (!TL.row || !TL.row.contains(e.relatedTarget)) tlHideSoon(); });
  document.body.appendChild(el);
  TL.el = el;
  return el;
}

function tlTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function tlAgo(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!(s >= 0)) return "";
  if (s < 60) return "たった今";
  if (s < 3600) return `${Math.floor(s / 60)}分前`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
  return `${Math.floor(s / 86400)}日前`;
}

function tlRowInfo(row, sid) {
  const it = S.items && S.items.get(sid);
  const name = it?.name || row.querySelector(".item-name")?.textContent || "";
  let status = it?.status || "";
  if (!it) {   // 会話の行が無い子セッション（ジョブ）・サブエージェントは、行の点の色から読む
    const dot = row.querySelector(".dot");
    status = dot?.classList.contains("asking") ? "waiting" : dot?.classList.contains("work") ? "busy" : "";
  }
  return { name, status };
}

function tlStatusChip(status) {
  if (status === "waiting") return `<span class="tl-chip ask">確認待ち</span>`;
  if (WORKING.has(status)) return `<span class="tl-chip busy">作業中</span>`;
  return `<span class="tl-chip idle">止まっている</span>`;
}

function tlTaskHTML(t) {
  if (!t) return "";
  const o = t.overall || {};
  const prog = t.total ? `${t.done} / ${t.total} 済` : (o["進捗"] || "");
  const phase = o["フェーズ"] || "";
  const nowRow = (o["今"] && !o["今"].includes("{{") ? o["今"] : "") || (t.doing || []).map((r) => `${r.id} ${r.what}`).join(" / ");
  const pct = t.total ? Math.round((t.done / t.total) * 100) : 0;
  const logs = (t.log || []).slice().reverse().map((l) =>
    `<li><span class="tl-log-time">${esc(l.time)}</span>${l.row ? `<span class="tl-log-row">${esc(l.row)}</span>` : ""}<span class="tl-log-title">${esc(l.title)}</span></li>`).join("");
  return `<section class="tl-task" title="${esc(t.dir)}">
    <div class="tl-task-head"><span class="tl-task-no">${esc(t.no || "タスク")}</span><span class="tl-task-name">${esc(t.name)}</span>${t.archived ? `<span class="tl-chip idle">完了</span>` : ""}</div>
    ${t.total ? `<div class="tl-bar" aria-hidden="true"><span data-pct="${pct}"></span></div>` : ""}
    <div class="tl-task-meta">${[phase && `フェーズ ${esc(phase)}`, prog && esc(prog)].filter(Boolean).join("<span class=\"tl-sep\">·</span>")}</div>
    ${nowRow ? `<div class="tl-task-now"><span class="tl-k">今の行</span>${esc(nowRow)}</div>` : ""}
    ${logs ? `<div class="tl-k tl-log-k">作業ログ（新しい順）</div><ul class="tl-log">${logs}</ul>` : ""}
  </section>`;
}

function tlStepHTML(s) {
  const meta = [];
  if (s.files.length) meta.push(`編集 ${s.files.map(esc).join(", ")}${s.more_files ? ` ほか${s.more_files}` : ""}`);
  for (const u of s.uses || []) meta.push(esc(u));
  if (s.tools) meta.push(`ツール ${s.tools}回`);
  const who = s.from ? `<span class="tl-from">${esc(s.from)} から</span>` : "";
  return `<li class="tl-step${s.kind === "command" ? " cmd" : ""}">
    <span class="tl-dot" aria-hidden="true"></span>
    <div class="tl-step-head"><span class="tl-time">${esc(tlTime(s.ts))}</span>${who}</div>
    <div class="tl-ask">${esc(s.ask)}</div>
    ${meta.length ? `<div class="tl-meta">${meta.join("<span class=\"tl-sep\">·</span>")}</div>` : ""}
    ${s.say ? `<div class="tl-say">${esc(s.say)}</div>` : ""}
  </li>`;
}

function tlNowHTML(now, status) {
  const working = WORKING.has(status);
  if (!now && !working) return "";
  const label = status === "waiting" ? "確認待ち" : working ? "今" : "最後";
  const text = now ? now.text : "作業中";
  const when = now && now.ts ? tlAgo(now.ts) : "";
  return `<li class="tl-step now${working ? " live" : ""}${status === "waiting" ? " ask" : ""}">
    <span class="tl-dot" aria-hidden="true"></span>
    <div class="tl-step-head"><span class="tl-now-k">${label}</span>${when ? `<span class="tl-time">${esc(when)}</span>` : ""}</div>
    <div class="tl-ask">${esc(text)}</div>
  </li>`;
}

function tlRender(sid, info, data) {
  const el = tlEl();
  const head = `<div class="tl-head"><span class="tl-name">${esc(info.name || "会話")}</span>${tlStatusChip(info.status)}</div>`;
  if (!data) {
    el.innerHTML = `${head}<div class="tl-empty">読み込み中…</div>`;
    return;
  }
  if (data.error) {
    el.innerHTML = `${head}<div class="tl-empty">${esc(data.error)}</div>`;
    return;
  }
  const steps = data.steps || [];
  const older = Math.max(0, (data.total || 0) - steps.length);
  const body = steps.length || data.now
    ? `<ol class="tl-steps">${older ? `<li class="tl-older">前に ${older} 件</li>` : ""}${steps.map(tlStepHTML).join("")}${tlNowHTML(data.now, info.status)}</ol>`
    : `<div class="tl-empty">まだ指示がない</div>`;
  el.innerHTML = `${head}${tlTaskHTML(data.task)}${body}`;
  // インラインの style 属性は CSP で弾かれるので、幅は CSSOM で入れる
  for (const b of el.querySelectorAll(".tl-bar > span[data-pct]")) b.style.width = `${b.dataset.pct}%`;
  el.scrollTop = el.scrollHeight;   // 「今」が見えるように一番下から
}

function tlRowFor(sid) {
  if (TL.row && TL.row.isConnected) return TL.row;
  const r = document.querySelector(`#list .item[data-sid="${CSS.escape(sid)}"]`);
  if (r) TL.row = r;
  return r;
}

function tlUnderPointer() {
  if (TL.x < 0) return null;
  return tlRowOf(document.elementFromPoint(TL.x, TL.y));
}

function tlPlace() {
  const el = TL.el, row = TL.sid ? tlRowFor(TL.sid) : null;
  if (!el || !row) return;
  const side = document.getElementById("side")?.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  const left = Math.round((side ? side.right : r.right) + 8);
  el.style.left = `${left}px`;
  el.style.maxWidth = `${Math.max(260, window.innerWidth - left - 16)}px`;
  const h = el.offsetHeight;
  const top = Math.max(8, Math.min(r.top - 6, window.innerHeight - h - 8));
  el.style.top = `${Math.round(top)}px`;
}

async function tlShow(row, sid) {
  clearTimeout(TL.hideTimer);
  TL.sid = sid;
  TL.row = row;
  const info = tlRowInfo(row, sid);
  const el = tlEl();
  const hit = TL.cache.get(sid);
  tlRender(sid, info, hit ? hit.data : null);
  el.hidden = false;
  tlPlace();
  if (hit && Date.now() - hit.at < TL_FRESH) return;
  const my = ++TL.seq;
  let data;
  try { data = await api(`/api/timeline?sid=${encodeURIComponent(sid)}`); } catch (e) { data = { error: e.message }; }
  if (!data.error) TL.cache.set(sid, { at: Date.now(), data });
  if (my !== TL.seq || TL.sid !== sid || el.hidden) return;
  tlRender(sid, tlRowInfo(tlRowFor(sid) || row, sid), data);
  tlPlace();
}

function tlHide() {
  clearTimeout(TL.timer);
  clearTimeout(TL.hideTimer);
  TL.sid = "";
  TL.row = null;
  TL.seq++;
  if (TL.el) TL.el.hidden = true;
}

function tlHideSoon() {
  clearTimeout(TL.hideTimer);
  TL.hideTimer = setTimeout(tlHide, 150);   // 行からポップアップへ移る間に消えないように
}

function tlRowOf(t) {
  const row = t && t.closest ? t.closest(".item[data-sid]") : null;
  return row && TL_SID.test(row.dataset.sid || "") ? row : null;
}

(function tlInit() {
  const list = document.getElementById("list");
  if (!list) return;
  list.addEventListener("mouseover", (e) => {
    const row = tlRowOf(e.target);
    if (!row) return;
    if (row === TL.row && TL.el && !TL.el.hidden) { clearTimeout(TL.hideTimer); return; }
    clearTimeout(TL.timer);
    const sid = row.dataset.sid;
    if (TL.el && !TL.el.hidden) {   // 出ている間に別の行へ移ったら、待たずに切り替える
      tlShow(row, sid);
      return;
    }
    TL.timer = setTimeout(() => {
      const now = tlUnderPointer();
      if (now && now.dataset.sid === sid) tlShow(now, sid);
    }, TL_DELAY);
  });
  list.addEventListener("mousemove", (e) => { TL.x = e.clientX; TL.y = e.clientY; }, { passive: true });
  list.addEventListener("mouseout", (e) => {
    const row = tlRowOf(e.target);
    if (!row || row.contains(e.relatedTarget)) return;
    if (!e.relatedTarget) return;   // 描き直しで行が消えただけ（マウスは動いていない）
    clearTimeout(TL.timer);
    if (TL.el && TL.el.contains(e.relatedTarget)) return;
    if (tlRowOf(e.relatedTarget)) return;   // 隣の行へ移った（mouseover が切り替える）
    tlHideSoon();
  });
  // 押した・右クリックした・スクロールした・Esc を押したら引っ込める（メニューや会話の切り替えの邪魔をしない）
  list.addEventListener("mousedown", tlHide);
  list.addEventListener("contextmenu", tlHide);
  // スクロールでは出ているものだけ引っ込める（待ちは残す。出す時点でマウスの下の行を引き直すので、ずれた行には出ない）
  list.addEventListener("scroll", () => { if (TL.el && !TL.el.hidden) tlHide(); }, { passive: true });
  list.addEventListener("dragstart", tlHide);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && TL.el && !TL.el.hidden) tlHide(); });
  window.addEventListener("blur", tlHide);
  window.addEventListener("resize", tlHide);
})();
