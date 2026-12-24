"use strict";
// メイン画面の分割（VSCode の分割のように、サイドバーの右を最大 8 つの枠に分ける）。
// 並びは横並び（row）と縦積み（col）の入れ子の木で持つ。サイドバーの会話を枠の上下左右の端へドラッグすると、その向きに分ける。
// 1 枠目は今までのチャット（#pane-0）。2 枠以上のときはどの枠も右上の × で閉じられる。1 枠目は閉じると木から外して隠すだけで、
// 要素と app.js の画面は残し、行き先がほかに無いとき（新しい会話など）に戻す。2 枠目以降は種類を選べる:
//   chat     … 別の会話。ADE 自身を 1会話モード（/?embed=1&sid=…）で iframe に開く。入力欄も付いている
//   zukai    … 図解。図解オンで送ると開いて「作っています」で待ち、送った時点より新しい図ができたら出す。ADE の会話で zukai スキルが図を作ったときも出す
//   timeline … 選んでいる会話の流れと進捗（サイドバーのホバーと同じ中身）を枠いっぱいに出す
//   empty    … 空き。サイドバーで会話を選ぶとここに入る
// 枠は #main の中に絶対位置で置き、left・top・width・height を動かして伸び縮みさせる。iframe は DOM の中で動かすと読み直しになるため、
// 一度入れた枠の要素は動かさない。PN.panes は枠の一覧（1 枠目が先頭。並び順は画面の位置と関係ない）で、位置は PN.tree から決める。
// 枠の種類・木の形と比率は localStorage の panes に残す。app.js の S・LS・$・esc・api・ZK・select・toast を使う

const PN = { panes: [], tree: null, dragSid: "", focus: 0, follow: null, seq: 0, tlSeq: 0, divs: [], zk: { waitBase: null, timer: 0, base: null, done: new Map() }, tlTimer: 0 };
const PN_MAX = 8, PN_MIN_W = 200, PN_MIN_H = 160;
// 図解の表示倍率。図は sandbox の iframe（中は触れない）なので、外から iframe の大きさを 1/倍率 にして scale で広げ縮めする。全部の図で共通
const ZP_ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const zpZoom = () => { const z = Number(LS.get("zukaiZoom", 1)); return ZP_ZOOMS.includes(z) ? z : 1; };
const PN_X = '<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const PN_TAB = '<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M11 4h5v5M16 4l-7 7M14 12v3a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const pnExtra = () => PN.panes.slice(1);
const pnFind = (kind) => PN.panes.find((p) => p.kind === kind);
const pnSidOf = (p) => (p.kind === "main" ? S.sel : p.kind === "chat" ? p.sid : "");
const pnShown = () => PN.panes.filter((p) => pnLeafOf(p));   // 画面に出ている枠（閉じた 1 枠目を除く）
const pnMainHidden = () => PN.panes.length > 0 && !pnLeafOf(PN.panes[0]);

// ---------------------------------------------------------------- 並びの木
// 葉は { p }（枠）、分け目は { dir: "row"（横に並べる）| "col"（縦に積む）, kids: [2 つ以上], g: [比率] }。
// 分け目の子に同じ向きの分け目は置かない（足すときに親に入れ、閉じたときに親へ溶かす）

const pnLeaf = (p) => ({ p });
const pnSideDir = (side) => (side === "left" || side === "right" ? "row" : "col");
function pnParentOf(target, n = PN.tree, parent = null) {
  if (n === target) return parent;
  for (const k of n.kids || []) { const r = pnParentOf(target, k, n); if (r !== undefined) return r; }
  return undefined;
}
function pnLeafOf(p, n = PN.tree) {
  if (n.p) return n.p === p ? n : null;
  for (const k of n.kids) { const r = pnLeafOf(p, k); if (r) return r; }
  return null;
}

// node の side 側に葉 leaf を足す。node が木の根なら画面全体の端に足す。
// 返り値の node・at・nb は、足した葉の入った分け目・その位置・幅を分けてもらった隣（出始めの動きに使う）
function pnTreeInsert(node, side, leaf) {
  const dir = pnSideDir(side);
  const before = side === "left" || side === "top";
  const parent = pnParentOf(node);
  if (parent && parent.dir === dir) {   // 同じ向きの親の中で、node の幅を半分ずつにする
    const i = parent.kids.indexOf(node);
    const half = parent.g[i] / 2;
    parent.g[i] = half;
    const at = before ? i : i + 1;
    parent.kids.splice(at, 0, leaf);
    parent.g.splice(at, 0, half);
    return { node: parent, at, nb: before ? at + 1 : i };
  }
  if (!parent && node.kids && node.dir === dir) {   // 画面全体の端。今の並びと同じ向きなら端に 1 つ足す（ほかと同じ幅）
    const w = node.g.reduce((a, b) => a + b, 0) / node.g.length;
    const at = before ? 0 : node.kids.length;
    node.kids.splice(at, 0, leaf);
    node.g.splice(at, 0, w);
    return { node, at, nb: before ? 1 : at - 1 };
  }
  const split = { dir, kids: before ? [leaf, node] : [node, leaf], g: [1, 1] };   // node を包んで 2 つに分ける
  if (parent) parent.kids[parent.kids.indexOf(node)] = split; else PN.tree = split;
  return { node: split, at: before ? 0 : 1, nb: before ? 1 : 0 };
}
// 枠の葉を外す。空いた幅は手前の隣（無ければ後ろ）に渡す。返り値は外した葉が並んでいた向き
function pnTreeRemove(p) {
  const leaf = pnLeafOf(p);
  const parent = leaf && pnParentOf(leaf);
  if (!parent) return "";
  const i = parent.kids.indexOf(leaf);
  const w = parent.g[i];
  parent.kids.splice(i, 1);
  parent.g.splice(i, 1);
  parent.g[i > 0 ? i - 1 : 0] += w;
  if (parent.kids.length === 1) pnCollapse(parent);
  return parent.dir;
}
// 子が 1 つになった分け目を子に置き換える。子が親と同じ向きの分け目なら、親の中へ溶かす
function pnCollapse(n) {
  const only = n.kids[0];
  const gp = pnParentOf(n);
  if (!gp) { PN.tree = only; return; }
  const i = gp.kids.indexOf(n);
  if (only.kids && only.dir === gp.dir) {
    const w = gp.g[i], sum = only.g.reduce((a, b) => a + b, 0) || 1;
    gp.kids.splice(i, 1, ...only.kids);
    gp.g.splice(i, 1, ...only.g.map((v) => (v / sum) * w));
  } else {
    gp.kids[i] = only;
  }
}

