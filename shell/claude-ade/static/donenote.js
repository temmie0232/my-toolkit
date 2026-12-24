"use strict";
// 会話が緑（終わって未読）になったら、その行の右に「直前の指示」と「返答」を吹き出しで出す。
//   - 自動では消えない。右上の × で閉じる（会話を開いた・また動き出したときも消える）
//   - ほかの吹き出しと重なるときは、古いほうを1行に縮める
//   - 吹き出しを押すと全文が広がる（もう一度押すと戻る。文字を選んでいる間は広げ縮みしない）
// app.js の renderList() が doneNoteCheck(S.items) を呼ぶ（一覧は1.5秒ごとに描き直される）。
// チャットの見た目の部品（.tl-msg / .tl-bub）は timeline.css のものを使う。

const DN = {
  green: null,          // 前回の緑の会話（sid の Set）。null は初回（起動時から緑のものには出さない）
  pops: new Map(),      // sid → { el, t, open, mid }
  seq: 0,               // 出した順（大きいほど新しい）
};
const DN_TEXT_MAX = 4000;   // 全文表示の上限（極端に長い返答で DOM を重くしないため）
const DN_GAP = 6;           // 吹き出し同士の間隔

function dnRow(sid) {
  return document.querySelector(`#list .item[data-sid="${CSS.escape(sid)}"]`);
}

function dnText(s) {
  s = String(s || "").trim();
  return s.length > DN_TEXT_MAX ? s.slice(0, DN_TEXT_MAX) + "…" : s;
}

// 一言＝最初の文。「できた！！」のように短い感嘆だけの文は飛ばして、次の文を取る
function dnGist(s) {
  const parts = String(s || "").split(/(?<=[。！？!?])(?![。！？!?])\s*/).filter((x) => x.trim());
  if (!parts.length) return "";
  let i = 0;
  while (i < parts.length - 1 && parts[i].replace(/[。！？!?…\s]/g, "").length <= 6) i++;
  return parts[i].trim();
}

// 小さいときは一言（1行。長ければ「…」で切れる）、広げたときは全文
function dnMsg(cls, text) {
  const m = document.createElement("div");
  m.className = `tl-msg ${cls}`;
  const b = document.createElement("div");
  b.className = "tl-bub";
  const g = document.createElement("span");
  g.className = "dn-gist";
  g.textContent = dnGist(text);
  const t = document.createElement("span");
  t.className = "tl-txt dn-full";
  t.textContent = text;
  b.append(g, t);
  m.appendChild(b);
  return m;
}

// 吹き出しの中身（自分の直近の指示と返答）を入れ直す。会話が動いて内容が変わったときも、これで取り直す
function dnFill(p, it) {
  const user = dnText(it.last_user), ai = dnText(it.last_assistant);
  p.user = user;
  p.ai = ai;
  p.gist = dnGist(ai) || dnGist(user);
  const chat = p.el.querySelector(".dn-chat");
  chat.replaceChildren();
  if (user) chat.appendChild(dnMsg("me", user));
  if (ai) chat.appendChild(dnMsg("ai", ai));
  dnLine(p);
  dnRich(p, it.sid);
}

// 一覧の last_user / last_assistant は改行と記号を潰した1行なので、全文は原文（改行・Markdown つき）を取り直して整形して出す。
// 取れなかったとき（古いサーバーなど）は潰した文のまま
async function dnRich(p, sid) {
  const key = p.user + "\n" + p.ai;
  let d;
  try { d = await api(`/api/lastturn?sid=${encodeURIComponent(sid)}`); } catch { return; }
  if (!d || DN.pops.get(sid) !== p || key !== p.user + "\n" + p.ai) return;   // 閉じた・内容がまた変わった
  for (const [cls, text] of [["me", d.user], ["ai", d.assistant]]) {
    const el = p.el.querySelector(`.tl-msg.${cls} .dn-full`);
    if (!el || !text) continue;
    el.innerHTML = md(text);
    el.classList.add("md", "rich");
  }
  dnLayout();
}

// 1行に縮めたときの本文（返答の一言）
function dnLine(p) {
  p.el.querySelector(".dn-line").textContent = p.gist || "";
}

// 広がる動き（三角の位置を起点にぐわっと）
function dnGrow(el) {
  el.classList.remove("grow");
  void el.offsetWidth;
  el.classList.add("grow");
}

