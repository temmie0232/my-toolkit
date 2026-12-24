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

import functools
import hashlib
import html
import hmac
import json
import mmap
import os
import queue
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
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "claude-sessions"))
import claude_sessions as cs  # noqa: E402
sys.path.insert(0, str(HERE))
import timeline  # noqa: E402  サイドバーのホバーで出すタイムライン
import tasks  # noqa: E402  task-intake のタスク一覧

HOME = Path.home()
PROJECTS = HOME / ".claude" / "projects"
STATE_DIR = Path(os.environ.get("CLAUDE_ADE_DIR") or HOME / ".cache" / "claude-ade")
CONFIG = Path(os.environ.get("CLAUDE_ADE_CONFIG") or HOME / ".config" / "claude-ade" / "state.json")
# 削除した会話の移し先（消さずに置いておく。中身を見て要らなければ手で消す）
TRASH = Path(os.environ.get("CLAUDE_ADE_TRASH") or HOME / ".local" / "share" / "claude-ade" / "trash")
PORT = int(os.environ.get("CLAUDE_ADE_PORT") or 47800)
CLAUDE_BIN = os.environ.get("CLAUDE_ADE_CLAUDE") or shutil.which("claude") or str(HOME / ".local" / "bin" / "claude")
# Windows の Chrome（claude-ade の窓を開くのと同じもの）。ログインの画面を、今使っている Chrome の新しいタブで開くのに使う
CHROME = os.environ.get("CLAUDE_ADE_CHROME") or "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe"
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
MODELS = {"", "opus", "sonnet", "haiku", "local"}
# 社内のローカルモデル（Anthropic 形式の /v1/messages を話すサーバー）。接続先は公開リポジトリに書けないので Git 管理外のファイルから読む。
# 中身は {"model": "qwen4", "baseUrl": "http://host:port", "label": "qwen4（ローカル）", "contextWindow": 163840, "apiKey": ""}。
# model と baseUrl だけ必須（OpenAI 互換の設定 JSON の "provider" 等は読み捨てる）
LOCAL_MODEL_FILE = Path(os.environ.get("CLAUDE_ADE_LOCAL_MODEL") or HOME / ".config" / "claude-ade" / "local-model.json")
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


# 入力欄の「サブ」「分割」「図解」「進捗」のボタンが送る文の先頭に付ける指示（static/app.js の splitPrefix・
# ZUKAI_PREFIX・progressPrefix）。claude にはそのまま届けてスキルを使わせ、画面には出さずに小さな印だけ出す
_ade_prefix_re = re.compile(r"\[(分担: サブエージェント|分担: セッション分割|図解|進捗)\][^\n]*\n\n")
ADE_TAGS = {"分担: サブエージェント": "サブ", "分担: セッション分割": "分割", "図解": "図解", "進捗": "進捗"}


def strip_ade_prefix(s: str) -> tuple[list[str], str]:
    tags = []
    while (m := _ade_prefix_re.match(s)):
        tags.append(ADE_TAGS[m.group(1)])
        s = s[m.end():]
    return tags, s


def user_text(s: str, tags: list | None = None) -> tuple[str | None, str]:
    m = _cmd_re.search(s)
    if m:
        a = _args_re.search(s)
        return "command", f"{m.group(1).strip()} {a.group(1).strip() if a else ''}".strip()
    m = _bash_re.search(s)
    if m:
        return "command", "! " + m.group(1).strip()
    s = _paste_re.sub("\n", _drop_re.sub("", s)).strip()
    found, s = strip_ade_prefix(s)
    if tags is not None:
        tags.extend(found)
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