function pnSave() {
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const ser = (n) => (n.p ? PN.panes.indexOf(n.p) : { d: n.dir, k: n.kids.map(ser), g: n.g.map(r3) });
  LS.set("panes", {
    list: pnExtra().map((p) => ({ kind: p.kind, sid: p.sid || "", name: p.name || "" })),
    tree: ser(PN.tree),
    mainHidden: pnMainHidden(),
    focus: PN.focus,
  });
}

// 位置と大きさを木から決めて、枠の境目（つかむところ）を置き直す。位置は #main に対する割合
function pnLayout() {
  const main = $("#main");
  for (const p of PN.panes) if (!p.el.isConnected) main.append(p.el);
  let nd = 0;   // 境目は作り直さず使い回す（ドラッグ中に消すとポインターの捕捉が外れる）
  const seen = new Set();
  const pc = (v) => `${v * 100}%`;
  const div = (dir, node, idx, pos) => {
    let d = PN.divs[nd];
    if (!d || d.dataset.dir !== dir) { d?.remove(); d = PN.divs[nd] = pnDiv(dir); }
    d.style.left = d.style.top = d.style.width = d.style.height = "";
    Object.assign(d.style, pos);
    d._node = node; d._idx = idx;
    nd++;
  };
  const place = (n, x, y, w, h) => {
    n._r = { x, y, w, h };
    if (n.p) {
      Object.assign(n.p.el.style, { left: pc(x), top: pc(y), width: pc(w), height: pc(h) });
      n.p.el.classList.toggle("pn-l", x > 1e-6);
      n.p.el.classList.toggle("pn-t", y > 1e-6);
      const g = pnGrip(n.p);
      Object.assign(g.style, { left: pc(x + w / 2), top: pc(y) });
      seen.add(n.p);
      return;
    }
    const sum = n.g.reduce((a, b) => a + b, 0) || 1;
    let o = 0;
    n.kids.forEach((k, i) => {
      const f = n.g[i] / sum;
      if (n.dir === "row") {
        if (i) div("v", n, i, { left: pc(x + o * w), top: pc(y), height: pc(h) });
        place(k, x + o * w, y, f * w, h);
      } else {
        if (i) div("h", n, i, { left: pc(x), top: pc(y + o * h), width: pc(w) });
        place(k, x, y + o * h, w, f * h);
      }
      o += f;
    });
  };
  place(PN.tree, 0, 0, 1, 1);
  pnAlignAll();
  for (const d of PN.divs.splice(nd)) d.remove();
  for (const p of PN.panes) if (!seen.has(p) && p.grip) { p.grip.remove(); p.grip = null; }
  for (const g of $("#main").querySelectorAll(".pn-grip")) if (!PN.panes.some((p) => p.grip === g)) g.remove();
  main.classList.toggle("multi", pnShown().length > 1);
  pnMarkFocus();
}

// 左右に枠が並ぶときは、会話の中身の左右の余白をそろえる（どれも真ん中寄せだと、境目のまわりに余白が2つ分たまる）。
// 枠の高さの真ん中を通る横の線の上に n 個の枠があり、自分が左から i 番目なら、空きの (n-i)/(n+1) を左に置く。
// 同じ幅の枠なら、外側と枠の間の余白（n+1 か所）がすべて同じ幅になる
function pnAlignAll() {
  const leaves = PN.panes.map((p) => pnLeafOf(p)).filter(Boolean);
  for (const lf of leaves) {
    const r = lf._r, cy = r.y + r.h / 2 + 1e-4;
    const line = leaves.filter((o) => o._r.y < cy && cy < o._r.y + o._r.h);
    const n = line.length, i = line.filter((o) => o._r.x + o._r.w <= r.x + 1e-6).length;
    pnAlign(lf.p, n > 1 ? (n - i) / (n + 1) : "");
  }
}
// 中身の寄せ方。1 枠目は枠の要素に、会話の枠は iframe の中の画面に伝える（app.js が html に data-align と --al を付ける）
function pnAlign(p, al) {
  if (p.align === al) return;
  p.align = al;
  if (al) { p.el.dataset.align = "1"; p.el.style.setProperty("--al", String(al)); }
  else { delete p.el.dataset.align; p.el.style.removeProperty("--al"); }
  pnAlignPost(p);
}
function pnAlignPost(p) {
  if (p.kind !== "chat" || !p.frame) return;
  try { p.frame.contentWindow?.postMessage({ ade: 1, t: "align", v: p.align || "" }, location.origin); } catch { /* 読み込み中 */ }
}

function pnMarkFocus() {
  PN.panes.forEach((p, i) => p.el.classList.toggle("focused", i === PN.focus));
}
function pnFocus(p) {
  const i = PN.panes.indexOf(p);
  if (i < 0) return;
  if (PN.focus !== i) { PN.focus = i; pnMarkFocus(); pnSave(); }
  if (p.kind === "main" || p.kind === "chat") pnFollow(p);
}
// タイムラインの枠が追いかける会話の枠
function pnFollow(p) {
  if (PN.follow === p) return;
  PN.follow = p;
  pnTimelineRefresh(true);
}

