"""会話ごとのタイムライン（サイドバーのホバーで出す「これまでの流れ」と「今」）。

会話ファイル（~/.claude/projects/*/<id>.jsonl）を頭から読み、指示1つを1段にまとめる。
1段には「指示の1行目」「編集したファイル」「ツールの回数」「最後の返答の要点」を持つ。
大きい会話（100MB 超）もあるので、読んだ位置を覚えておき、次からは増えた分だけ読む。
指示・返答の行だけ JSON として読み、ツールの結果の行は中身を読まない。

会話が task-intake のタスクフォルダ（.../work/tasks/<日付_T番号_名前>/）に紐づいていれば、
進捗管理表の「全体」・作業中の行と、作業ログの直近の見出しも返す。紐づけは次の順で探す:
  1. 会話の中で Write・Edit したファイルが進捗管理表.md・作業ログ.md なら、その一番新しいフォルダ
  2. 進捗管理表.md の「セッション: <会話 ID>」の行（task-intake が書く）
"""
from __future__ import annotations

import glob
import os
import re
import threading
from collections import Counter
from pathlib import Path

HOME = Path.home()
STEP_KEEP = 400          # 1つの会話で覚えておく段の数（古い段から捨てる）
STEP_SHOW = 6            # 返す段の数
LOG_SHOW = 4             # 返す作業ログの見出しの数
BLOCK = 8_000_000

_task_dir_re = re.compile(r"^(.*/work/(?:tasks|archive)/[^/]+)/(?:進捗管理表|作業ログ)\.md$")
_md_re = re.compile(r"^[#>*\-\s`|]+|[*`]+|\[([^\]]*)\]\([^)]*\)")
_sid_line_re = re.compile(r"^セッション[:：]\s*(.+)$", re.M)
_log_head_re = re.compile(r"^##\s+(\d{1,2}:\d{2})\s*((?:\[[^\]]*\]\s*)*)(.*)$")
_row_id_re = re.compile(r"^\d+-\d+[a-z]?$")
_folder_re = re.compile(r"^\d{8}_(T\d+)_(.+)$")
# Bash でリダイレクト・tee して書いた進捗管理表・作業ログ（変数を使ったパスは追えない。そこは「セッション:」の行で拾う）
_bash_task_re = re.compile(r"(?:>>?|tee(?:\s+-a)?)\s*[\"']?((?:~|/)[^\s\"']*/work/(?:tasks|archive)/[^/\s\"']+)/(?:進捗管理表|作業ログ)\.md")
# 段にしない組み込みコマンド（設定の切り替えなどで、作業の流れではない）
NOISE_CMDS = {"/model", "/login", "/logout", "/compact", "/clear", "/effort", "/config", "/fast", "/status", "/cost",
              "/usage", "/resume", "/mcp", "/permissions", "/help", "/doctor", "/rename", "/exit", "/theme", "/context"}


def _line1(text: str, n: int) -> str:
    """先頭の中身のある行を n 文字まで（Markdown の記号は落とす）"""
    for ln in (text or "").splitlines():
        s = _md_re.sub(lambda m: m.group(1) or "", ln).strip()
        if s:
            return s if len(s) <= n else s[: n - 1] + "…"
    return ""


def _gist(text: str, n: int = 90) -> str:
    """返答の要点。最初の短い感嘆（「できた！！」など）だけの行は飛ばし、中身のある行を選ぶ"""
    lines = []
    for ln in (text or "").splitlines():
        s = _md_re.sub(lambda m: m.group(1) or "", ln).strip()
        if s:
            lines.append(s)
    for s in lines:
        if len(s) >= 14:
            return s if len(s) <= n else s[: n - 1] + "…"
    return _line1(text, n)


class _State:
    def __init__(self) -> None:
        self.offset = 0
        self.size = 0
        self.steps: list[dict] = []
        self.total = 0
        self.last: dict | None = None        # 最後の出来事（tool / say / result / user）
        self.task_dir = ""                   # 会話の中で最後に書いたタスクフォルダ
        self.senders: list[str] = []         # 他のセッションから指示を送ってきた名前（初めて出た順。サブ1・サブ2の番号に使う）
        self.lock = threading.Lock()


_states: dict[str, _State] = {}
_states_lock = threading.Lock()


def _new_step(e: dict) -> dict:
    return {"ts": e.get("ts") or "", "end": e.get("ts") or "", "ask": _line1(e.get("text") or "", 80) or "（画像だけ）",
            "kind": e["k"], "from": e.get("from") or "", "tools": 0, "files": [], "uses": Counter(), "say": ""}