def result_images(c) -> list[dict]:
    """tool_result の content の中の画像ブロック（出てくる順）"""
    return [b for b in (c if isinstance(c, list) else []) if isinstance(b, dict) and b.get("type") == "image"]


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
            tags: list[str] = []
            kind, txt = user_text(raw, tags) if raw.strip() else ("user", "")
            if kind == "user" and (txt or images):
                return [{"k": "user", "text": txt, "images": images, "ts": ts or a.get("timestamp") or "", "id": uid, "mid": True, "tags": tags}]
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
        out, texts, imgs, tags = [], [], 0, []
        for b in blocks:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text":
                if str(b.get("text", "")).strip() in INTERRUPTED:
                    # 止めたときに claude が書く印。指示の吹き出しではなく区切りとして出す
                    out.append({"k": "divider", "text": "中断した", "ts": ts, "id": uid + ":i"})
                    continue
                kind, txt = user_text(b.get("text", ""), tags)
                if kind == "command":
                    out.append({"k": "command", "text": txt, "ts": ts, "id": uid + ":c"})
                elif kind:
                    texts.append(txt)
            elif bt == "image":
                imgs += 1
            elif bt == "tool_result":
                txt = result_text(b.get("content"))
                ent = {"k": "result", "tool": b.get("tool_use_id"), "text": txt[:4000],
                       "more": len(txt) > 4000, "lines": txt.count("\n") + 1 if txt else 0,
                       "err": bool(b.get("is_error"))}
                shots = len(result_images(b.get("content")))
                if shots:
                    # ツールが返した画像（スクリーンショット・Read で開いた画像）。行の uuid と枚数だけ持ち、中身は /api/image?r=1 で取る
                    ent["shots"], ent["rid"] = shots, uid
                out.append(ent)
        if texts or imgs:
            out.insert(0, {"k": "user", "text": "\n\n".join(texts), "images": imgs, "ts": ts, "id": uid, "tags": tags})
        return out
    if t == "assistant":
        m = o.get("message") or {}
        model = m.get("model") or ""
        if model and model != "<synthetic>":
            meta["model"] = model
            us = m.get("usage") or {}
            used = sum(int(us.get(k) or 0) for k in
                       ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"))
            if used:
                # 右上のコンテキスト表示。最新の返答で送った量＋書いた量が、次に送る量のおおよそになる
                meta["ctx"] = used
                if meta.get("ctx_for") != model:
                    meta["ctx_for"], meta["ctx_max"] = model, ctx_window(model)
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
        meta["ctx"] = 0   # 圧縮した後の量は次の返答まで分からない
        return [{"k": "divider", "text": "会話を圧縮した", "ts": ts, "id": uid}]
    return []


def parse_chunk(data: bytes, meta: dict) -> list[dict]:
    return parse_lines(data.split(b"\n"), meta)


_b64_re = re.compile(rb'"data": ?"[A-Za-z0-9+/=]{2000,}"')


def json_rows(lines) -> list[dict]:
    """会話ファイルの行を JSON にする（読めない行は飛ばす）"""
    out: list[dict] = []
    for line in lines:
        if not line.strip():
            continue
        if len(line) > 200_000:
            # 画像つきの行は数MBになる。表示に使うのは枚数だけなので、中身（Base64）は解析の前に抜く（約5倍速い）
            line = _b64_re.sub(b'"data":""', line)
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if isinstance(o, dict):
            out.append(o)
    return out


def parse_objs(objs, meta: dict) -> list[dict]:
    out: list[dict] = []
    for o in objs:
        try:
            out.extend(parse_obj(o, meta))
        except Exception:  # 形の違う行が1つあっても、会話ごと開けなくしない（SSE も落とさない）
            continue
    return out


def parse_lines(lines, meta: dict) -> list[dict]:
    return parse_objs(json_rows(lines), meta)


# ---------------------------------------------------------------- 会話の枝（巻き戻すと古い枝が会話ファイルに残る）
# 巻き戻すと、古い枝の行は会話ファイルに残ったまま、次の発言が戻した位置にぶら下がる（Esc 2回も、制御要求の
# rewind_conversation も同じ）。制御要求で巻き戻すと last-prompt の行に rewound・cutUuid が付く。
# 並列のツール呼び出し・フックの添付も枝分かれになるが、指示を含まない行き止まりなので巻き戻しと見分けられる

_MAIN_TYPES = ("user", "assistant", "system", "attachment")


def turn_row(o: dict) -> bool:
    """人が打った user 行（指示・コマンド）。ツールの結果・中断の印・圧縮の要約・isMeta（スキルの本文・
    別セッションからの依頼など）は含めない"""
    if o.get("type") != "user" or o.get("isCompactSummary") or o.get("isMeta"):
        return False
    c = (o.get("message") or {}).get("content")
    if isinstance(c, str):
        return c.strip() not in INTERRUPTED
    if not isinstance(c, list):
        return False
    texts, other = [], False
    for b in c:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "tool_result":
            return False
        if b.get("type") == "text":
            texts.append(str(b.get("text", "")).strip())
        else:
            other = True
    return other or any(t and t not in INTERRUPTED for t in texts)


def _up(o: dict):
    return o.get("parentUuid") or o.get("logicalParentUuid")


def branch_of(objs: list[dict], hint: dict | None = None) -> dict:
    """読んだ範囲の行から今の枝を出す。leaf: 今の枝の先（最後の会話の行。巻き戻しの印がそれより後にあれば
    印の leafUuid）、chain: leaf から parentUuid（圧縮の区切りは logicalParentUuid）をたどった uuid、
    drops: 捨てた枝の行の番号、last: ファイル順で最後の会話の行の uuid。
    hint は ADE が --resume-session-at で切ったときの位置（会話ファイルに印が無い間だけ使う。cut_hints）"""
    byu: dict[str, int] = {}
    leaf = cut = last = None
    for i, o in enumerate(objs):
        u = o.get("uuid")
        if u and not o.get("isSidechain") and o.get("type") in _MAIN_TYPES:
            byu[u] = i
            leaf, cut, last = u, None, u
        elif o.get("type") == "last-prompt" and o.get("rewound") is True:
            leaf, cut = o.get("leafUuid") or None, o.get("cutUuid") or None
    if hint and last and last == hint.get("after"):
        leaf, cut = hint.get("leaf"), hint.get("cut")
    res = {"leaf": leaf, "chain": set(), "drops": set(), "last": last, "byu": byu}
    if not byu:
        return res
    kids: dict = {}
    for u, i in byu.items():
        kids.setdefault(_up(objs[i]), []).append(u)
    chain: set = res["chain"]
    top = None
    u = leaf
    while u and u in byu and u not in chain:
        chain.add(u)
        top = u
        u = _up(objs[byu[u]])

    def subtree(r: str) -> list[int]:
        out, stack, seen = [], [r], set()
        while stack:
            x = stack.pop()
            if x in seen or x in chain or x not in byu:
                continue
            seen.add(x)
            out.append(byu[x])
            stack.extend(kids.get(x, ()))
        return out

    drops: set = res["drops"]
    if cut and cut in byu and cut not in chain:
        drops.update(subtree(cut))
    if len(chain) + len(drops) == len(byu):
        return res                       # 枝分かれなし（いちばん多い場合）
    heads = [c for p in chain for c in kids.get(p, ()) if c not in chain]
    if top is not None and _up(objs[byu[top]]) is None and turn_row(objs[byu[top]]):
        heads += [c for c in kids.get(None, ()) if c not in chain]   # 最初の発言まで戻して送り直した（根が2つ）
    for h in heads:
        if byu[h] in drops:
            continue
        rows = subtree(h)
        # 分かれた先で指示を受けていれば捨てた枝。並列のツール呼び出しの片方・フックの添付は指示の無い行き止まり。
        # 鎖へ戻れない行（読んだ範囲より前で切れている・圧縮の区切りのつながりが無い）は分からないので残す
        if any(turn_row(objs[i]) for i in rows):
            drops.update(rows)
    return res


def find_image(path: str, uid: str, n: int, nested: bool = False) -> tuple[str, bytes] | None:
    """uuid が uid の行（user 発言か、途中で送った発言）の n 枚目の画像ブロックを取り出す。
    nested なら、発言に直接付いた画像ではなく、tool_result の中の画像（ツールが返したスクリーンショットなど）を数える。
    画面に出ている画像は会話ファイルの末尾にあるので、後ろから探す（前から1行ずつ読むと大きい会話で数十 ms かかる）"""
    needle = f'"uuid":"{uid}"'.encode()
    with open(path, "rb") as f:
        try:
            mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        except (OSError, ValueError):       # 大きさ 0 など
            return None
        with mm:
            i = mm.rfind(needle)
            while i >= 0:
                st = mm.rfind(b"\n", 0, i) + 1
                en = mm.find(b"\n", i)
                raw = mm[st:en if en >= 0 else len(mm)]
                i = mm.rfind(needle, 0, st)
                try:
                    o = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(o, dict) or o.get("uuid") != uid:
                    continue
                if o.get("type") == "attachment":
                    c = (o.get("attachment") or {}).get("prompt")
                else:
                    c = (o.get("message") or {}).get("content")
                if nested:
                    imgs = [im for b in (c if isinstance(c, list) else []) if isinstance(b, dict) and b.get("type") == "tool_result"
                            for im in result_images(b.get("content"))]
                else:
                    imgs = result_images(c)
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


TAIL_LINE_COUNT = 64_000      # 1行を TAIL_BYTES に数える上限（画像つきの発言は数MBあるが、画面に出す分は小さい）
TAIL_READ_MAX = 40_000_000    # 開くときに後ろから読む量の上限
READ_STEP = 8_000_000         # 差分を1回に読む量
LINE_MAX = 64_000_000         # これより長い1行は読まずに飛ばす


def load_transcript(path: str, sid: str = "") -> dict:
    """会話ファイルの新しい側を読む。巻き戻して捨てた枝は出さない（branch_of）"""
    lines, end, truncated = tail_lines(path)
    sub = os.sep + "subagents" + os.sep in path
    meta: dict = {"sub": True} if sub else {}
    objs = json_rows(lines)
    if not sub:
        drops = branch_of(objs, cut_hints.get(sid)).get("drops")
        if drops:
            objs = [o for i, o in enumerate(objs) if i not in drops]
    entries = parse_objs(objs, meta)
    if len(entries) > MAX_ENTRIES:
        entries, truncated = entries[-MAX_ENTRIES:], True
    if not sub:
        # 入力欄に、この会話でいま使っているモデルを出すため（途中の /model の切り替えも含む）
        meta["cur_model"] = session_model(path)
    return {"entries": entries, "offset": end, "meta": meta, "truncated": truncated}


def branch_state(path: str, sid: str = "") -> tuple[list[dict], dict]:
    """会話ファイルの新しい側の行と、今の枝（branch_of）"""
    objs = json_rows(tail_lines(path)[0])
    return objs, branch_of(objs, cut_hints.get(sid))


def tail_lines(path: str) -> tuple[list[bytes], int, bool]:
    """会話ファイルの新しい側の行（古い順）と、読んだ終わりの位置。量は行の大きさの合計（1行は TAIL_LINE_COUNT まで
    数える）で TAIL_BYTES まで。末尾の何MBかで切ると、画像つきの発言（1行が数MB）が並んだ会話では数件しか出なくなるので、行で数える"""
    lines: list[bytes] = []
    truncated = False
    with open(path, "rb") as f:
        size = f.seek(0, 2)
        # 書きかけの最後の行は読まない（続きは read_more が読む）
        end = pos = size
        while pos > 0:
            n = min(1_000_000, pos)
            pos -= n
            f.seek(pos)
            i = f.read(n).rfind(b"\n")
            if i >= 0:
                end = pos + i + 1
                break
        else:
            end = 0
        pos, carry, budget, scanned = end, b"", 0, 0
        while pos > 0 and not truncated:
            n = min(1_000_000, pos)
            pos -= n
            f.seek(pos)
            parts = (f.read(n) + carry).split(b"\n")
            scanned += n
            carry = parts[0]
            for ln in reversed(parts[1:]):
                if not ln.strip():
                    continue
                lines.append(ln)
                budget += min(len(ln), TAIL_LINE_COUNT)
                if budget >= TAIL_BYTES:
                    truncated = True
                    break
            if scanned >= TAIL_READ_MAX and pos > 0:
                truncated = True
        if not truncated and carry.strip():
            lines.append(carry)            # ファイルの最初の行
    lines.reverse()
    return lines, end, truncated


def read_more(path: str, offset: int) -> tuple[list[dict], int] | None:
    """offset から後ろの完成した行だけ読んで JSON の行にする。ファイルが縮んでいたら None（読み直しの合図）"""
    try:
        size = os.path.getsize(path)
    except OSError:
        return [], offset
    if size < offset:
        return None
    if size == offset:
        return [], offset
    with open(path, "rb") as f:
        f.seek(offset)
        data = f.read(min(size - offset, READ_STEP))
        cut = data.rfind(b"\n") + 1
        if cut or size - offset <= len(data):
            return json_rows(data[:cut].split(b"\n")), offset + cut
        # READ_STEP より長い1行（画像を何枚も付けた発言など）。ここで止まると、その先の差分が永久に届かない。
        # 行の終わりまで読み、長すぎる行は中身を見ずに飛ばす
        parts, n = [data], len(data)
        while True:
            chunk = f.read(READ_STEP)
            if not chunk:
                return [], offset     # まだ書いている途中
            i = chunk.find(b"\n")
            n += i + 1 if i >= 0 else len(chunk)
            if n <= LINE_MAX:
                parts.append(chunk[:i + 1] if i >= 0 else chunk)
            if i >= 0:
                break
        if n > LINE_MAX:
            return [], offset + n
        return json_rows(b"".join(parts).split(b"\n")), offset + n


def last_main_uuid(path: str, offset: int, limit: int = 8_000_000) -> str | None:
    """offset より前で、ファイル順で最後の会話の行の uuid（SSE で枝の切り替えを見分けるのに使う）"""
    for ln in _lines_backward_from(path, offset, limit):
        if b'"uuid"' not in ln:
            continue
        try:
            o = json.loads(ln)
        except ValueError:
            continue
        if isinstance(o, dict) and o.get("uuid") and not o.get("isSidechain") and o.get("type") in _MAIN_TYPES:
            return o["uuid"]
    return None


def _lines_backward_from(path: str, end: int, limit: int, block: int = 1_000_000):
    """end より前の行を後ろから1行ずつ返す（limit バイトまで）"""
    try:
        f = open(path, "rb")
    except OSError:
        return
    with f:
        pos, carry, read = end, b"", 0
        while pos > 0 and read < limit:
            n = min(block, pos)
            pos -= n
            f.seek(pos)
            parts = (f.read(n) + carry).split(b"\n")
            read += n
            carry = parts[0]
            for ln in reversed(parts[1:]):
                if ln.strip():
                    yield ln
        if pos == 0 and carry.strip():
            yield carry


def switches_branch(rows: list[dict], tip: str | None) -> tuple[bool, str | None]:
    """追記された行に、枝の切り替え（巻き戻しの印・今の先ではない所にぶら下がる指示）があるか。tip はファイル順で
    最後の会話の行。普通の指示は直前の会話の行にぶら下がる（本物の会話ファイル 479 本の指示 6941 件のうち、
    そうでなかったのは巻き戻し・送り直しなどの 27 件。外れても会話を読み直すだけ）"""
    hit = False
    for o in rows:
        if o.get("type") == "last-prompt" and o.get("rewound") is True:
            hit = True
        u = o.get("uuid")
        if not u or o.get("isSidechain") or o.get("type") not in _MAIN_TYPES:
            continue
        if turn_row(o) and tip is not None and o.get("parentUuid") != tip:
            hit = True
        tip = u
    return hit, tip


_meta_cache: dict[str, tuple[float, dict]] = {}
_head_cache: dict[str, tuple[int, dict]] = {}   # 会話ファイル -> (読んだときの大きさ, 先頭から取った値)。もう変わらないものだけ
META_HEAD = 262_144
META_TAIL = 262_144


def _head_meta(f, path: str, size: int) -> dict:
    """先頭から入口・始まりの場所・最初の指示を取る。会話ファイルは書き足されるだけなので、3つ揃ったか、
    先頭の読む範囲を書き終えていれば、あとは変わらない（作業中の会話で書き込みのたびに読み直さない）"""
    hit = _head_cache.get(path)
    if hit and hit[0] <= size:
        return hit[1]
    f.seek(0)
    head = f.read(META_HEAD)
    meta: dict = {}
    first = ""
    for line in head.split(b"\n")[:400]:
        if first and "entry" in meta and "cwd" in meta:
            break               # 3つとも揃ったら残りは読まない（1行ずつの json.loads が重い）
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
    meta["first"] = first
    if (first and "entry" in meta and "cwd" in meta) or size >= META_HEAD:
        _head_cache[path] = (size, meta)
    return meta


def file_meta(path: str) -> dict:
    """一覧用: 始まりの場所・入口・最初の指示（先頭）と題名（末尾）。mtime が変わったときだけ読む"""
    try:
        mt = os.path.getmtime(path)
    except OSError:
        return {}
    hit = _meta_cache.get(path)
    if hit and hit[0] == mt:
        return hit[1]
    try:
        with open(path, "rb") as f:
            size = f.seek(0, 2)
            meta = dict(_head_meta(f, path, size))
            if meta.get("cwd"):
                meta["start_cwd"] = meta["cwd"]     # 始まった場所。cwd は後ろ側の一番新しい値で上書きされる
            f.seek(max(0, size - META_TAIL))
            tail = f.read()
    except OSError:
        return {}
    # 題名・名前・場所は一番新しいものが効く。後ろから見て、まだ取れていないものを含む行だけ読む
    # （ほぼ全行に cwd があるので、前から全部 json.loads すると書き込みのたびに数 ms かかる）
    got: dict = {}
    for line in reversed(tail.split(b"\n")):
        want = (("title" not in got and b'"ai-title"' in line) or ("custom_title" not in got and b'"custom-title"' in line)
                or ("cwd" not in got and b'"cwd"' in line))
        if not want:
            continue
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if not isinstance(o, dict):
            continue
        if o.get("type") == "ai-title" and o.get("aiTitle") and "title" not in got:
            got["title"] = o["aiTitle"]
        if o.get("type") == "custom-title" and o.get("customTitle") and "custom_title" not in got:
            got["custom_title"] = o["customTitle"]
        if o.get("cwd") and "cwd" not in got:
            got["cwd"] = o["cwd"]
        if len(got) == 3:
            break
    meta.update(got)
    _meta_cache[path] = (mt, meta)
    return meta


_set_model_re = re.compile(r"<local-command-stdout>Set model to [^<]*?\(([A-Za-z0-9.\-\[\]]{1,60})\)")
_model_id_re = re.compile(r"[A-Za-z0-9.\-\[\]]{1,60}")
SESSION_MODEL_MAX = 16 * 1024 * 1024


def session_model(path: str) -> str:
    """会話で最後に使っていたモデル（応答の model か、途中の /model の切り替えのうち新しいほう）。取れなければ空。
    「Claude の設定に従う」のまま claude を起動し直すと settings.json の model を読むので、
    別の会話の /model（settings.json を書き換える）にこの会話まで引きずられる。それを防ぐために使う"""
    try:
        with open(path, "rb") as f:
            size = f.seek(0, 2)
            step = META_TAIL
            while True:
                start = max(0, size - step)
                f.seek(start)
                lines = f.read(size - start).split(b"\n")
                if start > 0:
                    lines = lines[1:]           # 途中から読んだ先頭の行は欠けている
                for line in reversed(lines):
                    is_reply = b'"assistant"' in line and b'"model"' in line
                    if not is_reply and b"Set model to" not in line:
                        continue
                    try:
                        o = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(o, dict) or o.get("isSidechain"):
                        continue
                    m = o.get("message") or {}
                    if o.get("type") == "assistant":
                        mid = m.get("model")
                        if isinstance(mid, str) and mid != "<synthetic>" and _model_id_re.fullmatch(mid):
                            return mid
                    elif o.get("type") == "user" and isinstance(m.get("content"), str):
                        hit = _set_model_re.search(m["content"])
                        if hit:
                            return hit.group(1)
                if start == 0 or step >= SESSION_MODEL_MAX:
                    return ""
                step *= 4
    except OSError:
        return ""


def _project_files() -> list[tuple[Path, float]]:
    """~/.claude/projects/*/*.jsonl と更新時刻。Path.glob より os.scandir のほうが倍ほど速い（一覧は毎秒作り直す）"""
    out = []
    try:
        dirs = [d.path for d in os.scandir(PROJECTS) if d.is_dir()]
    except OSError:
        return out
    for d in dirs:
        try:
            with os.scandir(d) as it:
                for e in it:
                    if e.name.endswith(".jsonl"):
                        try:
                            if e.is_file():
                                out.append((Path(e.path), e.stat().st_mtime))
                        except OSError:
                            continue
        except OSError:
            continue
    return out


def recent_sessions(exclude: set[str], gui: dict) -> list[dict]:
    now = time.time()
    items = []
    for p, mt in _project_files():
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
        out.append({"sessionId": sid, "title": m.get("custom_title") or m.get("title") or (gui.get(sid) or {}).get("ai_name")
                    or m.get("first") or sid[:8],
                    "cwd": m.get("cwd", ""), "start_cwd": m.get("start_cwd", ""), "updated": mt, "entry": m.get("entry"),
                    "last_user": lt.get("user", ""), "last_assistant": lt.get("assistant", "")})
        if len(out) >= RECENT_MAX:
            break
    return out


# ---------------------------------------------------------------- 指示を送る（会話ごとに常駐する claude へ stdin で送る）

runs: dict[str, "Run"] = {}
runs_lock = threading.Lock()
# --resume-session-at で巻き戻した位置（制御要求 rewind_conversation が使えない claude のときだけ使う）。
# この形では次の発言を送るまで会話ファイルに何も残らないので、それまで表示（branch_of）と次の起動（start_send）に使う。
# sid -> {"leaf": 残す最後の行, "cut": 消した発言, "after": 巻き戻した時点でファイル順で最後の会話の行}
cut_hints: dict[str, dict] = {}
cut_bumps: dict[str, int] = {}        # 巻き戻した回数。変わったら SSE が画面に読み直させる


def local_model() -> dict | None:
    """ローカルモデルの設定。ファイルが無い・形がおかしいときは None（選択肢も出さない）"""
    try:
        d = json.loads(LOCAL_MODEL_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(d, dict):
        return None
    model, url = d.get("model"), d.get("baseUrl")
    if not (isinstance(model, str) and re.fullmatch(r"[A-Za-z0-9._:/-]{1,80}", model)
            and isinstance(url, str) and re.fullmatch(r"https?://[^\s]+", url)):
        return None
    win = d.get("contextWindow")
    label = d.get("label")
    key = d.get("apiKey")
    return {"model": model, "baseUrl": url.rstrip("/"),
            "label": label[:40] if isinstance(label, str) and label.strip() else model,
            "contextWindow": win if isinstance(win, int) and 8000 <= win <= 2_000_000 else 0,
            "apiKey": key if isinstance(key, str) else ""}


def is_local(model: str) -> bool:
    """画面で選んだ local か、会話ファイルに残っているローカルモデルの名前か"""
    if not model:
        return False
    if model == "local":
        return True
    cfg = local_model()
    return bool(cfg and model == cfg["model"])


LOCAL_LOAD_TTL = 3   # 画面をいくつ開いていても、サーバーへ聞くのはこの秒数に1回まで
_local_load_lock = threading.Lock()
_local_load_cache: tuple[float, str, dict] = (0.0, "", {})


def local_load_mine(base_url: str) -> tuple[int, int] | None:
    """この PC（WSL）から送った分の (生成中, 順番待ちか読み込み中)。開いたままで使っていない接続は数えない。調べられなければ None"""
    u = urlparse(base_url)
    try:
        r = subprocess.run(["ss", "-Htni", "state", "established", "dst", f"{u.hostname}:{u.port or (443 if u.scheme == 'https' else 80)}"],
                           capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        return None
    if r.returncode:
        return None
    run = wait = 0
    for line in r.stdout.splitlines():
        v = {k: int(n) for k, n in re.findall(r"(bytes_sent|lastsnd|lastrcv):(\d+)", line)}
        if v.get("bytes_sent", 0) < 2000:   # 接続の見出しの行と、状況を聞くだけの短い問い合わせ
            continue
        snd, rcv = v.get("lastsnd", 0), v.get("lastrcv")   # 最後に送った・受け取ったのが何ミリ秒前か
        if rcv is not None and rcv < 2000:
            run += 1
        elif rcv is None or snd < rcv or rcv < 17000:   # 生成が始まるまでは、約15秒ごとに短い合図だけが届く
            wait += 1
    return run, wait


def local_load() -> dict:
    """ローカルモデルのサーバーの空き（llama.cpp 互換の /slots と /metrics）。設定や対応が無ければ total は 0、つながらなければ error"""
    global _local_load_cache
    cfg = local_model()
    if not cfg:
        return {"model": "", "total": 0, "busy": 0, "waiting": 0}
    with _local_load_lock:
        until, url, cached = _local_load_cache
        if time.time() < until and url == cfg["baseUrl"]:
            return cached
        out = {"model": cfg["model"], "total": 0, "busy": 0, "waiting": 0, "mine": None}
        mine = local_load_mine(cfg["baseUrl"])   # 下の問い合わせの接続が混ざらないように、先に数える
        try:
            with urllib.request.urlopen(cfg["baseUrl"] + "/slots", timeout=3) as r:
                slots = json.loads(r.read())
            out["total"] = len(slots)
            out["busy"] = sum(bool(s.get("is_processing")) for s in slots)
            with urllib.request.urlopen(cfg["baseUrl"] + "/metrics", timeout=3) as r:
                m = re.search(r"^\S*requests_deferred (\d+)", r.read().decode("utf-8", "replace"), re.M)
            out["waiting"] = int(m.group(1)) if m else 0
            if mine is not None:   # 順番待ちがいる間は、自分の生成前の分を先に順番待ちとみなす
                out["mine"] = min(mine[0] + max(0, mine[1] - out["waiting"]), out["busy"])
        except (OSError, ValueError, TypeError, AttributeError) as e:
            if not out["total"]:   # /slots が取れていれば、待ちの数だけ分からない状態として出す
                out["error"] = type(e).__name__
        _local_load_cache = (time.time() + LOCAL_LOAD_TTL, cfg["baseUrl"], out)
        return out


_compact_cache: list = [None, 0]   # [settings.json の mtime, autoCompactWindow]


def auto_compact_window() -> int:
    """settings.json の autoCompactWindow（無ければ 0）。会話の行ごとに呼ばれるので mtime で覚えておく"""
    p = HOME / ".claude" / "settings.json"
    try:
        mt = p.stat().st_mtime
        if _compact_cache[0] != mt:
            v = json.loads(p.read_text(encoding="utf-8")).get("autoCompactWindow")
            _compact_cache[:] = [mt, v if isinstance(v, int) and v > 0 else 0]
    except (OSError, ValueError, AttributeError):
        return 0
    return _compact_cache[1]


def ctx_window(model: str) -> int:
    """コンテキスト表示の上限。モデルの窓と、自動で圧縮される位置（autoCompactWindow）の小さいほう"""
    cfg = local_model()
    if cfg and model == cfg["model"]:
        # ADE は CLAUDE_CODE_AUTO_COMPACT_WINDOW を contextWindow に合わせて起動する（child_env）
        return cfg["contextWindow"] or 0
    win = 200_000 if "haiku" in model else 1_000_000
    acw = auto_compact_window()
    return min(win, acw) if acw else win


def args_model(args: list[str]) -> str:
    return args[args.index("--model") + 1] if "--model" in args[:-1] else ""


def child_env(local: bool = False) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in CHILD_ENV_DROP}
    env["PATH"] = f"{HOME}/.local/bin:" + env.get("PATH", "")
    env["CLAUDE_ADE"] = "1"   # zukai.py がこれを見てブラウザを開かず、ADE の図解の枠に出す印を残す
    cfg = local_model() if local else None
    if cfg:
        # この会話の claude だけ社内のモデルサーバーへ向ける（Anthropic の認証・裏のモデルも同じサーバーに寄せる）
        env.pop("ANTHROPIC_API_KEY", None)
        env["ANTHROPIC_BASE_URL"] = cfg["baseUrl"]
        env["ANTHROPIC_AUTH_TOKEN"] = cfg["apiKey"] or "local"
        for k in ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                  "ANTHROPIC_SMALL_FAST_MODEL"):
            env[k] = cfg["model"]
        if cfg["contextWindow"]:
            # 未知のモデルは 1M 窓として扱われ、settings.json の autoCompactWindow（40万）も効くので、実際の窓に合わせる
            env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] = str(cfg["contextWindow"])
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
btw_pids: set[int] = set()   # 脇道の質問（/btw）の claude。会話ではないので一覧に出さない


def make_prompt(rid: str, name: str, inp: dict, title: str = "") -> dict:
    """確認カードの中身。許可（perm）か選択式の質問（ask）。常駐の claude からの問い合わせにも、
    子セッションの会話ファイルに残った答え待ちの呼び出しにも使う"""
    p = {"id": rid, "tool": name, "label": tool_label(name), "input": inp,
         "kind": "ask" if name == "AskUserQuestion" else "perm",
         "title": title, "summary": tool_summary(name, inp)[:600], "detail": tool_detail(name, inp)}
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
    return p