// 枠を足す。target（木の節。省略で選んでいる枠）の side 側に置く。埋まっていれば null
function pnAdd(kind = "empty", data = {}, { focus = true, animate = true, target = null, side = "right", force = false } = {}) {
  if (!force && pnShown().length >= PN_MAX) { toast(`枠は ${PN_MAX} つまで`); return null; }
  const el = document.createElement("section");
  el.className = "pane pane-x";
  const p = { id: ++PN.seq, kind: "", el, sid: "", name: "" };
  el.addEventListener("pointerdown", () => pnFocus(p), true);
  el.addEventListener("focusin", () => pnFocus(p));
  PN.panes.push(p);
  pnSetKind(p, kind, data);
  const ins = pnTreeInsert(target || pnLeafOf(PN.panes[PN.focus]) || PN.tree, side, pnLeaf(p));
  if (animate) {   // 幅（高さ）0 で入れる位置に置いてから伸ばし、隣の枠を押し縮める
    const fin = ins.node.g.slice();
    ins.node.g[ins.nb] += ins.node.g[ins.at];
    ins.node.g[ins.at] = 0;
    el.classList.add("pn-noanim");
    pnLayout();
    void el.offsetWidth;
    el.classList.remove("pn-noanim");
    ins.node.g = fin;
  }
  pnLayout();
  if (focus) { PN.focus = PN.panes.length - 1; pnMarkFocus(); }
  pnSave();
  return p;
}

function pnClose(p) {
  if (!pnLeafOf(p) || pnShown().length < 2) return;
  const cur = PN.panes[PN.focus];
  const dir = pnTreeRemove(p);
  p.el.classList.add("closing");
  if (dir === "col") p.el.style.height = "0%"; else p.el.style.width = "0%";   // 並んでいた向きに縮める
  if (p.kind === "main") {   // 1 枠目は隠すだけ。縮み終わってから会話を外す（途中で空の画面が見えないように）
    if (draftTimer) flushDraft();
    p.hideTimer = setTimeout(() => { p.el.hidden = true; p.el.classList.remove("closing"); clearSel(); }, 400);
  } else {
    PN.panes.splice(PN.panes.indexOf(p), 1);
    pnRelease(p);
    setTimeout(() => p.el.remove(), 400);
  }
  const shown = pnShown();
  const next = shown.includes(cur) ? cur : shown.find((x) => x.kind === "main") || shown.find((x) => x.kind === "chat") || shown[0];
  PN.focus = PN.panes.indexOf(next);
  if (!shown.includes(PN.follow)) PN.follow = shown.find((x) => x.kind === "main" || x.kind === "chat") || null;
  pnLayout();
  pnSave();
  paneMarks();
  pnTimelineRefresh(true);
}
// 枠を捨てる前の後始末（図解の待ち・会話の購読）
function pnRelease(p) {
  if (p.kind === "zukai") { pnZkPoll(false); PN.zk.waitBase = null; }
  if (p.kind === "chat" && p.frame?.contentWindow) mxDropWin(p.frame.contentWindow);
}
// 閉じている 1 枠目を戻す。選んでいる枠が会話か空き、または 1 画面ならそこと入れ替わり、それ以外は左端に足す
function paneShowMain() {
  if (!pnMainHidden()) return;
  const main = PN.panes[0];
  clearTimeout(main.hideTimer);
  main.el.classList.remove("closing");
  main.el.classList.add("pn-noanim");
  main.el.hidden = false;
  const f = PN.panes[PN.focus];
  const leaf = f && f !== main && pnLeafOf(f);
  if (leaf && (f.kind === "chat" || f.kind === "empty" || pnShown().length === 1)) {
    pnRelease(f);
    leaf.p = main;
    PN.panes.splice(PN.focus, 1);
    f.el.remove();
  } else {
    pnTreeInsert(PN.tree, "left", pnLeaf(main));
  }
  PN.focus = 0;
  PN.follow = main;
  pnLayout();
  void main.el.offsetWidth;
  main.el.classList.remove("pn-noanim");
  pnSave();
  paneMarks();
}
// 1 枠目を閉じているあいだに会話を開くとき（app.js の select の頭）。ほかの枠で受けたら true
function paneTake(sid) {
  if (!pnMainHidden()) return false;
  if (paneReveal(sid) || paneRoute(sid)) return true;
  paneShowMain();
  return false;
}
// 1 枠目を閉じているあいだの「今の会話」（Alt+↑↓ の起点）
function paneCurSid() { return pnMainHidden() ? pnSidOf(PN.panes[PN.focus]) : ""; }

// 枠の中身を種類ごとに作り直す
function pnSetKind(p, kind, data = {}) {
  if (p.kind === "zukai" && kind !== "zukai") { pnZkPoll(false); PN.zk.waitBase = null; }
  if (p.kind === "chat" && p.frame?.contentWindow) mxDropWin(p.frame.contentWindow);
  p.kind = kind;
  p.sid = data.sid || "";
  p.name = data.name || "";
  p.mtime = 0;
  p.frame = null;
  p.el.dataset.kind = kind;
  const close = `<button type="button" class="icon-btn pn-x" data-pn-close aria-label="この枠を閉じる" title="この枠を閉じる">${PN_X}</button>`;
  if (kind === "chat") {
    p.el.innerHTML = `${close}<iframe class="pn-frame" title="会話"></iframe>`;
    p.frame = p.el.querySelector("iframe");
    p.frame.src = `/?embed=1&sid=${encodeURIComponent(p.sid)}`;
  } else if (kind === "zukai") {
    p.el.innerHTML = `<div class="pn-head"><span class="pn-title">図解</span>
        <span class="zp-zoom" role="group" aria-label="表示倍率">
          <button type="button" class="icon-btn" data-zp-zoom="-1" aria-label="縮小" title="縮小">−</button>
          <button type="button" class="zp-zoom-v" data-zp-zoom="0" aria-label="倍率を 100% に戻す" title="100% に戻す">100%</button>
          <button type="button" class="icon-btn" data-zp-zoom="1" aria-label="拡大" title="拡大">＋</button>
        </span>
        <button type="button" class="icon-btn" data-pn-tab aria-label="別のタブで開く" title="別のタブで開く" hidden>${PN_TAB}</button>${close}</div>
      <div class="zp-body">
        <div class="zp-wait" hidden><div class="zp-spin" aria-hidden="true">✻</div><div class="zp-wait-t">図解を作っています</div>
          <div class="zp-wait-s">できたらここに出ます。閉じてもサイドバー上の図解マークから開けます</div></div>
        <iframe class="zp-frame" title="図解" sandbox="allow-scripts" referrerpolicy="no-referrer" hidden></iframe>
      </div>`;
    p.frame = p.el.querySelector("iframe");
    zpZoomApply(p);
  } else if (kind === "timeline") {
    p.el.innerHTML = `<div class="pn-head"><span class="pn-title">タイムライン</span>${close}</div><div class="pn-tl"></div>`;
    pnTimelineRefresh(true);
  } else {
    p.el.innerHTML = `${close}<div class="pn-empty"><div class="pn-empty-inner">
        <div class="pn-empty-t">サイドバーで会話を選ぶか、ここへドラッグすると入ります</div>
        <div class="pn-empty-b"><button type="button" class="ghost" data-pn-kind="zukai">最新の図解</button><button type="button" class="ghost" data-pn-kind="timeline">タイムライン</button></div>
      </div></div>`;
  }
}

