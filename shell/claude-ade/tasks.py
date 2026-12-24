"""ADE のタスク一覧（task-intake の TODO を読み、状態を書き換える）。

正本は ~/work/todo/<日付>.md とタスクフォルダの md のまま。読み方は task-board（shell/task-board/task_board.py）と
同じ関数を使い、表示が食い違わないようにする。

紐づく会話は2通りで探す:
  1. 進捗管理表.md の「セッション: <会話 ID>」の行（task-intake が書く）
  2. 一覧に出ている会話のうち、会話の中で最後に書いたタスクフォルダがそのタスクのもの（timeline が覚えている）
"""
from __future__ import annotations

import datetime as dt
import os
import re
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "task-board"))
import task_board as tb  # noqa: E402

import timeline  # noqa: E402

HOME = Path.home()
TODO_DIR = tb.TODO_DIR
LINK_DAYS = 3                      # この日数より前に動いた会話は、書いたフォルダからの紐づけを探さない（読む量を抑える）
STATES = ["未着手", "進行中", "保留", "相談中", "完了"]   # task-intake の状態更新モードの5つ
GROUP_ORDER = ["doing", "stale", "wait", "todo", "done"]
URL_MAX = 2000                     # 1件の長さの上限
URL_LIMIT = 10                     # 1タスクに付けられる数
_url_line_re = re.compile(r"^- URL[:：][ \t]*(.*?)[ \t]*$", re.M)
_write_lock = threading.Lock()
_date_re = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def todo_file(date: str = "") -> Path | None:
    """その日の TODO。日付が無ければ今日、今日のファイルが無ければ一番新しいもの"""
    if date:
        if not _date_re.match(date):
            return None
        p = TODO_DIR / f"{date}.md"
        return p if p.is_file() else None
    p = TODO_DIR / f"{dt.date.today():%Y-%m-%d}.md"
    if p.is_file():
        return p
    files = sorted(TODO_DIR.glob("????-??-??.md"))
    return files[-1] if files else None


def _short(p) -> str:
    s = str(p or "")
    h = str(HOME)
    return "~" + s[len(h):] if s == h or s.startswith(h + "/") else s


def work_cwd(folder: Path | None, anken: str) -> str:
    """そのタスクで会話を始める作業フォルダ。~/project/<案件>/<案件>（クローン本体）があればそこ"""
    name = ""
    if folder:
        m = re.match(re.escape(str(HOME / "project")) + r"/([^/]+)/work/", str(folder))
        if m:
            name = m.group(1)
    name = name or anken
    if name:
        base = HOME / "project" / name
        if (base / name).is_dir():
            return str(base / name)
        if base.is_dir():
            return str(base)
    return str(HOME)


def _links(sessions: list[tuple[str, str, float, str]], parse_lines) -> dict[str, list[str]]:
    """タスクフォルダ（実パス）→ そこを最後に書いた会話 ID"""
    out: dict[str, list[str]] = {}
    cut = dt.datetime.now().timestamp() - LINK_DAYS * 86400
    for sid, path, updated, _cwd in sessions:
        if not path or (updated and updated < cut):
            continue
        try:
            d = timeline.written_task_dir(path, parse_lines)
        except OSError:
            continue
        if d:
            out.setdefault(os.path.realpath(d), []).append(sid)
    return out