class Run:
    """会話1本ぶんの常駐プロセス（VSCode 拡張のタブ1つと同じ）。stream-json で入出力し、指示は stdin に1行ずつ送る。
    返答（ターン）ごとに state などを作り直し、返答が終わってもプロセスは残す"""

    def __init__(self, key: str, args: list[str], cwd: str, model: str, effort: str):
        self.key = self.sid = key
        self.cwd = cwd
        self.forked_to = ""
        self.local = is_local(args_model(args))   # ローカルモデルのサーバーへ向けて起動したか（途中では切り替えられない）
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
        self.resume_queue = False    # 止めたあとも待ちの指示を続けて送る（Esc で中断したとき）
        self.injected: list[tuple[float, str]] = []   # 返答中に直接渡した指示（時刻, 文）。claude がいつ読んだかは分からない
        self.rewinding = False       # 巻き戻しの制御要求の返事を待っている（その間は送らせない）
        # 裏で動いているタスク（run_in_background のエージェント・Bash）の数。返答が終わっても残る。
        # 残っている間は stdin を閉じても claude は終わらず、タスクが終わると自分で次のターンを始める
        self.bg_tasks = 0
        self.last_used = time.time()
        self.file_size = -1          # 返答が終わって少し後の会話ファイルの大きさ。外で書き足されたかを見る
        self.prompt: dict | None = None   # claude からの確認待ち（許可・選択式の質問）。画面がカードにして答える
        # 答えていない確認の全部（古い順）。並列のツール呼び出しでは続けて2つ以上来る。画面には先頭（prompt）を出す
        self._prompts: list[dict] = []
        self._plock = threading.Lock()
        self._stderr: list[str] = []
        self._wq: queue.SimpleQueue = queue.SimpleQueue()   # stdin へ書くもの（None は stdin を閉じる合図）
        self._wdead = False
        self._waits: dict[str, list] = {}
        self.proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, start_new_session=True,
                                     env=child_env(is_local(args_model(args))))
        own_pids.add(self.proc.pid)
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()
        threading.Thread(target=self._writer, daemon=True).start()
        self.control({"subtype": "initialize"}, wait=0)

    # -- 書く
    def _write(self, data: bytes) -> bool:
        """stdin へ書く分を書き込み係に渡す。claude が stdin を読まなくなる（固まる）と、書き込みはパイプの空き（64KB）で
        止まる。ここで書くと、呼んだ側（queue_lock を持った送信など）ごと止まって画面全体が固まる"""
        if self._wdead or self.proc.poll() is not None:
            return False
        self._wq.put(data)
        return True

    def _writer(self) -> None:
        """書き込み係。渡された順に書く。書けなくなったら（プロセスが終わった）残りは捨てる"""
        while True:
            data = self._wq.get()
            try:
                if data is None:
                    self.proc.stdin.close()
                    break
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except (OSError, ValueError):
                break
        self._wdead = True
        while not self._wq.empty():       # 書けなかった分（画像など）を抱えたまま残さない
            self._wq.get_nowait()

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

    def send(self, text: str, model: str, effort: str, images: list[dict] | None = None, keep_close: bool = False) -> None:
        """指示を1つ送り、返答を始める。モデルと effort が前と違えば先に切り替える。
        keep_close は待ちから送るとき、アーカイブの「終わったら閉じる」を待ちを送り終えるまで持ち越す"""
        self.text = text
        self.started = time.time()
        self.ended = 0.0
        self.partial = ""
        self.activity = "考え中"
        self.state = "running"
        self.error = ""
        self.result = None
        self.stopping = False
        self.close_when_done = keep_close
        self.resume_queue = False
        self.injected = []
        self.file_size = -1
        self._clear_prompts()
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

    def can_inject(self, model: str, effort: str) -> bool:
        """返答中の claude に、待たせず直接渡せるか。モデル・effort が今のままで、止めている最中でないとき"""
        return self.alive and self.state == "running" and not self.stopping \
            and (not model or model == self.want_model) and effort == self.want_effort

    def inject(self, text: str, images: list[dict] | None = None) -> None:
        """返答中の claude の stdin にそのまま書く。claude が作業の合間（ツールの実行が終わった直後など）に読み込んで続ける。
        VSCode 拡張が返答中に送った指示と同じ扱いで、返答が終わっていればそのまま次の返答になる"""
        self.last_used = time.time()
        if not self._write(user_line(text, images)):
            raise ApiError(502, "claude に指示を渡せなかった（プロセスが終わっている）")
        self.injected = [x for x in self.injected if time.time() - x[0] < INJECT_RECENT][-4:] + [(time.time(), text)]
        self._bump()

    def recent_injected(self) -> list[str]:
        return [t for at, t in self.injected if time.time() - at < INJECT_RECENT]

    def same_opts(self, effort: str) -> bool:
        """このプロセスのまま送れるか。effort を空（Claude の設定に従う）へ戻すのは途中で切り替えられないので立ち上げ直す。
        モデルの空は「この会話のモデルのまま」（画面の sendModel）で、立ち上げ直しても同じモデルになるので見ない"""
        return bool(effort == self.want_effort or effort)

    def rewind(self, target: str, seen: str | None) -> dict:
        """会話を target の発言の直前まで戻す（制御要求 rewind_conversation。Claude Code の Esc 2回と同じで、
        target の発言とその後ろが会話から外れる。ファイルは戻さない）。返答中なら claude に止めさせてから戻す。
        返事の response（rewound・prefillText・reason）を返す。制御要求そのものが使えない claude なら unsupported"""
        req: dict = {"subtype": "rewind_conversation", "target_message_uuid": target}
        if seen:
            # 画面が見ている最後の行。付けないと、target より後に発言があるだけで stale_target で断られる
            req["last_seen_user_message_uuid"] = seen
        path = cs.transcript_path(self.sid)
        try:
            size0 = os.path.getsize(path) if path else -1
        except OSError:
            size0 = -1
        was_running = self.state == "running"
        if was_running:
            req["interrupt_if_running"] = True
            self.stopping = True             # 止まった返答は「止めた」で締める（待ちの指示は続けて送らない）
            self.resume_queue = False
            self.activity = "止めて巻き戻している"
            for p in self._clear_prompts():  # 確認待ちには拒否を返しておく（返さないと claude が待ち続ける）
                self._respond(p["id"], {"behavior": "deny", "message": "ユーザーが巻き戻した", "interrupt": True})
            self._bump()
        self.last_used = time.time()
        res = self.control(req, wait=REWIND_WAIT)
        if res is None:
            if was_running and self.state == "running":
                self.stopping = False
            return {"error": "claude から返事が無かった"}
        if res.get("subtype") == "error":
            if was_running and self.state == "running":
                self.stopping = False
            return {"unsupported": True, "error": str(res.get("error") or "")}
        body = res.get("response") if isinstance(res.get("response"), dict) else {}
        if body.get("rewound"):
            end = time.time() + 5             # 止めた返答の締め（result）が返事より後に届くことがある
            while self.state == "running" and self.alive and time.time() < end:
                time.sleep(0.05)
            # 消した返答の表示（止めた・完了など）は残さない。次に送るまで返答していない状態にする
            self.text = self.partial = self.error = ""
            self.result = None
            self.injected = []
            self.stopping = False
            self.state = "idle"
            self._clear_prompts()
            # 印は返事の約0.1秒後に書かれる。書かれる前に画面が読み直すと、消した発言がまだ出る
            wait_rewind_mark(path, size0, target)
            self._note_size_now()             # 巻き戻しの印は自分で書いたもの。「外で書き足された」に数えない
            threading.Timer(1.5, self._note_size_now).start()
            self._bump()
        elif was_running and self.state == "running":
            self.stopping = False
        return body

    def _note_size_now(self) -> None:
        if self.state == "running":
            return
        p = cs.transcript_path(self.sid)
        try:
            self.file_size = os.path.getsize(p) if p else -1
        except OSError:
            self.file_size = -1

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
        self.bg_tasks = 0
        self._wq.put(None)                 # 書き込み係を終わらせる（待ったまま残さない）
        own_pids.discard(self.proc.pid)
        for slot in list(self._waits.values()):
            slot[0].set()
        self._clear_prompts()
        if self.state == "running":
            self.ended = time.time()
            self.partial = ""
            if self.stopping:
                self.state = "stopped"
            else:
                self.state = "error"
                self.error = "\n".join(self._stderr[-6:]) or f"claude が終了コード {code} で終わった"
            if self.state == "stopped" and self.resume_queue and queues.get(self.sid):
                self.resume_queue = False      # Esc で止めたが返事が無くプロセスごと止めた。約束どおり待ちを送る
                threading.Thread(target=drain, args=(self.sid,), daemon=True).start()
            elif queues.get(self.sid):
                queue_notes[self.sid] = "止まったので、待ちの指示は送っていない" if self.state == "stopped" \
                    else "うまくいかなかったので、待ちの指示は送っていない"
        elif self._wdead and queues.get(self.sid) and run_for(self.sid) is self:
            # 閉じたあとも裏のタスクで生きていたので、新しいプロセスを立てずに待たせていた分を送る
            threading.Thread(target=drain, args=(self.sid,), daemon=True).start()
        self._bump()

    def _on(self, o: dict) -> None:
        t = o.get("type")
        if t == "rate_limit_event":
            usage_from_event(o.get("rate_limit_info") or {})
            return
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
        if t == "control_cancel_request":    # claude が確認を取り下げた（答えを待たなくなった）
            rid = str(o.get("request_id") or "")
            with self._plock:
                n = len(self._prompts)
                self._prompts = [x for x in self._prompts if x["id"] != rid]
                changed = len(self._prompts) != n
            if changed:
                self._show_prompt()
            return
        if t == "system" and o.get("subtype") == "background_tasks_changed":   # 待機中にも届く
            tasks = o.get("tasks")
            self.bg_tasks = len(tasks) if isinstance(tasks, list) else 0
            self._bump()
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
            if not self.prompt:            # 並列の呼び出しの確認がまだ残っていれば「許可待ち」のまま
                self.activity = "考え中"
            self._bump()
        elif t == "result":
            self._finish(o)

    def _begin_unasked(self) -> None:
        """こちらから送っていないターンが始まった。画面を返答中にする（終わりは result で締める）"""
        # 直接渡した指示が、返答の終わった後（止めた後を含む）に読まれて始まったターンなら、その指示を見せる
        recent = self.recent_injected()
        self.injected = []
        self.text = recent[0] if len(recent) == 1 else ""
        self.started = self.last_used = time.time()
        self.ended = 0.0
        self.partial = ""
        self.activity = "直接渡した指示に返答中" if recent else "届いた依頼に返答中"
        self.state = "running"
        self.error = ""
        self.result = None
        self.stopping = False
        self.file_size = -1
        self._clear_prompts()
        self._bump()

    def _on_request(self, o: dict) -> None:
        """claude からの問い合わせ。can_use_tool（許可・選択式の質問）は画面に出して答えを待つ。ほかは断る"""
        rid = str(o.get("request_id") or "")
        req = o.get("request") or {}
        if req.get("subtype") != "can_use_tool" or not rid:
            self._respond(rid, None, f"ADE では扱えない問い合わせ: {req.get('subtype')}")
            return
        p = make_prompt(rid, str(req.get("tool_name") or ""),
                        req.get("input") if isinstance(req.get("input"), dict) else {},
                        str(req.get("title") or req.get("description") or ""))
        if self.state != "running":
            self._begin_unasked()
        with self._plock:
            self._prompts.append(p)
        self._show_prompt()

    def _clear_prompts(self) -> list[dict]:
        with self._plock:
            pend, self._prompts = self._prompts, []
        self.prompt = None
        return pend

    def _show_prompt(self) -> None:
        """答えていない確認の先頭を画面に出す（無ければ消す）"""
        with self._plock:
            p = self._prompts[0] if self._prompts else None
        self.prompt = p
        if p:
            self.activity = "質問の答え待ち" if p["kind"] == "ask" else f"{p['label']} の許可待ち"
        self._bump()

    def _respond(self, rid: str, response: dict | None, error: str = "") -> bool:
        body = {"subtype": "success", "request_id": rid, "response": response} if response is not None \
            else {"subtype": "error", "request_id": rid, "error": error}
        return self._write((json.dumps({"type": "control_response", "response": body}, ensure_ascii=False) + "\n").encode("utf-8"))

    def answer(self, rid: str, allow: bool, answers: dict | None = None, message: str = "") -> None:
        """確認待ちに答える。許可なら元の入力のまま（質問なら answers を足して）、拒否なら理由を添えて返す"""
        with self._plock:              # 別のタブから同時に答えても、claude に渡すのは1回だけ
            p = next((x for x in self._prompts if x["id"] == rid), None)
            if p:
                self._prompts.remove(p)
        if not p:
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
        self.activity = "考え中"
        self._show_prompt()               # 並列の呼び出しの次の確認があれば、それを出す

    def _finish(self, o: dict) -> None:
        """1回の返答が終わった。プロセスは残し、待ちがあれば次を送る"""
        ok = not o.get("is_error") and o.get("subtype") == "success"
        self.result = {"ok": ok, "cost": o.get("total_cost_usd"), "ms": o.get("duration_ms"),
                       "turns": o.get("num_turns"), "text": "" if ok else str(o.get("result") or o.get("subtype"))}
        self.ended = self.last_used = time.time()
        self.partial = ""
        self._clear_prompts()
        if self.stopping:
            self.state = "stopped"         # 直接渡した指示は残す（止めた後に読まれて次のターンになることがある）
        elif ok:
            self.state = "done"
            self.injected = []             # 普通に終わったなら読まれたものとみなす（後のターンに古い指示の名前を付けない）
        else:
            self.state = "error"
            self.error = self.result["text"] or "\n".join(self._stderr[-6:])
        self.stopping = False
        self._bump()
        threading.Timer(2.0, self._note_size, args=(self.ended,)).start()
        if ok and store.snapshot()["sessions"].get(self.sid, {}).get("title_job") == "pending":
            store.remember(self.sid, title_job="making")
            threading.Thread(target=make_title, args=(self.sid,), daemon=True).start()
        if self.close_when_done and not queues.get(self.sid):
            # アーカイブで「終わったら閉じる」。閉じるかは待ちを送り始める前に決める（後で見ると、drain が
            # 最後の待ちを取り出した直後に閉じてしまい、その指示が届かない）。待ちがあれば送り終えてから閉じる
            self.close()
        elif self.state == "done" or (self.state == "stopped" and self.resume_queue):
            self.resume_queue = False
            # 読み取りスレッドの上で送ると、モデルの切り替え（control の返事待ち）を自分で読めずに5秒ずつ固まる
            threading.Thread(target=drain, args=(self.sid,), daemon=True).start()
        elif queues.get(self.sid):
            queue_notes[self.sid] = "止まったので、待ちの指示は送っていない" if self.state == "stopped" \
                else "うまくいかなかったので、待ちの指示は送っていない"
            self._bump()

    def _note_size(self, ended: float) -> None:
        if self.state == "running" or self.ended != ended:
            return
        p = cs.transcript_path(self.sid)
        try:
            self.file_size = os.path.getsize(p) if p else -1
        except OSError:
            self.file_size = -1

    # -- 止める・閉じる
    def stop(self, resume_queue: bool = False) -> None:
        """返答だけ止める（VSCode の停止と同じ interrupt）。プロセスは残す。返事が無ければプロセスごと止める。
        resume_queue なら、止まったあとに待ちの指示を続けて送る"""
        if self.state != "running" or not self.alive:
            return
        if self.stopping:                  # 止めている最中にもう一度（■ と Esc）。後の操作の続け方だけ取る
            self.resume_queue = resume_queue
            return
        self.stopping = True
        self.resume_queue = resume_queue
        self.activity = "止めている"
        # 確認待ちのまま止めるときは、先に全部に拒否を返す（返さないと claude が待ち続ける）
        for p in self._clear_prompts():
            self._respond(p["id"], {"behavior": "deny", "message": "ユーザーが止めた", "interrupt": True})
        self._bump()
        self.control({"subtype": "interrupt"}, wait=0)

        started = self.started

        def fallback() -> None:            # 同じ返答のまま止まらないときだけ（次の返答が始まっていたら触らない）
            if self.state == "running" and self.stopping and self.alive and self.started == started:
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
        self._wq.put(None)                  # 先に渡した分を書き終えてから閉じる
        self._wdead = True                  # 閉じた後に渡されたものは、今までどおりすぐ失敗にする

    def closing(self) -> bool:
        """閉じ始めた（stdin を閉じた）。プロセスはまだ生きていても、もう送れない"""
        return self._wdead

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
                "alive": self.alive, "prompt": self.prompt, "stopping": self.stopping, "bg_tasks": self.bg_tasks,
                "want_model": self.want_model, "want_effort": self.want_effort,
                "queue": queue_view(self.sid), "queue_note": queue_notes.get(self.sid, "")}


INJECT_RECENT = 600     # 直接渡した指示を「まだ読まれていないかも」と見なす時間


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
            if r.state != "running" and not r.bg_tasks and not queues.get(r.sid) and now - r.last_used > IDLE_CLOSE_SEC:
                r.close()


WATCH_SEC = 3.0


def foreign_rows(r: "Run") -> bool:
    """待機中の常駐プロセスが最後に見た大きさより後ろに、発言・返答の行か巻き戻しの印があるか。
    待機中の claude が自分で書くのは last-prompt・cost-state などの行で、system・attachment の行も後から足すこと
    がある（away_summary など）ので、user・assistant だけを見る"""
    p = cs.transcript_path(r.sid)
    if not p or r.file_size < 0:
        return False
    got = read_more(p, r.file_size)
    if got is None:
        return True                           # 縮んだ
    for o in got[0]:
        if o.get("type") == "last-prompt" and o.get("rewound") is True:
            return True
        if o.get("uuid") and not o.get("isSidechain") and o.get("type") in ("user", "assistant"):
            return True
    return False


def watch_runs() -> None:
    """ほか（ターミナルの claude --resume・VSCode）でこの会話が開かれた・巻き戻された・書き足されたら、待機中の
    常駐プロセスを閉じる。残すと古い会話をメモリに持ったまま、別セッションからの依頼などに答えて古い枝へ書き続ける
    （11/25 に実際に起きた）。次に ADE から送るときは start_send が今の会話ファイルから立ち上げる（ほかで開いていれば分岐）"""
    while True:
        time.sleep(WATCH_SEC)
        # 裏のタスクが残っているプロセスは閉じても終わらない（タスクが終わると自分で続きを始める）。終わるまで閉じない
        rs = [r for r in alive_runs() if r.state != "running" and not r.rewinding and not r.closing() and not r.bg_tasks]
        if not rs:
            continue
        try:
            live = cs.collect()["sessions"]
        except Exception:  # noqa: BLE001  一覧が取れない回は飛ばす
            continue
        for r in rs:
            why = ""
            if any(x.get("sessionId") == r.sid and x.get("pid") not in own_pids and x.get("pid") not in btw_pids
                   for x in live):
                why = "ほかで開かれた"
            elif r.stale() and foreign_rows(r):
                why = "外で書き足された・巻き戻された"
            if why and r.state != "running" and not r.rewinding and r.alive:
                print(f"{time.strftime('%F %T')} claude-ade: {r.sid[:8]} の常駐プロセスを閉じた（{why}）", file=sys.stderr)
                r.close()


