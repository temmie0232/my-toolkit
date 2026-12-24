"use strict";
// 進捗管理表の進捗を、子セッション・サブエージェントも含めてまとめて描く部品。
// 会話の行にマウスを載せたポップアップ（timeline.js）が使う。
// app.js の S・api・WORKING・JOB_ACTIVE を使う（app.js の後に読み込む）。

// 作業中（中）は記号を置かず、サイドバーの作業中の点と同じオレンジの点を CSS で描く
const PG_ROW = { "済": ["✓", "done"], "済・バグ": ["✓", "done"], "見送り": ["–", "skip"], "中": ["", "doing"], "未": ["○", "todo"] };
const PG_KIDS_MAX = 24;

function pgEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// 子（子セッション・サブエージェント。孫まで）を集める。木は app.js の renderList が S.kidsOf に置いている
function pgKids(it, depth = 0, seen = new Set()) {
  const out = [];
  if (!it || depth > 3 || typeof S.kidsOf !== "function" || seen.has(it.sid)) return out;
  seen.add(it.sid);
  const k = S.kidsOf(it);
  for (const c of k.items.filter(Boolean)) {
    out.push({ kind: "session", sid: c.sid, name: c.name, state: c.status === "waiting" ? "ask" : WORKING.has(c.status) ? "busy" : "done" });
    out.push(...pgKids(c, depth + 1, seen));
  }
  for (const j of k.jobs) {
    out.push({ kind: "session", sid: j.sessionId || "", name: j.name, state: j.state === "blocked" ? "ask" : JOB_ACTIVE.has(j.state) ? "busy" : j.state === "done" ? "done" : "stop" });
  }
  for (const a of k.subs) out.push({ kind: "sub", sid: "", name: a.desc || a.type || "サブエージェント", state: a.running ? "busy" : "done" });
  return out;
}

async function pgFetchTask(sid) {
  try {
    const d = await api(`/api/timeline?sid=${encodeURIComponent(sid)}`);
    return d && d.task && d.task.total ? d.task : null;
  } catch { return null; }
}

// 子それぞれの進捗管理表を取る。表を持つ子が1つも無ければ kids は空で返す
// （表がどこにも無い会話に、サブエージェントを使っただけで進捗を出さないため。親の表の有無は呼ぶ側が見る）
async function pgLoadKids(sid) {
  const it = S.items && S.items.get(sid);
  const kids = it ? pgKids(it).slice(0, PG_KIDS_MAX) : [];
  const tasks = await Promise.all(kids.map((k) => (k.sid ? pgFetchTask(k.sid) : null)));
  kids.forEach((k, i) => { k.task = tasks[i] || null; });
  return kids;
}

// 全体の割合＝進捗管理表の行の合計（親の表＋表を持つ子の表。同じ表を親子で共有していれば1回だけ数える）。
// 表を持たない子・サブエージェントは、本数が割合を左右しないよう合計には入れず、状況（本数・状態）として別に出す
function pgTotals(m) {
  let done = 0, total = 0;
  const dirs = new Set();
  if (m.task) { done += m.task.done; total += m.task.total; dirs.add(m.task.dir); }
  for (const k of m.kids || []) {
    k.shared = false;
    if (!k.task) continue;
    if (dirs.has(k.task.dir)) { k.shared = true; continue; }
    dirs.add(k.task.dir);
    done += k.task.done;
    total += k.task.total;
  }
  return { done, total };
}

const pgCls = (state) => (PG_ROW[state] || ["○", "todo"])[1];

// 作業の1行。作業名だけを1行で出す（担当があればチップで）
function pgRow(icon, cls, id, what, owner) {
  const row = pgEl("div", `pg-row ${cls}`);
  row.title = id ? `${id} ${what}` : what;   // 1行で切るので、全文はマウスを載せると出す。番号も表に出さずここだけ
  row.append(pgEl("span", "pg-row-s", icon));
  row.append(pgEl("span", "pg-row-what", what));
  if (owner) row.append(pgEl("span", "pg-row-owner", owner));
  return row;
}