// ---------------------------------------------------------------- 会話の枠

// 同じ会話は 1 つの枠にしか出さない。sid を出している枠（except は除く）を返す
function pnShowing(sid, except = null) {
  if (!sid) return null;
  return PN.panes.find((p) => p !== except && !p.el.classList.contains("closing") && !(p.kind === "main" && S.newChat) && pnSidOf(p) === sid) || null;
}
// その枠を選んで、少し光らせる（もう選んでいる枠なら光らせない）
function pnReveal(p) {
  const moved = PN.panes[PN.focus] !== p;
  pnFocus(p);
  if (p.kind === "chat") p.frame?.focus();
  if (!moved || pnShown().length < 2) return;
  p.el.classList.remove("pn-flash");
  void p.el.offsetWidth;
  p.el.classList.add("pn-flash");
}
// 会話を開く前に呼ぶ（app.js の一覧・待ちの玉のクリックから）。ほかの枠で出していれば、そこへ移って true
function paneReveal(sid) {
  const p = pnShowing(sid);
  if (!p) return false;
  pnReveal(p);
  return true;
}

// サイドバーで選んだ会話の行き先。選んでいる枠が会話か空きなら、そこに入れて true（app.js の一覧のクリックから呼ぶ）
function paneRoute(sid) {
  const p = PN.panes[PN.focus];
  if (!p || (p.kind !== "chat" && p.kind !== "empty")) return false;
  pnLoadChat(p, sid);
  return true;
}
function pnLoadChat(p, sid) {
  if (p.kind === "chat" && p.frame) {
    p.frame.contentWindow?.postMessage({ ade: 1, t: "select", sid }, location.origin);
    p.sid = sid;
  } else {
    pnSetKind(p, "chat", { sid });
  }
  pnSave();
  paneMarks();
  PN.follow = null;
  pnFollow(p);
}
// 2 枠目以降で開いている会話の行に印を付ける（app.js の renderList の最後から呼ぶ）。会話の行は枠へドラッグできるようにする
function paneMarks() {
  const sids = new Set(pnExtra().filter((p) => p.kind === "chat" && p.sid).map((p) => p.sid));
  for (const el of document.querySelectorAll("#list .item")) {
    el.classList.toggle("in-pane", sids.has(el.dataset.sid));
    el.draggable = !!el.dataset.sid;
  }
}

// 1会話モードの枠からの知らせ
function pnOnMessage(e) {
  if (e.origin !== location.origin || !e.data || !e.data.ade) return;
  const p = PN.panes.find((x) => x.frame && x.frame.contentWindow === e.source);
  if (!p || p.kind !== "chat") return;
  if (e.data.t === "sel" && e.data.sid) {
    if (p.sid !== e.data.sid) { p.sid = e.data.sid; pnSave(); paneMarks(); }
    if (PN.follow === p) pnTimelineRefresh(true);
  } else if (e.data.t === "align?") {   // 枠の中の画面が受け取る準備ができた（load の時点ではまだ聞いていないことがある）
    pnAlignPost(p);
  } else if (e.data.t === "focus") {
    pnFocus(p);
  } else if (e.data.t === "zukai") {
    zpWait();

  } else if (e.data.t === "sub") {
    mxSub(e.source, String(e.data.key), String(e.data.sid), Number(e.data.offset));
  } else if (e.data.t === "unsub") {
    mxUnsub(String(e.data.key));
  }
}

// ---------------------------------------------------------------- 受信のまとめ
// 会話の枠（1会話モード）の SSE を、この画面で /api/mux の 1 本にまとめて受け、postMessage で各枠に渡す。
// 枠が会話を切り替えたり読み直したりすると購読が変わるので、張り直す（そのとき各枠の最新の offset から続きを受ける）