def base_args(model: str, effort: str) -> list[str]:
    # VSCode 拡張と同じ起動の仕方（-p は付けず、stream-json の入出力で常駐させる）
    # 許可確認と選択式の質問（AskUserQuestion）は stdin/stdout の control_request で受け取り、画面で答える
    a = [CLAUDE_BIN, "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
         "--include-partial-messages", "--permission-prompt-tool", "stdio"]
    if model:
        if is_local(model):
            cfg = local_model()
            if not cfg:
                raise ApiError(400, f"ローカルモデルの設定がない（{LOCAL_MODEL_FILE} に model と baseUrl を書く）")
            model = cfg["model"]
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


class MustWait(ApiError):
    """前のプロセスが裏のタスクを抱えて生きているので、いま新しいプロセスを立てられない（立てると同じ会話を
    2本のプロセスが持ち、両方がタスクの終わりに反応して続きを始める）。送る側は待ちに入れる"""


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
_attach_locks: dict[str, threading.Lock] = {}
_attach_locks_lock = threading.Lock()


def attach_lock(sid: str) -> threading.Lock:
    """子ごとの鍵。同じ子への送信と回答はキーが混ざらないよう1つずつにするが、別の子は待たせない
    （1つの回答で最長 35〜50 秒持つので、全体で1つの鍵だとほかの子への送信が 409 になっていた）"""
    with _attach_locks_lock:
        return _attach_locks.setdefault(sid[:8], threading.Lock())


def bg_holder(sid: str) -> dict | None:
    """その会話を開いている claude --bg の子（ADE 以外）。無ければ None"""
    for x in others_holding(sid):
        if x.get("kind") == "bg" and x.get("pid"):
            return x
    return None


def session_info(pid: int) -> dict:
    try:
        o = json.loads((HOME / ".claude" / "sessions" / f"{int(pid)}.json").read_text())
        return o if isinstance(o, dict) else {}
    except (OSError, ValueError):
        return {}


def session_status(pid: int) -> str:
    return str(session_info(pid).get("status") or "")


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


# ---------------------------------------------------------------- 子セッションの確認（質問・許可）
# 確認待ちの子は、会話ファイルの末尾に「答えの付いていない呼び出し」（AskUserQuestion・許可待ちのツール）が残っている。
# そこからカードを作り、答えは子の画面（claude attach）に数字キー・右矢印・Esc で送る

def job_state(sid: str) -> dict:
    """claude --bg の子のジョブの状態（~/.claude/jobs/<sid先頭8桁>/state.json）。確認待ちなら tempo=blocked で、
    needs に CLI 自身が待っている内容を書く（"approve Bash: <コマンド>" / "answer: <質問> (<選択肢> · …)"）"""
    for i in range(2):              # CLI が書き換えている途中だと読めないことがある。少し待ってもう一度だけ
        try:
            o = json.loads((HOME / ".claude" / "jobs" / sid[:8] / "state.json").read_text())
            return o if isinstance(o, dict) else {"_err": True}
        except FileNotFoundError:
            return {}
        except (OSError, ValueError):
            if i == 0:
                time.sleep(0.05)
    return {"_err": True}


_squash_re = re.compile(r"\s+")


def _squash(t: str) -> str:
    return _squash_re.sub("", t or "")


def _input_text(inp: dict) -> str:
    """呼び出しの入力の文字の値をつないだもの（needs の文と突き合わせる）"""
    out: list[str] = []
    for v in (inp or {}).values():
        if isinstance(v, str):
            out.append(v)
        elif isinstance(v, (list, dict)):
            out.append(json.dumps(v, ensure_ascii=False))
    return _squash(" ".join(out))


_pending_cache: dict[str, tuple[tuple, list[dict]]] = {}
_pending_lock = threading.Lock()


def _pending_calls(path: str) -> list[dict]:
    """_pending_calls_raw を、ファイルの大きさと更新時刻が同じあいだ使い回す（待っている子は会話を書かないので、
    毎秒・タブごとに末尾を読み直さずに済む）"""
    try:
        st = os.stat(path)
    except OSError:
        return []
    key = (st.st_size, st.st_mtime_ns)
    with _pending_lock:
        hit = _pending_cache.get(path)
    if hit and hit[0] == key:
        return hit[1]
    res = _pending_calls_raw(path)
    with _pending_lock:
        if len(_pending_cache) > 64:
            _pending_cache.clear()
        _pending_cache[path] = (key, res)
    return res


def _pending_calls_raw(path: str) -> list[dict]:
    """会話ファイルの末尾にある、答え（tool_result）の付いていない呼び出し。古い順"""
    done: set[str] = set()
    pending: list[dict] = []
    for n, ln in enumerate(_lines_backward(path, max_bytes=6_000_000, block=1_000_000)):
        if ln is None or n > 600:
            break
        if not ln.strip() or len(ln) > 3_000_000:
            continue
        try:
            o = json.loads(ln)
        except ValueError:
            continue
        c = (o.get("message") or {}).get("content")
        if o.get("type") == "user":
            if isinstance(c, str):
                if not o.get("isMeta"):
                    break                      # 人の発言まで戻ったので、それより前は終わった呼び出し
                continue
            blocks = [b for b in c or [] if isinstance(b, dict)]
            done.update(str(b.get("tool_use_id")) for b in blocks if b.get("type") == "tool_result")
            if blocks and all(b.get("type") == "text" for b in blocks) and not o.get("isMeta"):
                break
        elif o.get("type") == "assistant" and isinstance(c, list):
            for b in reversed(c):
                if isinstance(b, dict) and b.get("type") == "tool_use" and str(b.get("id")) not in done:
                    pending.append(b)
    pending.reverse()
    return pending


_approve_re = re.compile(r"^approve ([^:\n]+):\s*(.*)$", re.S)


def child_prompt(pid: int, sid: str) -> dict | None:
    try:
        return _child_prompt(pid, sid)
    except Exception as e:          # 変な形の会話ファイル・state.json で SSE ごと落とさない
        print(f"child_prompt: {e!r}", file=sys.stderr)
        return None


def _first_question(inp: dict) -> str:
    qs = inp.get("questions")
    q0 = qs[0] if isinstance(qs, list) and qs else None
    return str(q0.get("question") or "") if isinstance(q0, dict) else ""


def _screen_key(t: str) -> str:
    """画面の文字と needs を比べるための形。空白と枠の罫線を除く（折り返しや枠で切れても比べられる）"""
    return re.sub(r"[\s\u2500-\u257f]+", "", t)


def _child_prompt(pid: int, sid: str) -> dict | None:
    """確認待ち（status=waiting）の claude --bg の子が、いま何を聞いているか。無ければ None。
    何を待っているかは CLI 自身が書く needs を正にする（会話ファイルの答え待ちの呼び出しは、並列の呼び出しや
    サブエージェントの許可では、子の画面の確認と一致しないことがあるため）。会話ファイルは中身（選択肢・コマンド）を
    補うのに使い、needs と一致したものだけを使う"""
    si = session_info(pid)
    if si.get("status") != "waiting":
        return None
    js = job_state(sid)
    needs = str(js.get("needs") or "").strip()
    if js.get("tempo") != "blocked" or not needs:
        return None
    # ID は needs と「待ちに入った時刻」から作る。state.json の updatedAt は待っている間も要約の書き換えで動くので使わない
    key = "needs:" + hashlib.sha1(f"{needs}\n{si.get('statusUpdatedAt') or ''}".encode()).hexdigest()[:16]
    path = cs.transcript_path(sid)
    pending = _pending_calls(path) if path else []

    def wrap(p: dict, readonly: bool = False) -> dict:
        p["id"] = key                          # ID は needs から作る（会話ファイルの呼び出し ID は子の画面と一致する保証が無い）
        p["call"] = p.get("call") or ""
        p["child"] = True
        p["job"] = sid[:8]
        p["needs"] = needs
        if readonly:
            p["readonly"] = True
        return p

    m = _approve_re.match(needs)
    if needs.startswith("answer:"):
        asks = [b for b in pending if b.get("name") == "AskUserQuestion" and isinstance(b.get("input"), dict)]
        hit = [b for b in asks if _first_question(b["input"]) and _squash(_first_question(b["input"])) in _squash(needs)]
        if len(hit) == 1:
            p = make_prompt(str(hit[0].get("id")), "AskUserQuestion", hit[0]["input"])
            p["call"] = str(hit[0].get("id"))
            return wrap(p)
        # サブエージェントの質問など、選択肢を確かめられないものは中身だけ見せて、答えは子の画面に任せる
        p = make_prompt(key, "", {})
        p["summary"] = needs[len("answer:"):].strip()[:600]
        return wrap(p, readonly=True)
    if m:
        tool, what = m.group(1).strip(), m.group(2).strip()
        p = None
        want = _squash(what)          # 全文で比べる（先頭だけだと、後ろが違うコマンドの中身をカードに出してしまう）
        hit = [b for b in pending if str(b.get("name") or "") == tool and isinstance(b.get("input"), dict)
               and want and want in _input_text(b["input"])]
        if len(hit) == 1:
            p = make_prompt(str(hit[0].get("id")), tool, hit[0]["input"])
            p["call"] = str(hit[0].get("id"))
        else:
            # サブエージェントからの許可など、本体の会話ファイルに無いもの。needs の文だけで出す（答え方は同じ）
            p = make_prompt(key, tool, {})
            p["summary"] = what[:600]
            p["detail"] = ""
        return wrap(p, readonly=tool == "ExitPlanMode")
    # 計画の承認など、形の分からない確認。中身だけ見せて、答えは子の画面に任せる
    p = make_prompt(key, "", {})
    p["summary"] = needs[:600]
    return wrap(p, readonly=True)


def child_keys(p: dict, allow: bool, choices: list) -> list[bytes]:
    """カードの答えを、子の画面に送るキーの列にする。確認の画面は数字で選べる（許可の 1 は Yes、Esc はキャンセル）"""
    if p["kind"] != "ask":
        return [b"1" if allow else b"\x1b"]
    if not allow:
        return [b"\x1b"]
    qs = p.get("questions") or []
    if len(choices) != len(qs):
        raise ApiError(400, "答えの数が質問と合わない")
    keys: list[bytes] = []
    for q, ch in zip(qs, choices):
        n = len(q["options"])
        other = str((ch or {}).get("other") or "").strip()
        picks = [int(i) for i in (ch or {}).get("i") or [] if isinstance(i, int) and 0 <= i < n]
        if other:
            if q["multi"]:
                raise ApiError(400, "複数選択の自由入力は子セッションからは送れない（子の画面で答えて）")
            if "\n" in other or len(other) > 500:
                raise ApiError(400, "自由入力は500字以内・1行で")
            keys += [str(n + 1).encode(), re.sub(r"[\x00-\x1f\x7f]", "", other).encode("utf-8"), b"\r"]
        elif q["multi"]:
            if not picks:
                raise ApiError(400, "選んでいない質問がある")
            keys += [str(i + 1).encode() for i in sorted(set(picks))] + [b"\x1b[C"]
        else:
            if len(picks) != 1:
                raise ApiError(400, "選んでいない質問がある")
            keys.append(str(picks[0] + 1).encode())
    if len(qs) > 1 or any(q["multi"] for q in qs):
        keys.append(b"1")                      # 最後の Review 画面の「Submit answers」
    return keys


def _result_seen(path: Path, start: int, rid: str) -> bool:
    try:
        with open(path, "rb") as f:
            f.seek(start)
            chunk = f.read()
    except OSError:
        return False
    for line in chunk.split(b"\n"):
        if rid.encode() not in line:
            continue
        try:
            o = json.loads(line)
        except ValueError:
            continue
        c = (o.get("message") or {}).get("content")
        if o.get("type") == "user" and isinstance(c, list) and any(
                isinstance(b, dict) and b.get("type") == "tool_result" and str(b.get("tool_use_id")) == rid for b in c):
            return True
    return False


def child_answer(holder: dict, sid: str, rid: str, allow: bool, choices: list) -> None:
    import pty
    import select
    import fcntl
    import struct
    import termios
    pid = int(holder["pid"])
    job = sid[:8]
    p = child_prompt(pid, sid)
    if not p or p["id"] != rid:
        raise ApiError(409, "その確認はもう終わっている")
    if p.get("readonly"):
        raise ApiError(409, f"この確認は子の画面で答えて（ターミナルで claude attach {job}）")
    keys = child_keys(p, allow, choices)
    call = p.get("call") or ""
    path = Path(cs.transcript_path(sid) or "")
    start = path.stat().st_size if path.is_file() else 0
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))
    env = {**child_env(), "TERM": "xterm-256color"}
    cwd = holder.get("cwd") if os.path.isdir(str(holder.get("cwd") or "")) else str(HOME)
    proc = subprocess.Popen([CLAUDE_BIN, "attach", job], stdin=slave, stdout=slave, stderr=slave, cwd=cwd,
                            env=env, start_new_session=True)
    os.close(slave)
    buf = bytearray()

    def pump(sec: float, until=None) -> bool:
        """sec 秒読む（読まないと子の描画で pty が詰まる）。until(画面の文字) が真になったら True で戻る"""
        end = time.time() + sec
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.1)
            if r:
                try:
                    d = os.read(master, 65536)
                except OSError:
                    return False
                if not d:
                    return False
                buf.extend(d)
                if until and until(_ansi_re.sub("", buf.decode("utf-8", "replace"))):
                    return True
            if proc.poll() is not None:
                return False
        return False

    try:
        if not pump(ATTACH_READY_MAX, until=lambda t: any(m in t for m in _PROMPT_MARKS)):
            raise ApiError(409, "子の画面に確認が出ていなかった（もう答えた・別の確認かも）")
        now_p = child_prompt(pid, sid)
        if not now_p or now_p["id"] != rid:
            raise ApiError(409, "その確認はもう終わっている")
        # state.json が古いまま次の確認が出ていると、カードと違う確認に答えてしまう。画面の確認にカードの中身があるか見る
        want = p["needs"]
        m = _approve_re.match(want)
        want = m.group(2) if m else (want[len("answer:"):].split(" (")[0] if want.startswith("answer:") else want)
        frag = _screen_key(html.unescape(want))[:24]
        pump(0.3)
        tail = _screen_key(_ansi_re.sub("", buf.decode("utf-8", "replace")))[-6000:]
        if frag and frag not in tail:
            raise ApiError(409, f"子の画面の確認がカードと違う（ターミナルで claude attach {job} で確かめて）")
        pump(0.3)
        for k in keys:
            os.write(master, k)
            pump(0.4)
        end = time.time() + 15
        while time.time() < end:
            pump(0.4)
            js = job_state(sid)
            if (call and _result_seen(path, start, call)) or session_status(pid) != "waiting" \
                    or (not js.get("_err") and str(js.get("needs") or "").strip() != p["needs"]):
                return
        raise ApiError(502, "子の画面に送ったが、答えが届いたか確かめられなかった（子の画面を確認して）")
    finally:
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


def new_run(sid: str, args: list[str], cwd: str, model: str, effort: str) -> Run:
    """claude を起動する。起動できない（claude の入れ替え中など）ときは ApiError にする。
    ただの例外のままだと、待ちから送るとき（drain）に取り出した指示が戻されずに消える"""
    try:
        return Run(sid, args, cwd, model, effort)
    except OSError as e:
        raise ApiError(502, f"claude を起動できなかった: {e}")


def resume_dir(path: str) -> str:
    """閉じていた会話を立ち上げ直すフォルダ。会話が始まった場所（そのプロジェクト）を使う。
    最後の cwd は作業中に cd した先（/mnt/c や ~ など）なので使わない。始まった場所が無ければ最後の cwd、それも無ければホーム"""
    m = file_meta(path)
    for c in (m.get("start_cwd"), m.get("cwd")):
        if c and os.path.isdir(c):
            return c
    return str(HOME)