// 全部の吹き出しを置き直す。開いている（全文）ものが最優先、次に新しいもの。
// 重なる吹き出しは、まず1行に縮め、それでも重なるなら下へずらす。
function dnLayout() {
  const list = document.getElementById("list");
  if (!list || !DN.pops.size) return;
  const lr = list.getBoundingClientRect();
  const side = document.getElementById("side")?.getBoundingClientRect();
  const left = Math.round((side ? side.right : lr.right) + 10);
  const vis = [];
  for (const [sid, p] of DN.pops) {
    const row = dnRow(sid);
    const r = row?.getBoundingClientRect();
    if (!r || r.bottom <= lr.top || r.top >= lr.bottom) { p.el.hidden = true; continue; }   // 行が見えない
    p.el.hidden = false;
    p.mid = r.top + r.height / 2;
    vis.push(p);
  }
  vis.sort((a, b) => (b.open - a.open) || (b.t - a.t));
  const placed = [];
  const hit = (top, h) => placed.find((q) => top < q.b + DN_GAP && top + h + DN_GAP > q.t);
  for (const p of vis) {
    const el = p.el;
    el.style.left = `${left}px`;
    el.style.maxWidth = `${Math.max(200, window.innerWidth - left - 16)}px`;
    const fit = (compact) => {
      el.classList.toggle("compact", compact);
      el.classList.toggle("open", p.open);
      const h = el.offsetHeight;
      return { h, top: Math.max(8, Math.min(p.mid - 22, window.innerHeight - h - 8)) };
    };
    let { h, top } = fit(false);
    if (!p.open && hit(top, h)) ({ h, top } = fit(true));
    for (let i = 0, q; i < 50 && (q = hit(top, h)); i++) top = q.b + DN_GAP;          // 重なるあいだ下へ
    if (top + h > window.innerHeight - 8) {                                            // 下にはみ出すなら上から探す
      top = window.innerHeight - 8 - h;
      for (let i = 0, q; i < 50 && (q = hit(top, h)); i++) top = q.t - h - DN_GAP;
      top = Math.max(8, top);
    }
    placed.push({ t: top, b: top + h });
    el.style.top = `${Math.round(top)}px`;
    const ty = p.mid - top;
    el.classList.toggle("notail", ty < 12 || ty > h - 12);          // 行から離れたら三角は出さない
    el.style.setProperty("--ty", `${Math.round(Math.max(12, Math.min(ty, h - 12)))}px`);
  }
}

function dnClose(sid, now) {
  const p = DN.pops.get(sid);
  if (!p) return;
  DN.pops.delete(sid);
  if (now) p.el.remove();
  else {
    p.el.classList.add("out");
    setTimeout(() => p.el.remove(), 220);
  }
  dnLayout();   // 閉じた分が空くので、縮めていたものを戻す（次の一覧の描き直しを待たない）
}

function dnShow(sid, it) {
  const user = dnText(it.last_user), ai = dnText(it.last_assistant);
  if (!user && !ai) return;
  if (!dnRow(sid)) return;       // 畳んだ親の中の子など、行が見えていないものは出さない
  dnClose(sid, true);
  const el = document.createElement("div");
  el.className = "dn-pop";
  el.setAttribute("role", "status");
  const head = document.createElement("div");
  head.className = "dn-head";
  const name = document.createElement("span");
  name.className = "dn-name";
  name.textContent = it.name || "";
  const line = document.createElement("span");          // 1行に縮めたときの本文（返答の一言）
  line.className = "dn-line";
  const x = document.createElement("button");
  x.type = "button";
  x.className = "dn-x";
  x.textContent = "×";
  x.setAttribute("aria-label", "閉じる");
  head.append(name, line, x);
  const chat = document.createElement("div");
  chat.className = "tl-chat dn-chat";
  const body = document.createElement("div");
  body.className = "dn-body";
  body.append(chat);
  el.append(head, body);
  const p = { el, t: ++DN.seq, open: false, mid: 0, user: "", ai: "", gist: "" };
  dnFill(p, it);
  x.addEventListener("click", (e) => { e.stopPropagation(); dnClose(sid); });
  el.addEventListener("click", () => {
    if (String(getSelection() || "").trim()) return;   // 文字を選んでいるときは広げ縮みさせない
    p.open = !p.open;
    if (p.open) dnGrow(el);
    dnLayout();
  });
  el.addEventListener("animationend", () => el.classList.remove("grow"));
  document.body.appendChild(el);
  DN.pops.set(sid, p);
  dnLayout();
}

// 緑になった会話（作業中ではなく、開いておらず、最後に開いたあとで動きがあった）を数え、新しく緑になったものに出す
function doneNoteCheck(items) {
  const green = new Map();
  for (const it of items.values()) {
    if (!WORKING.has(it.status) && isUnread(it.sid, it.updated)) green.set(it.sid, it);
  }
  if (DN.green) {
    for (const [sid, it] of green) if (!DN.green.has(sid)) dnShow(sid, it);
  }
  for (const [sid, p] of DN.pops) {
    const it = green.get(sid);
    if (it && (dnText(it.last_user) !== p.user || dnText(it.last_assistant) !== p.ai)) dnFill(p, it);
  }
  for (const sid of [...DN.pops.keys()]) if (!green.has(sid)) dnClose(sid);   // 開いた・また動き出したら消す
  DN.green = new Set(green.keys());
  dnLayout();
}

document.getElementById("list")?.addEventListener("scroll", dnLayout, { passive: true });
window.addEventListener("resize", dnLayout);