const MX = { subs: new Map(), es: null, timer: 0, fails: 0 };
const MX_EVENTS = ["sessions", "entries", "run", "cprompt", "reset"];
function mxSub(win, key, sid, offset) {
  if (!/^[0-9a-z]{1,16}$/.test(key) || typeof sid !== "string" || !Number.isSafeInteger(offset)) return;
  MX.subs.set(key, { win, sid, offset, sess: null });
  mxReopen();
}
function mxUnsub(key) { if (MX.subs.delete(key)) mxReopen(); }
function mxDropWin(win) {
  let n = 0;
  for (const [k, x] of MX.subs) if (x.win === win) { MX.subs.delete(k); n++; }
  if (n) mxReopen();
}
function mxPost(key, x, event, data) { try { x.win.postMessage({ ade: 1, t: "ev", key, event, data }, location.origin); } catch { /* 閉じた枠 */ } }
function mxReopen() {
  clearTimeout(MX.timer);
  MX.timer = setTimeout(mxOpen, 40);   // 続けて変わったら 1 回にまとめる
}
function mxOpen() {
  if (MX.es) { MX.es.close(); MX.es = null; }
  for (const [k, x] of MX.subs) if (x.win.closed) MX.subs.delete(k);
  if (!MX.subs.size) return;
  const subs = [...MX.subs].map(([k, x]) => `${k}:${x.sid}:${x.offset}`).join(",");
  const es = new EventSource(`/api/mux?subs=${encodeURIComponent(subs)}`);
  MX.es = es;
  es.addEventListener("open", () => { MX.fails = 0; });
  for (const ev of MX_EVENTS) {
    es.addEventListener(ev, (e) => {
      if (MX.es !== es) return;
      const m = JSON.parse(e.data);
      if (ev === "sessions") {   // 一覧はどの枠にも渡す。張り直しても同じ一覧なら送り直さない
        const d = JSON.stringify(m.d);
        for (const [k, x] of MX.subs) if (x.sess !== d) { x.sess = d; mxPost(k, x, ev, d); }
        return;
      }
      const x = MX.subs.get(m.k);
      if (!x) return;
      if (ev === "entries") x.offset = m.d.offset;
      if (ev === "reset") MX.subs.delete(m.k);   // 枠が読み直して購読し直す
      mxPost(m.k, x, ev, JSON.stringify(m.d));
    });
  }
  es.onerror = () => {
    es.close();
    if (MX.es !== es) return;
    MX.es = null;
    MX.fails++;
    if (MX.fails >= 3) { for (const [k, x] of MX.subs) mxPost(k, x, "error", ""); MX.subs.clear(); MX.fails = 0; return; }   // 枠の側の作法（張り直し・知らせ）に任せる
    setTimeout(() => { if (!MX.es) mxOpen(); }, 1000 * MX.fails);
  };
}

// ---------------------------------------------------------------- 図解の枠
// 図解の枠があればそれ、無ければ画面の右端に足す。枠が埋まっていれば最後に足した枠を図解にする

function pnZukaiPane() {
  let p = pnFind("zukai");
  if (p) return p;
  p = pnAdd("zukai", {}, { focus: false, target: PN.tree, side: "right" });   // 画面全体の右端に足す
  if (p) return p;
  p = PN.panes[PN.panes.length - 1];
  pnSetKind(p, "zukai");
  pnSave();
  paneMarks();
  return p;
}
function pnZkPoll(on) {
  clearInterval(PN.zk.timer);
  PN.zk.timer = on ? setInterval(() => { if (!document.hidden) loadZukai(); }, 3000) : 0;
}
// 図解の枠に倍率を当てる。dir が 0 なら 100%、±1 なら 1 段ずつ。倍率は保存して、ほかの図・再読み込み後にも使う
function zpZoomApply(p) {
  const z = zpZoom();
  const f = p.frame;
  if (!f) return;
  f.style.width = f.style.height = (100 / z) + "%";
  f.style.transform = z === 1 ? "" : `scale(${z})`;
  f.style.transformOrigin = "0 0";
  const v = p.el.querySelector(".zp-zoom-v");
  if (v) v.textContent = Math.round(z * 100) + "%";
  p.el.querySelector('[data-zp-zoom="-1"]').disabled = z <= ZP_ZOOMS[0];
  p.el.querySelector('[data-zp-zoom="1"]').disabled = z >= ZP_ZOOMS[ZP_ZOOMS.length - 1];
}
function zpZoomStep(dir) {
  const i = ZP_ZOOMS.indexOf(zpZoom());
  const n = dir === 0 ? ZP_ZOOMS.indexOf(1) : Math.max(0, Math.min(ZP_ZOOMS.length - 1, i + dir));
  LS.set("zukaiZoom", ZP_ZOOMS[n]);
  for (const p of PN.panes) if (p.kind === "zukai") zpZoomApply(p);
}
function zpShow(it) {
  const p = pnZukaiPane();
  PN.zk.waitBase = null;
  pnZkPoll(false);
  p.name = it.name;
  p.mtime = it.mtime;
  p.el.querySelector(".pn-title").textContent = it.title || it.name;
  p.el.querySelector("[data-pn-tab]").hidden = false;
  p.el.querySelector(".zp-wait").hidden = true;
  p.frame.hidden = false;
  p.frame.src = `/zukai/${encodeURIComponent(it.name)}?v=${it.mtime}`;
  pnSave();
  if (it.mtime > ZK.seen) { ZK.seen = it.mtime; LS.set("zukaiSeen", it.mtime); loadZukai(); }   // ここで見た図は新着の印から外す
}
function zpWait() {
  const p = pnZukaiPane();
  PN.zk.waitBase = ZK.items[0]?.mtime || 0;
  p.name = "";
  p.el.querySelector(".pn-title").textContent = "図解";
  p.el.querySelector("[data-pn-tab]").hidden = true;
  p.el.querySelector(".zp-wait").hidden = false;
  p.frame.hidden = true;
  p.frame.removeAttribute("src");
  pnSave();
  pnZkPoll(true);
}
// ADE が動かした claude が作った図（一覧の ade）は、この画面を開いたあとにできたものなら図解の枠に出す。
// 記録（ade の印）は HTML より少し遅れて書かれるので、図ごとに出した時刻を覚えて、印が後から付いても拾う
function zpAuto() {
  if (PN.zk.base === null) { PN.zk.base = ZK.items[0]?.mtime || 0; return; }
  const fresh = ZK.items.filter((x) => x.ade && x.mtime > PN.zk.base && x.mtime > (PN.zk.done.get(x.name) || 0));
  if (!fresh.length) return;
  for (const x of fresh) PN.zk.done.set(x.name, x.mtime);
  zpShow(fresh[0]);   // 一覧は新しい順
}
// 図解の一覧を取り直したあとに呼ぶ（app.js の loadZukai）。待っているなら新しい図を出し、出している図が書き直されたら読み直す
function zpFollow() {
  zpAuto();
  const p = pnFind("zukai");
  if (!p) return;
  if (PN.zk.waitBase !== null) {
    const it = ZK.items.find((x) => x.mtime > PN.zk.waitBase);
    if (it) zpShow(it);
    return;
  }
  const it = p.name && ZK.items.find((x) => x.name === p.name);
  if (!it) return;
  if (p.mtime < 0) { p.mtime = it.mtime; p.el.querySelector(".pn-title").textContent = it.title || it.name; return; }   // 再読み込みで戻した図
  if (it.mtime > p.mtime) zpShow(it);
}
function pnShowZukaiName(p, name) {   // 再読み込みで戻すとき。題名と更新時刻は一覧が届いてから埋める
  p.name = name;
  p.mtime = -1;
  p.el.querySelector(".pn-title").textContent = name;
  p.el.querySelector("[data-pn-tab]").hidden = false;
  p.frame.hidden = false;
  p.frame.src = `/zukai/${encodeURIComponent(name)}`;
}