def start_send(sid: str, text: str, model: str, effort: str, images: list[dict], keep_close: bool = False) -> str:
    """会話 sid に指示を送り始める。この画面のプロセスが残っていればそこへ送る（VSCode のタブと同じ）。
    無ければ起動する。ほかで開いている会話は分岐させる。戻り値は resume か fork"""
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    r = run_for(sid)
    if r and r.alive and r.closing():
        raise MustWait(409, "前のプロセスが裏の作業を終えるのを待っている。終わったら送る")
    mine = r if r and r.alive and not r.closing() and r.sid == sid and r.state != "running" else None
    others = others_holding(sid)
    # 自分が書いた行（裏のタスクの通知など）で伸びただけなら読み直さない。見るのはほかが書いた発言・返答だけ（watch_runs と同じ）
    outside = bool(mine and (others or (mine.stale() and foreign_rows(mine))))
    # effort を既定に戻すだけなら、裏のタスクが残っている間は今の effort のまま送る（立ち上げ直しは次に送るとき）
    # ローカルモデルと Anthropic のモデルの行き来は、接続先（環境変数）が違うので立ち上げ直す
    cross = bool(mine and model and is_local(model) != mine.local)
    if mine and (outside or cross or (not mine.bg_tasks and not mine.same_opts(effort))):
        # ほかで開かれた・外で書き足された・effort を Claude の既定に戻す・接続先を変える → このプロセスの記憶は使わず読み直す
        if mine.bg_tasks:
            raise MustWait(409, "この会話がほかでも開かれたか書き足されていて、裏の作業（コマンドやエージェント）も残っている。終わったら送る")
        mine.close()
        end = time.time() + 3
        while mine.alive and time.time() < end:
            time.sleep(0.1)
        if mine.alive:
            raise MustWait(409, "前のプロセスが終わるのを待っている。終わったら送る")
        mine = None
    if mine:
        mine.send(text, model, effort, images, keep_close)
        return "resume"
    mode = "resume"
    if others:
        if any(x.get("status") == "busy" for x in others):
            raise ApiError(409, "VSCode かターミナルで作業中。終わってから送って")
        mode = "fork"
    cwd = (others[0] if others else {}).get("cwd") or (r.cwd if r else "") or resume_dir(path)
    if not os.path.isdir(cwd):
        cwd = resume_dir(path)
    # 「Claude の設定に従う」でも、続きはその会話で使っていたモデルで起動する（ほかの会話の /model に引きずられない）
    args = base_args(model or session_model(path), effort) + ["--resume", sid] + (["--fork-session"] if mode == "fork" else [])
    if mode == "resume":
        args += resume_at_args(sid, path)     # ADE で --resume-session-at の形で巻き戻した直後
    run = new_run(sid, args, cwd, model, effort)
    with runs_lock:
        runs[sid] = run
    run.send(text, model, effort, images, keep_close)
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
            start_send(sid, it["text"], it["model"], it["effort"], it["images"], bool(r and r.close_when_done))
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
        lock = attach_lock(sid)
        if not lock.acquire(timeout=20):
            raise ApiError(409, "この子セッションへの送信・回答の途中。少し待って")
        try:
            attach_send(holder, sid, text)
        finally:
            lock.release()
        return {"ok": True, "mode": "attach"}
    with queue_lock:
        r = run_for(sid)
        if r and r.rewinding:
            raise ApiError(409, "巻き戻している最中。少し待って")
        if r and r.state == "running":
            # 返答中でも、待ちが無くて設定が同じなら claude にそのまま渡す（作業の合間に読み込まれる）。
            # 分岐した返答なら分岐先の会話に続ける
            if not queues.get(r.sid) and r.can_inject(model, effort):
                r.inject(text, images)
                return {"ok": True, "mode": "inject"}
            # それ以外（モデル・effort を変えた・止めている最中・先に待ちがある）は返答が終わってから順に送る
            return enqueue(r.sid, text, model, effort, images)
        try:
            mode = start_send(sid, text, model, effort, images)
        except MustWait as e:
            # 前のプロセスが終わる（または裏のタスクが終わって返答を締める）と drain が送る
            return enqueue(r.sid if r else sid, text, model, effort, images, note=str(e))
    return {"ok": True, "mode": mode}


def enqueue(key: str, text: str, model: str, effort: str, images: list[dict], note: str = "") -> dict:
    """待ちの末尾に足す。queue_lock の中で呼ぶ"""
    q = queues.setdefault(key, [])
    if len(q) >= MAX_QUEUE:
        raise ApiError(409, f"待ちは{MAX_QUEUE}件まで")
    if sum(len(im["data"]) for it in q for im in it["images"]) + sum(len(im["data"]) for im in images) > MAX_QUEUE_IMAGES:
        raise ApiError(409, "待ちの画像が多すぎる。先に流れるのを待って")
    q.append({"id": uuid.uuid4().hex[:12], "text": text, "model": model, "effort": effort, "images": images})
    if note:
        queue_notes[key] = note
    else:
        queue_notes.pop(key, None)
    queue_changed(key)
    return {"ok": True, "queued": True, "queue": queue_view(key)}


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
    cwd = os.path.realpath(os.path.expanduser(wsl_path(str(body.get("cwd") or "")) or default_folder()))
    if not os.path.isdir(cwd):
        raise ApiError(400, f"フォルダが無い: {cwd}")
    name = str(body.get("name") or "").strip()[:80]
    sid = str(uuid.uuid4())
    args = base_args(model, effort) + ["--session-id", sid] + (["--name", name] if name else [])
    run = new_run(sid, args, cwd, model, effort)
    store.remember(sid, cwd=cwd, name=name or None, created_by="ade",
                   title_job=None if (name or is_local(model)) else "pending")   # ローカルの会話は題名のために Anthropic へ送らない
    store.touch_folder(cwd)
    with runs_lock:
        runs[sid] = run
    run.send(text, model, effort, images)
    return {"ok": True, "sid": sid}


# ---------------------------------------------------------------- 会話の題名（haiku）
# Claude Code の自動の題名（ai-title）は、ADE のような stream-json の起動では作られない。一覧の名前が1発目の指示の文面に
# なるので、ADE で始めた会話は最初の返答が終わったところで haiku に題名を付けさせる（state.json の ai_name）。
# 会話ファイルには書かない。表示は ADE で付けた名前・/rename・Claude Code の題名が先で、ai_name はその次

TITLE_MODEL = "haiku"
TITLE_TIMEOUT = 90
TITLE_PROMPT = ("次の会話のやりとりを読んで、会話の題名を日本語で1つ付けて。何についての会話かが分かる20字前後の名詞句にする。"
                "話し言葉をそのまま使わない。「です」「ます」で終えない。かぎかっこ・句点・記号・前置き・説明は付けない。題名だけを1行で返す。")
_title_busy: set[str] = set()


def log(msg: str) -> None:
    print(f"{time.strftime('%F %T')} claude-ade: {msg}", file=sys.stderr)


_title_lock = threading.Lock()


def first_exchange(path: str, limit: int = 1500) -> tuple[str, str]:
    """会話の最初の指示と、それへの最初の返答の文（どちらも limit 文字まで）"""
    u, a = "", ""
    try:
        with open(path, "rb") as f:
            for n, line in enumerate(f):
                if n > 4000 or (u and a):
                    break
                if b'"user"' not in line and b'"assistant"' not in line:
                    continue
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(o, dict) or o.get("isMeta") or o.get("isSidechain"):
                    continue
                c = (o.get("message") or {}).get("content")
                if o.get("type") == "user" and not u:
                    texts = [c] if isinstance(c, str) else [b.get("text") or "" for b in c or [] if isinstance(b, dict) and b.get("type") == "text"]
                    kind, t = user_text("\n".join(texts))
                    if kind == "user":
                        u = t[:limit]
                elif o.get("type") == "assistant" and u and not a and isinstance(c, list):
                    a = "\n".join(b.get("text") or "" for b in c if isinstance(b, dict) and b.get("type") == "text").strip()[:limit]
    except OSError:
        pass
    return u, a