// 全体像: フェーズ（表の見出し）ごとに「名前・済/全体・ミニバー」を並べ、押すとそのフェーズの作業（名前つき）が開く。
// 作業中の行があるフェーズ（なければ最初の未完了フェーズ）は最初から開いておく。表にフェーズ分けが無ければ、作業を平らに並べる
function pgPhases(t) {
  const phases = t.phases || [], rows = t.rows || [];
  const box = pgEl("div", "pg-phases");
  if (!phases.length) {
    for (const r of rows) box.appendChild(pgRow(PG_ROW[r.state] ? PG_ROW[r.state][0] : "○", pgCls(r.state), r.id, r.what, r.owner));
    return box;
  }
  const doingPh = new Set(rows.filter((r) => pgCls(r.state) === "doing").map((r) => r.phase));
  const firstOpen = phases.findIndex((ph) => ph.done < ph.total);
  phases.forEach((ph, i) => {
    const complete = ph.total > 0 && ph.done >= ph.total;
    const doing = doingPh.has(i);
    const d = document.createElement("details");
    d.className = `pg-ph${doing ? " doing" : complete ? " done" : ph.done > 0 ? " part" : ""}`;
    d.open = doing || (!doingPh.size && i === firstOpen);
    const sum = document.createElement("summary");
    const bar = pgEl("span", "pg-ph-bar");
    const fill = document.createElement("span");
    fill.style.width = `${ph.total ? Math.round((ph.done / ph.total) * 100) : 0}%`;
    bar.appendChild(fill);
    sum.append(pgEl("span", "pg-ph-s", complete ? "✓" : doing || ph.done > 0 ? "" : "○"), pgEl("span", "pg-ph-name", `${i + 1}. ${ph.name}`), pgEl("span", "pg-ph-n", `${ph.done}/${ph.total}`), bar);
    d.appendChild(sum);
    const body = pgEl("div", "pg-ph-body");
    for (const r of rows.filter((x) => x.phase === i)) body.appendChild(pgRow((PG_ROW[r.state] || ["○"])[0], pgCls(r.state), r.id, r.what, r.owner));
    d.appendChild(body);
    box.appendChild(d);
  });
  return box;
}

// 表を持つ子セッションの進捗（名前・済/全体・バー・やっている作業）。表を持たない子・サブエージェントは出さない
function pgKidBlock(k) {
  const t = k.task;
  const pct = Math.round((t.done / t.total) * 100);
  const box = pgEl("div", "pg-kid");
  const top = pgEl("div", "pg-kid-top");
  top.append(pgEl("span", "pg-kid-name", k.name || t.name || ""), pgEl("span", "pg-n", `${t.done}/${t.total}`), pgEl("span", "pg-kid-pct", `${pct}%`));
  const bar = pgEl("div", "pg-bar thin");
  const fill = document.createElement("span");
  fill.style.width = `${pct}%`;
  bar.appendChild(fill);
  box.append(top, bar);
  for (const r of (t.rows || []).filter((x) => pgCls(x.state) === "doing")) box.appendChild(pgRow("", "doing", r.id, r.what, ""));
  return box;
}

// m = { task, kids, name }。作業ログと全体のバー・% は出さない
function pgBlock(m) {
  const t = m.task, kids = m.kids || [];
  const tot = pgTotals(m);
  const kidTables = kids.filter((k) => k.task && !k.shared);
  const root = pgEl("div", "pg");

  const top = pgEl("div", "pg-top");
  // タスク名は出さない（枠の見出しに会話の名前があり、名前が2つ並ぶため）。番号と件数だけ
  top.append(pgEl("span", "pg-no", t ? t.no || "" : ""),
    pgEl("span", "pg-name", kidTables.length ? (t ? "子を含む" : "子セッションの進捗") : ""));
  if (t && t.name) top.title = t.name;   // タスク名はマウスを載せると出す
  if (t && t.archived) top.append(pgEl("span", "pg-chip", "完了"));
  top.append(pgEl("span", "pg-n", `${tot.done}/${tot.total}`));
  root.append(top);

  const detail = pgEl("div", "pg-detail");   // 全体像
  if (t && ((t.rows || []).length || (t.phases || []).length)) detail.appendChild(pgPhases(t));
  if (kidTables.length) {
    detail.appendChild(pgEl("div", "pg-sec", "子セッションの進捗"));
    for (const k of kidTables) detail.appendChild(pgKidBlock(k));
  }
  if (detail.childElementCount) root.appendChild(detail);
  return root;
}