def _feed(st: _State, entries: list[dict]) -> None:
    for e in entries:
        k = e.get("k")
        if k in ("user", "command"):
            if k == "user" and not (e.get("text") or e.get("images")):
                continue
            if k == "command":
                t = (e.get("text") or "").strip()
                if t.startswith("!") or t.split(" ")[0] in NOISE_CMDS:
                    continue
            st.steps.append(_new_step(e))
            st.total += 1
            fr = e.get("from") or ""
            if fr and fr not in st.senders and len(st.senders) < 40:
                st.senders.append(fr)
            if len(st.steps) > STEP_KEEP:
                del st.steps[: len(st.steps) - STEP_KEEP]
            st.last = {"k": "user", "ts": e.get("ts") or ""}
            continue
        if k == "divider":
            continue
        if not st.steps:  # 指示より前の行（再開直後など）は段を1つ作って受ける
            st.steps.append(_new_step({"k": "user", "text": "（前の続き）", "ts": e.get("ts") or ""}))
            st.total += 1
        cur = st.steps[-1]
        if e.get("ts"):
            cur["end"] = e["ts"]
        if k == "tool":
            cur["tools"] += 1
            raw = e.get("raw") or ""
            if raw in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
                p = e.get("sum") or ""
                name = os.path.basename(p)
                if name and name not in cur["files"]:
                    cur["files"].append(name)
                full = os.path.expanduser(p)
                m = _task_dir_re.match(full)
                if m:
                    st.task_dir = m.group(1)
            elif raw == "Bash":
                m = _bash_task_re.search(e.get("detail") or "")
                if m:
                    st.task_dir = os.path.expanduser(m.group(1))
            elif raw in ("Skill", "Agent", "Task"):
                cur["uses"][f"{raw}: {e.get('sum') or ''}".strip()] += 1
            st.last = {"k": "tool", "ts": e.get("ts") or "", "name": e.get("name") or raw, "sum": e.get("sum") or ""}
        elif k == "say" and not e.get("synthetic"):
            cur["say"] = e.get("text") or ""
            st.last = {"k": "say", "ts": e.get("ts") or "", "text": cur["say"]}


def _wanted(line: bytes) -> bool:
    """JSON として読む行か。ツールの結果（大きい）・ファイルの控え・進み具合の行は読まない"""
    if b'"type":"assistant"' in line or b'"type": "assistant"' in line:
        return True
    if b'"type":"user"' in line or b'"type": "user"' in line:
        return b'"tool_result"' not in line[:4000]
    return b'"queued_command"' in line


def _read(st: _State, path: str, parse_lines) -> None:
    size = os.path.getsize(path)
    if size < st.offset:            # 縮んだ（書き直された）ら読み直す
        st.__init__()
    if size == st.offset:
        return
    meta: dict = {"sub": True} if os.sep + "subagents" + os.sep in path else {}
    with open(path, "rb") as f:
        f.seek(st.offset)
        carry = b""
        while True:
            chunk = f.read(BLOCK)
            if not chunk:
                break
            data = carry + chunk
            cut = data.rfind(b"\n")
            if cut < 0:
                carry = data
                continue
            body, carry = data[: cut + 1], data[cut + 1:]
            lines = body.split(b"\n")
            want = []
            for ln in lines:
                if not ln.strip():
                    continue
                if _wanted(ln):
                    want.append(ln)
                elif b'"tool_result"' in ln[:4000]:
                    st.last = {"k": "result", "ts": ""}
            _feed(st, parse_lines(want, meta))
        st.offset = size - len(carry)   # 書きかけの最後の行は次回に読む
    st.size = size


# --- タスクフォルダ ---------------------------------------------------------

_explicit: dict[str, tuple[float, list[str]]] = {}   # 進捗管理表.md → (mtime, 書かれた会話 ID)


def _wbs_files() -> list[str]:
    pats = [HOME / "project" / "*" / "work" / "tasks" / "*" / "進捗管理表.md",
            HOME / "work" / "tasks" / "*" / "進捗管理表.md"]
    out: list[str] = []
    for p in pats:
        out.extend(glob.glob(str(p)))
    return out


