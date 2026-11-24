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

// 1段 = 右の吹き出し（指示）＋左の吹き出し（返答の要点。編集したファイル・使ったスキルは吹き出しの下に小さく）
// 時刻は吹き出しの横。自分（右）なら吹き出しの左、相手（左）なら吹き出しの右。返答の時刻はその段で最後に動いた時刻
// 右の吹き出しの送り主。自分（人が打った）・メイン（親のセッション）・サブN（この会話が起動した子セッションやサブエージェント）。
// 子かどうかは一覧のデータ（jobs・job_parents・links）で決め、番号は送ってきた名前が初めて出た順
function tlWhoFn(sid, data) {
  const d = S.data || {};
  const jobs = d.jobs || [], jp = d.job_parents || {}, links = d.links || {};
  const agentOf = (x) => S.items?.get(x)?.agent || "";
  const me = agentOf(sid);
  const myJob = jobs.find((j) => j.sessionId === sid);
  const isSubagent = sid.includes("~");   // サブエージェントの会話の指示は、呼び出した親（メイン）から
  const hasParent = isSubagent || !!jp[sid] || !!(myJob && links[myJob.name]);
  const parentName = (myJob && links[myJob.name]) || agentOf(jp[sid] || "");
  const isKid = (name) => jobs.some((j) => j.name === name && jp[j.sessionId] === sid) || (!!me && links[name] === me);
  const senders = data.senders || [...new Set((data.steps || []).map((x) => x.from).filter(Boolean))];
  const kids = senders.filter(isKid);
  return (s) => {
    if (s.from) {
      if (isKid(s.from)) return { text: `サブ${kids.indexOf(s.from) + 1 || ""}`, cls: "sub", title: s.from };
      if (parentName && s.from === parentName) return { text: "メイン", cls: "main", title: s.from };
      return { text: s.from, cls: "other", title: "" };   // 親子でない別の会話からは、名前のまま
    }
    return hasParent ? { text: "メイン", cls: "main", title: "" } : { text: "自分", cls: "self", title: "" };
  };
}

function tlStepHTML(s, who) {
  const meta = [];
  if (s.files.length) meta.push(`編集 ${s.files.map(esc).join(", ")}${s.more_files ? ` ほか${s.more_files}` : ""}`);
  for (const u of s.uses || []) meta.push(esc(u));
  const w = who(s);
  const head = `<div class="tl-head2"><span class="tl-who ${w.cls}"${w.title ? ` title="${esc(w.title)}"` : ""}>${esc(w.text)}</span></div>`;
  const cmd = s.kind === "command" ? " cmd" : "";
  // サブ（子セッション・サブエージェント）は自分ではなく相手なので、左側（時刻は吹き出しの右）
  const me = w.cls === "sub"
    ? `<div class="tl-msg ai peer${cmd}">${head}
    <div class="tl-row"><div class="tl-bub"><span class="tl-txt">${esc(s.ask)}</span></div><span class="tl-time">${esc(tlTime(s.ts))}</span></div>
  </div>`
    : `<div class="tl-msg me${cmd}">${head}
    <div class="tl-row"><span class="tl-time">${esc(tlTime(s.ts))}</span><div class="tl-bub"><span class="tl-txt">${esc(s.ask)}</span></div></div>
  </div>`;
  const row = s.say ? `<div class="tl-row"><div class="tl-bub"><span class="tl-txt">${esc(s.say)}</span></div><span class="tl-time">${esc(tlTime(s.end || s.ts))}</span></div>` : "";
  const cap = meta.length ? `<div class="tl-meta">${meta.join("<span class=\"tl-sep\">·</span>")}</div>` : "";
  return me + (row || cap ? `<div class="tl-msg ai">${row}${cap}</div>` : "");
}

// いま。ツールの実行中・結果待ちはまだ返答になっていないので、左に点線の吹き出しで出す。
// 返答（say）は直前の段の左の吹き出しにもう出ているので、ここでは状態の一行だけにする
function tlNowHTML(now, status) {
  const working = WORKING.has(status), ask = status === "waiting";
  if (!now && !working) return "";
  const label = ask ? "確認待ち" : working ? "作業中" : "最後";
  const when = now && now.ts ? tlAgo(now.ts) : "";
  const bubble = now && (now.k === "tool" || now.k === "think") && (working || ask)
    ? `<div class="tl-msg ai"><div class="tl-bub tool"><span class="tl-txt">${esc(now.text)}</span></div></div>` : "";
  return `${bubble}<div class="tl-now${working ? " live" : ""}${ask ? " ask" : ""}"><span class="tl-now-dot" aria-hidden="true"></span><span class="tl-now-k">${label}</span>${when ? `<span class="tl-time">${esc(when)}</span>` : ""}</div>`;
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
  const whoOf = tlWhoFn(sid, data);
  const older = Math.max(0, (data.total || 0) - steps.length);
  const body = steps.length || data.now
    ? `<div class="tl-chat">${older ? `<div class="tl-older">前に ${older} 件</div>` : ""}${steps.map((s) => tlStepHTML(s, whoOf)).join("")}${tlNowHTML(data.now, info.status)}</div>`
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
