#!/usr/bin/env python3
"""claude-ade: Claude Code のセッションを一覧し、選んだセッションの会話を読み、指示を送るローカル専用の画面。

起動は同じフォルダの claude-ade（open / stop / restart / status / url）。直接動かすなら:
  python3 server.py            127.0.0.1:47800 で待ち受ける（CLAUDE_ADE_PORT で変更）

一覧の中身は ../claude-sessions/claude_sessions.py の collect() と同じ（Node を起動せず読むだけ）。
指示は 1 回ごとに `claude -p --resume <id>` を起動し、返答が終わったらプロセスも終わる（常駐させない）。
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


def user_text(s: str) -> tuple[str | None, str]:
    m = _cmd_re.search(s)
    if m:
        a = _args_re.search(s)
        return "command", f"{m.group(1).strip()} {a.group(1).strip() if a else ''}".strip()
    m = _bash_re.search(s)
    if m:
        return "command", "! " + m.group(1).strip()
    s = _drop_re.sub("", s).strip()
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
    if o.get("isSidechain"):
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
    meta: dict = {}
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
    meta: dict = {}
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


# ---------------------------------------------------------------- 指示を送る（claude -p を 1 回ずつ起動）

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


def stdin_payload(text: str, images: list[dict] | None) -> bytes:
    """画像がなければ文字だけ。あれば stream-json 入力の1行（画像ブロック＋本文）"""
    if not images:
        return text.encode("utf-8")
    content: list[dict] = [{"type": "image", "source": {"type": "base64", "media_type": im["media_type"],
                                                         "data": im["data"]}} for im in images]
    if text:
        content.append({"type": "text", "text": text})
    line = json.dumps({"type": "user", "message": {"role": "user", "content": content}}, ensure_ascii=False)
    return (line + "\n").encode("utf-8")


class Run:
    def __init__(self, key: str, args: list[str], cwd: str, text: str, model: str, images: list[dict] | None = None):
        self.key = self.sid = key
        self.text = text
        self.forked_to = ""
        self.started = time.time()
        self.ended = 0.0
        self.partial = ""
        self.activity = "考え中"
        self.state = "running"
        self.error = ""
        self.result: dict | None = None
        self.model = model
        self.version = 0
        self._stderr: list[str] = []
        self.proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, start_new_session=True, env=child_env())
        try:
            self.proc.stdin.write(stdin_payload(text, images))
            self.proc.stdin.close()
        except OSError:
            pass
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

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
                self._on(o)
        code = self.proc.wait()
        self.ended = time.time()
        if self.state == "running":
            if self.result and self.result.get("ok"):
                self.state = "done"
            else:
                self.state = "error"
                self.error = ((self.result or {}).get("text") or "\n".join(self._stderr[-6:])
                              or f"claude が終了コード {code} で終わった")
        self.partial = ""
        self._bump()
        if self.state == "done":
            drain(self.sid)
        elif queues.get(self.sid):
            queue_notes[self.sid] = "止まったので、待ちの指示は送っていない" if self.state == "stopped" \
                else "うまくいかなかったので、待ちの指示は送っていない"
            self._bump()

    def _on(self, o: dict) -> None:
        t = o.get("type")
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
            ok = not o.get("is_error") and o.get("subtype") == "success"
            self.result = {"ok": ok, "cost": o.get("total_cost_usd"), "ms": o.get("duration_ms"),
                           "turns": o.get("num_turns"), "text": "" if ok else str(o.get("result") or o.get("subtype"))}
            self._bump()

    def stop(self) -> None:
        if self.proc.poll() is not None:
            return
        self.state = "stopped"
        self._bump()

        def kill() -> None:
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

        threading.Thread(target=kill, daemon=True).start()

    def brief(self) -> dict:
        return {"sid": self.sid, "key": self.key, "state": self.state, "activity": self.activity,
                "partial": self.partial, "error": self.error, "started": self.started, "ended": self.ended,
                "model": self.model, "forked_to": self.forked_to, "result": self.result, "version": self.version,
                "queue": queue_view(self.sid), "queue_note": queue_notes.get(self.sid, "")}


def run_for(sid: str) -> Run | None:
    with runs_lock:
        return runs.get(sid)


def run_for_view(sid: str) -> Run | None:
    """そのセッションの画面に出す返答。分岐して終わった返答は、分岐元の画面には出さない"""
    r = run_for(sid)
    if r and r.forked_to and r.sid != sid and r.state != "running":
        return None
    return r


def running_ids() -> set[str]:
    with runs_lock:
        return {k for k, r in runs.items() if r.state == "running"}


def base_args(model: str, effort: str, images: bool = False) -> list[str]:
    a = [CLAUDE_BIN, "-p"] + (["--input-format", "stream-json"] if images else []) + [
        "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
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


def start_send(sid: str, text: str, model: str, effort: str, images: list[dict]) -> str:
    """会話 sid に指示を送り始める。戻り値は resume か fork"""
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    live = live_sessions().get(sid)
    mode = "resume"
    if live and sid not in running_ids():
        if live.get("status") == "busy":
            raise ApiError(409, "VSCode かターミナルで作業中。終わってから送って")
        mode = "fork"
    cwd = (live or {}).get("cwd") or file_meta(path).get("cwd") or str(HOME)
    if not os.path.isdir(cwd):
        cwd = str(HOME)
    args = base_args(model, effort, bool(images)) + ["--resume", sid] + (["--fork-session"] if mode == "fork" else [])
    run = Run(sid, args, cwd, text, model, images)
    with runs_lock:
        runs[sid] = run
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
    cwd = os.path.realpath(os.path.expanduser(str(body.get("cwd") or "").strip() or str(HOME)))
    if not os.path.isdir(cwd):
        raise ApiError(400, f"フォルダが無い: {cwd}")
    name = str(body.get("name") or "").strip()[:80]
    sid = str(uuid.uuid4())
    args = base_args(model, effort, bool(images)) + ["--session-id", sid] + (["--name", name] if name else [])
    store.remember(sid, cwd=cwd, name=name or None, created_by="ade")
    store.touch_folder(cwd)
    run = Run(sid, args, cwd, text, model, images)
    with runs_lock:
        runs[sid] = run
    return {"ok": True, "sid": sid}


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
    """開いているセッションを一覧の Archive に移す（画面の上だけ。プロセスはそのまま）。
    起動し直したら別のプロセスになるので、覚えた pid と違えば Active に戻る"""
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    if body.get("archived"):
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
    if sid in live_sessions():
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


def folders() -> list[str]:
    seen: list[str] = []

    def add(p: str) -> None:
        if p and p not in seen and os.path.isdir(p):
            seen.append(p)

    for p in store.snapshot()["folders"]:
        add(p)
    pay = sessions_payload()
    for s in pay["live"]:
        add(s.get("cwd", ""))
    for s in pay["recent"]:
        add(s.get("cwd", ""))
    proj = HOME / "project"
    if proj.is_dir():
        for d in sorted(proj.glob("*/*/.git")):
            add(str(d.parent))
    add(str(HOME))
    return seen[:80]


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
            base = {"at": d["at"], "live": live, "jobs": d["jobs"], "links": d["links"],
                    "recent": recent_sessions({s["sessionId"] for s in live}, gui),
                    "names": {k: v["name"] for k, v in gui.items() if v.get("name")},
                    "ade": [k for k, v in gui.items() if v.get("created_by") == "ade"],
                    "forks": {k: v["forked_from"] for k, v in gui.items() if v.get("forked_from")},
                    "archived": {k: v["archived_pid"] for k, v in gui.items() if v.get("archived_pid")},
                    "folders": snap["folders"], "home": str(HOME)}
            _sess_cache = (time.time(), base)
    with runs_lock:
        rs = {k: {"state": r.state, "activity": r.activity, "started": r.started, "sid": r.sid}
              for k, r in runs.items()
              if (r.state == "running" or time.time() - r.ended < 5) and not (r.forked_to and k != r.sid)}
    return {**base, "runs": rs}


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
            return self._json(200, {"folders": folders(), "home": str(HOME)})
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
        if not UUID_RE.match(sid):
            return self._json(400, {"error": "セッション ID がおかしい"})
        p = cs.transcript_path(sid)
        r = run_for_view(sid)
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
        if sid and not UUID_RE.match(sid):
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
                p = cs.transcript_path(sid)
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
                     "/api/queue": api_queue}.get(urlparse(self.path).path)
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
        with runs_lock:
            for r in runs.values():
                if r.state == "running":
                    r.stop()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    print(f"{time.strftime('%F %T')} claude-ade: http://127.0.0.1:{PORT} (pid {os.getpid()})", file=sys.stderr)
    srv.serve_forever()
    time.sleep(0.5)  # 止めた claude に SIGINT が届くのを待つ
    return 0


if __name__ == "__main__":
    sys.exit(main())