def _explicit_dir(sid: str) -> str:
    best, best_m = "", 0.0
    for f in _wbs_files():
        try:
            m = os.path.getmtime(f)
        except OSError:
            continue
        hit = _explicit.get(f)
        if not hit or hit[0] != m:
            try:
                head = Path(f).read_text(encoding="utf-8", errors="replace")[:3000]
            except OSError:
                continue
            ids = []
            for line in _sid_line_re.findall(head):
                ids.extend(re.findall(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", line))
            hit = (m, ids)
            _explicit[f] = hit
        if sid in hit[1] and m > best_m:
            best, best_m = os.path.dirname(f), m
    return best


def _live_dir(d: str) -> str:
    """完了して archive に移ったフォルダも追う"""
    if os.path.isdir(d):
        return d
    alt = d.replace("/work/tasks/", "/work/archive/")
    return alt if os.path.isdir(alt) else ""


def _split_row(line: str) -> list[str]:
    s = line.strip()
    if not (s.startswith("|") and s.endswith("|")):
        return []
    return [c.strip() for c in s[1:-1].split("|")]


def parse_wbs(path: Path) -> dict:
    out: dict = {"overall": {}, "doing": [], "done": 0, "total": 0}
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return out
    section, state_col, in_overall = "", -1, False
    for line in text.splitlines():
        if line.startswith("<!--"):
            break
        if line.startswith("## "):
            section = line[3:].strip()
            in_overall = section == "全体"
            state_col = -1
            continue
        cells = _split_row(line)
        if not cells or set("".join(cells)) <= set("-: "):
            continue
        if in_overall:
            if len(cells) >= 2 and cells[0] not in ("項目",):
                out["overall"][cells[0]] = cells[1]
            continue
        if "状態" in cells and cells[0] == "#":
            state_col = cells.index("状態")
            continue
        if state_col < 0 or len(cells) <= state_col or not _row_id_re.match(cells[0]):
            continue
        st = cells[state_col]
        if st in ("対象外",):
            continue
        out["total"] += 1
        if st.startswith("済") or st == "見送り":
            out["done"] += 1
        elif st == "中":
            out["doing"].append({"id": cells[0], "what": _line1(cells[1], 60)})
    return out


def parse_log(path: Path, n: int = LOG_SHOW) -> list[dict]:
    out = []
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return out
    for line in text.splitlines():
        if line.startswith("<!--") or line.startswith("# 書き方"):
            break
        m = _log_head_re.match(line)
        if m:
            rows = ",".join(re.findall(r"\[([^\]]*)\]", m.group(2) or ""))
            out.append({"time": m.group(1), "row": rows, "title": _line1(m.group(3), 70)})
    return out[-n:]


def task_info(d: str) -> dict | None:
    d = _live_dir(d)
    if not d:
        return None
    name = os.path.basename(d)
    m = _folder_re.match(name)
    wbs = parse_wbs(Path(d) / "進捗管理表.md")
    return {
        "no": m.group(1) if m else "",
        "name": m.group(2) if m else name,
        "dir": ("~" + d[len(str(HOME)):]) if d.startswith(str(HOME)) else d,
        "archived": "/work/archive/" in d,
        "overall": wbs["overall"],
        "doing": wbs["doing"],
        "done": wbs["done"],
        "total": wbs["total"],
        "log": parse_log(Path(d) / "作業ログ.md"),
    }


# --- まとめ -----------------------------------------------------------------

def _step_out(s: dict) -> dict:
    files = s["files"]
    return {"ts": s["ts"], "end": s["end"], "ask": s["ask"], "kind": s["kind"], "from": s["from"],
            "tools": s["tools"], "files": files[:3], "more_files": max(0, len(files) - 3),
            "uses": [u for u, _ in s["uses"].most_common(2)], "say": _gist(s["say"])}


def build(sid: str, path: str, parse_lines) -> dict:
    with _states_lock:
        st = _states.get(path)
        if st is None:
            st = _states[path] = _State()
    with st.lock:
        _read(st, path, parse_lines)
        steps = [_step_out(s) for s in st.steps[-STEP_SHOW:]]
        last = dict(st.last) if st.last else None
        total, task_dir, senders = st.total, st.task_dir, list(st.senders)
    now = None
    if last:
        if last["k"] == "tool":
            now = {"k": "tool", "ts": last["ts"], "text": str(last["name"]).strip()}   # ツール名だけ（引数の1行目はコードなどが出て読みにくい）
        elif last["k"] == "say":
            now = {"k": "say", "ts": last["ts"], "text": _gist(last["text"])}
        elif last["k"] == "result":
            now = {"k": "think", "ts": "", "text": "ツールの結果を受けて考えている"}
        else:
            now = {"k": "user", "ts": last["ts"], "text": "指示を受け取ったところ"}
    # 書いたフォルダが実在しなければ（例として打っただけのパスなど）「セッション:」の行へ回る
    task = task_info(task_dir) if task_dir else None
    if task is None and re.fullmatch(r"[0-9a-f-]{36}", sid):
        d = _explicit_dir(sid)
        task = task_info(d) if d else None
    return {"steps": steps, "total": total, "now": now, "task": task, "senders": senders}


def written_task_dir(path: str, parse_lines) -> str:
    """会話の中で最後に書いたタスクフォルダ（実在するものだけ。archive へ移っていれば移った先）。タスク一覧の紐づけに使う"""
    with _states_lock:
        st = _states.get(path)
        if st is None:
            st = _states[path] = _State()
    with st.lock:
        _read(st, path, parse_lines)
        d = st.task_dir
    return _live_dir(d) if d else ""


def explicit_sessions(wbs: Path) -> list[str]:
    """進捗管理表の「セッション:」行に書かれた会話 ID"""
    try:
        m = os.path.getmtime(wbs)
    except OSError:
        return []
    f = str(wbs)
    hit = _explicit.get(f)
    if not hit or hit[0] != m:
        try:
            head = wbs.read_text(encoding="utf-8", errors="replace")[:3000]
        except OSError:
            return []
        ids = []
        for line in _sid_line_re.findall(head):
            ids.extend(re.findall(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", line))
        hit = (m, ids)
        _explicit[f] = hit
    return list(hit[1])
