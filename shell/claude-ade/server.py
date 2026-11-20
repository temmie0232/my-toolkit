#!/usr/bin/env python3
"""claude-ade: Claude Code のセッションを一覧し、選んだセッションの会話を読み、指示を送るローカル専用の画面。

起動は同じフォルダの claude-ade（open / stop / restart / status / url）。直接動かすなら:
  python3 server.py            127.0.0.1:47800 で待ち受ける（CLAUDE_ADE_PORT で変更）

一覧の中身は ../claude-sessions/claude_sessions.py の collect() と同じ（Node を起動せず読むだけ）。
指示は VSCode 拡張と同じく、会話ごとに claude を1本常駐させて送る（-p を付けず stream-json で入出力し、
次の指示も同じプロセスの stdin へ）。プロセスは ADE で最初に送ったときに起動し、アーカイブ・削除・
動きがないまま一覧の Archive に落ちる時間（12時間）・サーバー停止で閉じる。停止は interrupt で返答だけ止める。
VSCode やターミナルで開いたままのセッションへ送るときは --fork-session で分岐させ、同じ会話ファイルに
2 か所から書かないようにする。

守り:
  - 127.0.0.1 だけで待ち受け、Host が 127.0.0.1 / localhost 以外なら 403（DNS rebinding 対策）
  - 起動ごとの合言葉を ?t= で受け取り、HttpOnly・SameSite=Strict の cookie に移す。cookie が無いと何も返さない
  - 書き込み（POST）は X-ADE ヘッダー・Origin・Content-Type も見る
"""
from __future__ import annotations

import hmac
import json
import os
import re
import base64
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import tempfile
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "claude-sessions"))
import claude_sessions as cs  # noqa: E402

HOME = Path.home()
PROJECTS = HOME / ".claude" / "projects"
STATE_DIR = Path(os.environ.get("CLAUDE_ADE_DIR") or HOME / ".cache" / "claude-ade")
CONFIG = Path(os.environ.get("CLAUDE_ADE_CONFIG") or HOME / ".config" / "claude-ade" / "state.json")
# 削除した会話の移し先（消さずに置いておく。中身を見て要らなければ手で消す）
TRASH = Path(os.environ.get("CLAUDE_ADE_TRASH") or HOME / ".local" / "share" / "claude-ade" / "trash")
PORT = int(os.environ.get("CLAUDE_ADE_PORT") or 47800)
CLAUDE_BIN = os.environ.get("CLAUDE_ADE_CLAUDE") or shutil.which("claude") or str(HOME / ".local" / "bin" / "claude")
STATIC = HERE / "static"
STATIC_TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
                ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml"}
TOKEN = secrets.token_urlsafe(24)
COOKIE = f"ade_{PORT}"
RECENT_DAYS = 7
RECENT_MAX = 40
TAIL_BYTES = 3_000_000
MAX_ENTRIES = 800
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MODELS = {"", "opus", "sonnet", "haiku"}
EFFORTS = {"", "low", "medium", "high", "xhigh", "max"}
# 親の Claude Code から漏れると子の claude が「入れ子のセッション」扱いになる変数
CHILD_ENV_DROP = {"CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_ENTRYPOINT",
                  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_CHILD_SESSION",
                  "CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_EXECPATH", "AI_AGENT"}

INTERRUPTED = {"[Request interrupted by user]", "[Request interrupted by user for tool use]"}  # 止めたときの印

hub = threading.Condition()  # 返答の途中経過が動いたら notify_all


def notify() -> None:
    with hub:
        hub.notify_all()


# ---------------------------------------------------------------- 覚えておくもの（名前・この画面で始めた会話・最近のフォルダ）

class Store:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        try:
            self.data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {}
        self.data.setdefault("sessions", {})
        self.data.setdefault("folders", [])

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=1), encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(self.path)

    def remember(self, sid: str, **kw) -> None:
        with self.lock:
            s = self.data["sessions"].setdefault(sid, {"created": time.time()})
            for k, v in kw.items():
                if v is None:
                    continue
                if v == "":
                    s.pop(k, None)
                else:
                    s[k] = v
            self._save()

    def forget(self, sid: str) -> dict:
        with self.lock:
            s = self.data["sessions"].pop(sid, None)
            if s is not None:
                self._save()
            return s or {}

    def touch_folder(self, cwd: str) -> None:
        with self.lock:
            f = [x for x in self.data["folders"] if x != cwd]
            self.data["folders"] = [cwd] + f[:19]
            self._save()

    def snapshot(self) -> dict:
        with self.lock:
            return json.loads(json.dumps(self.data))


store = Store(CONFIG)


# ---------------------------------------------------------------- 会話ファイル（jsonl）を読む

_DROP_TAGS = ("system-reminder", "local-command-stdout", "local-command-stderr", "local-command-caveat",
              "user-prompt-submit-hook", "bash-stdout", "bash-stderr", "task-notification")
_drop_re = re.compile(r"<(%s)>.*?</\1>" % "|".join(_DROP_TAGS), re.S)
_cmd_re = re.compile(r"<command-name>(.*?)</command-name>", re.S)
_args_re = re.compile(r"<command-args>(.*?)</command-args>", re.S)
_bash_re = re.compile(r"<bash-input>(.*?)</bash-input>", re.S)
_xmsg_re = re.compile(r'<cross-session-message[^>]*?from-name="([^"]*)"[^>]*>(.*?)</cross-session-message>', re.S)


def short_path(p: str) -> str:
    h = str(HOME)
    return "~" + p[len(h):] if p == h or p.startswith(h + "/") else p


# 長い文を貼り付けると claude が <pasted_content id="…"> で囲んで残す（ADE から子セッションへ送った長文も同じ）
_paste_re = re.compile(r'\n?</?pasted_content(?: id="[^"]*")?>\n?')


def user_text(s: str) -> tuple[str | None, str]:
    m = _cmd_re.search(s)
    if m:
        a = _args_re.search(s)
        return "command", f"{m.group(1).strip()} {a.group(1).strip() if a else ''}".strip()
    m = _bash_re.search(s)
    if m:
        return "command", "! " + m.group(1).strip()
    s = _paste_re.sub("\n", _drop_re.sub("", s)).strip()
    return ("user", s) if s else (None, "")


def tool_label(name: str) -> str:
    if name.startswith("mcp__"):
        parts = name.split("__")
        if len(parts) >= 3:
            return f"{parts[-1]} · {parts[1]}"
    return name


def tool_summary(name: str, inp) -> str:
    if not isinstance(inp, dict):
        return ""
    g = lambda k: str(inp.get(k) or "")  # noqa: E731
    if name == "Bash":
        return g("description") or g("command").split("\n")[0]
    if name in ("Read", "Write", "Edit", "MultiEdit", "NotebookEdit"):
        return short_path(g("file_path") or g("notebook_path"))
    if name in ("Grep", "Glob"):
        return g("pattern") + (f"  {short_path(g('path'))}" if g("path") else "")
    if name in ("Agent", "Task"):
        return g("description")
    if name == "WebSearch":
        return g("query")
    if name == "WebFetch":
        return g("url")
    if name == "Skill":
        return g("skill")
    if name == "SendMessage":
        return g("summary") or g("message").split("\n")[0]
    for v in inp.values():
        if isinstance(v, str) and v.strip():
            return v.strip().split("\n")[0]
    return ""


def tool_detail(name: str, inp) -> str:
    if not isinstance(inp, dict):
        return ""
    if name == "Bash":
        return str(inp.get("command") or "")[:6000]
    if name == "Edit":
        return (f"{short_path(str(inp.get('file_path') or ''))}\n\n--- 前\n{str(inp.get('old_string') or '')[:2500]}"
                f"\n\n+++ 後\n{str(inp.get('new_string') or '')[:2500]}")
    if name == "Write":
        return f"{short_path(str(inp.get('file_path') or ''))}\n\n{str(inp.get('content') or '')[:4000]}"
    return json.dumps(inp, ensure_ascii=False, indent=1)[:6000]


def result_text(c) -> str:
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        out = []
        for b in c:
            if isinstance(b, dict):
                if b.get("type") == "text":
                    out.append(b.get("text", ""))
                elif b.get("type") == "image":
                    out.append("[画像]")
        return "\n".join(out)
    return ""