def load(date: str, sessions: list[tuple[str, str, float, str]], parse_lines) -> dict:
    """sessions は一覧に出ている会話の (ID, 会話ファイル, 最後に動いた時刻, 作業フォルダ)"""
    p = todo_file(date)
    if not p:
        return {"date": date or "", "file": "", "tasks": [], "anken": [], "states": STATES}
    tasks = [tb.enrich(t) for t in tb.parse_todo(p)]
    todo_text = p.read_text(encoding="utf-8")
    links = _links(sessions, parse_lines)
    cwd_of = {sid: cwd for sid, _p, _u, cwd in sessions if cwd}
    upd_of = {sid: u for sid, _p, u, _c in sessions}
    out = []
    for t in tasks:
        f = t["f"]
        folder: Path | None = t["folder"]
        sids: list[str] = []
        if folder:
            sids += timeline.explicit_sessions(folder / "進捗管理表.md")
            for s in links.get(os.path.realpath(folder), []):
                if s not in sids:
                    sids.append(s)
        ov = t["wbs"].get("overview", {})
        cur = t.get("current")
        now_row = ov.get("今", "")
        if "{{" in now_row:
            now_row = ""
        if not now_row and cur:
            now_row = f"{cur.get('no') or cur.get('id') or ''} {cur.get('work') or cur.get('what') or ''}".strip()
        out.append({
            "id": t["id"], "num": t["num"], "title": t["title"],
            "anken": t["anken"], "anken_full": f.get("案件", ""),
            "state": f.get("状態", ""), "group": t["group"], "wait": t.get("wait", ""),
            "est": f.get("目安", ""), "purpose": f.get("目的", ""), "done_when": f.get("完了条件", ""),
            "folder": _short(folder) if folder else "", "archived": bool(folder and "/work/archive/" in str(folder)),
            # 会話を始める場所。紐づく会話があれば一番最近動いたものの作業フォルダ（案件とコードの置き場所が違うことがあるため）
            "cwd": _short(next((cwd_of[s] for s in sorted(sids, key=lambda s: -(upd_of.get(s) or 0)) if s in cwd_of), "")
                          or work_cwd(folder, t["anken"] if t["anken"] != "その他" else "")),
            "total": t["total"], "done": t["done"], "now": now_row,
            "log": [{"time": x.get("time", ""), "row": x.get("rows", ""), "title": timeline._line1(x.get("title", ""), 70)} for x in (t.get("log") or [])[-2:]],
            "urls": _urls_in_todo(todo_text, t["id"]),
            "sessions": sids, "mtime": t.get("mtime"), "age": t.get("age"),
        })
    out.sort(key=lambda x: (GROUP_ORDER.index(x["group"]) if x["group"] in GROUP_ORDER else 9, -(x["mtime"] or 0), -x["num"]))
    anken: dict[str, int] = {}
    for x in out:
        if x["group"] != "done":
            anken[x["anken"]] = anken.get(x["anken"], 0) + 1
    return {"date": p.stem, "file": _short(p), "tasks": out,
            "anken": sorted(anken.items(), key=lambda kv: -kv[1]), "states": STATES}


def _urls_in_todo(text: str, tid: str) -> list[str]:
    """TODO の「- URL: <https://…>」の行（1行1件）を、書いてある順に返す"""
    try:
        a, b = _block_span(text, tid)
    except TaskError:
        return []
    out: list[str] = []
    for m in _url_line_re.finditer(text[a:b]):
        u = m.group(1)
        if u and u not in out and _valid_url(u):
            out.append(u)
    return out


def _valid_url(u: str) -> bool:
    """http / https だけ。空白・制御文字を含むものは、1行1件の書式が崩れるので受けない"""
    if not u or len(u) > URL_MAX or re.search(r"[\s\x00-\x1f\x7f]", u):
        return False
    try:
        x = urlparse(u)
    except ValueError:
        return False
    return x.scheme in ("http", "https") and bool(x.hostname)


# --- 書く -------------------------------------------------------------------

class TaskError(Exception):
    pass


def _atomic_write(path: Path, text: str) -> None:
    mode = path.stat().st_mode & 0o777
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".ade-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _block_span(text: str, tid: str) -> tuple[int, int]:
    heads = [m for m in re.finditer(r"^### (T\d+)\b", text, re.M)]
    hit = [m for m in heads if m.group(1) == tid]
    if len(hit) != 1:
        raise TaskError(f"{tid} が TODO に{'見つからない' if not hit else '2つある'}")
    start = hit[0].start()
    m = re.compile(r"^(### T\d+\b|## )", re.M).search(text, hit[0].end())
    return start, (m.start() if m else len(text))


def _append_log(folder: Path, entry: str) -> bool:
    log = folder / "作業ログ.md"
    if not log.is_file():
        return False
    text = log.read_text(encoding="utf-8")
    i = text.find("<!-- ここから下は書き方の見本")
    if i >= 0:   # 見本が残っていれば、その手前に入れる（見本より下は timeline も task-board も読まない）
        head = text[:i].rstrip("\n").rstrip("-").rstrip("\n")
        text = head + "\n" + entry + "\n---\n\n" + text[i:]
    else:
        text = text.rstrip("\n") + "\n" + entry
    _atomic_write(log, text)
    return True