// ---------------------------------------------------------------- タイムラインの枠

async function pnTimelineRefresh(now) {
  const p = pnFind("timeline");
  clearTimeout(PN.tlTimer);
  if (!p) return;
  if (!now && document.hidden) { PN.tlTimer = setTimeout(() => pnTimelineRefresh(false), 5000); return; }
  const box = p.el.querySelector(".pn-tl");
  const src = PN.follow && PN.panes.includes(PN.follow) ? PN.follow : PN.panes[0];
  const sid = pnSidOf(src);
  const my = ++PN.tlSeq;
  if (!sid) {
    box.innerHTML = '<div class="tl-empty">会話を選ぶと、その会話の流れがここに出ます</div>';
  } else {
    const it = S.items.get(sid);
    const info = { name: it?.name || (src.kind === "main" ? $("#h-title").textContent : "") || "会話", status: it?.status || "" };
    if (box.dataset.sid !== sid) { box.dataset.sid = sid; tlRender(sid, info, null, box); }
    let data;
    try { data = await api(`/api/timeline?sid=${encodeURIComponent(sid)}`); } catch (e) { data = { error: e.message }; }
    if (!data.error) { try { data.pgKids = await pgLoadKids(sid); } catch { /* 子の進捗が取れなくても流れは出す */ } }
    if (my !== PN.tlSeq || !box.isConnected || box.dataset.sid !== sid) return;
    const keep = box.scrollTop, atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 8, first = !box.dataset.drawn;
    tlRender(sid, info, data, box);
    box.dataset.drawn = "1";
    if (!first) box.scrollTop = atEnd ? box.scrollHeight : keep;   // 取り直しで読んでいる位置を動かさない
  }
  PN.tlTimer = setTimeout(() => pnTimelineRefresh(false), 5000);
}

// ---------------------------------------------------------------- サイドバーの会話をドラッグして分割
// 枠の上下左右の端（幅・高さの 1/4 以内で一番近い辺）に落とすと、その向きに枠を分けて会話を開く。真ん中に落とすとその枠に入れる。
// 画面の外周の端（PN_OUTER 以内）に落とすと、画面全体をその向きに分ける。枠が埋まっているときは真ん中だけ。
// ドラッグ中は iframe がイベントを吸わないようにする

const PN_DRAG = "application/x-ade-sid";
const PN_EDGE = 0.25, PN_OUTER = 18;

// 落とす先を塗る範囲（#main に対する px）。side があればその側の半分
function pnHalf(r, mr, side) {
  const b = { left: r.left - mr.left, top: r.top - mr.top, width: r.width, height: r.height };
  if (side === "left" || side === "right") b.width /= 2;
  if (side === "top" || side === "bottom") b.height /= 2;
  if (side === "right") b.left += b.width;
  if (side === "bottom") b.top += b.height;
  return b;
}
function pnDropAt(x, y, { move = false } = {}) {
  const mr = $("#main").getBoundingClientRect();
  const full = !move && pnShown().length >= PN_MAX;   // 枠を動かすときは数が増えないので端も使える
  const nearest = (d) => Object.entries(d).reduce((a, b) => (b[1] < a[1] ? b : a));
  if (!full && PN.tree.kids) {   // 画面の外周の端（枠が 1 つなら枠の端と同じなので、枠のほうで扱う）
    const [side, d] = nearest({ left: x - mr.left, right: mr.right - x, top: y - mr.top, bottom: mr.bottom - y });
    if (d >= 0 && d < PN_OUTER) return { node: PN.tree, side, box: pnHalf(mr, mr, side) };
  }
  const p = PN.panes.find((q) => {
    if (q.el.classList.contains("closing")) return false;
    const r = q.el.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  });
  if (!p) return null;
  const r = p.el.getBoundingClientRect();
  const rx = (x - r.left) / r.width, ry = (y - r.top) / r.height;
  const [edge, d] = nearest({ left: rx, right: 1 - rx, top: ry, bottom: 1 - ry });
  const side = !full && d < PN_EDGE ? edge : "";
  return { p, node: pnLeafOf(p), side, box: pnHalf(r, mr, side) };
}
function pnDropShow(t) {
  let o = $("#pn-drop");
  if (!t) { if (o) o.classList.remove("on"); return; }
  if (!o) { o = document.createElement("div"); o.id = "pn-drop"; $("#main").append(o); }
  const was = o.classList.contains("on");
  if (!was) o.classList.add("pn-noanim");   // 出始めは今の位置から動かさない
  Object.assign(o.style, { left: `${t.box.left}px`, top: `${t.box.top}px`, width: `${t.box.width}px`, height: `${t.box.height}px` });
  if (!was) { void o.offsetWidth; o.classList.remove("pn-noanim"); }
  o.classList.add("on");
}
function pnDropEnd() {
  PN.dragSid = "";
  document.body.classList.remove("pn-dragging");
  pnDropShow(null);
}
function pnDrop(t, sid) {
  if (paneReveal(sid)) return;   // ほかの枠で出している会話は、その枠へ移るだけ
  if (t.side) {
    const p = pnAdd("chat", { sid }, { target: t.node, side: t.side });
    if (!p) return;
    paneMarks();
    PN.follow = null;
    pnFollow(p);
    return;
  }
  if (t.p.kind === "main") { pnFocus(t.p); select(sid); return; }
  pnFocus(t.p);
  pnLoadChat(t.p, sid);
}
function pnDragInit() {
  const list = $("#list"), main = $("#main");
  const ours = (e) => e.dataTransfer && [...e.dataTransfer.types].includes(PN_DRAG);
  list.addEventListener("dragstart", (e) => {
    const it = e.target.closest?.(".item");
    if (!it || !it.dataset.sid) return;
    e.dataTransfer.setData(PN_DRAG, it.dataset.sid);   // 文字は載せない（入力欄に落ちて貼られないように）
    PN.dragSid = it.dataset.sid;   // dragover では中身を読めないので覚えておく
    e.dataTransfer.effectAllowed = "copy";
    const name = it.querySelector(".item-name");
    if (name) e.dataTransfer.setDragImage(name, 0, name.offsetHeight / 2);
    document.body.classList.add("pn-dragging");
  });
  list.addEventListener("dragend", pnDropEnd);
  main.addEventListener("dragover", (e) => {
    if (!ours(e)) return;
    const open = pnShowing(PN.dragSid);
    const t = open ? { box: pnHalf(open.el.getBoundingClientRect(), $("#main").getBoundingClientRect(), "") } : pnDropAt(e.clientX, e.clientY);
    if (!t) { pnDropShow(null); return; }   // 出している会話は、どこに落としてもその枠を塗る（落とすとそこへ移る）
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    pnDropShow(t);
  });
  main.addEventListener("dragleave", (e) => { if (ours(e) && !main.contains(e.relatedTarget)) pnDropShow(null); });
  main.addEventListener("drop", (e) => {
    if (!ours(e)) return;
    e.preventDefault();
    const sid = e.dataTransfer.getData(PN_DRAG);
    const t = pnDropAt(e.clientX, e.clientY);
    pnDropEnd();
    if (sid && t) pnDrop(t, sid);
  });
}