def parse_obj(o: dict, meta: dict) -> list[dict]:
    t = o.get("type")
    if t == "ai-title" and o.get("aiTitle"):
        meta["title"] = o["aiTitle"]
    elif t == "custom-title" and o.get("customTitle"):
        meta["custom_title"] = o["customTitle"]
    if o.get("cwd"):
        meta["cwd"] = o["cwd"]
    if o.get("gitBranch"):
        meta["branch"] = o["gitBranch"]
    if o.get("entrypoint"):
        meta.setdefault("entry", o["entrypoint"])
    if o.get("isSidechain") and not meta.get("sub"):  # 親の会話に混ざった横道の行は出さない（サブエージェントのファイルでは本筋）
        return []
    ts, uid = o.get("timestamp") or "", o.get("uuid") or ""
    if t == "attachment":
        a = o.get("attachment") or {}
        p = a.get("prompt")
        if a.get("type") == "queued_command" and a.get("commandMode") == "prompt" and p:
            # 画像つきで送ると prompt は text と image のブロックの並びになる
            blocks = p if isinstance(p, list) else [{"type": "text", "text": str(p)}]
            raw = "\n".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text")
            images = sum(1 for b in blocks if isinstance(b, dict) and b.get("type") == "image")
            kind, txt = user_text(raw) if raw.strip() else ("user", "")
            if kind == "user" and (txt or images):
                return [{"k": "user", "text": txt, "images": images, "ts": ts or a.get("timestamp") or "", "id": uid, "mid": True}]
        return []
    if t == "user":
        if o.get("isMeta"):
            c = (o.get("message") or {}).get("content")
            txt = c if isinstance(c, str) else "\n".join(
                b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")
            m = _xmsg_re.search(txt or "")
            if m and m.group(2).strip():
                return [{"k": "user", "text": m.group(2).strip(), "images": 0, "ts": ts, "id": uid, "from": m.group(1)}]
            return []
        if o.get("isCompactSummary"):
            return []  # 要約の本文は出さない。区切りは直前の compact_boundary（会話を圧縮した）の1本だけ
        c = (o.get("message") or {}).get("content")
        blocks = [{"type": "text", "text": c}] if isinstance(c, str) else (c if isinstance(c, list) else [])
        out, texts, imgs = [], [], 0
        for b in blocks:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text":
                if str(b.get("text", "")).strip() in INTERRUPTED:
                    # 止めたときに claude が書く印。指示の吹き出しではなく区切りとして出す
                    out.append({"k": "divider", "text": "中断した", "ts": ts, "id": uid + ":i"})
                    continue
                kind, txt = user_text(b.get("text", ""))
                if kind == "command":
                    out.append({"k": "command", "text": txt, "ts": ts, "id": uid + ":c"})
                elif kind:
                    texts.append(txt)
            elif bt == "image":
                imgs += 1
            elif bt == "tool_result":
                txt = result_text(b.get("content"))
                out.append({"k": "result", "tool": b.get("tool_use_id"), "text": txt[:4000],
                            "more": len(txt) > 4000, "lines": txt.count("\n") + 1 if txt else 0,
                            "err": bool(b.get("is_error"))})
        if texts or imgs:
            out.insert(0, {"k": "user", "text": "\n\n".join(texts), "images": imgs, "ts": ts, "id": uid})
        return out
    if t == "assistant":
        m = o.get("message") or {}
        model = m.get("model") or ""
        if model and model != "<synthetic>":
            meta["model"] = model
        out = []
        for i, b in enumerate(m.get("content") or []):
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and str(b.get("text", "")).strip():
                out.append({"k": "say", "text": b["text"], "ts": ts, "id": f"{uid}:{i}",
                            "synthetic": model == "<synthetic>"})
            elif b.get("type") == "tool_use":
                name, inp = b.get("name", ""), b.get("input")
                e = {"k": "tool", "tool": b.get("id"), "name": tool_label(name), "raw": name,
                     "sum": tool_summary(name, inp)[:300], "detail": tool_detail(name, inp),
                     "ts": ts, "id": f"{uid}:{i}"}
                if name == "SendMessage" and isinstance(inp, dict):
                    e["to"] = str(inp.get("to") or "")
                out.append(e)
        return out
    if t == "system" and o.get("subtype") == "compact_boundary":
        return [{"k": "divider", "text": "会話を圧縮した", "ts": ts, "id": uid}]
    return []


def parse_chunk(data: bytes, meta: dict) -> list[dict]:
    out: list[dict] = []
    for line in data.split(b"\n"):
        if not line.strip():
            continue
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if isinstance(o, dict):
            out.extend(parse_obj(o, meta))
    return out


def find_image(path: str, uid: str, n: int) -> tuple[str, bytes] | None:
    """uuid が uid の行（user 発言か、途中で送った発言）の n 枚目の画像ブロックを取り出す"""
    needle = f'"uuid":"{uid}"'.encode()
    with open(path, "rb") as f:
        for raw in f:
            if needle not in raw:
                continue
            try:
                o = json.loads(raw)
            except ValueError:
                continue
            if o.get("uuid") != uid:
                continue
            if o.get("type") == "attachment":
                c = (o.get("attachment") or {}).get("prompt")
            else:
                c = (o.get("message") or {}).get("content")
            imgs = [b for b in (c if isinstance(c, list) else []) if isinstance(b, dict) and b.get("type") == "image"]
            if n >= len(imgs):
                return None
            src = imgs[n].get("source") or {}
            if src.get("type") != "base64" or src.get("media_type") not in IMAGE_TYPES:
                return None
            try:
                return src["media_type"], base64.b64decode(src.get("data") or "", validate=True)
            except (ValueError, TypeError):
                return None
    return None


def load_transcript(path: str) -> dict:
    size = os.path.getsize(path)
    start = max(0, size - TAIL_BYTES)
    with open(path, "rb") as f:
        f.seek(start)
        data = f.read(size - start)
    truncated = False
    if start > 0:
        nl = data.find(b"\n")
        data, start, truncated = data[nl + 1:], start + nl + 1, True
    cut = data.rfind(b"\n") + 1
    meta: dict = {"sub": True} if os.sep + "subagents" + os.sep in path else {}
    entries = parse_chunk(data[:cut], meta)
    if len(entries) > MAX_ENTRIES:
        entries, truncated = entries[-MAX_ENTRIES:], True
    return {"entries": entries, "offset": start + cut, "meta": meta, "truncated": truncated}


def read_more(path: str, offset: int) -> tuple[list[dict], int, dict] | None:
    """offset から後ろの完成した行だけ読む。ファイルが縮んでいたら None（読み直しの合図）"""
    try:
        size = os.path.getsize(path)
    except OSError:
        return [], offset, {}
    if size < offset:
        return None
    if size == offset:
        return [], offset, {}
    with open(path, "rb") as f:
        f.seek(offset)
        data = f.read(min(size - offset, 8_000_000))
    cut = data.rfind(b"\n") + 1
    meta: dict = {"sub": True} if os.sep + "subagents" + os.sep in path else {}
    return parse_chunk(data[:cut], meta), offset + cut, meta


_meta_cache: dict[str, tuple[float, dict]] = {}


def file_meta(path: str) -> dict:
    """一覧用: 始まりの場所・入口・最初の指示（先頭）と題名（末尾）。mtime が変わったときだけ読む"""
    try:
        mt = os.path.getmtime(path)
    except OSError:
        return {}
    hit = _meta_cache.get(path)
    if hit and hit[0] == mt:
        return hit[1]
    meta: dict = {}
    first = ""
    try:
        with open(path, "rb") as f:
            head = f.read(262_144)
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 262_144))
            tail = f.read()
    except OSError:
        return {}
    for line in head.split(b"\n")[:400]:
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if not isinstance(o, dict):
            continue
        if o.get("entrypoint") and "entry" not in meta:
            meta["entry"] = o["entrypoint"]
        if o.get("cwd") and "cwd" not in meta:
            meta["cwd"] = o["cwd"]
        if not first and o.get("type") == "user" and not o.get("isSidechain"):
            c = (o.get("message") or {}).get("content")
            txt = c if isinstance(c, str) else "\n".join(
                b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")
            if o.get("isMeta"):  # 別セッションからの依頼で始まった会話は、その依頼を最初の指示とみなす
                m = _xmsg_re.search(txt or "")
                if m and m.group(2).strip():
                    first = cs._clean(m.group(2))[:120]
                continue
            kind, t = user_text(txt)
            if kind == "user":
                first = cs._clean(t)[:120]
    for line in tail.split(b"\n"):
        if b'"ai-title"' not in line and b'"custom-title"' not in line and b'"cwd"' not in line:
            continue
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if not isinstance(o, dict):
            continue
        if o.get("type") == "ai-title" and o.get("aiTitle"):
            meta["title"] = o["aiTitle"]
        if o.get("type") == "custom-title" and o.get("customTitle"):
            meta["custom_title"] = o["customTitle"]
        if o.get("cwd"):
            meta["cwd"] = o["cwd"]
    meta["first"] = first
    _meta_cache[path] = (mt, meta)
    return meta


def recent_sessions(exclude: set[str], gui: dict) -> list[dict]:
    now = time.time()
    items = []
    for p in PROJECTS.glob("*/*.jsonl"):
        try:
            mt = p.stat().st_mtime
        except OSError:
            continue
        if now - mt <= RECENT_DAYS * 86400:
            items.append((mt, p))
    items.sort(reverse=True)
    out = []
    for mt, p in items:
        sid = p.stem
        if sid in exclude or not UUID_RE.match(sid):
            continue
        m = file_meta(str(p))
        if m.get("entry") not in ("cli", "claude-vscode") and sid not in gui:
            continue  # プラグイン等が裏で回した claude -p は出さない
        if not m.get("first") and sid not in gui:
            continue
        lt = cs.last_turn(sid)
        out.append({"sessionId": sid, "title": m.get("custom_title") or m.get("title") or m.get("first") or sid[:8],
                    "cwd": m.get("cwd", ""), "updated": mt, "entry": m.get("entry"),
                    "last_user": lt.get("user", ""), "last_assistant": lt.get("assistant", "")})
        if len(out) >= RECENT_MAX:
            break
    return out


# ---------------------------------------------------------------- 指示を送る（会話ごとに常駐する claude へ stdin で送る）

runs: dict[str, "Run"] = {}
runs_lock = threading.Lock()


def child_env() -> dict:
    env = {k: v for k, v in os.environ.items() if k not in CHILD_ENV_DROP}
    env["PATH"] = f"{HOME}/.local/bin:" + env.get("PATH", "")
    return env


IMAGE_TYPES = {"image/png", "image/jpeg", "image/gif", "image/webp"}
MAX_IMAGES = 5
MAX_IMAGE_B64 = 7_000_000      # 1枚あたり（Base64 の文字数）
MAX_SEND_BODY = 24_000_000


# 返答中に積んだ次の指示（サーバー側に持つので、窓を閉じても流れる）。キーは次の送り先の会話 ID
MAX_QUEUE = 20
MAX_QUEUE_IMAGES = 40_000_000   # 待ちに積んだ画像の合計（Base64 の文字数）
queue_lock = threading.RLock()
queues: dict[str, list[dict]] = {}
queue_notes: dict[str, str] = {}      # 自動で送れなかった理由


def queue_view(sid: str) -> list[dict]:
    with queue_lock:
        return [{"id": it["id"], "text": it["text"][:300], "images": len(it["images"])} for it in queues.get(sid, [])]


def queue_image(sid: str, iid: str, n: int) -> tuple[str, bytes] | None:
    """待ちに積んだ指示の n 枚目の画像を (media_type, 中身) で返す"""
    with queue_lock:
        r = run_for(sid)
        for it in queues.get(r.sid if r else sid, []):
            if it["id"] == iid and 0 <= n < len(it["images"]):
                im = it["images"][n]
                return im["media_type"], base64.b64decode(im["data"])
    return None


def queue_changed(sid: str) -> None:
    """待ちが変わったことを、その会話の最新の返答（の表示）に伝える"""
    r = run_for(sid)
    if r:
        r.version += 1
    notify()


def queue_rekey(src: str, dst: str) -> None:
    with queue_lock:
        if src in queues:
            queues.setdefault(dst, [])[:0] = queues.pop(src)
        if src in queue_notes:
            queue_notes[dst] = queue_notes.pop(src)


def user_line(text: str, images: list[dict] | None) -> bytes:
    """stream-json 入力の1行（画像ブロック＋本文）"""
    content: list[dict] | str = text
    if images:
        content = [{"type": "image", "source": {"type": "base64", "media_type": im["media_type"], "data": im["data"]}}
                   for im in images] + ([{"type": "text", "text": text}] if text else [])
    line = json.dumps({"type": "user", "message": {"role": "user", "content": content}}, ensure_ascii=False)
    return (line + "\n").encode("utf-8")


# 一覧の Active と同じ長さ。これだけ動きがない会話のプロセスは閉じる（VSCode でタブを閉じたのと同じ扱い）
IDLE_CLOSE_SEC = int(os.environ.get("CLAUDE_ADE_IDLE_CLOSE") or 12 * 3600)
own_pids: set[int] = set()   # この画面が起動した claude（閉じている途中のものも含む）


class Run:
    """会話1本ぶんの常駐プロセス（VSCode 拡張のタブ1つと同じ）。stream-json で入出力し、指示は stdin に1行ずつ送る。
    返答（ターン）ごとに state などを作り直し、返答が終わってもプロセスは残す"""

    def __init__(self, key: str, args: list[str], cwd: str, model: str, effort: str):
        self.key = self.sid = key
        self.cwd = cwd
        self.forked_to = ""
        self.want_model = model      # 画面で選んだもの（"" は Claude の設定に従う）
        self.want_effort = effort
        self.model = model           # 実際のモデル名（init で分かる）
        self.text = ""
        self.started = time.time()
        self.ended = 0.0
        self.partial = ""
        self.activity = "起動中"
        self.state = "idle"          # idle（返答していない）/ running / done / error / stopped
        self.error = ""
        self.result: dict | None = None
        self.version = 0
        self.alive = True
        self.stopping = False
        self.close_when_done = False
        self.last_used = time.time()
        self.file_size = -1          # 返答が終わって少し後の会話ファイルの大きさ。外で書き足されたかを見る
        self.prompt: dict | None = None   # claude からの確認待ち（許可・選択式の質問）。画面がカードにして答える
        self._stderr: list[str] = []
        self._wlock = threading.Lock()
        self._waits: dict[str, list] = {}
        self.proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, start_new_session=True, env=child_env())
        own_pids.add(self.proc.pid)
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        self.control({"subtype": "initialize"}, wait=0)

    # -- 書く
    def _write(self, data: bytes) -> bool:
        with self._wlock:
            try:
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
                return True
            except (OSError, ValueError):
                return False

    def control(self, req: dict, wait: float = 5.0) -> dict | None:
        """control_request を送る。wait 秒まで返事を待ち、response を返す（待たないときは None）"""
        rid = uuid.uuid4().hex[:12]
        slot: list = [threading.Event(), None]
        if wait:
            self._waits[rid] = slot
        line = json.dumps({"type": "control_request", "request_id": rid, "request": req}) + "\n"
        if not self._write(line.encode("utf-8")) or not wait:
            self._waits.pop(rid, None)
            return None
        slot[0].wait(wait)
        self._waits.pop(rid, None)
        return slot[1]

    def send(self, text: str, model: str, effort: str, images: list[dict] | None = None) -> None:
        """指示を1つ送り、返答を始める。モデルと effort が前と違えば先に切り替える"""
        self.text = text
        self.started = time.time()
        self.ended = 0.0
        self.partial = ""
        self.activity = "考え中"
        self.state = "running"
        self.error = ""
        self.result = None
        self.stopping = False
        self.close_when_done = False
        self.file_size = -1
        self.prompt = None
        self.last_used = time.time()
        self._stderr.clear()
        if model != self.want_model and model:
            self.control({"subtype": "set_model", "model": model})
            self.want_model = model
        if effort != self.want_effort and effort:
            # その会話だけに効く設定として渡す（settings.json には書かない）
            self.control({"subtype": "apply_flag_settings", "settings": {"effortLevel": effort}})
            self.want_effort = effort
        self._bump()
        if not self._write(user_line(text, images)):
            self.state = "error"
            self.error = "claude に指示を渡せなかった（プロセスが終わっている）"
            self.ended = time.time()
            self._bump()

    def same_opts(self, model: str, effort: str) -> bool:
        """このプロセスのまま送れるか。空（Claude の設定に従う）へ戻すのは途中で切り替えられないので立ち上げ直す"""
        return bool((model == self.want_model or model) and (effort == self.want_effort or effort))

    def stale(self) -> bool:
        """返答が終わったあと、この画面の外で会話ファイルに書き足されたか"""
        if self.file_size < 0:
            return False
        p = cs.transcript_path(self.sid)
        try:
            return bool(p) and os.path.getsize(p) != self.file_size
        except OSError:
            return True

    # -- 読む
    def _bump(self) -> None:
        self.version += 1
        notify()

    def _read_err(self) -> None:
        for raw in self.proc.stderr:
            self._stderr.append(raw.decode("utf-8", "replace").rstrip())
            del self._stderr[:-20]

    def _read(self) -> None:
        for raw in self.proc.stdout:
            try:
                o = json.loads(raw)
            except ValueError:
                continue
            if isinstance(o, dict):
                try:
                    self._on(o)
                except Exception as e:  # 1行の読み違いでプロセスごと見失わない
                    print(f"{time.strftime('%F %T')} claude-ade: 読めない行 {type(e).__name__}: {e}", file=sys.stderr)
        code = self.proc.wait()
        self.alive = False
        own_pids.discard(self.proc.pid)
        for slot in list(self._waits.values()):
            slot[0].set()
        self.prompt = None
        if self.state == "running":
            self.ended = time.time()
            self.partial = ""
            if self.stopping:
                self.state = "stopped"
            else:
                self.state = "error"
                self.error = "\n".join(self._stderr[-6:]) or f"claude が終了コード {code} で終わった"
            if queues.get(self.sid):
                queue_notes[self.sid] = "止まったので、待ちの指示は送っていない" if self.state == "stopped" \
                    else "うまくいかなかったので、待ちの指示は送っていない"
        self._bump()

    def _on(self, o: dict) -> None:
        t = o.get("type")
        if t == "control_response":
            r = o.get("response") or {}
            slot = self._waits.get(r.get("request_id") or "")
            if slot:
                slot[1] = r
                slot[0].set()
            return
        if t == "control_request":
            self._on_request(o)
            return
        if self.state != "running":
            # 待機中に claude が自分で返答を始めた（ほかのセッションからの依頼が届いたなど）
            if (t == "command_lifecycle" and o.get("state") == "started") or (t == "system" and o.get("subtype") == "init"):
                self._begin_unasked()
            else:
                return
        if t == "system" and o.get("subtype") == "init":
            sid = o.get("session_id") or ""
            if o.get("model"):
                self.model = o["model"]
            if sid and sid != self.sid and UUID_RE.match(sid):
                src = self.sid
                self.sid = self.forked_to = sid
                with runs_lock:
                    runs[sid] = self
                queue_rekey(src, sid)
                old = store.snapshot()["sessions"].get(src, {})
                # 分岐先は元と同じ題名になるので、送った指示の1行目を名前にして見分ける
                label = next((ln.strip() for ln in self.text.splitlines() if ln.strip()), "")[:60] or None
                store.remember(sid, forked_from=src, cwd=old.get("cwd"), created_by="ade", name=label)
            self._bump()
        elif t == "stream_event":
            ev = o.get("event") or {}
            et = ev.get("type")
            if et == "message_start":
                self.partial = ""
            elif et == "content_block_start":
                cb = ev.get("content_block") or {}
                kind = cb.get("type")
                if kind == "tool_use":
                    self.activity = f"{tool_label(cb.get('name', ''))} を実行中"
                elif kind == "thinking":
                    self.activity = "考え中"
                elif kind == "text":
                    self.activity = "書いている"
                self._bump()
            elif et == "content_block_delta":
                d = ev.get("delta") or {}
                if d.get("type") == "text_delta":
                    self.partial += d.get("text", "")
                    self._bump()
        elif t == "assistant":
            self.partial = ""
            self._bump()
        elif t == "user":
            self.activity = "考え中"
            self._bump()
        elif t == "result":
            self._finish(o)

    def _begin_unasked(self) -> None:
        """こちらから送っていないターンが始まった。画面を返答中にする（終わりは result で締める）"""
        self.text = ""
        self.started = self.last_used = time.time()
        self.ended = 0.0
        self.partial = ""
        self.activity = "届いた依頼に返答中"
        self.state = "running"
        self.error = ""
        self.result = None
        self.stopping = False
        self.file_size = -1
        self.prompt = None
        self._bump()

    def _on_request(self, o: dict) -> None:
        """claude からの問い合わせ。can_use_tool（許可・選択式の質問）は画面に出して答えを待つ。ほかは断る"""
        rid = str(o.get("request_id") or "")
        req = o.get("request") or {}
        if req.get("subtype") != "can_use_tool" or not rid:
            self._respond(rid, None, f"ADE では扱えない問い合わせ: {req.get('subtype')}")
            return
        name = str(req.get("tool_name") or "")
        inp = req.get("input") if isinstance(req.get("input"), dict) else {}
        p = {"id": rid, "tool": name, "label": tool_label(name), "input": inp,
             "kind": "ask" if name == "AskUserQuestion" else "perm",
             "title": str(req.get("title") or req.get("description") or ""),
             "summary": tool_summary(name, inp)[:600], "detail": tool_detail(name, inp)}
        if name == "AskUserQuestion":
            qs = []
            for q in inp.get("questions") or []:
                if not isinstance(q, dict):
                    continue
                qs.append({"question": str(q.get("question") or ""), "header": str(q.get("header") or ""),
                           "multi": bool(q.get("multiSelect")),
                           "options": [{"label": str(x.get("label") or ""), "description": str(x.get("description") or "")}
                                       for x in q.get("options") or [] if isinstance(x, dict)]})
            p["questions"] = qs
        if self.state != "running":
            self._begin_unasked()
        self.prompt = p
        self.activity = "質問の答え待ち" if p["kind"] == "ask" else f"{p['label']} の許可待ち"
        self._bump()

    def _respond(self, rid: str, response: dict | None, error: str = "") -> bool:
        body = {"subtype": "success", "request_id": rid, "response": response} if response is not None \
            else {"subtype": "error", "request_id": rid, "error": error}
        return self._write((json.dumps({"type": "control_response", "response": body}, ensure_ascii=False) + "\n").encode("utf-8"))

    def answer(self, rid: str, allow: bool, answers: dict | None = None, message: str = "") -> None:
        """確認待ちに答える。許可なら元の入力のまま（質問なら answers を足して）、拒否なら理由を添えて返す"""
        p = self.prompt
        if not p or p["id"] != rid:
            raise ApiError(409, "その確認はもう終わっている")
        if allow:
            inp = dict(p["input"])
            if p["kind"] == "ask":
                inp["answers"] = answers or {}
            res = {"behavior": "allow", "updatedInput": inp}
        else:
            res = {"behavior": "deny", "message": message or "ユーザーが拒否した"}
        if not self._respond(rid, res):
            raise ApiError(409, "claude に答えを渡せなかった（プロセスが終わっている）")
        self.prompt = None
        self.activity = "考え中"
        self._bump()

    def _finish(self, o: dict) -> None:
        """1回の返答が終わった。プロセスは残し、待ちがあれば次を送る"""
        ok = not o.get("is_error") and o.get("subtype") == "success"
        self.result = {"ok": ok, "cost": o.get("total_cost_usd"), "ms": o.get("duration_ms"),
                       "turns": o.get("num_turns"), "text": "" if ok else str(o.get("result") or o.get("subtype"))}
        self.ended = self.last_used = time.time()
        self.partial = ""
        self.prompt = None
        if self.stopping:
            self.state = "stopped"
        elif ok:
            self.state = "done"
        else:
            self.state = "error"
            self.error = self.result["text"] or "\n".join(self._stderr[-6:])
        self.stopping = False
        self._bump()
        threading.Timer(2.0, self._note_size, args=(self.ended,)).start()
        if self.state == "done":
            drain(self.sid)
        elif queues.get(self.sid):
            queue_notes[self.sid] = "止まったので、待ちの指示は送っていない" if self.state == "stopped" \
                else "うまくいかなかったので、待ちの指示は送っていない"
            self._bump()
        if self.close_when_done and self.state != "running" and not queues.get(self.sid):
            self.close()

    def _note_size(self, ended: float) -> None:
        if self.state == "running" or self.ended != ended:
            return
        p = cs.transcript_path(self.sid)
        try:
            self.file_size = os.path.getsize(p) if p else -1
        except OSError:
            self.file_size = -1

    # -- 止める・閉じる
    def stop(self) -> None:
        """返答だけ止める（VSCode の停止と同じ interrupt）。プロセスは残す。返事が無ければプロセスごと止める"""
        if self.state != "running" or not self.alive:
            return
        self.stopping = True
        self.activity = "止めている"
        if self.prompt:  # 確認待ちのまま止めるときは、先に拒否を返す（返さないと claude が待ち続ける）
            self._respond(self.prompt["id"], {"behavior": "deny", "message": "ユーザーが止めた", "interrupt": True})
            self.prompt = None
        self._bump()
        self.control({"subtype": "interrupt"}, wait=0)

        def fallback() -> None:
            if self.state == "running" and self.stopping and self.alive:
                self.kill()

        threading.Timer(8.0, fallback).start()

    def close(self) -> None:
        """プロセスを閉じる（stdin を閉じると claude は自分で終わる）。返答中なら返答も止める"""
        if not self.alive:
            return
        if self.state == "running":
            self.stopping = True
            self.kill()
            return
        with self._wlock:
            try:
                self.proc.stdin.close()
            except OSError:
                pass

    def kill(self) -> None:
        def run() -> None:
            for sig, wait in ((signal.SIGINT, 3), (signal.SIGTERM, 3), (signal.SIGKILL, 0)):
                try:
                    os.killpg(self.proc.pid, sig)
                except ProcessLookupError:
                    return
                end = time.time() + wait
                while time.time() < end:
                    if self.proc.poll() is not None:
                        return
                    time.sleep(0.1)

        threading.Thread(target=run, daemon=True).start()

    def brief(self) -> dict:
        return {"sid": self.sid, "key": self.key, "state": self.state, "activity": self.activity,
                "partial": self.partial, "error": self.error, "started": self.started, "ended": self.ended,
                "model": self.model, "forked_to": self.forked_to, "result": self.result, "version": self.version,
                "alive": self.alive, "prompt": self.prompt,
                "queue": queue_view(self.sid), "queue_note": queue_notes.get(self.sid, "")}


