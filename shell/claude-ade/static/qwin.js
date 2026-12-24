"use strict";
// 質問の小窓。サイドバーの「質問する」ボタン（#q-btn）か Alt+Q で開く。
// 中身は ADE 自身を質問モード（/?embed=1&q=1）で iframe に開いたもので、~/question で毎回新しい会話を始める（app.js の startQuestion）。
// 開いたまま押したときは、まだ何も送っていなければそのまま入力欄へ。送ったあとなら新しい質問に替える（前の会話は一覧に残る）。
// 位置と大きさは localStorage の qWin に残す。1会話モードの中では動かさない（app.js の EMBED を使う）

if (!EMBED) {
  const QW = { el: null, frame: null, started: false };
  const QW_MIN_W = 320, QW_MIN_H = 280;
  const QW_X = '<svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const QW_PLUS = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

  function qwClamp(x, y, w, h, whole) {
    const vw = window.innerWidth, vh = window.innerHeight;
    w = Math.max(QW_MIN_W, Math.min(w, vw - 16));
    h = Math.max(QW_MIN_H, Math.min(h, vh - 16));
    if (whole) {
      x = Math.max(8, Math.min(x, vw - w - 8));
      y = Math.max(8, Math.min(y, vh - h - 8));
    } else {
      x = Math.max(80 - w, Math.min(x, vw - 80));   // 横は80pxぶん見えていれば動かせる
      y = Math.max(0, Math.min(y, vh - 40));        // 見出しは必ず画面の中
    }
    return { x, y, w, h };
  }
  function qwApply(p) {
    QW.autoAt = Date.now();                         // こちらで当てた大きさは覚えない（ResizeObserver が拾わないように）
    Object.assign(QW.el.style, { left: p.x + "px", top: p.y + "px", width: p.w + "px", height: p.h + "px" });
  }
  function qwPlace() {
    const sv = LS.get("qWin", null);
    const w0 = (sv && sv.w) || 440, h0 = (sv && sv.h) || 540;
    qwApply(qwClamp(sv ? sv.x : window.innerWidth - w0 - 24, sv ? sv.y : window.innerHeight - h0 - 24, w0, h0, true));
  }
  function qwSave() {
    if (QW.el.hidden || !QW.el.offsetWidth) return;
    const r = QW.el.getBoundingClientRect();
    LS.set("qWin", { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  }

  // 新しい質問にする（iframe を読み直す。ページごと新しくなるので、前の下書き・画面の状態は残らない）
  function qwFresh() {
    QW.started = false;
    QW.frame.src = `/?embed=1&q=1&n=${Date.now()}`;
  }
  function qwOpen() {
    if (!QW.el.hidden && !QW.started) { QW.frame.focus(); return; }   // まだ何も送っていない窓は、そのまま使う
    const wasHidden = QW.el.hidden;
    if (wasHidden) { qwPlace(); QW.el.hidden = false; }
    $("#q-btn").classList.add("on");
    qwFresh();
    QW.frame.addEventListener("load", () => { QW.frame.focus(); try { QW.frame.contentDocument.getElementById("input").focus(); } catch { /* 同一オリジンなので通常は届く */ } }, { once: true });
  }
  function qwClose() {
    QW.el.hidden = true;
    QW.frame.src = "about:blank";                   // 中の SSE を切る。返答中の会話はサーバーで続き、一覧から開ける
    QW.started = false;
    $("#q-btn").classList.remove("on");
  }

  function qwInit() {
    const el = document.createElement("div");
    el.id = "qwin";
    el.className = "qwin";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "質問");
    el.hidden = true;
    el.innerHTML = `<div class="qwin-head"><span class="qwin-title">質問</span><span class="qwin-where">~/question</span>
        <button type="button" class="icon-btn" data-q-new aria-label="新しい質問にする（Alt+Q）" title="新しい質問にする（Alt+Q）">${QW_PLUS}</button>
        <button type="button" class="icon-btn" data-q-close aria-label="閉じる" title="閉じる">${QW_X}</button></div>
      <iframe class="qwin-frame" title="質問" allow="clipboard-read; clipboard-write"></iframe>`;
    document.body.appendChild(el);
    QW.el = el;
    QW.frame = el.querySelector("iframe");

    $("#q-btn").addEventListener("click", qwOpen);
    el.querySelector("[data-q-close]").addEventListener("click", qwClose);
    el.querySelector("[data-q-new]").addEventListener("click", () => { QW.started = true; qwOpen(); });   // 開いている窓は必ず新しくする

    const head = el.querySelector(".qwin-head");
    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest("button")) return;
      const r = el.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      head.setPointerCapture(e.pointerId);
      el.classList.add("dragging");
      const move = (ev) => {
        const p = qwClamp(ev.clientX - dx, ev.clientY - dy, r.width, r.height, false);
        el.style.left = p.x + "px";
        el.style.top = p.y + "px";
      };
      const up = () => {
        head.removeEventListener("pointermove", move);
        head.removeEventListener("pointerup", up);
        head.removeEventListener("pointercancel", up);
        el.classList.remove("dragging");
        qwSave();
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", up);
      head.addEventListener("pointercancel", up);
      e.preventDefault();
    });
    // 右下をつかんで変えた大きさを覚える。開いたとき・画面が狭くなったときに当てた大きさは覚えない
    let t = 0;
    new ResizeObserver(() => {
      clearTimeout(t);
      if (Date.now() - (QW.autoAt || 0) < 400) return;
      t = setTimeout(qwSave, 200);
    }).observe(el);
    window.addEventListener("resize", () => {
      if (el.hidden) return;
      const r = el.getBoundingClientRect();
      qwApply(qwClamp(r.left, r.top, r.width, r.height, true));
    });

    // 中の会話から: 会話ができたら（sel）「送ったあと」にする。Alt+Q を中で押したら新しい質問にする
    window.addEventListener("message", (e) => {
      if (e.origin !== location.origin || e.source !== QW.frame.contentWindow || !e.data || !e.data.ade) return;
      if (e.data.t === "sel" && e.data.sid) QW.started = true;
      else if (e.data.t === "qnew") { QW.started = true; qwOpen(); }
    });
    document.addEventListener("keydown", (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "q") { e.preventDefault(); qwOpen(); }
    });
  }
  qwInit();
}