// ---------------------------------------------------------------- 枠の境目（ドラッグで幅・高さを変える）

// 分け目 _node の _idx-1 番目と _idx 番目の子の間。v は横並びの間（縦の線）、h は縦積みの間（横の線）。ダブルクリックでその分け目を均等に戻す
function pnDiv(dir) {
  const d = document.createElement("div");
  d.className = `pn-div ${dir}`;
  d.dataset.dir = dir;
  $("#main").append(d);
  d.addEventListener("dblclick", () => { d._node.g = d._node.g.map(() => 1); pnLayout(); pnSave(); });
  d.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    d.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    document.body.classList.toggle("rows", dir === "h");
    const mr = $("#main").getBoundingClientRect();
    const n = d._node, i = d._idx, row = dir === "v";
    const total = row ? n._r.w * mr.width : n._r.h * mr.height;   // この分け目の長さ（px）
    const sum = n.g.reduce((a, b) => a + b, 0) || 1;
    const px = (k) => (n.g[k] / sum) * total;
    let start = (row ? mr.left + n._r.x * mr.width : mr.top + n._r.y * mr.height);
    for (let k = 0; k < i - 1; k++) start += px(k);
    const pair = px(i - 1) + px(i);
    const min = Math.min(row ? PN_MIN_W : PN_MIN_H, pair / 2);
    const apply = (ev) => {
      const a = Math.max(min, Math.min(pair - min, (row ? ev.clientX : ev.clientY) - start));
      const gp = n.g[i - 1] + n.g[i];
      n.g[i - 1] = (a / pair) * gp;
      n.g[i] = gp - n.g[i - 1];
      pnLayout();
    };
    const move = (ev) => apply(ev);
    const up = (ev) => {
      d.removeEventListener("pointermove", move);
      d.removeEventListener("pointerup", up);
      d.removeEventListener("lostpointercapture", up);
      document.body.classList.remove("resizing", "rows");
      if (ev.type === "pointerup") apply(ev);
      pnSave();
    };
    d.addEventListener("pointermove", move);
    d.addEventListener("pointerup", up);
    d.addEventListener("lostpointercapture", up);   // 捕捉が外れても、つかんだままの状態を残さない
  });
  return d;
}

// ---------------------------------------------------------------- 枠の上のつまみ（ドラッグで枠を入れ替える・動かす）
// ほかの枠の真ん中に落とすと 2 つの枠を入れ替え、端に落とすとその側へ動かす。iframe は動かさず、木の上で位置だけ変える

function pnGrip(p) {
  if (p.grip) return p.grip;
  const g = document.createElement("div");
  g.className = "pn-grip";
  g.title = "ドラッグで移動";
  g.setAttribute("aria-hidden", "true");
  $("#main").append(g);
  p.grip = g;
  g.addEventListener("pointerdown", (e) => pnGripDown(p, e));
  return g;
}
function pnGripDown(p, e) {
  if (e.button !== 0 || pnShown().length < 2) return;
  e.preventDefault();
  const g = p.grip;
  g.setPointerCapture(e.pointerId);
  pnFocus(p);
  const x0 = e.clientX, y0 = e.clientY;
  let on = false, t = null;
  const target = (ev) => {
    const r = pnDropAt(ev.clientX, ev.clientY, { move: true });
    return r && r.p !== p ? r : null;   // 自分の上は何もしない
  };
  const move = (ev) => {
    if (!on) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      on = true;
      document.body.classList.add("pn-dragging", "pn-moving");
      p.el.classList.add("pn-src");
    }
    t = target(ev);
    pnDropShow(t);
  };
  const up = (ev) => {
    g.removeEventListener("pointermove", move);
    g.removeEventListener("pointerup", up);
    g.removeEventListener("lostpointercapture", up);
    if (!on) return;
    if (ev.type === "pointerup") t = target(ev);
    document.body.classList.remove("pn-dragging", "pn-moving");
    p.el.classList.remove("pn-src");
    pnDropShow(null);
    if (t) pnMove(p, t);
  };
  g.addEventListener("pointermove", move);
  g.addEventListener("pointerup", up);
  g.addEventListener("lostpointercapture", up);
}
// p を落とし先 t へ。side が無ければ t.p と入れ替え、あればその側へ移す
function pnMove(p, t) {
  if (!t.side) {
    const a = pnLeafOf(p), b = pnLeafOf(t.p);
    if (!a || !b) return;
    [a.p, b.p] = [b.p, a.p];
  } else {
    const outer = t.node === PN.tree;
    pnTreeRemove(p);
    const node = outer ? PN.tree : pnLeafOf(t.p);   // 外した後は木の形が変わるので引き直す
    if (!node) return;
    pnTreeInsert(node, t.side, pnLeaf(p));
  }
  pnLayout();
  pnSave();
}