def run_for(sid: str) -> Run | None:
    with runs_lock:
        return runs.get(sid)


def run_for_view(sid: str) -> Run | None:
    """そのセッションの画面に出す返答。分岐して終わった返答は、分岐元の画面には出さない。まだ何も返していないものも出さない"""
    r = run_for(sid)
    if r and ((r.forked_to and r.sid != sid and r.state != "running") or r.state == "idle"):
        return None
    return r


def running_ids() -> set[str]:
    with runs_lock:
        return {k for k, r in runs.items() if r.state == "running"}


def alive_runs() -> list[Run]:
    with runs_lock:
        return list({id(r): r for r in runs.values() if r.alive}.values())


def reap_idle() -> None:
    """動きがないまま IDLE_CLOSE_SEC たった会話のプロセスを閉じる（一覧の Archive に落ちるのと同じ時刻）"""
    while True:
        time.sleep(60)
        now = time.time()
        for r in alive_runs():
            if r.state != "running" and not queues.get(r.sid) and now - r.last_used > IDLE_CLOSE_SEC:
                r.close()


def base_args(model: str, effort: str) -> list[str]:
    # VSCode 拡張と同じ起動の仕方（-p は付けず、stream-json の入出力で常駐させる）
    # 許可確認と選択式の質問（AskUserQuestion）は stdin/stdout の control_request で受け取り、画面で答える
    a = [CLAUDE_BIN, "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
         "--include-partial-messages", "--permission-prompt-tool", "stdio"]
    if model:
        a += ["--model", model]
    if effort:
        a += ["--effort", effort]
    return a