def user_prompts(path: str, each: int = 120, budget: int = 4000) -> list[str]:
    """会話の中のユーザーの指示（ツールの結果・メタは除く）を、each 文字ずつ。多ければ間引いて budget 文字に収める"""
    out = []
    try:
        with open(path, "rb") as f:
            for line in f:
                if b'"type":"user"' not in line or b'"tool_result"' in line:
                    continue
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(o, dict) or o.get("isMeta") or o.get("isSidechain"):
                    continue
                c = (o.get("message") or {}).get("content")
                texts = [c] if isinstance(c, str) else [b.get("text") or "" for b in c or [] if isinstance(b, dict) and b.get("type") == "text"]
                kind, t = user_text("\n".join(texts))
                if kind == "user" and t:
                    out.append(" ".join(t.split())[:each])
    except OSError:
        pass
    n = max(1, budget // (each + 4))
    if len(out) > n:                          # 均等に間引く（最初と最後は残る）
        out = [out[round(i * (len(out) - 1) / (n - 1))] for i in range(n)] if n > 1 else out[-1:]
    return out


def _clean_title(t: str) -> str:
    t = (t or "").strip().splitlines()[0].strip() if (t or "").strip() else ""
    t = re.sub(r"^(題名|タイトル)\s*[:：]\s*", "", t).strip(" \t「」『』\"'`*#。")
    return t[:60]


def make_title(sid: str, whole: bool = False, as_name: bool | None = None) -> None:
    """haiku に題名を付けさせる。whole なら会話の中のユーザーの指示も渡す（作り直し用）。
    as_name なら ADE の名前（一番優先）、そうでなければ ai_name（一番下の候補）に入れる。既定は whole と同じ"""
    if as_name is None:
        as_name = whole
    with _title_lock:
        if sid in _title_busy:
            return
        _title_busy.add(sid)
    try:
        path = cs.transcript_path(sid)
        if not path:
            return
        u, a = first_exchange(path)
        if not u:
            return
        body = f"{TITLE_PROMPT}\n\n# 最初の指示\n{u}\n\n# 最初の返答\n{a}"
        if whole:
            # 新しい側の抜粋だと、直近の作業に引っ張られて全体の題名にならない（試験で「題名づくりの試験を実行中です」になった）。
            # 会話の中のユーザーの指示を並べて、全体の流れを渡す
            ps = "\n".join(f"- {x}" for x in user_prompts(path))
            body += f"\n\n# この会話でのユーザーの指示（古い順。題名はこの全体に合わせる）\n{ps}"
        # btw と同じく、MCP・スキル・設定（フックと CLAUDE.md）・自動メモリを外す（外さないと1回5万トークンほど乗る）
        args = [CLAUDE_BIN, "-p", "--output-format", "json", "--no-session-persistence", "--tools", "",
                "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "", "--model", TITLE_MODEL]
        env = {**child_env(), "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}
        proc = subprocess.Popen(args, cwd=str(STATE_DIR), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, env=env, text=True, encoding="utf-8")
        btw_pids.add(proc.pid)               # 一覧に出さない
        try:
            out, err = proc.communicate(body, timeout=TITLE_TIMEOUT)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            log(f"{sid[:8]} の題名: 時間切れ")
            return
        finally:
            btw_pids.discard(proc.pid)
        try:
            o = json.loads(out or "{}")
        except ValueError:
            log(f"{sid[:8]} の題名: 返事が読めない（{(err or '')[-200:]}）")
            return
        title = _clean_title(str(o.get("result") or "")) if not o.get("is_error") else ""
        us = o.get("usage") or {}
        log(f"{sid[:8]} の題名: {title or '（作れなかった）'}（入力 {us.get('input_tokens', 0)}"
            f"+キャッシュ {us.get('cache_read_input_tokens', 0) + us.get('cache_creation_input_tokens', 0)}・出力 {us.get('output_tokens', 0)}"
            f"・{o.get('total_cost_usd', 0)} ドル）")
        if title:
            # 作り直しは本人が頼んだものなので、ADE で付けた名前（一番優先される）として入れる。自動のときは一番下の候補
            store.remember(sid, **({"name": title} if as_name else {"ai_name": title}))
    finally:
        store.remember(sid, title_job="")
        with _title_lock:
            _title_busy.discard(sid)
        global _sess_cache
        _sess_cache = (0.0, {})
        notify()


def api_retitle(body: dict) -> dict:
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "sid がおかしい")
    if not cs.transcript_path(sid):
        raise ApiError(404, "会話ファイルが見つからない")
    # auto: まとめて付け直すとき。中身は作り直しと同じだが、ai_name に入れる（あとで付けた名前や Claude Code の題名が勝つ）
    threading.Thread(target=make_title, args=(sid, True, not body.get("auto")), daemon=True).start()
    return {"ok": True}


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


BTW_DELTA_CHARS = 15_000   # 2回目以降に足す「前の質問のあと会話に増えた部分」の文字数
BTW_DELTA_BYTES = 4_000_000


def btw_delta(path: str, off: int, budget: int = BTW_DELTA_CHARS) -> tuple[str, int]:
    """会話ファイルの off バイト目から末尾までに増えた発言を、btw_excerpt と同じ形で新しい側から budget 文字ぶん返す。
    戻り値は（抜粋, 読み終えた位置）。読み終えた位置は最後の改行の直後（書きかけの行は次に回す）"""
    try:
        with open(path, "rb") as f:
            end = f.seek(0, 2)
            if end <= off:
                return "", min(off, end)
            start = max(off, end - BTW_DELTA_BYTES)
            f.seek(start)
            data = f.read(end - start)
    except OSError:
        return "", off
    last = data.rfind(b"\n")
    if last < 0:
        return "", off
    upto = start + last + 1
    lines = data[:last].split(b"\n")
    if start > off:            # 増えた分が多すぎて頭を読んでいない。途中から始まる行は捨てる
        lines = lines[1:]
    out: list[str] = []
    used = 0
    for ln in reversed(lines):
        if not ln.strip() or len(ln) > 6_000_000:
            continue
        for e in reversed(parse_chunk(ln, {})):
            t = _excerpt_line(e)
            if not t:
                continue
            if out and used + len(t) > budget:
                out.append("（これより前に増えた発言は省いてある）")
                return "\n\n".join(reversed(out)), upto
            out.append(t)
            used += len(t) + 2
    return "\n\n".join(reversed(out)), upto


def _compact_summary(raw: bytes) -> str:
    try:
        o = json.loads(raw)
    except ValueError:
        return ""
    c = (o.get("message") or {}).get("content")
    return c if isinstance(c, str) else "\n".join(
        b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")


BTW_MAX_CHATS = 4          # 同時に開いておく脇道の相手の数（超えたら古い待機中のものから閉じる）
BTW_IDLE_SEC = 600         # 使われないまま閉じるまでの時間
btws: dict[str, "BtwChat"] = {}
btw_lock = threading.Lock()


class BtwChat:
    """脇道の質問の相手。ツールを持たない claude を常駐させ、質問を重ねられるようにする（会話には書き足さない）。
    最初の質問にだけ会話の抜粋を付け、2回目以降は質問だけを送る（起動もコンテキスト送りも要らないので速い）"""

    def __init__(self, sid: str, cwd: str, args: list[str], first_prefix: str, path: str = "", off: int = 0,
                 history: list[dict] | None = None):
        self.id = uuid.uuid4().hex[:12]
        self.sid = sid
        self.prefix = first_prefix           # 最初の質問の前に付ける抜粋（送ったら空にする）
        self.path = path                     # 抜粋を取った会話ファイルと、そのとき読み終えた位置。
        self.off = off                       # 2回目以降は、ここから増えた発言を質問の前に足す
        self.msgs: list[dict] = list(history or [])   # {"role": "user" | "assistant", "text": ...}
        self.partial = ""
        self.state = "idle"                  # idle / running / error
        self.error = ""
        self.version = 0
        self.alive = True
        self.last_used = self.asked = time.time()
        self._stderr: list[str] = []
        self._wlock = threading.Lock()
        # 自動メモリ（作業フォルダごとの MEMORY.md）も --setting-sources では切れず、約1万トークン上乗せされるので環境変数で切る
        env = {**child_env(), "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}
        self.proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, start_new_session=True, env=env)
        btw_pids.add(self.proc.pid)
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    def ask(self, shown: str, text: str) -> None:
        """質問を1つ送る。shown は画面に出す文、text は claude に渡す文"""
        self.msgs.append({"role": "user", "text": shown})
        self.partial = ""
        self.error = ""
        self.state = "running"
        self.asked = self.last_used = time.time()
        if self.prefix:
            body = self.prefix + text
            self.prefix = ""
        else:
            body = text
            if self.path:
                delta, self.off = btw_delta(self.path, self.off)
                if delta:
                    body = f"前の質問のあと、会話に増えた部分。\n\n{delta}\n\n---\n{text}"
        self._bump()
        line = json.dumps({"type": "user", "message": {"role": "user", "content": body}}, ensure_ascii=False) + "\n"
        with self._wlock:
            try:
                self.proc.stdin.write(line.encode("utf-8"))
                self.proc.stdin.flush()
                return
            except (OSError, ValueError):
                pass
        self._fail("claude に質問を渡せなかった（プロセスが終わっている）")

    def _bump(self) -> None:
        self.version += 1
        notify()

    def _fail(self, why: str) -> None:
        self.state = "error"
        self.error = why[:240]
        self.partial = ""
        self._bump()

    def _read_err(self) -> None:
        for raw in self.proc.stderr:
            self._stderr.append(raw.decode("utf-8", "replace").rstrip())
            del self._stderr[:-20]

    def _read(self) -> None:
        for raw in self.proc.stdout:
            try:
                self._on_line(raw)
            except Exception as e:      # 形の違う行で読み取りが止まると、答えが来ないまま「考え中」になる
                print(f"btw: 読めない行 {e!r}", file=sys.stderr)
        code = self.proc.wait()
        self.alive = False
        btw_pids.discard(self.proc.pid)
        if self.state == "running":
            self._fail("\n".join(self._stderr[-3:]) or f"claude が終了コード {code} で終わった")
        else:
            self._bump()

    def _on_line(self, raw: bytes) -> None:
        try:
            o = json.loads(raw)
        except ValueError:
            return
        if not isinstance(o, dict) or self.state != "running":
            return
        t = o.get("type")
        if t == "stream_event":
            ev = o.get("event")
            ev = ev if isinstance(ev, dict) else {}
            d = ev.get("delta")
            d = d if isinstance(d, dict) else {}
            if ev.get("type") == "message_start":
                self.partial = ""
            elif ev.get("type") == "content_block_delta" and d.get("type") == "text_delta":
                self.partial += str(d.get("text") or "")
                self._bump()
        elif t == "result":
            if o.get("is_error") or not isinstance(o.get("result"), str):
                why = o.get("result") if isinstance(o.get("result"), str) else ""
                self._fail(f"答えを取れなかった: {why}" if why else "答えを取れなかった")
            else:
                self.msgs.append({"role": "assistant", "text": o["result"].strip()})
                self.partial = ""
                self.state = "idle"
                self.last_used = time.time()
                self._bump()

    def close(self) -> None:
        if not self.alive:
            return
        self.alive = False

        def run() -> None:
            for sig, wait in ((signal.SIGTERM, 2), (signal.SIGKILL, 0)):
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
        v = self.version        # 先に読む。中身のほうが新しければ、次の問い合わせですぐ追いつく
        return {"id": self.id, "sid": self.sid, "msgs": list(self.msgs), "partial": self.partial, "state": self.state,
                "error": self.error, "version": v, "alive": self.alive}


def reap_btw() -> None:
    """使われない脇道の相手を閉じる。返事が来ないまま BTW_TIMEOUT たったものも止める"""
    while True:
        time.sleep(15)
        now = time.time()
        with btw_lock:
            for k, c in list(btws.items()):
                if not c.alive:
                    del btws[k]
                elif c.state == "running" and now - c.asked > BTW_TIMEOUT:
                    c._fail("答えが返ってこなかった")
                    c.close()
                elif c.state != "running" and now - c.last_used > BTW_IDLE_SEC:
                    c.close()


def btw_history(raw) -> tuple[list[dict], list[dict]]:
    """クライアントが送る、終わった相手とのやりとり。戻り値は（相手に渡す分, 画面に出す分）。
    相手に渡すのは新しい側から合計 20000 字・40 件まで。画面に出す分は削らない
    （削って返すと、画面が数えている発言の数より少なくなり、新しい答えが画面に出なくなる）"""
    if not isinstance(raw, list):
        return [], []
    shown = [{"role": m["role"], "text": str(m.get("text") or "")} for m in raw[-1000:]
             if isinstance(m, dict) and m.get("role") in ("user", "assistant")]
    out: list[dict] = []
    used = 0
    for m in reversed(shown[-40:]):
        t = m["text"][:8000]
        if not t.strip() or used + len(t) > 20_000:
            break
        out.append({"role": m["role"], "text": t})
        used += len(t)
    out.reverse()
    return out, shown


def api_btw(body: dict) -> dict:
    """/btw 相当。この会話の中身だけで答える脇道の質問。会話には書き足さず、ツールも使わせない。
    id が無ければ新しい相手を起動し（会話ファイルの新しい側の抜粋 BTW_CONTEXT_CHARS 字を最初の質問に付ける）、
    id があればその相手に続けて質問する。答えは待たずに返し、途中経過は GET /api/btw で取る。
    モデルと effort は固定（BTW_MODEL・BTW_EFFORT）。返答中の会話にも割り込まない"""
    text = str(body.get("text") or "").strip()
    if not text:
        raise ApiError(400, "質問が空")
    if len(text) > 20_000:
        raise ApiError(400, "質問が長すぎる")
    shown = str(body.get("shown") or "").strip()[:2000] or text
    bid = str(body.get("id") or "")
    if bid:
        with btw_lock:
            chat = btws.get(bid)
        if not chat or not chat.alive:
            raise ApiError(410, "脇道の相手が終わっている。もう一度 /btw から聞いて")
        if chat.state == "running":
            raise ApiError(409, "まだ答えている")
        chat.ask(shown, text)
        return {"ok": True, "id": chat.id}
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    live = live_sessions().get(sid)
    cwd = (live or {}).get("cwd") or file_meta(path).get("cwd") or str(HOME)
    if not os.path.isdir(cwd):
        cwd = str(HOME)
    # --tools "" は組み込みのツールを外すだけで、MCP のツール（Playwright・claude.ai のコネクタなど）は残る。
    # 残ると約5万トークン上乗せされ、使われる恐れもあるので、MCP・スキル・設定（フックと CLAUDE.md の読み込み）も切る
    args = [CLAUDE_BIN, "--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
            "--include-partial-messages", "--no-session-persistence", "--tools", "",
            "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "",
            "--model", BTW_MODEL, "--effort", BTW_EFFORT]
    if BTW_CONTEXT_CHARS > 0:
        args += ["--append-system-prompt", BTW_NOTE]
        try:
            off = os.path.getsize(path)      # 抜粋より先に測る（間に増えた分は次の質問でもう一度渡るだけ）
        except OSError:
            off = 0
        prefix = f"次は、会話の新しい部分の抜粋。\n\n{btw_excerpt(path, BTW_CONTEXT_CHARS)}\n\n---\n"
    else:
        off = 0
        args += ["--resume", sid, "--fork-session", "--append-system-prompt", BTW_NOTE_FULL]
        prefix = ""
    history, shown_history = btw_history(body.get("history"))
    if history and BTW_CONTEXT_CHARS > 0:      # 相手が終わったあとの続き。前のやりとりを引き継ぐ
        prefix += "次は、この脇道でここまでにしたやりとり（相手が入れ替わったので引き継ぐ）。\n\n" + "\n\n".join(
            ("[質問] " if m["role"] == "user" else "[答え] ") + m["text"] for m in history) + "\n\n---\n"
    with btw_lock:
        alive = [c for c in btws.values() if c.alive]
        for c in sorted(alive, key=lambda c: c.last_used)[:max(0, len(alive) - BTW_MAX_CHATS + 1)]:
            if c.state != "running":
                c.close()
        chat = BtwChat(sid, cwd, args, prefix, path if BTW_CONTEXT_CHARS > 0 else "", off, shown_history)
        btws[chat.id] = chat
    chat.ask(shown, text)
    return {"ok": True, "id": chat.id}


def api_btw_close(body: dict) -> dict:
    with btw_lock:
        chat = btws.pop(str(body.get("id") or ""), None)
    if chat:
        chat.close()
    return {"ok": True}


def btw_wait(bid: str, since: int, timeout: float = 20.0) -> dict | None:
    """version が since から進むまで待ってから、脇道の相手の今の様子を返す（ロングポーリング）"""
    end = time.time() + timeout
    while True:
        with btw_lock:
            chat = btws.get(bid)
        if not chat:
            return None
        if chat.version != since or time.time() >= end:
            return chat.brief()
        with hub:
            hub.wait(timeout=min(1.0, max(0.05, end - time.time())))


def api_answer(body: dict) -> dict:
    """claude からの確認（許可・選択式の質問）に答える"""
    sid = str(body.get("sid") or "")
    r = run_for(sid) if UUID_RE.match(sid) else None
    if (not r or not r.prompt) and UUID_RE.match(sid):
        holder = bg_holder(sid)
        if holder:                                  # claude --bg の子の確認は、子の画面に答えを送る
            choices = body.get("choices") if isinstance(body.get("choices"), list) else []
            lock = attach_lock(sid)
            if not lock.acquire(timeout=20):
                raise ApiError(409, "この子セッションへの送信・回答の途中。少し待って")
            try:
                child_answer(holder, sid, str(body.get("id") or ""), bool(body.get("allow")), choices[:10])
            finally:
                lock.release()
            return {"ok": True}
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
    # next が真なら、止めたあとに待ちの指示があれば続けて送る（入力欄の Esc）
    # 押した瞬間に待ちが無くても、止めている間に打った指示（待ちに入る）は続けて送る
    resume = bool(body.get("next"))
    r.stop(resume_queue=resume)
    return {"ok": True, "resume": resume and bool(queues.get(r.sid)), "injected": len(r.recent_injected())}


REWIND_WAIT = 30.0
REWIND_REFUSED = {
    "target_not_found": "その発言には戻せない（会話を圧縮するより前の発言か、もう今の会話に無い）",
    "stale_target": "画面に出ていない新しい発言がある。開き直してからもう一度",
    "unseen_later_turn": "画面に出ていない新しい発言がある。開き直してからもう一度",
    "turn_running": "返答中で戻せなかった。止めてからもう一度",
    "target_splits_tool_call": "その位置ではツールの呼び出しの途中になるので戻せない",
    "poll_tool_result_target": "その位置ではツールの呼び出しの途中になるので戻せない",
    "delivered_poll_events_in_range": "その位置では戻せない（あとで届いた知らせを含む）",
    "persist_failed": "会話ファイルに書けなかった",
}


REWIND_MARK_WAIT = 3.0


def wait_rewind_mark(path: str | None, offset: int, target: str, limit: float = REWIND_MARK_WAIT) -> bool:
    """制御要求で巻き戻したあと、会話ファイルに印（last-prompt の rewound、cutUuid が target）が書かれるまで待つ"""
    if not path or offset < 0:
        return False
    end = time.time() + limit
    while True:
        got = read_more(path, offset)
        if got is None:
            return False
        rows, offset = got
        if any(o.get("type") == "last-prompt" and o.get("rewound") is True and o.get("cutUuid") == target for o in rows):
            return True
        if time.time() >= end:
            return False
        time.sleep(0.05)


def rewind_target(objs: list[dict], br: dict, target: str) -> dict:
    """戻す発言が今の会話のどこにあるか。断るときは ApiError"""
    i = br["byu"].get(target)
    if i is None or target not in br["chain"]:
        raise ApiError(409, "その発言は今の会話に無い（読み直してからもう一度）")
    if not turn_row(objs[i]):
        raise ApiError(409, "人が送った発言にだけ戻せる")
    return objs[i]


def rewind_seen(objs: list[dict], br: dict) -> str | None:
    """今の枝の最後の user / assistant の行（rewind_conversation の last_seen_user_message_uuid に渡す。
    最後の assistant の行でも通ることを確かめてある）"""
    for o in reversed(objs):
        u = o.get("uuid")
        if u in br["chain"] and o.get("type") in ("user", "assistant"):
            return u
    return None


def api_rewind(body: dict) -> dict:
    """会話を、指定した発言の直前まで戻す（Claude Code の Esc 2回と同じ。戻すのは会話だけでファイルは戻さない）。
    この画面の常駐プロセスがあればそれに、無ければ --resume で起動して、制御要求 rewind_conversation を送る。
    返答中なら claude に止めさせてから戻す。戻した発言の本文を text で返す（画面が入力欄に戻す）"""
    sid = str(body.get("sid") or "")
    target = str(body.get("id") or "")
    if not UUID_RE.match(sid) or not UUID_RE.match(target):
        raise ApiError(400, "指定がおかしい")
    path = cs.transcript_path(sid)
    if not path:
        raise ApiError(404, "会話ファイルが見つからない")
    if bg_holder(sid):
        raise ApiError(409, "動いている子セッションは巻き戻せない（claude attach して Esc 2回で戻す）")
    if others_holding(sid):
        # 2か所で同じ会話を持つと、片方が古い会話のまま書き続ける（巻き戻しを作った理由そのもの）
        raise ApiError(409, "VSCode かターミナルで開いている会話は、そちらで巻き戻して（Esc 2回）")
    objs, br = branch_state(path, sid)
    row = rewind_target(objs, br, target)
    seen = rewind_seen(objs, br)
    started = False
    with queue_lock:
        r = run_for(sid)
        if r and r.alive and r.closing():
            raise ApiError(409, "前のプロセスが裏の作業を終えるのを待っている。終わってから戻して")
        mine = r if r and r.alive and not r.closing() and r.sid == sid else None
        if mine and mine.rewinding:
            raise ApiError(409, "巻き戻している最中")
        if mine and mine.state != "running" and mine.stale():
            if mine.bg_tasks:                 # 閉じても終わらず、2本目と同じ会話を持ってしまう
                raise ApiError(409, "裏でエージェントなどが動いている間は戻せない。終わってから戻して")
            mine.close()                      # 外で書き足された会話を古いまま持っている。読み直して立ち上げる
            mine = None
        if not mine:
            if cut_hints.get(sid):
                return rewind_by_resume_at(sid, objs, br, row, None)
            cwd = (r.cwd if r else "") or resume_dir(path)
            if not os.path.isdir(cwd):
                cwd = resume_dir(path)
            mine = new_run(sid, base_args(session_model(path), "") + ["--resume", sid], cwd, "", "")
            with runs_lock:
                runs[sid] = mine
            store.remember(sid, cwd=cwd)
            started = True
        mine.rewinding = True
    try:
        res = mine.rewind(target, seen)
    finally:
        mine.rewinding = False
    if res.get("unsupported"):
        if mine.state == "running":
            raise ApiError(409, "返答中は戻せない（この claude では）。止めてからもう一度")
        return rewind_by_resume_at(sid, objs, br, row, mine)
    if res.get("rewound"):
        cut_hints.pop(sid, None)
        cut_bumps[sid] = cut_bumps.get(sid, 0) + 1
        text = res.get("prefillText")
        return {"ok": True, "text": text if isinstance(text, str) else prompt_text(row)}
    if started:
        mine.close()
    reason = str(res.get("reason") or "")
    raise ApiError(409, REWIND_REFUSED.get(reason) or res.get("error") or f"戻せなかった（{reason or '理由不明'}）")


def prompt_text(o: dict) -> str:
    return next((e["text"] for e in parse_obj(o, {}) if e.get("k") == "user"), "")


def rewind_by_resume_at(sid: str, objs: list[dict], br: dict, row: dict, run: "Run | None") -> dict:
    """制御要求が使えない claude 向けの代わり。--resume-session-at は指定した行まで残して開く（その行も残る）ので、
    消す発言の直前の assistant の行を指定する。開いただけでは会話ファイルに何も残らないため、プロセスは閉じ、
    切った位置を cut_hints に持って、次の送信で --resume-session-at を付けて起動する"""
    anchor = None
    u = _up(row)
    while u in br["byu"]:
        o = objs[br["byu"][u]]
        if o.get("type") == "system" and o.get("subtype") == "compact_boundary":
            break                             # 圧縮より前の行は読み込まれないので指定できない
        if o.get("type") == "assistant":
            anchor = u
            break
        u = o.get("parentUuid")
    if not anchor:
        raise ApiError(409, "この claude では、最初の発言・圧縮より前の発言には戻せない")
    if run:
        if run.state != "running":            # 消した返答の表示（完了など）は残さない
            run.text = run.partial = run.error = ""
            run.result = None
            run.state = "idle"
            run._bump()
        run.close()                           # 古い会話を持ったままのプロセスには送らせない
    cut_hints[sid] = {"leaf": anchor, "cut": row.get("uuid"), "after": br["last"]}
    cut_bumps[sid] = cut_bumps.get(sid, 0) + 1
    return {"ok": True, "text": prompt_text(row), "pending": True}


def resume_at_args(sid: str, path: str) -> list[str]:
    """cut_hints の位置がまだ有効なら --resume-session-at を返して消す（次の発言で会話ファイルに残る）"""
    h = cut_hints.pop(sid, None)
    if not h:
        return []
    try:
        size = os.path.getsize(path)
    except OSError:
        return []
    if last_main_uuid(path, size) != h.get("after"):
        return []                             # 外で書き足された。切った位置はもう使えない
    return ["--resume-session-at", str(h["leaf"])]


def api_rename(body: dict) -> dict:
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "セッション ID がおかしい")
    store.remember(sid, name=str(body.get("name") or "").strip()[:80])
    return {"ok": True}


# ---------------------------------------------------------------- アカウントと使用量（5時間・7日）

USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
USAGE_TTL = 25       # 使用量の API を呼ぶ最短の間隔（秒）。画面の取り直し（30秒）より短くする。5秒では 429 で断られた
USAGE_BACKOFF = 120  # 取れなかった後、次に呼ぶまでの秒数（429 で Retry-After があればそちらが長いとき優先）
_usage_lock = threading.Lock()
_usage_cache: tuple[float, dict | None] = (0.0, None)
_usage_seq = 0        # claude の返答から使用量を受け取るたびに増やす。一覧に載せて、画面に取り直しを促す
_usage_live_at = 0.0  # 最後に claude の返答から受け取った時刻
USAGE_LIVE_FRESH = 300  # 返答から受け取った値をこの秒数は新しいものとして扱う（API が断っても古い表示にしない）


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
        until, cached = _usage_cache
        if cached is not None and not force and time.time() < until:
            return cached
    backoff = USAGE_BACKOFF
    t0 = time.time()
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
    except Exception as e:  # noqa: BLE001  取れないときは同じアカウントの前の値を残す
        out["error"] = True
        try:
            wait = int((getattr(e, "headers", None) or {}).get("Retry-After") or 0)
        except (TypeError, ValueError):
            wait = 0
        backoff = min(max(USAGE_BACKOFF, wait), 900)
    with _usage_lock:
        until, cached = _usage_cache     # 呼んでいる間に返答から新しい値が入っていることがあるので取り直す
        if out.get("error") and cached and cached.get("email") == out["email"]:
            out["five_hour"], out["seven_day"] = cached.get("five_hour"), cached.get("seven_day")
            if time.time() - _usage_live_at < USAGE_LIVE_FRESH:
                out.pop("error", None)   # 返答から受け取ったばかりの値なので古くない
        elif not out.get("error") and cached and _usage_live_at > t0:
            # API の値は数秒遅れることがある。呼んでいる間に返答から入った値のほうを残す
            for k in ("five_hour", "seven_day"):
                if cached.get(k):
                    out[k] = cached[k]
        _usage_cache = (time.time() + (backoff if out.get("error") else USAGE_TTL), out)
    return out


def usage_from_event(info: dict) -> None:
    """claude の stream-json に毎回出る rate_limit_event から使用量を入れる。API を呼ばずに今の値が分かる"""
    global _usage_cache, _usage_seq, _usage_live_at
    wins = (info or {}).get("unifiedWindows") or {}
    got = {}
    for k in ("five_hour", "seven_day"):
        v = wins.get(k) or {}
        if isinstance(v.get("utilization"), (int, float)):
            at = v.get("resetsAt")
            iso = datetime.fromtimestamp(at, timezone.utc).isoformat() if isinstance(at, (int, float)) else ""
            got[k] = {"pct": round(float(v["utilization"]) * 100, 1), "resets_at": iso}
    if not got:
        return
    with _usage_lock:
        until, cached = _usage_cache
        out = dict(cached) if cached else {"email": account_email(), "claude_model": claude_default_model(),
                                            "claude_effort": claude_default_effort(),
                                            "five_hour": None, "seven_day": None}
        out.update(got)
        out.pop("error", None)
        now = time.time()
        # API の取り直しは遅らせない（断られて待っている間はそのまま待つ）
        _usage_cache = (until if cached else now + USAGE_TTL, out)
        _usage_live_at = now
        _usage_seq += 1
    notify()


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
        try:
            self.proc.stdin.write((code.strip() + "\n").encode("utf-8"))
            self.proc.stdin.flush()
        except (OSError, ValueError):     # 確かめた直後に終わった・入力を閉じた
            raise ApiError(409, "ログインはもう終わっている。もう一度ログインから") from None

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
    return {"url": url, "manual": cur.manual, "opened": open_in_chrome(url)}


def open_in_chrome(url: str) -> bool:
    """動いている Chrome に URL を渡す。Chrome は最後に使っていた窓の新しいタブで開く。
    claude-ade の窓（--app）から window.open すると、ふだんの窓のタブではなく別の窓になりやすいため。
    開けなかったら False（画面の側で開く）"""
    if not re.fullmatch(r"https://[^\s\"<>]+", url) or not os.access(CHROME, os.X_OK):
        return False
    try:
        subprocess.Popen([CHROME, url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True)
    except OSError:
        return False
    return True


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


def wsl_path(raw: str) -> str:
    """エクスプローラーからコピーした Windows のパスを WSL のパスに直す。
    C:\\Users\\x → /mnt/c/Users/x、\\\\wsl.localhost\\<distro>\\home\\x（\\\\wsl$ も）→ /home/x。それ以外はそのまま"""
    s = raw.strip().strip('"')
    m = re.match(r"^([A-Za-z]):(?:[\\/](.*))?$", s)
    if m:
        return f"/mnt/{m.group(1).lower()}/" + (m.group(2) or "").replace("\\", "/")
    m = re.match(r"^[\\/]{2}wsl(?:\.localhost|\$)[\\/][^\\/]+([\\/].*)?$", s, re.I)
    if m:
        return (m.group(1) or "/").replace("\\", "/")
    return s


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


def api_ls(raw: str) -> dict:
    """新しい会話のフォルダ選び用。raw がフォルダならその中の下のフォルダ、そうでなければ
    一つ上のフォルダの中で名前が raw の最後の部分で始まるものを返す（打ちながら絞れる）"""
    raw = wsl_path(raw or "") or default_folder()
    p = os.path.expanduser(raw)
    if not os.path.isabs(p):
        p = os.path.join(str(HOME), p)
    p = os.path.normpath(p)
    ok = os.path.isdir(p)
    base, pref = (p, "") if ok else os.path.split(p)
    if not os.path.isdir(base):
        return {"ok": False, "path": p, "base": base, "parent": "", "dirs": []}
    dirs: list[str] = []
    try:
        with os.scandir(base) as it:
            for e in it:
                try:
                    if not e.is_dir():
                        continue
                except OSError:
                    continue
                if e.name.startswith(".") and not pref.startswith("."):
                    continue
                if pref and not e.name.lower().startswith(pref.lower()):
                    continue
                dirs.append(e.name)
    except OSError:
        pass
    dirs.sort(key=str.lower)
    return {"ok": ok, "path": p, "base": base, "parent": os.path.dirname(base) if base != "/" else "",
            "dirs": dirs[:300], "more": len(dirs) > 300}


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
    found = []
    try:
        with os.scandir(d) as it:
            for e in it:
                f = e.name
                if not f.endswith(".jsonl") or not f.startswith("agent-"):
                    continue
                aid = f[len("agent-"):-len(".jsonl")]
                if not re.fullmatch(r"a[0-9a-f]{6,40}", aid):
                    continue
                try:
                    found.append((e.stat().st_mtime, aid))
                except OSError:
                    continue
    except OSError:
        return []
    # 出すのは新しい SUB_MAX 本だけなので、meta.json もその分だけ読む（1000 本ある会話で 3 秒ごとに全部読むと重い）
    found.sort(key=lambda x: -x[0])
    out = []
    for fmt, aid in found[:SUB_MAX]:
        meta = {}
        try:
            meta = json.loads(Path(d, f"agent-{aid}.meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        if not isinstance(meta, dict):
            meta = {}
        done = bool(meta.get("finished"))
        out.append({"id": aid, "sel": f"{sid}~{aid}", "desc": str(meta.get("description") or aid)[:120],
                    "type": str(meta.get("agentType") or ""), "model": str(meta.get("model") or ""),
                    "running": not done and now - fmt < SUB_RUNNING_SEC, "updated": fmt})
    _sub_cache[d] = (mt, now, out)
    return out


# 子セッション（claude --bg・team スキルの spawn.sh）の親は、子の側には残らないので、親の会話に残る起動コマンドから引く
_spawn_cache: dict[str, tuple[int, list[tuple[float, str]]]] = {}   # 会話ファイル -> (読んだ位置, [(打った時刻, 起動コマンド)])
_spawn_lock = threading.Lock()


_HEREDOC = re.compile(r"<<-?[ \t]*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n.*?\n[ \t]*\2[ \t]*(?=\n|$)", re.S)


def _strip_heredocs(cmd: str) -> str:
    """ヒアドキュメントの中身を除く。中身は python や cat に渡す文字列で、実行されるコマンドではない
    （試験のスクリプトに書いた起動コマンドの例が、本物の起動と見分けられなくなるため）"""
    return _HEREDOC.sub("<<HEREDOC", cmd)


def _iso_epoch(v) -> float:
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def spawn_commands(path: str) -> list[tuple[float, str]]:
    """会話ファイルの Bash の呼び出しのうち、子セッションを起動したらしいコマンドと、それを打った時刻。前回の続きから読む"""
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
                at = _iso_epoch(o.get("timestamp"))
                for b in (o.get("message") or {}).get("content") or []:
                    if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name") == "Bash":
                        c = _strip_heredocs(str((b.get("input") or {}).get("command") or ""))
                        if "--bg" in c or "spawn.sh" in c:
                            cmds.append((at, c[:4000]))
        _spawn_cache[path] = (off, cmds)
        return cmds


_start_cache: dict[str, float] = {}


def session_started(sid: str) -> float:
    """会話ファイルの最初の時刻（無ければ 0）。子がいつ始まったかを見るのに使う"""
    if sid in _start_cache:
        return _start_cache[sid]
    at = 0.0
    p = cs.transcript_path(sid)
    if p:
        try:
            with open(p, "rb") as f:
                for _ in range(40):
                    ln = f.readline()
                    if not ln:
                        break
                    m = re.search(rb'"timestamp":"([^"]+)"', ln)
                    if m:
                        at = _iso_epoch(m.group(1).decode())
                        break
        except OSError:
            pass
    if at:
        _start_cache[sid] = at
    return at


_SHELL_VAR = re.compile(r"\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?]")


@functools.lru_cache(maxsize=1 << 12)
def _spawn_name_patterns(cmd: str) -> tuple[re.Pattern, ...]:
    """起動コマンドの名前の引数のうち、シェル変数で組み立てたもの（for ループの `writer-$n` など）を正規表現にする。
    変数の部分は任意の文字列として扱う。変数だけの名前は何にでも当たるので、固定の部分が3文字未満なら使わない"""
    toks = re.findall(r"spawn\.sh\s+\S+\s+(\"[^\"]*\"|'[^']*'|\S+)", cmd)
    toks += re.findall(r"claude\b[^|;&\n]*?\s(?:-n|--name)[\s=](\"[^\"]*\"|'[^']*'|\S+)", cmd)
    out = []
    for t in toks:
        t = t.strip("\"'")
        if "$" not in t:
            continue
        parts = _SHELL_VAR.split(t)
        if sum(len(p) for p in parts) < 3:
            continue
        out.append(re.compile(".+".join(re.escape(p) for p in parts)))
    return tuple(out)


@functools.lru_cache(maxsize=1 << 16)     # 起動コマンドは追記されるだけなので、同じ組は毎回同じ答え（毎秒の総当たりが重い）
def _spawns(cmd: str, name: str) -> bool:
    n = re.escape(name)
    if (re.search(rf"spawn\.sh\s+\S+\s+['\"]?{n}['\"]?(\s|$)", cmd)
            or re.search(rf"claude\b[^|;&\n]*\s--bg\b[^|;&\n]*\s(-n|--name)[\s=]['\"]?{n}['\"]?(\s|$)", cmd)
            or re.search(rf"claude\b[^|;&\n]*\s(-n|--name)[\s=]['\"]?{n}['\"]?[^|;&\n]*\s--bg\b", cmd)):
        return True
    if "--bg" not in cmd and "spawn.sh" not in cmd:
        return False
    return any(p.fullmatch(name) for p in _spawn_name_patterns(cmd))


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
    # 子 -> 名乗り出た親と、その親が起動コマンドを打った時刻の一覧
    claims: dict[str, list[tuple[float, str]]] = {}
    for psid in parents:
        p = cs.transcript_path(psid)
        if not p:
            continue
        cmds = spawn_commands(p)
        if not cmds:
            continue
        for name, csids in names.items():
            hit = [at for at, c in cmds if _spawns(c, name)]
            if not hit:
                continue
            for csid in csids:
                if csid != psid:
                    claims.setdefault(csid, []).extend((at, psid) for at in hit)
    # 試験のスクリプトや grep の中に起動コマンドの文字列が出てくるだけの会話も名乗り出てしまう。
    # 本物の親は子が始まる前にコマンドを打っているので、子の開始より前で一番近い時刻の親を選ぶ。
    # 開始が分からない・どの親も開始より後だったときは、一番早く打った親（あとから文字列を書いた会話より本物らしい）
    for csid, cl in claims.items():
        start = session_started(csid)
        before = [x for x in cl if start and x[0] <= start + 60]
        out[csid] = max(before)[1] if before else min(cl)[1]
    return out


# ---------------------------------------------------------------- 一覧

_sess_lock = threading.Lock()
# ---------------------------------------------------------------- 最小化したときの小窓（Windows の AdeOverlay.exe）
# 小窓に出すもの（作業中・確認待ち・未読）は画面が一覧と同じ判定で作って送ってくる。未読は画面の localStorage にしか無いため。
# 画面からの送信が途絶えたら（ADE を閉じた・Chrome が止めた）、サーバーが持っている状態だけで作り直す（未読は出せない）

OVERLAY_STALE = 150          # 画面からの送信がこれより古ければ使わない（画面は60秒ごとに送り直す）
OVERLAY_MAX = 60
OVERLAY_STATES = ("ask", "work", "fresh")
_overlay_lock = threading.Lock()
_overlay: dict = {"at": 0.0, "items": []}
_focus: dict = {"sid": "", "seq": 0, "at": 0.0}   # 小窓で押された会話。sessions に載せ、画面が seq の進みを見て開く


def _short(v, n: int = 200) -> str:
    return str(v or "")[:n]


def api_overlay_state(body: dict) -> dict:
    items = body.get("items")
    if not isinstance(items, list):
        raise ApiError(400, "items が無い")
    out = []
    for x in items[:OVERLAY_MAX]:
        if not isinstance(x, dict) or x.get("state") not in OVERLAY_STATES or not UUID_RE.match(str(x.get("sid") or "")):
            continue
        out.append({"sid": str(x["sid"]), "state": x["state"], "name": _short(x.get("name")), "project": _short(x.get("project"), 80)})
    with _overlay_lock:
        _overlay["at"] = time.time()
        _overlay["items"] = out
    return {"ok": True}


def _overlay_from_server() -> list[dict]:
    """画面が送ってこないときの代わり。live の status だけで作る（未読は分からない）。親の会話だけで、子セッション（bg・jobs）は出さない"""
    pl = sessions_payload()
    names = pl.get("names") or {}
    out, seen = [], set()

    def put(sid: str, state: str, name: str, cwd: str) -> None:
        if not UUID_RE.match(sid or "") or sid in seen:
            return
        seen.add(sid)
        out.append({"sid": sid, "state": state, "name": _short(names.get(sid) or name or sid[:8]),
                    "project": _short(os.path.basename((cwd or "").rstrip("/")), 80)})
    job_sids = {j.get("sessionId") for j in pl.get("jobs") or []}
    for s in pl.get("live") or []:
        if s.get("kind") == "bg" or s.get("sessionId") in job_sids:
            continue
        st = {"waiting": "ask", "busy": "work"}.get(s.get("status") or "")
        if st:
            put(s.get("sessionId") or "", st, s.get("title") or s.get("first") or "", s.get("start_cwd") or s.get("cwd") or "")
    rank = {k: i for i, k in enumerate(OVERLAY_STATES)}
    return sorted(out, key=lambda x: rank[x["state"]])[:OVERLAY_MAX]


def overlay_payload() -> dict:
    with _overlay_lock:
        at, items = _overlay["at"], list(_overlay["items"])
    if time.time() - at <= OVERLAY_STALE:
        return {"source": "page", "at": at, "items": items}
    return {"source": "server", "at": time.time(), "items": _overlay_from_server()}


def api_overlay_open(body: dict) -> dict:
    sid = str(body.get("sid") or "")
    if not UUID_RE.match(sid):
        raise ApiError(400, "sid がおかしい")
    with _overlay_lock:
        _focus["sid"] = sid
        _focus["seq"] += 1
        _focus["at"] = time.time()
        seq = _focus["seq"]
    return {"ok": True, "seq": seq}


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
                s.pop("rss", None)          # 毎回揺れるのに画面では使わない（入れておくと変化なしでも毎回送ることになる）
                p = cs.transcript_path(s.get("sessionId") or "")
                m = file_meta(p) if p else {}
                s["title"] = m.get("custom_title") or m.get("title") or gui.get(s.get("sessionId") or "", {}).get("ai_name") or ""
                s["first"] = m.get("first") or ""
                s["start_cwd"] = m.get("start_cwd") or ""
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
    live = [x for x in base["live"] if x.get("pid") not in btw_pids]
    with _overlay_lock:
        focus = dict(_focus)
    return {**base, "live": live, "runs": rs, "ade_pids": sorted(own_pids), "usage_seq": _usage_seq, "focus": focus}


# ---------------------------------------------------------------- HTTP

IMG_N_RE = re.compile(r"[0-9]{1,4}")   # 画像の番号（str.isdigit は「²」も通すので使わない）

# zukai スキルが作った図解（1枚の HTML）。出力先は zukai.py と同じく ZUKAI_OUT か ~/learning/zukai
ZUKAI_DIR = Path(os.environ.get("ZUKAI_OUT") or HOME / "learning" / "zukai")
ZUKAI_NAME_RE = re.compile(r"[0-9A-Za-z][0-9A-Za-z_.\-]{0,150}\.html")
ZUKAI_TITLE_RE = re.compile(rb"<title>(.*?)</title>", re.S | re.I)
_zukai_titles: dict[str, tuple[tuple, str, bool]] = {}   # 名前 -> ((HTML と記録の更新時刻), 題名, ADE から作ったか)。題名は先頭だけ読んで取る
# 図解の HTML はキットを埋め込んだ inline の script / style で動く。sandbox で別の origin 扱いにして、
# ADE の cookie や API には触れないようにする（通信も外部読み込みも禁止）。ADE の図解の枠に埋め込むので frame-ancestors は 'self'
ZUKAI_CSP = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; "
             "base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts")


def zukai_list(limit: int = 60) -> list[dict]:
    """図解の一覧（新しい順）。.meta/・.trash/ など下のフォルダは見ない"""
    try:
        ents = [e for e in os.scandir(ZUKAI_DIR) if e.is_file() and ZUKAI_NAME_RE.fullmatch(e.name)]
    except OSError:
        return []
    out = []
    for e in sorted(ents, key=lambda e: e.stat().st_mtime, reverse=True)[:limit]:
        mt = e.stat().st_mtime
        mp = ZUKAI_DIR / ".meta" / f"{e.name[:-5]}.json"
        try:
            key = (mt, mp.stat().st_mtime)   # 記録は HTML のあとに書かれるので、記録の時刻も見て取り直す
        except OSError:
            key = (mt, 0)
        hit = _zukai_titles.get(e.name)
        if not hit or hit[0] != key:
            title, ade = "", False
            try:
                with open(e.path, "rb") as f:
                    m = ZUKAI_TITLE_RE.search(f.read(4096))
                if m:
                    title = html.unescape(m.group(1).decode("utf-8", "replace")).strip()
            except OSError:
                pass
            try:   # zukai.py の作成記録（.meta/<名前>.json）の ade。ADE が動かした claude から作った図
                meta = json.loads(mp.read_bytes())
                ade = isinstance(meta, dict) and meta.get("ade") is True
            except (OSError, ValueError):
                pass
            hit = _zukai_titles[e.name] = (key, title, ade)
        out.append({"name": e.name, "title": hit[1] or e.name[:-5], "mtime": int(mt * 1000), "ade": hit[2]})
    return out


MUX_SUB_RE = re.compile(r"([0-9a-z]{1,16}):([0-9A-Za-z~_\-]{1,80}):([0-9]{1,15})")
MUX_MAX = 16


class StreamWatch:
    """1つの会話の流れを見張り、差分（entries）・返答の状態（run）・確認待ちの子の質問（cprompt）を出す。
    /api/stream は 1 本に 1 つ、/api/mux は 1 本に複数を持つ"""

    def __init__(self, sid: str, offset: int) -> None:
        self.sid = sid
        self.offset = offset
        self.key = ""
        self.main = bool(UUID_RE.match(sid))
        self.tip, self.tip_known = None, False          # ファイル順で最後の会話の行（枝の切り替えを見分ける）
        self.cut_seen = cut_bumps.get(sid, 0)
        self.run_ver = (None, -1)
        self.last_cp = 0.0
        self.cp_sig = "?"

    def step(self, now: float, pay_live: list, emit) -> bool:
        """差分を emit(イベント名, データ) で出す。読み直しが要る（reset を出した）ときは False"""
        sid = self.sid
        p = view_path(sid)
        if p:
            got = read_more(p, self.offset)
            if got is None or cut_bumps.get(sid, 0) != self.cut_seen:
                emit("reset", {})
                return False
            rows, offset2 = got
            if offset2 != self.offset:
                if self.main:
                    # 巻き戻された（ADE・ターミナルの Esc 2回・ほかの画面）。差分では古い枝を消せないので、画面に読み直させる
                    if not self.tip_known:
                        self.tip, self.tip_known = last_main_uuid(p, self.offset), True
                    switched, self.tip = switches_branch(rows, self.tip)
                    if switched:
                        emit("reset", {})
                        return False
                meta: dict = {} if self.main else {"sub": True}
                self.offset = offset2
                emit("entries", {"entries": parse_objs(rows, meta), "offset": self.offset, "meta": meta})
        r = run_for_view(sid)
        if r and (id(r), r.version) != self.run_ver:
            self.run_ver = (id(r), r.version)
            emit("run", r.brief())
        if now - self.last_cp >= 1.0:           # 確認待ちの子が何を聞いているか（変わったときだけ流す）
            self.last_cp = now
            cp = None
            hd = next((x for x in (pay_live or []) if x.get("sessionId") == sid and x.get("kind") == "bg"
                       and x.get("status") == "waiting" and x.get("pid") not in own_pids), None)
            if hd and not (r and r.prompt):
                cp = child_prompt(int(hd["pid"]), sid)
            sig2 = json.dumps(cp, sort_keys=True, ensure_ascii=False) if cp else ""
            if sig2 != self.cp_sig:
                self.cp_sig = sig2
                emit("cprompt", {"prompt": cp})
        return True


def token_ok(v: str) -> bool:
    """合言葉の照合。compare_digest は ASCII 以外の文字を含む str で例外になるので、バイト列で比べる"""
    return hmac.compare_digest(v.encode("utf-8", "replace"), TOKEN.encode("utf-8"))


SSE_RATE = 20   # SSE の1タブが1秒に動く回数の上限


class Handler(BaseHTTPRequestHandler):
    server_version = "claude-ade"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 普段は黙る。失敗だけ log_error で出す
        pass

    def log_error(self, fmt, *args):     # 既定の log_error は log_message を呼ぶので、上で黙らせると失敗も消える
        sys.stderr.write(f"{time.strftime('%F %T')} {fmt % args}\n")

    # -- 守り
    def _host_ok(self) -> bool:
        return self.headers.get("Host", "") in (f"127.0.0.1:{PORT}", f"localhost:{PORT}")

    def _authed(self) -> bool:
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE and token_ok(v):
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
        # 画面（分割した 2 枠目以降の 1会話モード）と図解は、ADE 自身の枠（同じ origin の iframe）にだけ埋め込める
        self.send_header("X-Frame-Options", "SAMEORIGIN" if ctype.startswith("text/html") else "DENY")
        if ctype.startswith("text/html") and "Content-Security-Policy" not in (extra or {}):
            self.send_header("Content-Security-Policy",
                             "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
                             "connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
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
            if token_ok(q["t"][0]):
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
        if u.path == "/api/overlay":
            return self._json(200, overlay_payload())
        if u.path == "/api/usage":
            cfg = local_model()
            return self._json(200, {**api_usage(force=q.get("force", [""])[0] == "1"),
                                    "local_model": {"model": cfg["model"], "label": cfg["label"]} if cfg else None})
        if u.path == "/api/local-model":
            # 埋め込みの窓（質問の小窓・分割の2枠目）は usage を読まないので、選択肢に足すかどうかだけ別に返す
            cfg = local_model()
            return self._json(200, {"local_model": {"model": cfg["model"], "label": cfg["label"]} if cfg else None})
        if u.path == "/api/local-load":
            return self._json(200, local_load())
        if u.path == "/api/login":
            return self._json(200, login_status())
        if u.path == "/api/zukai":
            return self._json(200, {"items": zukai_list()})
        if u.path.startswith("/zukai/"):
            return self._zukai(u.path[len("/zukai/"):])
        if u.path == "/api/ls":
            return self._json(200, api_ls(q.get("path", [""])[0]))
        if u.path == "/api/folders":
            return self._json(200, {"folders": folders(), "home": str(HOME), "default": default_folder()})
        if u.path == "/api/transcript":
            return self._transcript(q.get("sid", [""])[0])
        if u.path == "/api/timeline":
            sid = q.get("sid", [""])[0]
            if not UUID_RE.match(sid) and not SUB_RE.match(sid):
                return self._json(400, {"error": "セッション ID がおかしい"})
            p = view_path(sid)
            if not p:
                return self._json(200, {"steps": [], "total": 0, "now": None, "task": None})
            try:
                return self._json(200, timeline.build(sid, p, parse_lines))
            except OSError as e:
                return self._json(500, {"error": f"会話ファイルを読めない: {e}"})
        if u.path == "/api/lastturn":
            # 緑の吹き出しの全文用。一覧の last_user / last_assistant は改行を潰した1行なので、原文（改行・Markdown つき）をここで取る
            sid = q.get("sid", [""])[0]
            if not UUID_RE.match(sid):
                return self._json(400, {"error": "セッション ID がおかしい"})
            lt = cs.last_turn(sid)
            return self._json(200, {"user": lt.get("user_md", ""), "assistant": lt.get("assistant_md", "")})
        if u.path == "/api/tasks":
            return self._json(200, tasks_payload(q.get("date", [""])[0]))
        if u.path == "/api/image":
            return self._image(q.get("sid", [""])[0], q.get("id", [""])[0], q.get("n", ["0"])[0], q.get("r", [""])[0] == "1")
        if u.path == "/api/queue-image":
            return self._queue_image(q.get("sid", [""])[0], q.get("id", [""])[0], q.get("n", ["0"])[0])
        if u.path == "/api/btw":
            try:
                v = int(q.get("v", ["-1"])[0] or -1)
            except ValueError:
                v = -1
            res = btw_wait(q.get("id", [""])[0], v)
            return self._json(200, res or {"gone": True})
        if u.path == "/api/stream":
            off = q.get("offset", ["0"])[0] or "0"
            if not re.fullmatch(r"[0-9]{1,15}", off):
                return self._json(400, {"error": "offset がおかしい"})
            return self._stream(q.get("sid", [""])[0], int(off))
        if u.path == "/api/mux":
            return self._mux(q.get("subs", [""])[0])
        return self._json(404, {"error": "無い"})

    def _static(self, name: str) -> None:
        if not re.fullmatch(r"[a-z0-9-]+\.(html|css|js|svg)", name):
            return self._json(404, {"error": "無い"})
        p = STATIC / name
        if not p.is_file():
            return self._json(404, {"error": "無い"})
        self._send(200, p.read_bytes(), STATIC_TYPES[p.suffix])

    def _zukai(self, name: str) -> None:
        """図解の HTML を返す。名前は一覧と同じ形だけ通し、ZUKAI_DIR の直下に限る"""
        if not ZUKAI_NAME_RE.fullmatch(name):
            return self._json(404, {"error": "無い"})
        p = ZUKAI_DIR / name
        if not p.is_file() or p.resolve().parent != ZUKAI_DIR.resolve():
            return self._json(404, {"error": "無い"})
        self._send(200, p.read_bytes(), "text/html; charset=utf-8", {"Content-Security-Policy": ZUKAI_CSP})

    def _image(self, sid: str, uid: str, n: str, nested: bool = False) -> None:
        """会話ファイルの中の、ある行の n 枚目の画像を返す（nested: ツールの結果が返した画像。サブエージェントの会話も読む）"""
        if (not UUID_RE.match(sid) and not SUB_RE.match(sid)) or not UUID_RE.match(uid) or not IMG_N_RE.fullmatch(n):
            return self._json(400, {"error": "指定がおかしい"})
        p = view_path(sid)
        if not p:
            return self._json(404, {"error": "会話ファイルが見つからない"})
        im = find_image(p, uid, int(n), nested)
        if not im:
            return self._json(404, {"error": "画像が無い"})
        self._send(200, im[1], im[0], {"Cache-Control": "private, max-age=3600"})

    def _queue_image(self, sid: str, iid: str, n: str) -> None:
        """待ちに積んだ指示の n 枚目の画像を返す（待ちの id は積むたびに新しいので、ブラウザに覚えさせてよい）"""
        if not UUID_RE.match(sid) or not re.fullmatch(r"[0-9a-f]{12}", iid) or not IMG_N_RE.fullmatch(n):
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
        res = load_transcript(p, sid if UUID_RE.match(sid) else "")
        res["run"] = r.brief() if r else None
        res["path"] = short_path(p)
        self._json(200, res)

    def _sse_open(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        self.close_connection = True

    def _sse_loop(self, watches: list, emit_one, emit_sess) -> None:
        """会話の一覧（1.5秒ごと・変わったときだけ）と、見張っている会話それぞれの差分を流し続ける。
        emit_sess(データ) で一覧を、emit_one(見張り, イベント名, データ) で会話ごとのイベントを書く。
        見張りが一つも無くなったら（すべて reset した）終わる。ただし最初から無いとき（一覧だけ）は続ける"""
        last_sess = last_beat = 0.0
        sess_sig = ""
        pay_live: list = []
        had = bool(watches)
        while True:
            now = time.time()
            if now - last_sess >= 1.5:
                last_sess = now
                pay = sessions_payload()
                pay_live = pay.get("live") or []
                # at（集めた時刻）は毎回変わるので比べない。変わっていなければ送らない
                sig = json.dumps({k: v for k, v in pay.items() if k != "at"}, ensure_ascii=False, sort_keys=True, default=str)
                if sig != sess_sig:
                    sess_sig = sig
                    emit_sess(pay)
            for w in list(watches):
                if not w.step(now, pay_live, lambda ev, data, w=w: emit_one(w, ev, data)):
                    watches.remove(w)
            if had and not watches:
                return
            if now - last_beat >= 15:
                last_beat = now
                self.wfile.write(b": beat\n\n")
                self.wfile.flush()
            with hub:
                hub.wait(timeout=0.5)
            # 流れている返答は文字の差分ごとに全タブが起こされ、そのたびに返答の全文を送ることになる。
            # 1タブ 1秒に SSE_RATE 回までにまとめる（その間の差分は次の1回にまとめて載る）
            gap = 1.0 / SSE_RATE - (time.time() - now)
            if gap > 0:
                time.sleep(gap)

    def _emit(self, event: str, data) -> None:
        self.wfile.write(f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8"))
        self.wfile.flush()

    def _stream(self, sid: str, offset: int) -> None:
        if sid and not UUID_RE.match(sid) and not SUB_RE.match(sid):
            return self._json(400, {"error": "セッション ID がおかしい"})
        self._sse_open()
        watches = [StreamWatch(sid, offset)] if sid else []
        self._sse_loop(watches, lambda w, ev, data: self._emit(ev, data), lambda pay: self._emit("sessions", pay))

    def _mux(self, raw: str) -> None:
        """分割した 2 枠目以降の会話をまとめて 1 本で流す（panes.js）。Chrome は同じホストへの同時接続が 6 本までで、
        枠ごとに /api/stream を張ると枠が増えたときに API の要求が詰まるため。
        subs は「鍵:会話 ID:offset」をカンマでつないだもの。会話ごとのイベントは {"k": 鍵, "d": 中身} で送る"""
        watches = []
        for part in (raw or "").split(","):
            m = MUX_SUB_RE.fullmatch(part)
            if not m or not (UUID_RE.match(m[2]) or SUB_RE.match(m[2])):
                return self._json(400, {"error": "subs がおかしい"})
            w = StreamWatch(m[2], int(m[3]))
            w.key = m[1]
            watches.append(w)
        if not watches or len(watches) > MUX_MAX:
            return self._json(400, {"error": "subs がおかしい"})
        self._sse_open()
        self._sse_loop(watches, lambda w, ev, data: self._emit(ev, {"k": w.key, "d": data}), lambda pay: self._emit("sessions", {"d": pay}))

    # -- POST
    def do_POST(self) -> None:  # noqa: N802
        try:
            self._post()
        except (BrokenPipeError, ConnectionResetError):   # 返事を書く前に相手が切れた
            pass

    def _post(self) -> None:
        # 本文を読まずに返すときは接続を閉じる。残った本文が同じ接続の次の要求の頭として読まれ、501 などに化けるため
        if not (self._host_ok() and self._authed() and self._origin_ok()
                and self.headers.get("X-ADE") == "1"
                and self.headers.get("Content-Type", "").startswith("application/json")):
            self.close_connection = True
            return self._deny()
        cl = self.headers.get("Content-Length") or "0"
        if not re.fullmatch(r"[0-9]{1,12}", cl.strip()) or self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            return self._json(400, {"error": "Content-Length がおかしい"})
        n = int(cl)
        limit = MAX_SEND_BODY if urlparse(self.path).path in ("/api/send", "/api/new") else 1_000_000
        if n > limit:
            self.close_connection = True
            return self._json(413, {"error": "大きすぎる（画像は小さくして）"})
        raw = self.rfile.read(n)
        if len(raw) < n:                                  # 途中で切れた
            self.close_connection = True
            return
        try:
            body = json.loads(raw or b"{}")
        except (ValueError, RecursionError):              # 壊れた JSON・UTF-8 でない・入れ子が深すぎる
            return self._json(400, {"error": "本文が JSON として読めない"})
        try:
            if not isinstance(body, dict):
                raise ApiError(400, "形がおかしい")
            route = {"/api/send": api_send, "/api/new": api_new, "/api/stop": api_stop,
                     "/api/rename": api_rename, "/api/login": api_login, "/api/login/code": api_login_code,
                     "/api/login/cancel": api_login_cancel, "/api/archive": api_archive,
                     "/api/delete": api_delete, "/api/restore": api_restore,
                     "/api/queue": api_queue, "/api/btw": api_btw, "/api/btw/close": api_btw_close,
                     "/api/answer": api_answer, "/api/task-state": api_task_state,
                     "/api/task-url-add": api_task_url_add, "/api/task-url-remove": api_task_url_remove,
                     "/api/rewind": api_rewind,
                     "/api/overlay-state": api_overlay_state, "/api/overlay-open": api_overlay_open,
                     "/api/retitle": api_retitle}.get(urlparse(self.path).path)
            if not route:
                return self._json(404, {"error": "無い"})
            res = route(body)
        except ApiError as e:
            return self._json(e.code, {"error": str(e)})
        except Exception as e:  # noqa: BLE001  処理の中の BrokenPipeError（claude の stdin など）もここで返事にする
            self.log_error("POST %s: %r", self.path, e)
            return self._json(500, {"error": f"サーバー側で失敗した: {e}"})
        global _sess_cache
        _sess_cache = (0.0, {})
        self._json(200, res)
        notify()


# --- タスク一覧（tasks.py。task-intake の TODO を読み、状態を書き換える） ---

def tasks_payload(date: str) -> dict:
    pl = sessions_payload()
    sess = []
    for s in (pl.get("live") or []) + (pl.get("recent") or []):
        sid = s.get("sessionId") or ""
        if UUID_RE.match(sid):
            sess.append((sid, view_path(sid) or "", s.get("updated") or 0, s.get("cwd") or ""))
    return tasks.load(date, sess, parse_lines)


def api_task_state(body: dict) -> dict:
    try:
        return tasks.set_state(str(body.get("date") or ""), str(body.get("id") or ""), str(body.get("state") or ""))
    except tasks.TaskError as e:
        raise ApiError(400, str(e))


def api_task_url_add(body: dict) -> dict:
    try:
        return tasks.add_url(str(body.get("date") or ""), str(body.get("id") or ""), str(body.get("url") or ""))
    except tasks.TaskError as e:
        raise ApiError(400, str(e))


def api_task_url_remove(body: dict) -> dict:
    try:
        return tasks.remove_url(str(body.get("date") or ""), str(body.get("id") or ""), str(body.get("url") or ""))
    except tasks.TaskError as e:
        raise ApiError(400, str(e))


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
        with btw_lock:
            for c in list(btws.values()):
                c.close()
        if login:                   # 途中のログイン（claude auth login）は別のプロセスグループなので、止めないと残り続ける
            login.cancel()
            shutil.rmtree(login.dir, ignore_errors=True)
        threading.Thread(target=srv.shutdown, daemon=True).start()

    threading.Thread(target=reap_idle, daemon=True).start()
    threading.Thread(target=watch_runs, daemon=True).start()
    threading.Thread(target=reap_btw, daemon=True).start()
    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    print(f"{time.strftime('%F %T')} claude-ade: http://127.0.0.1:{PORT} (pid {os.getpid()})", file=sys.stderr)
    srv.serve_forever()
    time.sleep(0.5)  # 止めた claude に SIGINT が届くのを待つ
    return 0


if __name__ == "__main__":
    sys.exit(main())