// ---------------------------------------------------------------- 起動

function initPanes() {
  const main = { id: 0, kind: "main", el: $("#pane-0") };
  PN.panes = [main];
  PN.tree = pnLeaf(main);
  PN.follow = main;
  $("#main").classList.add("pn-init");   // 戻すあいだは動かさない
  main.el.addEventListener("pointerdown", () => pnFocus(main), true);
  main.el.addEventListener("focusin", () => pnFocus(main));

  // 保存していた分け方を戻す。枠を足してから、保存していた木（枠は一覧の番号で持つ）に組み直す
  const saved = LS.get("panes", null);
  const byIdx = [main];
  const shown = new Set([LS.get("sel", null)]);   // 同じ会話が 2 つ目に出る枠は空きにする（前の作りで保存した分け方）
  for (const x of saved?.list || []) {
    let p = null;
    if (["chat", "zukai", "timeline", "empty"].includes(x.kind)) {
      const dup = x.kind === "chat" && (!x.sid || shown.has(x.sid));
      if (x.kind === "chat") shown.add(x.sid);
      p = pnAdd(dup ? "empty" : x.kind, { sid: dup ? "" : x.sid }, { focus: false, animate: false, target: PN.tree, side: "right", force: true });
      if (p && x.kind === "zukai" && x.name) pnShowZukaiName(p, x.name);
    }
    byIdx.push(p);
  }
  const used = new Set();
  const de = (x) => {
    if (typeof x === "number") {
      const p = byIdx[x];
      if (!p || used.has(p)) throw new Error("tree");
      used.add(p);
      return pnLeaf(p);
    }
    if (!x || !["row", "col"].includes(x.d) || !Array.isArray(x.k) || x.k.length < 2) throw new Error("tree");
    const kids = x.k.map(de);
    return { dir: x.d, kids, g: kids.map((_, i) => (Number(x.g?.[i]) > 0 ? Number(x.g[i]) : 1)) };
  };
  try {
    const t = saved?.tree != null ? de(saved.tree) : null;
    const hide = !!saved?.mainHidden;   // 1 枠目を閉じた並びは、木に 1 枠目が入っていない
    if (t && used.size === PN.panes.length - (hide ? 1 : 0) && used.has(main) !== hide) { PN.tree = t; main.el.hidden = hide; }
  } catch { /* 形が合わなければ横に並べたまま */ }
  if (saved?.tree == null && PN.panes.length > 4) {   // 木を持つ前の保存（5 つ以上は上下 2 段だった）
    const t = Math.ceil(PN.panes.length / 2);
    const rowOf = (ps) => (ps.length === 1 ? pnLeaf(ps[0]) : { dir: "row", kids: ps.map(pnLeaf), g: ps.map(() => 1) });
    PN.tree = { dir: "col", kids: [rowOf(PN.panes.slice(0, t)), rowOf(PN.panes.slice(t))], g: [1, 1] };
  }
  PN.focus = Math.min(Number(saved?.focus) || 0, PN.panes.length - 1);
  if (!pnLeafOf(PN.panes[PN.focus])) PN.focus = PN.panes.indexOf(pnShown()[0]);
  pnLayout();
  paneMarks();
  requestAnimationFrame(() => requestAnimationFrame(() => $("#main").classList.remove("pn-init")));

  main.el.insertAdjacentHTML("beforeend", `<button type="button" class="icon-btn pn-x" data-pn-close aria-label="この枠を閉じる">${PN_X}</button>`);
  pnDragInit();
  document.addEventListener("click", (e) => {
    const p = PN.panes.find((x) => x.el.contains(e.target));
    if (!p) return;
    if (e.target.closest("[data-pn-close]")) { pnClose(p); return; }
    const zb = e.target.closest("[data-zp-zoom]");
    if (zb) { zpZoomStep(Number(zb.dataset.zpZoom)); return; }
    if (e.target.closest("[data-pn-tab]") && p.name) { window.open(`/zukai/${encodeURIComponent(p.name)}`, "_blank", "noopener"); return; }
    const k = e.target.closest("[data-pn-kind]")?.dataset.pnKind;
    if (k === "timeline") { pnSetKind(p, "timeline"); pnSave(); paneMarks(); }
    else if (k === "zukai") {
      if (!ZK.items.length) { toast("まだ図解は無い。入力欄の「図解」を押して質問を送ると増える"); return; }
      pnSetKind(p, "zukai");
      zpShow(ZK.items[0]);
    }
  });
  window.addEventListener("message", pnOnMessage);
  // 図解の中（sandbox の iframe）を触ったときは知らせが来ないので、フォーカスが移ったことで拾う
  window.addEventListener("blur", () => setTimeout(() => {
    const f = document.activeElement;
    const p = f && f.tagName === "IFRAME" && PN.panes.find((x) => x.el.contains(f));
    if (p) pnFocus(p);
  }, 0));
  // Ctrl+\ で枠を足す（VSCode と同じ）
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "\\") { e.preventDefault(); pnAdd("empty"); }
  });
  // 1会話モードの枠が既読にした会話を、1枠目の一覧にも反映する（同じ localStorage を書き合うため、大きいほうを残す）
  window.addEventListener("storage", (e) => {
    if (e.key !== "ade:seen" || !e.newValue) return;
    let other;
    try { other = JSON.parse(e.newValue); } catch { return; }
    let changed = false;
    for (const [k, v] of Object.entries(other || {})) if (v > (S.seen[k] || 0)) { S.seen[k] = v; changed = true; }
    if (changed && S.data) renderList();
  });
  pnTimelineRefresh(true);
}