def live_sessions() -> dict[str, dict]:
    return {s["sessionId"]: s for s in cs.collect()["sessions"] if s.get("sessionId")}


class ApiError(Exception):
    def __init__(self, code: int, msg: str):
        super().__init__(msg)
        self.code = code


def check_opts(body: dict) -> tuple[str, str, str, list[dict]]:
    text = str(body.get("text") or "").strip()
    model = str(body.get("model") or "")
    effort = str(body.get("effort") or "")
    raw = body.get("images") or []
    if not isinstance(raw, list) or len(raw) > MAX_IMAGES:
        raise ApiError(400, f"画像は{MAX_IMAGES}枚まで")
    images: list[dict] = []
    for im in raw:
        mt = str(im.get("media_type") or "") if isinstance(im, dict) else ""
        data = im.get("data") if isinstance(im, dict) else None
        if mt not in IMAGE_TYPES or not isinstance(data, str) or not data or len(data) > MAX_IMAGE_B64 \
                or not re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", data):
            raise ApiError(400, "画像の形式がおかしい（png・jpeg・gif・webp、1枚 5MB まで）")
        images.append({"media_type": mt, "data": data})
    if not text and not images:
        raise ApiError(400, "指示が空")
    if len(text) > 200_000:
        raise ApiError(400, "指示が長すぎる")
    if model not in MODELS or effort not in EFFORTS:
        raise ApiError(400, "モデルか effort の指定がおかしい")
    return text, model, effort, images


def others_holding(sid: str) -> list[dict]:
    """この画面のプロセス以外で、その会話を開いているセッション（VSCode・ターミナル・ほかの claude）"""
    return [x for x in cs.collect()["sessions"] if x.get("sessionId") == sid and x.get("pid") not in own_pids]


# ---------------------------------------------------------------- 子セッション（claude --bg）に直接送る
# claude --bg の子は自分の画面（TUI）を持つ別プロセスで、--resume で開くと分岐になる。
# `claude attach <job>` を擬似端末で開き、入力欄に貼り付けて Enter を押してから離れる。
# 子から見るとユーザー本人の入力（origin: human）になり、作業中なら子の側のキューに入る。
# 確認待ち（許可・選択式の質問）のときに Enter を押すと、その確認に「はい」で答えてしまうので送らない。
ATTACH_READY_MAX = 12.0     # 子の画面が出るまで待つ上限（秒）
ATTACH_CONFIRM_MAX = 8.0    # 子の会話ファイルに届いたと分かるまで待つ上限（秒）
_PROMPT_MARKS = ("Esc to cancel", "Do you want to proceed", "Would you like to proceed", "Enter to select",
                 "Enter to confirm", "Tab to amend")
_ansi_re = re.compile(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]")
attach_lock = threading.Lock()


def bg_holder(sid: str) -> dict | None:
    """その会話を開いている claude --bg の子（ADE 以外）。無ければ None"""
    for x in others_holding(sid):
        if x.get("kind") == "bg" and x.get("pid"):
            return x
    return None


def session_status(pid: int) -> str:
    try:
        return str(json.loads((HOME / ".claude" / "sessions" / f"{int(pid)}.json").read_text()).get("status") or "")
    except (OSError, ValueError):
        return ""


def _delivered(path: Path, start: int, needle: str) -> bool:
    """子の会話ファイルの start 以降に、needle で始まる指示（直接の発言か作業中のキュー）が書かれたか"""
    try:
        with open(path, "rb") as f:
            f.seek(start)
            chunk = f.read()
    except OSError:
        return False
    for line in chunk.split(b"\n"):
        if not line.strip():
            continue
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if o.get("type") == "user" and not o.get("isMeta"):
            c = (o.get("message") or {}).get("content")
        elif o.get("type") == "attachment" and (o.get("attachment") or {}).get("type") == "queued_command":
            c = o["attachment"].get("prompt")
        elif o.get("type") == "queue-operation" and o.get("operation") == "enqueue":
            # 作業中に打ち込んだ分は、まず子のキューに入った記録が書かれる（本文の行は子が読み込んだときに書かれる）
            c = o.get("content")
        else:
            continue
        txt = c if isinstance(c, str) else "\n".join(
            b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")
        if needle in (txt or ""):
            return True
    return False


def attach_send(holder: dict, sid: str, text: str) -> None:
    import pty
    import select
    import fcntl
    import struct
    import termios
    pid = int(holder["pid"])
    job = sid[:8]
    if not (HOME / ".claude" / "jobs" / job).is_dir():
        raise ApiError(409, "子セッションのジョブが見つからない")
    if session_status(pid) == "waiting":
        raise ApiError(409, "子セッションが確認待ち。ターミナルで claude attach " + job + " を開いて答えて")
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    path = Path(path)
    start = path.stat().st_size
    # 端末の制御文字は貼り付けの区切りを壊すので落とす（改行とタブは残す）
    body = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", text.replace("\r\n", "\n").replace("\r", "\n")).strip()
    if not body:
        raise ApiError(400, "送る文字が空")
    needle = next((ln.strip() for ln in body.split("\n") if ln.strip()), "")[:40]
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))
    env = {**child_env(), "TERM": "xterm-256color"}
    cwd = holder.get("cwd") if os.path.isdir(str(holder.get("cwd") or "")) else str(HOME)
    proc = subprocess.Popen([CLAUDE_BIN, "attach", job], stdin=slave, stdout=slave, stderr=slave, cwd=cwd,
                            env=env, start_new_session=True)
    os.close(slave)
    buf = bytearray()

    def pump(sec: float, ready: bool = False) -> None:
        """sec 秒読む。ready なら入力欄（❯）が見えてから、静かになる（0.4秒）か1.5秒たった時点で戻る。
        作業中の子は回転する印でずっと書き続けるので、静かになるのだけを待つと上限まで待ってしまう"""
        end = time.time() + sec
        last = time.time()
        seen = 0.0
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.1)
            if r:
                try:
                    d = os.read(master, 65536)
                except OSError:
                    return
                if not d:
                    return
                buf.extend(d)
                last = time.time()
                if ready and not seen and "❯" in buf.decode("utf-8", "replace"):
                    seen = time.time()
            if ready and seen and (time.time() - last >= 0.4 or time.time() - seen >= 1.5):
                return
            if proc.poll() is not None:
                return

    try:
        pump(ATTACH_READY_MAX, ready=True)
        if proc.poll() is not None:
            raise ApiError(502, "子セッションの画面を開けなかった")
        screen = _ansi_re.sub("", buf.decode("utf-8", "replace"))
        if "❯" not in screen:
            raise ApiError(502, "子セッションの入力欄が見つからなかった")
        if session_status(pid) == "waiting" or any(m in screen for m in _PROMPT_MARKS):
            raise ApiError(409, "子セッションが確認待ち。ターミナルで claude attach " + job + " を開いて答えて")
        os.write(master, b"\x1b[200~" + body.encode() + b"\x1b[201~")
        pump(0.5)
        os.write(master, b"\r")
        end = time.time() + ATTACH_CONFIRM_MAX
        while time.time() < end:
            pump(0.4)
            if _delivered(path, start, needle):
                return
        raise ApiError(502, "子セッションに届いたか確かめられなかった（子の画面を確認して）")
    finally:
        # 離れるだけ。子のプロセスは止まらない
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except (subprocess.TimeoutExpired, OSError):
            try:
                proc.kill()
            except OSError:
                pass
        try:
            os.close(master)
        except OSError:
            pass


