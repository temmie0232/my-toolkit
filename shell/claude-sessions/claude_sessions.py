#!/usr/bin/env python3
"""claude-sessions: 動いている Claude Code セッションをターミナルに一覧表示する（軽量・常駐向け）。

使い方:
  claude-sessions            2秒おきに描き直す（q で終了、r で今すぐ更新）
  claude-sessions --once     1回だけ描いて終わる
  claude-sessions --json     集めた内容を JSON で出す（ほかの表示から使う）
  claude-sessions -n 5       更新間隔（秒）

Node（claude コマンド）は起動しない。読むのは次のファイルだけ:
  ~/.claude/sessions/<pid>.json      会話セッション（名前・busy/idle・場所）。pid が生きていて procStart が一致するものだけ
  ~/.claude/jobs/<id>/state.json     裏の子（claude --bg）の状態と1行説明
  ~/.claude/projects/*/<sessionId>.jsonl の末尾   最後の指示と最後の返答
  /proc                              プロセスの木とメモリ（RSS の合計）
  team スキルの 状況.json            司令塔と子のつながり
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import re
import select
import shutil
import signal
import sys
import termios
import time
import tty
import unicodedata
from pathlib import Path

HOME = Path.home()
CLAUDE = HOME / ".claude"
PAGE = os.sysconf("SC_PAGE_SIZE")
JOB_RECENT_H = 6  # 終わった裏の子はこの時間だけ表示する
TEAM_GLOBS = [
    "work/tasks/*/work/team/*/状況.json",
    "work/archive/*/work/team/*/状況.json",
    "project/*/work/tasks/*/work/team/*/状況.json",
    "project/*/work/_tmp/team/*/状況.json",
]

# ---------------------------------------------------------------- 集める

_tail_cache: dict[str, tuple[float, dict]] = {}
_path_cache: dict[str, str | None] = {}


def proc_table() -> dict[int, tuple[int, int, str]]:
    """pid -> (ppid, rss_bytes, starttime)"""
    out = {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/stat", "rb") as f:
                st = f.read().decode("utf-8", "replace")
            rest = st[st.rindex(")") + 2:].split()
            ppid, start = int(rest[1]), rest[19]
            with open(f"/proc/{d}/statm") as f:
                rss = int(f.read().split()[1]) * PAGE
            out[int(d)] = (ppid, rss, start)
        except (OSError, ValueError, IndexError):
            continue
    return out


def tree_rss(pid: int, procs: dict, children: dict) -> int:
    total, stack, seen = 0, [pid], set()
    while stack:
        p = stack.pop()
        if p in seen or p not in procs:
            continue
        seen.add(p)
        total += procs[p][1]
        stack.extend(children.get(p, ()))
    return total


def transcript_path(sid: str) -> str | None:
    if sid not in _path_cache or _path_cache[sid] is None:
        hits = glob.glob(str(CLAUDE / "projects" / "*" / f"{sid}.jsonl"))
        _path_cache[sid] = hits[0] if hits else None
    return _path_cache[sid]


def _text_of(msg) -> str:
    c = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return "\n".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
    return ""


def _clean(s: str) -> str:
    s = re.sub(r"<[a-z-]+>.*?</[a-z-]+>", " ", s, flags=re.S)  # system-reminder・コマンドのタグを落とす
    s = re.sub(r"[#*`>|]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _clean_md(s: str, limit: int = 6000) -> str:
    """全文表示用。改行と Markdown の記号は残し、システムのタグだけ落とす"""
    s = re.sub(r"<[a-z-]+>.*?</[a-z-]+>", "", s, flags=re.S)
    s = re.sub(r"\n{3,}", "\n\n", s.replace("\r\n", "\n")).strip()
    return s if len(s) <= limit else s[:limit] + "…"


_ADE_PREFIXES = ("[進捗]", "[図解]", "[分担")


def strip_ade_prefix(raw: str) -> str:
    """claude-ade が入力欄のボタン（進捗・図解・分担）で発言の先頭に足した前置き（空行までの段落）を外す。
    外したあとに本文が残らないときは、そのまま返す"""
    s = raw.lstrip()
    while s.startswith(_ADE_PREFIXES):
        head, sep, rest = s.partition("\n\n")
        if not sep or not rest.strip():
            return raw
        s = rest.lstrip()
    return s


def last_turn(sid: str) -> dict:
    """transcript の末尾から、最後の指示（人）と最後の返答（Claude）の1行目を取る。mtime が変わったときだけ読む"""
    p = transcript_path(sid)
    if not p:
        return {}
    try:
        mt = os.path.getmtime(p)
    except OSError:
        return {}
    hit = _tail_cache.get(p)
    if hit and hit[0] == mt:
        return hit[1]
    res = {}
    try:
        with open(p, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 400_000))
            lines = f.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return {}
    for ln in reversed(lines):
        if "user" in res and "assistant" in res:
            break
        try:
            o = json.loads(ln)
        except ValueError:
            continue
        t = o.get("type")
        if t == "assistant" and "assistant" not in res:
            raw = _text_of(o.get("message", {}))
            txt = _clean(raw)
            if txt:
                res["assistant"] = txt
                res["assistant_md"] = _clean_md(raw)
        elif t == "user" and "user" not in res and not o.get("isMeta"):
            raw = _text_of(o.get("message", {}))
            if raw and not raw.lstrip().startswith(("<", "Caveat:")):
                txt = _clean(strip_ade_prefix(raw))
                if txt:
                    res["user"] = txt
                    res["user_md"] = _clean_md(strip_ade_prefix(raw))
        elif t == "attachment" and "user" not in res:
            # 返答の途中で送った発言は user の行ではなく queued_command として残る（ほかのセッションからの依頼は「<」始まりなので除く）
            a = o.get("attachment")
            raw = a.get("prompt") if isinstance(a, dict) and a.get("type") == "queued_command" else None
            if isinstance(raw, str) and raw and not raw.lstrip().startswith(("<", "Caveat:")):
                txt = _clean(strip_ade_prefix(raw))
                if txt:
                    res["user"] = txt
                    res["user_md"] = _clean_md(strip_ade_prefix(raw))
    _tail_cache[p] = (mt, res)
    return res


def team_links() -> dict[str, str]:
    """子の名前 -> 司令塔の名前"""
    links = {}
    for pat in TEAM_GLOBS:
        for p in glob.glob(str(HOME / pat)):
            try:
                o = json.loads(Path(p).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            for m in o.get("members", []):
                if m.get("name") and o.get("commander"):
                    links[m["name"]] = o["commander"]
    return links


def collect() -> dict:
    procs = proc_table()
    children: dict[int, list[int]] = {}
    for pid, (ppid, _, _) in procs.items():
        children.setdefault(ppid, []).append(pid)
    now = time.time()
    sessions = []
    for f in (CLAUDE / "sessions").glob("*.json"):
        if not f.stem.isdigit():
            continue
        pid = int(f.stem)
        if pid not in procs:
            continue
        try:
            o = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if str(o.get("procStart", "")) != procs[pid][2]:
            continue  # 同じ pid を別のプロセスが再利用している
        upd = (o.get("statusUpdatedAt") or o.get("updatedAt") or o.get("startedAt") or 0) / 1000
        sessions.append({
            "pid": pid, "name": o.get("name") or o.get("sessionId", "")[:8], "nameSource": o.get("nameSource"),
            "kind": o.get("kind"),
            "entry": o.get("entrypoint"), "status": o.get("status") or "?", "cwd": o.get("cwd") or "",
            "sessionId": o.get("sessionId"), "updated": upd, "rss": tree_rss(pid, procs, children),
            **{f"last_{k}": v for k, v in last_turn(o.get("sessionId", "")).items()},
        })
    live_ids = {x["sessionId"] for x in sessions}
    jobs = []
    for f in (CLAUDE / "jobs").glob("*/state.json"):
        try:
            o = json.loads(f.read_text())
            mt = f.stat().st_mtime
        except (OSError, ValueError):
            continue
        st = o.get("state") or "?"
        # 生きている会話セッションに無い子は、状態が blocked・working のままでも古ければ捨てる
        # （プロセスが消えても state.json は最後の状態のまま残るため）
        if o.get("sessionId") not in live_ids and now - mt > JOB_RECENT_H * 3600:
            continue
        jobs.append({"id": f.parent.name, "name": o.get("name") or f.parent.name, "state": st,
                     "detail": o.get("detail") or "", "needs": o.get("needs") or "",
                     "cwd": o.get("cwd") or "", "updated": mt, "tokens": o.get("tokens"),
                     "sessionId": o.get("sessionId")})
    return {"at": now, "sessions": sessions, "jobs": jobs, "links": team_links()}


# ---------------------------------------------------------------- 描く

def rgb(h: str) -> str:
    return f"\x1b[38;2;{int(h[1:3], 16)};{int(h[3:5], 16)};{int(h[5:7], 16)}m"


# 色は VSCode の Claude Code 拡張（Dark Modern テーマ上）に合わせる:
#   作業中=status-busy 緑 / 確認待ち=status-pending 青 / 待ち=説明文の色を薄く / 失敗=errorForeground
#   ロゴ・スピナー=claude-orange。裏の子は拡張の「別の場所で動いている」表示と同じく白抜きの丸
C = {"fg": rgb("#cccccc"), "strong": rgb("#ffffff"), "muted": rgb("#9d9d9d"), "faint": rgb("#767676"),
     "dim": rgb("#4f4f4f"), "accent": rgb("#d97757"), "green": rgb("#89d185"), "blue": rgb("#3b82f6"),
     "red": rgb("#f85149"), "rule": rgb("#2b2b2b")}
R, B = "\x1b[0m", "\x1b[1m"


def w(s: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in s)


def cut(s: str, width: int) -> str:
    if width <= 0:
        return ""
    if w(s) <= width:
        return s
    out, n = [], 0
    for ch in s:
        cw = 2 if unicodedata.east_asian_width(ch) in "WF" else 1
        if n + cw > width - 1:
            break
        out.append(ch)
        n += cw
    return "".join(out) + "…"


def pad(s: str, width: int, right: bool = False) -> str:
    s = cut(s, width)
    sp = " " * (width - w(s))
    return sp + s if right else s + sp


def ago(t: float, now: float) -> str:
    d = max(0, now - t)
    if d < 60:
        return "今"
    if d < 3600:
        return f"{int(d // 60)}分"
    if d < 86400:
        return f"{int(d // 3600)}時間"
    return f"{int(d // 86400)}日"


def mb(b: int) -> str:
    return f"{b / 1048576:.0f}MB" if b < 1024 ** 3 else f"{b / 1024 ** 3:.1f}GB"


def place(cwd: str) -> str:
    p = cwd.rstrip("/")
    if p == str(HOME):
        return "~"
    m = re.match(rf"^{re.escape(str(HOME))}/project/([^/]+)", p)
    if m:
        return m.group(1)
    return p.replace(str(HOME), "~")


SESSION_DOT = {"busy": ("green", "●"), "waiting": ("blue", "●"), "idle": ("dim", "●"), "shell": ("dim", "●")}
SESSION_LABEL = {"busy": ("作業中", "green"), "waiting": ("確認待ち", "blue"), "idle": ("待ち", "faint"),
                 "shell": ("シェル", "faint")}
JOB_DOT = {"working": ("green", "○"), "running": ("green", "○"), "blocked": ("blue", "○"),
           "done": ("dim", "○"), "failed": ("red", "○"), "stopped": ("dim", "○")}
JOB_LABEL = {"working": "作業中", "running": "作業中", "blocked": "確認待ち", "done": "完了",
             "failed": "失敗", "stopped": "停止"}
JOB_LABEL_C = {"working": "green", "running": "green", "blocked": "blue", "failed": "red"}


def render(data: dict, cols: int, rows: int | None) -> list[str]:
    """rows=None は高さ制限なし（--once・パイプ用。空行の埋めも操作ヒントも付けない）"""
    now = data["at"]
    cols = max(cols, 40)
    lines: list[str] = []
    ss, jobs, links = data["sessions"], data["jobs"], data["links"]
    total = sum(s["rss"] for s in ss)
    busy = sum(1 for s in ss if s["status"] == "busy")
    waiting = sum(1 for s in ss if s["status"] == "waiting") + sum(1 for j in jobs if j["state"] == "blocked")
    right = f'{dt.datetime.fromtimestamp(now).strftime("%H:%M")} · {mb(total)}'
    plain = f" ✻ Claude Code  ● 作業中 {busy}" + (f"  ● 確認待ち {waiting}" if waiting else "")
    left = (f' {C["accent"]}✻{R} {C["strong"]}{B}Claude Code{R}  {C["green"]}●{R} {C["muted"]}作業中 {busy}{R}'
            + (f'  {C["blue"]}●{R} {C["muted"]}確認待ち {waiting}{R}' if waiting else ""))
    lines.append(left + " " * max(1, cols - w(plain) - w(right) - 1) + C["faint"] + right + R)
    lines.append(C["rule"] + "─" * cols + R)

    meta_w = 7 + 1 + 5  # メモリ・経過
    name_w = min(34, max(16, cols // 3))
    label_w = 8

    def row(dot: tuple[str, str], name: str, label: str, label_c: str, rss: str, age: str,
            sub: str | None = None, sub_c: str = "faint", indent: str = "", strong: bool = False):
        c, ch = dot
        nm = pad(indent + name, name_w)
        head = f' {C[c]}{ch}{R} {(C["strong"] + B) if strong else C["fg"]}{nm}{R} {C[label_c]}{pad(label, label_w)}{R}'
        used = 3 + name_w + 1 + label_w
        tail = f'{C["faint"]}{pad(rss, 7, True)} {pad(age, 5, True)}{R}'
        lines.append(head + " " * max(1, cols - used - meta_w - 1) + tail)
        if sub:
            lead = "   " + " " * w(indent) + "  "
            lines.append(lead + C[sub_c] + cut(sub, cols - w(lead) - 1) + R)

    # 子（team の状況表・裏の子）を司令塔の下にぶら下げる
    child_of = dict(links)
    by_name = {s["name"]: s for s in ss}
    job_by_name = {j["name"]: j for j in jobs}
    kids: dict[str, list[str]] = {}
    for child, parent in child_of.items():
        if parent in by_name and (child in by_name or child in job_by_name):
            kids.setdefault(parent, []).append(child)
    hanging = {c for v in kids.values() for c in v}

    def draw_session(s: dict, indent: str = ""):
        st = s["status"]
        if st == "busy":
            sub, sub_c = ("→ " + s["last_user"]) if s.get("last_user") else None, "muted"
        else:
            sub, sub_c = ("← " + s["last_assistant"]) if s.get("last_assistant") else None, "faint"
        label, label_c = SESSION_LABEL.get(st, (st, "faint"))
        row(SESSION_DOT.get(st, ("dim", "●")), s["name"], label, label_c, mb(s["rss"]), ago(s["updated"], now),
            sub, sub_c, indent, st in ("busy", "waiting"))

    def draw_job(j: dict, indent: str = ""):
        st = j["state"]
        sub, sub_c = (j["needs"], "blue") if st == "blocked" and j["needs"] else (j["detail"], "faint")
        row(JOB_DOT.get(st, ("dim", "○")), j["name"], JOB_LABEL.get(st, st),
            JOB_LABEL_C.get(st, "faint"), "bg", ago(j["updated"], now), sub, sub_c, indent)

    groups: dict[str, list[dict]] = {}
    for s in ss:
        if s["name"] not in hanging:
            groups.setdefault(place(s["cwd"]), []).append(s)
    order = sorted(groups, key=lambda g: (-sum(1 for s in groups[g] if s["status"] in ("busy", "waiting")), g))
    for g in order:
        lines.append("")
        lines.append(f' {C["muted"]}{B}{g.upper() if g != "~" else "HOME"}{R}')
        rank = {"waiting": 0, "busy": 1}
        for s in sorted(groups[g], key=lambda s: (rank.get(s["status"], 2), -s["updated"])):
            draw_session(s)
            for i, k in enumerate(kids.get(s["name"], [])):
                br = "└ " if i == len(kids[s["name"]]) - 1 else "├ "
                if k in by_name:
                    draw_session(by_name[k], br)
                else:
                    draw_job(job_by_name[k], br)

    rest = [j for j in jobs if j["name"] not in hanging]
    if rest:
        lines.append("")
        lines.append(f' {C["muted"]}{B}裏の子{R}  {C["faint"]}claude --bg{R}')
        for j in sorted(rest, key=lambda j: (j["state"] != "blocked", -j["updated"])):
            draw_job(j)

    if not ss and not jobs:
        lines += ["", f'   {C["faint"]}動いているセッションはない{R}']

    if rows is None:
        return lines
    foot = f'{C["faint"]} q 終了 · r 更新{R}'
    body = lines[: max(1, rows - 2)]
    if len(lines) > rows - 2:
        body[-1] = f'   {C["faint"]}… ほか {len(lines) - rows + 3} 行（窓を広げると全部出る）{R}'
    return body + [""] * (rows - 1 - len(body)) + [foot]


# ---------------------------------------------------------------- 入口

def main() -> int:
    ap = argparse.ArgumentParser(description="Claude Code セッションの一覧をターミナルに出す")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--once", action="store_true")
    ap.add_argument("-n", type=float, default=2.0, help="更新間隔（秒）")
    a = ap.parse_args()

    if a.json:
        json.dump(collect(), sys.stdout, ensure_ascii=False, indent=1)
        print()
        return 0
    if a.once or not sys.stdout.isatty():
        size = shutil.get_terminal_size((100, 40))
        print("\n".join(render(collect(), size.columns, None)).rstrip())
        return 0

    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    resized = [False]
    signal.signal(signal.SIGWINCH, lambda *_: resized.__setitem__(0, True))
    out = sys.stdout
    try:
        tty.setcbreak(fd)
        out.write("\x1b[?1049h\x1b[?25l")
        last = 0.0
        while True:
            if time.time() - last >= a.n or resized[0]:
                resized[0] = False
                size = shutil.get_terminal_size()
                frame = render(collect(), size.columns, size.lines)
                out.write("\x1b[H" + "\n".join(f"{ln}\x1b[K" for ln in frame) + "\x1b[J")
                out.flush()
                last = time.time()
            r, _, _ = select.select([fd], [], [], 0.25)
            if r:
                ch = os.read(fd, 1)
                if ch in (b"q", b"\x03"):
                    break
                if ch == b"r":
                    last = 0
    except KeyboardInterrupt:
        pass
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old)
        out.write("\x1b[?25h\x1b[?1049l")
        out.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