def set_state(date: str, tid: str, state: str) -> dict:
    if not re.fullmatch(r"T\d{1,5}", tid or ""):
        raise TaskError("タスク番号がおかしい")
    if state not in STATES:
        raise TaskError("状態は " + " / ".join(STATES) + " のどれか")
    p = todo_file(date)
    if not p:
        raise TaskError("TODO のファイルが無い")
    hm = dt.datetime.now().strftime("%H:%M")
    with _write_lock:
        text = p.read_text(encoding="utf-8")
        a, b = _block_span(text, tid)
        block = text[a:b]
        m = re.search(r"^- 状態[:：][ \t]*(.*)$", block, re.M)
        if not m:
            raise TaskError(f"{tid} に「状態:」の行が無い")
        old = m.group(1).strip()
        new_line = f"- 状態: {state}（{hm} ADE で変更）"
        block = block[:m.start()] + new_line + block[m.end():]
        _atomic_write(p, text[:a] + block + text[b:])
    # フォルダがあれば作業ログにも残す（task-intake の「片方だけ更新しない」に合わせる）
    logged = False
    task = next((t for t in tb.parse_todo(p) if t["id"] == tid), None)
    folder = tb.resolve_folder(task["f"].get("フォルダ", ""), task["f"].get("案件", "")) if task else None
    if folder:
        nxt = "フォルダの archive への移動と参照の付け替えは会話で行う" if state == "完了" else "なし"
        entry = (f"\n## {hm} [全体] 状態を「{state}」に変更\n"
                 f"- やったこと: claude-ade のタスク一覧から、TODO の状態を変更した\n"
                 f"- 結果: 「{old}」→「{state}」\n"
                 f"- 判断: 本人の操作\n"
                 f"- 次: {nxt}\n")
        try:
            logged = _append_log(folder, entry)
        except OSError:
            logged = False
    return {"ok": True, "id": tid, "old": old, "state": f"{state}（{hm} ADE で変更）", "logged": logged,
            "archive_hint": state == "完了" and bool(folder) and "/work/archive/" not in str(folder)}


def _edit_urls(date: str, tid: str, fn) -> list[str]:
    """TODO のタスクの URL の行を書き換える。fn(今の一覧) → 新しい一覧。書いたあとの一覧を返す"""
    if not re.fullmatch(r"T\d{1,5}", tid or ""):
        raise TaskError("タスク番号がおかしい")
    p = todo_file(date)
    if not p:
        raise TaskError("TODO のファイルが無い")
    with _write_lock:
        text = p.read_text(encoding="utf-8")
        a, b = _block_span(text, tid)
        block = text[a:b]
        cur = _urls_in_todo(text, tid)
        new = fn(list(cur))
        if new == cur:
            return cur
        lines = block.split("\n")
        # 外すのは URL として読める行だけ。本人が別の書き方で書いた「- URL:」の行は触らない
        keep = [ln for ln in lines if not ((m := _url_line_re.match(ln)) and _valid_url(m.group(1)))]
        # 置き場所は「状態:」の行の次（task-intake が必ず書く行）。無ければ見出しの直後の項目の最後
        at = next((i for i, ln in enumerate(keep) if re.match(r"^- 状態[:：]", ln)), None)
        if at is None:
            raise TaskError(f"{tid} に「状態:」の行が無い")
        keep[at + 1:at + 1] = [f"- URL: {u}" for u in new]
        _atomic_write(p, text[:a] + "\n".join(keep) + text[b:])
    return new


def add_url(date: str, tid: str, url: str) -> dict:
    url = (url or "").strip()
    if not _valid_url(url):
        raise TaskError("URL は空白なしの http:// か https:// で始まるものだけ（2000文字まで）")

    def fn(cur: list[str]) -> list[str]:
        if url in cur:
            raise TaskError("その URL はもう付いている")
        if len(cur) >= URL_LIMIT:
            raise TaskError(f"URL は1タスクに{URL_LIMIT}件まで")
        return cur + [url]
    return {"ok": True, "id": tid, "urls": _edit_urls(date, tid, fn)}


def remove_url(date: str, tid: str, url: str) -> dict:
    url = (url or "").strip()

    def fn(cur: list[str]) -> list[str]:
        if url not in cur:
            raise TaskError("その URL はもう無い")
        return [u for u in cur if u != url]
    return {"ok": True, "id": tid, "urls": _edit_urls(date, tid, fn)}