def start_send(sid: str, text: str, model: str, effort: str, images: list[dict]) -> str:
    """会話 sid に指示を送り始める。この画面のプロセスが残っていればそこへ送る（VSCode のタブと同じ）。
    無ければ起動する。ほかで開いている会話は分岐させる。戻り値は resume か fork"""
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    r = run_for(sid)
    mine = r if r and r.alive and r.sid == sid and r.state != "running" else None
    others = others_holding(sid)
    if mine and (others or mine.stale() or not mine.same_opts(model, effort)):
        # ほかで開かれた・外で書き足された・設定を Claude の既定に戻す → このプロセスの記憶は使わず読み直す
        mine.close()
        mine = None
    if mine:
        mine.send(text, model, effort, images)
        return "resume"
    mode = "resume"
    if others:
        if any(x.get("status") == "busy" for x in others):
            raise ApiError(409, "VSCode かターミナルで作業中。終わってから送って")
        mode = "fork"
    cwd = (others[0] if others else {}).get("cwd") or (r.cwd if r else "") or file_meta(path).get("cwd") or str(HOME)
    if not os.path.isdir(cwd):
        cwd = str(HOME)
    args = base_args(model, effort) + ["--resume", sid] + (["--fork-session"] if mode == "fork" else [])
    run = Run(sid, args, cwd, model, effort)
    with runs_lock:
        runs[sid] = run
    run.send(text, model, effort, images)
    store.remember(sid, cwd=cwd)
    return mode


def drain(sid: str) -> None:
    """待ちの先頭を送る。返答中なら何もしない。送れなかったら先頭に戻して理由を残す"""
    with queue_lock:
        q = queues.get(sid)
        r = run_for(sid)
        if not q or (r and r.state == "running"):
            return
        it = q.pop(0)
        if not q:
            queues.pop(sid, None)
        queue_notes.pop(sid, None)
        try:
            start_send(sid, it["text"], it["model"], it["effort"], it["images"])
        except ApiError as e:
            queues.setdefault(sid, []).insert(0, it)
            queue_notes[sid] = f"待ちの指示を送れなかった: {e}"
        queue_changed(sid)


def api_send(body: dict) -> dict:
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    text, model, effort, images = check_opts(body)
    holder = bg_holder(sid)
    if holder:
        # claude --bg の子は分岐させず、子の画面に直接打ち込む（モデル・effort は子の設定のまま）
        if images:
            raise ApiError(400, "子セッションには画像を送れない")
        if not attach_lock.acquire(timeout=20):
            raise ApiError(409, "ほかの子セッションへの送信中。少し待って")
        try:
            attach_send(holder, sid, text)
        finally:
            attach_lock.release()
        return {"ok": True, "mode": "attach"}
    with queue_lock:
        r = run_for(sid)
        if r and r.state == "running":
            # 返答中は待ちに積む。分岐した返答なら分岐先の会話に続ける
            key = r.sid
            q = queues.setdefault(key, [])
            if len(q) >= MAX_QUEUE:
                raise ApiError(409, f"待ちは{MAX_QUEUE}件まで")
            if sum(len(im["data"]) for it in q for im in it["images"]) + sum(len(im["data"]) for im in images) > MAX_QUEUE_IMAGES:
                raise ApiError(409, "待ちの画像が多すぎる。先に流れるのを待って")
            q.append({"id": uuid.uuid4().hex[:12], "text": text, "model": model, "effort": effort, "images": images})
            queue_notes.pop(key, None)
            queue_changed(key)
            return {"ok": True, "queued": True, "queue": queue_view(key)}
        mode = start_send(sid, text, model, effort, images)
    return {"ok": True, "mode": mode}


def api_queue(body: dict) -> dict:
    """待ちの操作: remove（1件消す）・clear（全部消す）・resume（止まっていた待ちを送り始める）"""
    sid = str(body.get("sid") or "")
    act = str(body.get("act") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    with queue_lock:
        r = run_for(sid)
        key = r.sid if r else sid
        if act == "remove":
            iid = str(body.get("id") or "")
            q = queues.get(key, [])
            q[:] = [it for it in q if it["id"] != iid]
            if not q:
                queues.pop(key, None)
                queue_notes.pop(key, None)
        elif act == "clear":
            queues.pop(key, None)
            queue_notes.pop(key, None)
        elif act == "resume":
            if r and r.state == "running":
                raise ApiError(409, "まだ返答中")
            queue_changed(key)
            drain(key)
        else:
            raise ApiError(400, "操作がおかしい")
        queue_changed(key)
        return {"ok": True, "queue": queue_view(key)}


def api_new(body: dict) -> dict:
    text, model, effort, images = check_opts(body)
    cwd = os.path.realpath(os.path.expanduser(str(body.get("cwd") or "").strip() or default_folder()))
    if not os.path.isdir(cwd):
        raise ApiError(400, f"フォルダが無い: {cwd}")
    name = str(body.get("name") or "").strip()[:80]
    sid = str(uuid.uuid4())
    args = base_args(model, effort) + ["--session-id", sid] + (["--name", name] if name else [])
    store.remember(sid, cwd=cwd, name=name or None, created_by="ade")
    store.touch_folder(cwd)
    run = Run(sid, args, cwd, model, effort)
    with runs_lock:
        runs[sid] = run
    run.send(text, model, effort, images)
    return {"ok": True, "sid": sid}


BTW_TIMEOUT = 120
BTW_MODEL = "sonnet"
BTW_EFFORT = "medium"
BTW_CONTEXT_CHARS = 30_000   # 会話の抜粋に使う文字数（新しい側から集める）。0 にすると会話全体を読み込ませる（重い）
BTW_NOTE = "これは脇道の質問。ツールは使えない。渡された会話の抜粋の中身だけで、短く答える。抜粋に無いことは、無いと言う。"
BTW_NOTE_FULL = "これは脇道の質問。ツールは使えない。この会話の中身だけで、短く答える。"


def _lines_backward(path: str, max_bytes: int = 150_000_000, block: int = 4_000_000):
    """会話ファイルを後ろから1行ずつ返す。読む量は max_bytes まで。最後に（行, 先頭まで読み切ったか）は返さず、
    読み切れなかったときは最後の行の後に None を1つ返す"""
    with open(path, "rb") as f:
        pos = f.seek(0, 2)
        carry = b""
        scanned = 0
        while pos > 0 and scanned < max_bytes:
            n = min(block, pos)
            pos -= n
            f.seek(pos)
            parts = (f.read(n) + carry).split(b"\n")
            scanned += n
            carry = parts[0]
            for ln in reversed(parts[1:]):
                yield ln
        if pos == 0:
            yield carry
        else:
            yield None


def _excerpt_line(e: dict) -> str:
    k = e.get("k")
    if k == "user":
        t = "[ユーザー] " + str(e.get("text") or "")
    elif k == "say":
        t = "[アシスタント] " + str(e.get("text") or "")
    elif k == "tool":
        t = f"[ツール] {e.get('name') or ''} {e.get('sum') or ''}"
    elif k == "command":
        t = "[コマンド] " + str(e.get("text") or "")
    elif k == "divider":
        t = "（会話を圧縮した）"
    else:
        return ""
    t = t.strip()
    return t[:3000] + "…（長いので略）" if len(t) > 3000 else t


def btw_excerpt(path: str, budget: int) -> str:
    """/btw に渡す会話の抜粋。会話ファイルを後ろから読み、発言（user・assistant の本文）とツール呼び出しの
    1行要約を、新しい側から budget 文字ぶん集める。ツールの結果は入れない。古い部分を省いたときは、
    最初の指示と、直近の圧縮の要約を頭に付ける"""
    out: list[str] = []
    used = 0
    cut = False
    summary = ""
    for ln in _lines_backward(path):
        if ln is None:          # 読む量の上限で打ち切った
            cut = True
            break
        if not ln.strip() or len(ln) > 6_000_000:
            continue
        if cut:                 # 抜粋は集め終わった。あとは圧縮の要約を探すだけ
            if b'"isCompactSummary":true' in ln:
                summary = _compact_summary(ln)
                break
            continue
        if b'"isCompactSummary":true' in ln:
            summary = _compact_summary(ln)
        for e in reversed(parse_chunk(ln, {})):
            t = _excerpt_line(e)
            if not t:
                continue
            if out and used + len(t) > budget:
                cut = True
                break
            out.append(t)
            used += len(t) + 2
    out.reverse()
    head: list[str] = []
    if cut:
        first = file_meta(path).get("first") or ""
        if first:
            head.append("[最初の指示] " + first)
        if summary.strip():
            head.append("[圧縮された要約] " + summary.strip()[:5000])
        head.append("（これより古い発言は省いてある）")
    return "\n\n".join(head + out)


def _compact_summary(raw: bytes) -> str:
    try:
        o = json.loads(raw)
    except ValueError:
        return ""
    c = (o.get("message") or {}).get("content")
    return c if isinstance(c, str) else "\n".join(
        b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")


def api_btw(body: dict) -> dict:
    """/btw 相当。この会話の中身だけで答える脇道の質問。会話には書き足さず、ツールも使わせない。
    claude -p では /btw が使えないので、別の呼び出しで答えさせる。会話ファイルから新しい側の抜粋を作って
    渡し（BTW_CONTEXT_CHARS）、モデルと effort は固定（BTW_MODEL・BTW_EFFORT）。返答中の会話にも割り込まない"""
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    text = str(body.get("text") or "").strip()
    if not text:
        raise ApiError(400, "質問が空")
    if len(text) > 20_000:
        raise ApiError(400, "質問が長すぎる")
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    live = live_sessions().get(sid)
    cwd = (live or {}).get("cwd") or file_meta(path).get("cwd") or str(HOME)
    if not os.path.isdir(cwd):
        cwd = str(HOME)
    # --tools "" は組み込みのツールを外すだけで、MCP のツール（Playwright・claude.ai のコネクタなど）は残る。
    # 残ると約5万トークン上乗せされ、使われる恐れもあるので、MCP・スキル・設定（フックと CLAUDE.md の読み込み）も切る
    base = [CLAUDE_BIN, "-p", "--output-format", "json", "--no-session-persistence", "--tools", "",
            "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", ""]
    tail = ["--model", BTW_MODEL, "--effort", BTW_EFFORT]
    if BTW_CONTEXT_CHARS > 0:
        args = base + ["--append-system-prompt", BTW_NOTE] + tail
        prompt = f"次は、会話の新しい部分の抜粋。\n\n{btw_excerpt(path, BTW_CONTEXT_CHARS)}\n\n---\n{text}"
    else:
        args = base + ["--resume", sid, "--fork-session", "--append-system-prompt", BTW_NOTE_FULL] + tail
        prompt = text
    # 自動メモリ（作業フォルダごとの MEMORY.md）も --setting-sources では切れず、約1万トークン上乗せされるので環境変数で切る
    env = {**child_env(), "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}
    proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, start_new_session=True, env=env)
    try:
        out, err = proc.communicate(prompt.encode(), timeout=BTW_TIMEOUT)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        proc.communicate()
        raise ApiError(504, "答えが返ってこなかった")
    try:
        o = json.loads(out)
    except ValueError:
        o = None
    if not isinstance(o, dict) or o.get("is_error") or not isinstance(o.get("result"), str):
        why = o.get("result") if isinstance(o, dict) and isinstance(o.get("result"), str) else ""
        if not why:
            lines = err.decode("utf-8", "replace").strip().splitlines()
            why = lines[-1] if lines else ""
        raise ApiError(502, f"答えを取れなかった: {why}"[:240])
    return {"ok": True, "answer": o["result"].strip()}


def api_answer(body: dict) -> dict:
    """claude からの確認（許可・選択式の質問）に答える"""
    sid = str(body.get("sid") or "")
    r = run_for(sid) if UUID_RE.match(sid) else None
    if not r or not r.prompt:
        raise ApiError(409, "確認待ちではない")
    answers = body.get("answers") if isinstance(body.get("answers"), dict) else {}
    answers = {str(k)[:2000]: str(v)[:4000] for k, v in list(answers.items())[:20]}
    r.answer(str(body.get("id") or ""), bool(body.get("allow")), answers, str(body.get("message") or "")[:2000])
    return {"ok": True}


def api_stop(body: dict) -> dict:
    r = run_for(str(body.get("sid") or ""))
    if not r or r.state != "running":
        raise ApiError(409, "返答中ではない")
    r.stop()
    return {"ok": True}


def api_rename(body: dict) -> dict:
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    store.remember(sid, name=str(body.get("name") or "").strip()[:80])
    return {"ok": True}


# ---------------------------------------------------------------- アカウントと使用量（5時間・7日）

USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
USAGE_TTL = 60
_usage_lock = threading.Lock()
_usage_cache: tuple[float, dict | None] = (0.0, None)


def account_email() -> str:
    try:
        d = json.loads((HOME / ".claude.json").read_text(encoding="utf-8"))
        return str((d.get("oauthAccount") or {}).get("emailAddress") or "")
    except (OSError, ValueError):
        return ""


def claude_default_model() -> str:
    """claude 側の設定（settings.json の model）。ADE で「Claude の設定に従う」を選んだときに効く"""
    try:
        d = json.loads((HOME / ".claude" / "settings.json").read_text(encoding="utf-8"))
        m = d.get("model")
        return m if isinstance(m, str) and len(m) <= 60 else ""
    except (OSError, ValueError):
        return ""


def claude_default_effort() -> str:
    """claude 側の設定（settings.json の effortLevel）"""
    try:
        d = json.loads((HOME / ".claude" / "settings.json").read_text(encoding="utf-8"))
        e = d.get("effortLevel")
        return e if isinstance(e, str) and e in EFFORTS else ""
    except (OSError, ValueError):
        return ""


def api_usage(force: bool = False) -> dict:
    """claude.ai の使用量。トークンは読むだけで、画面にもログにも出さない"""
    global _usage_cache
    with _usage_lock:
        at, cached = _usage_cache
        if cached is not None and not force and time.time() - at < USAGE_TTL:
            return cached
    out: dict = {"email": account_email(), "claude_model": claude_default_model(),
                 "claude_effort": claude_default_effort(), "five_hour": None, "seven_day": None}
    try:
        cred = json.loads((HOME / ".claude" / ".credentials.json").read_text(encoding="utf-8"))
        tok = (cred.get("claudeAiOauth") or {}).get("accessToken")
        if tok:
            req = urllib.request.Request(USAGE_URL, headers={"Authorization": f"Bearer {tok}",
                                                             "anthropic-beta": "oauth-2025-04-20"})
            with urllib.request.urlopen(req, timeout=8) as r:
                d = json.loads(r.read().decode("utf-8"))
            for k in ("five_hour", "seven_day"):
                v = d.get(k) or {}
                if v.get("utilization") is not None:
                    out[k] = {"pct": float(v["utilization"]), "resets_at": v.get("resets_at") or ""}
    except Exception:  # noqa: BLE001  取れないときはバーを空にするだけ
        out["error"] = True
    with _usage_lock:
        _usage_cache = (time.time(), out)
    return out


class Login:
    """claude auth login を裏で動かす。ブラウザで開く URL は BROWSER に渡す小さなスクリプトで受け取る"""

    def __init__(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="claude-ade-login-"))
        url_file = self.dir / "url"
        opener = self.dir / "browser.sh"
        opener.write_text('#!/bin/sh\nprintf "%s\\n" "$1" > "$ADE_LOGIN_URL"\n', encoding="utf-8")
        os.chmod(opener, 0o700)
        self.url_file = url_file
        self.manual = ""
        self.state = "waiting"
        self.started = time.time()
        env = child_env()
        env["BROWSER"] = str(opener)
        env["ADE_LOGIN_URL"] = str(url_file)
        self.proc = subprocess.Popen([CLAUDE_BIN, "auth", "login"], cwd=str(HOME), env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     start_new_session=True)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        assert self.proc.stdout
        for raw in self.proc.stdout:
            m = re.search(r"https://\S+", raw.decode("utf-8", "replace"))
            if m and not self.manual:
                self.manual = m.group(0)
        code = self.proc.wait()
        self.state = "done" if code == 0 else ("failed" if self.state == "waiting" else self.state)
        global _usage_cache
        with _usage_lock:
            _usage_cache = (0.0, None)
        shutil.rmtree(self.dir, ignore_errors=True)
        notify()

    def auto_url(self) -> str:
        try:
            return self.url_file.read_text(encoding="utf-8").strip()
        except OSError:
            return ""

    def send_code(self, code: str) -> None:
        if self.proc.poll() is not None or not self.proc.stdin:
            raise ApiError(409, "ログインはもう終わっている")
        self.proc.stdin.write((code.strip() + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def cancel(self) -> None:
        if self.proc.poll() is None:
            self.state = "cancelled"
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


login: Login | None = None
_login_lock = threading.Lock()


def api_login(body: dict) -> dict:
    global login
    with _login_lock:
        if login:
            login.cancel()
        login = Login()
        cur = login
    deadline = time.time() + 15
    while time.time() < deadline and not cur.auto_url() and cur.proc.poll() is None:
        time.sleep(0.1)
    # 手で貼る用の URL も出るまで少し待つ
    end = time.time() + 1
    while time.time() < end and not cur.manual and cur.proc.poll() is None:
        time.sleep(0.1)
    url = cur.auto_url() or cur.manual
    if not url:
        cur.cancel()
        raise ApiError(500, "ログインの画面を開けなかった")
    return {"url": url, "manual": cur.manual}


def api_login_code(body: dict) -> dict:
    code = str(body.get("code") or "").strip()
    if not code or len(code) > 500:
        raise ApiError(400, "コードがおかしい")
    if not login:
        raise ApiError(409, "ログインを始めていない")
    login.send_code(code)
    return {"ok": True}


def api_login_cancel(body: dict) -> dict:
    if login:
        login.cancel()
    return {"ok": True}


def login_status() -> dict:
    if not login:
        return {"state": "none"}
    return {"state": login.state, "email": account_email() if login.state == "done" else ""}


def api_archive(body: dict) -> dict:
    """開いているセッションを一覧の Archive に移す。VSCode などのプロセスはそのまま（画面の上だけ）。
    起動し直したら別のプロセスになるので、覚えた pid と違えば Active に戻る。
    この画面のプロセスは、タブを閉じたのと同じに閉じる（返答中なら返答が終わってから）"""
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    if body.get("archived"):
        r = run_for(sid)
        if r and r.alive and r.sid == sid:
            store.remember(sid, archived_pid=r.proc.pid)
            if r.state == "running" or queues.get(sid):
                r.close_when_done = True
            else:
                # claude は終わるときに会話ファイルへ書くので、終わるのを待ってから返す
                # （画面はこの返事の後の時刻で Archive に入れるので、その書き込みで Active に戻らない）
                r.close()
                end = time.time() + 10
                while r.alive and time.time() < end:
                    time.sleep(0.1)
            return {"ok": True, "closing": True}
        live = live_sessions().get(sid)
        if not live or not live.get("pid"):
            raise ApiError(409, "開いているセッションではない")
        store.remember(sid, archived_pid=int(live["pid"]))
    else:
        store.remember(sid, archived_pid="")
    return {"ok": True}


def _forget_path(sid: str) -> None:
    cs._path_cache.pop(sid, None)


def api_delete(body: dict) -> dict:
    """閉じた会話を一覧から消す。会話ファイルは消さずに TRASH/<sid>/ へ移し、元の場所を meta.json に残す。
    開いているセッションと返答中の会話は、プロセスが同じファイルに書き続けるので断る"""
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    if sid in running_ids():
        raise ApiError(409, "返答中は削除できない。止めてから")
    r = run_for(sid)
    if r and r.alive and r.sid == sid:  # この画面のプロセスは閉じてから消す
        r.close()
        end = time.time() + 10
        while r.alive and time.time() < end:
            time.sleep(0.1)
    if others_holding(sid):
        raise ApiError(409, "開いているセッションは削除できない。閉じてから")
    srcs = [p for p in PROJECTS.glob(f"*/{sid}.jsonl") if p.is_file()]
    if not srcs:
        raise ApiError(404, "会話ファイルが見つからない")
    dest = TRASH / sid
    if dest.exists():  # 前に消して手で戻した残り。上書きせず脇へ
        dest.rename(dest.with_name(f"{sid}.{int(time.time())}"))
    dest.mkdir(parents=True)
    os.chmod(dest, 0o700)
    moved = []
    for i, p in enumerate(srcs):
        box = dest / str(i)
        box.mkdir()
        for src in (p, p.with_suffix("")):  # <sid>.jsonl と、横の <sid>/（サブエージェント・ツール結果）
            if src.exists():
                shutil.move(str(src), str(box / src.name))
                moved.append({"from": str(src), "to": str(box / src.name)})
    state = store.forget(sid)
    (dest / "meta.json").write_text(json.dumps({"sid": sid, "deleted": time.time(), "moved": moved, "state": state},
                                               ensure_ascii=False, indent=1), encoding="utf-8")
    _forget_path(sid)
    return {"ok": True}


def api_restore(body: dict) -> dict:
    """api_delete で移した会話を元の場所に戻す"""
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    dest = TRASH / sid
    try:
        meta = json.loads((dest / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise ApiError(404, "ゴミ箱に無い") from None
    moved = meta.get("moved") or []
    for m in moved:
        if Path(m["from"]).exists():
            raise ApiError(409, "同じ会話がもう元の場所にある")
    for m in moved:
        src, to = Path(m["to"]), Path(m["from"])
        if not src.resolve().is_relative_to(dest.resolve()) or not to.resolve().is_relative_to(PROJECTS.resolve()):
            raise ApiError(400, "戻し先がおかしい")
    for m in moved:
        shutil.move(m["to"], m["from"])
    if meta.get("state"):
        store.remember(sid, **meta["state"])
    shutil.rmtree(dest)
    _forget_path(sid)
    return {"ok": True}


def default_folder() -> str:
    proj = HOME / "project"
    return str(proj if proj.is_dir() else HOME)


def folders() -> list[str]:
    """新しい会話の候補。~/project とその配下、よく使うフォルダ（会話が2つ以上、または ADE で選んだもの）。
    並びは ~/project を先頭に、あとは会話の多い順 → 最近 ADE で選んだ順 → 名前順"""
    pay = sessions_payload()
    mru = [p for p in store.snapshot()["folders"] if os.path.isdir(p)]
    count: dict[str, int] = {}
    for s in pay["live"] + pay["recent"]:
        c = s.get("cwd") or ""
        if c:
            count[c] = count.get(c, 0) + 1
    base = default_folder()
    under: set[str] = set()
    proj = HOME / "project"
    if proj.is_dir():
        for d in proj.iterdir():
            if not d.name.startswith(".") and d.is_dir():
                under.add(str(d))
        for d in proj.glob("*/*/.git"):
            under.add(str(d.parent))
    cand = set(under) | set(mru) | {c for c, n in count.items() if n >= 2}
    home = str(HOME)
    cand = {c for c in cand if c not in (base, home) and os.path.isdir(c)
            and (c.startswith(home + "/") or not re.match(r"/(var/)?tmp(/|$)", c))}
    rank = {p: i for i, p in enumerate(mru)}
    out = sorted(cand, key=lambda c: (-count.get(c, 0), rank.get(c, len(rank)), c))
    return ([base] + out)[:80]


# ---------------------------------------------------------------- 親子（サブエージェント・子セッション）

SUB_RE = re.compile(r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})~(a[0-9a-f]{6,40})$")
SUB_MAX = 30          # 1つの会話にぶら下げるサブエージェントの数（新しい順）
SUB_RUNNING_SEC = 600  # 終わった印が無く、これより最近まで書かれていたら動いている扱い
_sub_cache: dict[str, tuple[float, float, list[dict]]] = {}   # フォルダ -> (フォルダの更新時刻, 読んだ時刻, 一覧)


def view_path(sel: str) -> str | None:
    """画面で選んでいるものの会話ファイル。会話は ID、サブエージェントは「親の ID~agentId」"""
    if UUID_RE.match(sel):
        return cs.transcript_path(sel)
    m = SUB_RE.match(sel)
    if not m:
        return None
    parent = cs.transcript_path(m.group(1))
    if not parent:
        return None
    p = os.path.join(parent[:-len(".jsonl")], "subagents", f"agent-{m.group(2)}.jsonl")
    return p if os.path.isfile(p) else None


def subagents_of(sid: str) -> list[dict]:
    """会話 sid が Agent ツールで起動したサブエージェント（新しい順に SUB_MAX 件）"""
    p = cs.transcript_path(sid)
    if not p:
        return []
    d = os.path.join(p[:-len(".jsonl")], "subagents")
    try:
        mt = os.stat(d).st_mtime
    except OSError:
        return []
    now = time.time()
    hit = _sub_cache.get(d)
    if hit and hit[0] == mt and now - hit[1] < 3:   # 動いているかは書き込みの時刻で決まるので、少しずつ読み直す
        return hit[2]
    out = []
    for f in os.listdir(d):
        if not f.endswith(".jsonl") or not f.startswith("agent-"):
            continue
        aid = f[len("agent-"):-len(".jsonl")]
        if not re.fullmatch(r"a[0-9a-f]{6,40}", aid):
            continue
        try:
            fmt = os.stat(os.path.join(d, f)).st_mtime
        except OSError:
            continue
        meta = {}
        try:
            meta = json.loads(Path(d, f"agent-{aid}.meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        done = bool(meta.get("finished"))
        out.append({"id": aid, "sel": f"{sid}~{aid}", "desc": str(meta.get("description") or aid)[:120],
                    "type": str(meta.get("agentType") or ""), "model": str(meta.get("model") or ""),
                    "running": not done and now - fmt < SUB_RUNNING_SEC, "updated": fmt})
    out.sort(key=lambda x: -x["updated"])
    out = out[:SUB_MAX]
    _sub_cache[d] = (mt, now, out)
    return out


# 子セッション（claude --bg・team スキルの spawn.sh）の親は、子の側には残らないので、親の会話に残る起動コマンドから引く
_spawn_cache: dict[str, tuple[int, list[str]]] = {}   # 会話ファイル -> (読んだ位置, 起動コマンド)
_spawn_lock = threading.Lock()


def spawn_commands(path: str) -> list[str]:
    """会話ファイルの Bash の呼び出しのうち、子セッションを起動したらしいコマンド。前回の続きから読む"""
    with _spawn_lock:
        off, cmds = _spawn_cache.get(path, (0, []))
        try:
            size = os.path.getsize(path)
        except OSError:
            return cmds
        if size < off:
            off, cmds = 0, []
        if size == off:
            return cmds
        cmds = list(cmds)
        with open(path, "rb") as f:
            f.seek(off)
            for ln in f:
                if not ln.endswith(b"\n"):
                    break
                off += len(ln)
                if b'"name":"Bash"' not in ln or (b"--bg" not in ln and b"spawn.sh" not in ln):
                    continue
                try:
                    o = json.loads(ln)
                except ValueError:
                    continue
                for b in (o.get("message") or {}).get("content") or []:
                    if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == "Bash":
                        c = str((b.get("input") or {}).get("command") or "")
                        if "--bg" in c or "spawn.sh" in c:
                            cmds.append(c[:4000])
        _spawn_cache[path] = (off, cmds)
        return cmds


def _spawns(cmd: str, name: str) -> bool:
    n = re.escape(name)
    return bool(re.search(rf"spawn\.sh\s+\S+\s+['\"]?{n}['\"]?(\s|$)", cmd)
                or re.search(rf"claude\b[^|;&\n]*\s--bg\b[^|;&\n]*\s(-n|--name)[\s=]['\"]?{n}['\"]?(\s|$)", cmd)
                or re.search(rf"claude\b[^|;&\n]*\s(-n|--name)[\s=]['\"]?{n}['\"]?[^|;&\n]*\s--bg\b", cmd))


def job_parents(jobs: list[dict], parents: list[str]) -> dict[str, str]:
    """子セッションの ID -> それを起動した会話の ID。親の候補は一覧に出す会話。
    子はジョブの名前で引く。team スキルで作り直した子は同じ名前の別の会話になるので、名前（custom-title）が同じ会話も引く"""
    names: dict[str, set[str]] = {}
    for j in jobs:
        if j.get("name") and j.get("sessionId"):
            names.setdefault(j["name"], set()).add(j["sessionId"])
    for sid in parents:
        p = cs.transcript_path(sid)
        t = file_meta(p).get("custom_title") if p else ""
        if t and t in names:
            names[t].add(sid)
    out: dict[str, str] = {}
    if not names:
        return out
    for psid in parents:
        p = cs.transcript_path(psid)
        if not p:
            continue
        cmds = spawn_commands(p)
        if not cmds:
            continue
        for name, csids in names.items():
            if any(_spawns(c, name) for c in cmds):
                for csid in csids:
                    if csid != psid:
                        out[csid] = psid
    return out


# ---------------------------------------------------------------- 一覧

_sess_lock = threading.Lock()
_sess_cache: tuple[float, dict] = (0.0, {})


def sessions_payload() -> dict:
    global _sess_cache
    with _sess_lock:
        if time.time() - _sess_cache[0] < 1.0 and _sess_cache[1]:
            base = _sess_cache[1]
        else:
            d = cs.collect()
            snap = store.snapshot()
            gui = snap["sessions"]
            live = d["sessions"]
            for s in live:
                p = cs.transcript_path(s.get("sessionId") or "")
                m = file_meta(p) if p else {}
                s["title"] = m.get("custom_title") or m.get("title") or ""
                s["first"] = m.get("first") or ""
            recent = recent_sessions({s["sessionId"] for s in live}, gui)
            parents = [s["sessionId"] for s in live if s.get("sessionId")] + [r["sessionId"] for r in recent]
            base = {"at": d["at"], "live": live, "jobs": d["jobs"], "links": d["links"],
                    "recent": recent,
                    "job_parents": job_parents(d["jobs"], parents),
                    "subagents": {k: subs for k in parents if (subs := subagents_of(k))},
                    "names": {k: v["name"] for k, v in gui.items() if v.get("name")},
                    "ade": [k for k, v in gui.items() if v.get("created_by") == "ade"],
                    "forks": {k: v["forked_from"] for k, v in gui.items() if v.get("forked_from")},
                    "archived": {k: v["archived_pid"] for k, v in gui.items() if v.get("archived_pid")},
                    "folders": snap["folders"], "home": str(HOME)}
            _sess_cache = (time.time(), base)
    with runs_lock:
        rs = {k: {"state": r.state, "activity": r.activity, "started": r.started, "sid": r.sid, "prompt": bool(r.prompt)}
              for k, r in runs.items()
              if (r.state == "running" or time.time() - r.ended < 5) and not (r.forked_to and k != r.sid)}
    # この画面が常駐させている claude。一覧では「ほかで開いている」扱いにせず、この画面の会話として出す
    return {**base, "runs": rs, "ade_pids": sorted(own_pids)}


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "claude-ade"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 普段は黙る。失敗だけ log_error で出す
        pass

    # -- 守り
    def _host_ok(self) -> bool:
        return self.headers.get("Host", "") in (f"127.0.0.1:{PORT}", f"localhost:{PORT}")

    def _authed(self) -> bool:
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE and hmac.compare_digest(v, TOKEN):
                return True
        return False

    def _origin_ok(self) -> bool:
        o = self.headers.get("Origin")
        return o is None or o in (f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}")

    # -- 返す
    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if "Cache-Control" not in (extra or {}):
            self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        if ctype.startswith("text/html"):
            self.send_header("Content-Security-Policy",
                             "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
                             "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code: int, obj) -> None:
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _deny(self, code: int = 403) -> None:
        msg = "<!doctype html><meta charset=utf-8><title>claude-ade</title><p>claude-ade コマンドから開いてください。</p>"
        self._send(code, msg.encode("utf-8"), "text/html; charset=utf-8")

    # -- GET
    def do_GET(self) -> None:  # noqa: N802
        try:
            self._get()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            self.log_error("GET %s: %r", self.path, e)
            try:
                self._json(500, {"error": "サーバー側で失敗した"})
            except OSError:
                pass

    def _get(self) -> None:
        if not self._host_ok():
            return self._deny()
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == "/health":
            return self._send(200, b"claude-ade", "text/plain; charset=utf-8")
        if u.path == "/" and "t" in q:
            if hmac.compare_digest(q["t"][0], TOKEN):
                return self._send(303, b"", "text/plain", {
                    "Location": "/",
                    "Set-Cookie": f"{COOKIE}={TOKEN}; HttpOnly; SameSite=Strict; Path=/"})
            return self._deny()
        if not self._authed():
            return self._deny()
        if u.path == "/":
            return self._static("index.html")
        if u.path.startswith("/static/"):
            return self._static(u.path[len("/static/"):])
        if u.path == "/api/sessions":
            return self._json(200, sessions_payload())
        if u.path == "/api/usage":
            return self._json(200, api_usage(force=q.get("force", [""])[0] == "1"))
        if u.path == "/api/login":
            return self._json(200, login_status())
        if u.path == "/api/folders":
            return self._json(200, {"folders": folders(), "home": str(HOME), "default": default_folder()})
        if u.path == "/api/transcript":
            return self._transcript(q.get("sid", [""])[0])
        if u.path == "/api/image":
            return self._image(q.get("sid", [""])[0], q.get("id", [""])[0], q.get("n", ["0"])[0])
        if u.path == "/api/queue-image":
            return self._queue_image(q.get("sid", [""])[0], q.get("id", [""])[0], q.get("n", ["0"])[0])
        if u.path == "/api/stream":
            return self._stream(q.get("sid", [""])[0], int(q.get("offset", ["0"])[0] or 0))
        return self._json(404, {"error": "無い"})

    def _static(self, name: str) -> None:
        if not re.fullmatch(r"[a-z0-9-]+\.(html|css|js|svg)", name):
            return self._json(404, {"error": "無い"})
        p = STATIC / name
        if not p.is_file():
            return self._json(404, {"error": "無い"})
        self._send(200, p.read_bytes(), STATIC_TYPES[p.suffix])

    def _image(self, sid: str, uid: str, n: str) -> None:
        """会話ファイルの中の、ある発言の n 枚目の画像を返す"""
        if not UUID_RE.match(sid) or not UUID_RE.match(uid) or not n.isdigit():
            return self._json(400, {"error": "指定がおかしい"})
        p = cs.transcript_path(sid)
        if not p:
            return self._json(404, {"error": "会話ファイルが見つからない"})
        im = find_image(p, uid, int(n))
        if not im:
            return self._json(404, {"error": "画像が無い"})
        self._send(200, im[1], im[0], {"Cache-Control": "private, max-age=3600"})

    def _queue_image(self, sid: str, iid: str, n: str) -> None:
        """待ちに積んだ指示の n 枚目の画像を返す（待ちの id は積むたびに新しいので、ブラウザに覚えさせてよい）"""
        if not UUID_RE.match(sid) or not re.fullmatch(r"[0-9a-f]{12}", iid) or not n.isdigit():
            return self._json(400, {"error": "指定がおかしい"})
        im = queue_image(sid, iid, int(n))
        if not im:
            return self._json(404, {"error": "画像が無い"})
        self._send(200, im[1], im[0], {"Cache-Control": "private, max-age=3600"})

    def _transcript(self, sid: str) -> None:
        if not UUID_RE.match(sid) and not SUB_RE.match(sid):
            return self._json(400, {"error": "セッション ID がおかしい"})
        p = view_path(sid)
        r = run_for_view(sid) if UUID_RE.match(sid) else None
        if not p:
            if r or sid in store.snapshot()["sessions"]:
                return self._json(200, {"entries": [], "offset": 0, "meta": {}, "truncated": False,
                                        "run": r.brief() if r else None})
            return self._json(404, {"error": "会話ファイルが見つからない"})
        res = load_transcript(p)
        res["run"] = r.brief() if r else None
        res["path"] = short_path(p)
        self._json(200, res)

    def _stream(self, sid: str, offset: int) -> None:
        if sid and not UUID_RE.match(sid) and not SUB_RE.match(sid):
            return self._json(400, {"error": "セッション ID がおかしい"})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        self.close_connection = True

        def emit(event: str, data) -> None:
            self.wfile.write(f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8"))
            self.wfile.flush()

        last_sess = last_beat = 0.0
        sess_sig = ""
        run_ver = (None, -1)
        while True:
            now = time.time()
            if now - last_sess >= 1.5:
                last_sess = now
                pay = sessions_payload()
                sig = json.dumps(pay, ensure_ascii=False, sort_keys=True, default=str)
                if sig != sess_sig:
                    sess_sig = sig
                    emit("sessions", pay)
            if sid:
                p = view_path(sid)
                if p:
                    got = read_more(p, offset)
                    if got is None:
                        emit("reset", {})
                        return
                    entries, offset2, meta = got
                    if offset2 != offset:
                        offset = offset2
                        emit("entries", {"entries": entries, "offset": offset, "meta": meta})
                r = run_for_view(sid)
                if r and (id(r), r.version) != run_ver:
                    run_ver = (id(r), r.version)
                    emit("run", r.brief())
            if now - last_beat >= 15:
                last_beat = now
                self.wfile.write(b": beat\n\n")
                self.wfile.flush()
            with hub:
                hub.wait(timeout=0.5)

    # -- POST
    def do_POST(self) -> None:  # noqa: N802
        try:
            if not (self._host_ok() and self._authed() and self._origin_ok()
                    and self.headers.get("X-ADE") == "1"
                    and self.headers.get("Content-Type", "").startswith("application/json")):
                return self._deny()
            n = int(self.headers.get("Content-Length") or 0)
            limit = MAX_SEND_BODY if urlparse(self.path).path in ("/api/send", "/api/new") else 1_000_000
            if n > limit:
                return self._json(413, {"error": "大きすぎる（画像は小さくして）"})
            body = json.loads(self.rfile.read(n) or b"{}")
            if not isinstance(body, dict):
                raise ApiError(400, "形がおかしい")
            route = {"/api/send": api_send, "/api/new": api_new, "/api/stop": api_stop,
                     "/api/rename": api_rename, "/api/login": api_login, "/api/login/code": api_login_code,
                     "/api/login/cancel": api_login_cancel, "/api/archive": api_archive,
                     "/api/delete": api_delete, "/api/restore": api_restore,
                     "/api/queue": api_queue, "/api/btw": api_btw, "/api/answer": api_answer}.get(urlparse(self.path).path)
            if not route:
                return self._json(404, {"error": "無い"})
            res = route(body)
            global _sess_cache
            _sess_cache = (0.0, {})
            self._json(200, res)
            notify()
        except ApiError as e:
            self._json(e.code, {"error": str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            self.log_error("POST %s: %r", self.path, e)
            self._json(500, {"error": f"サーバー側で失敗した: {e}"})


def main() -> int:
    global TOKEN
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(STATE_DIR, 0o700)
    # 再起動しても開いている窓が切れないよう、前回の合言葉を引き継ぐ（server.json は 600）
    try:
        old = json.loads((STATE_DIR / "server.json").read_text())
        if old.get("port") == PORT and len(str(old.get("token") or "")) >= 24:
            TOKEN = str(old["token"])
    except (OSError, ValueError):
        pass
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        print(f"ポート {PORT} で待ち受けられない: {e}", file=sys.stderr)
        return 1
    srv.daemon_threads = True
    info = STATE_DIR / "server.json"
    tmp = info.with_suffix(".tmp")
    tmp.write_text(json.dumps({"port": PORT, "pid": os.getpid(), "token": TOKEN}), encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(info)

    def bye(*_):
        for r in alive_runs():
            r.close()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    threading.Thread(target=reap_idle, daemon=True).start()
    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    print(f"{time.strftime('%F %T')} claude-ade: http://127.0.0.1:{PORT} (pid {os.getpid()})", file=sys.stderr)
    srv.serve_forever()
    time.sleep(0.5)  # 止めた claude に SIGINT が届くのを待つ
    return 0


if __name__ == "__main__":
    sys.exit(main())
