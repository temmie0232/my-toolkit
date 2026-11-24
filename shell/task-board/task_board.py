#!/usr/bin/env python3
"""task-board: task-intake の TODO・進捗管理表・作業ログ・チームの状況表を読み、文字を読まずに見られる HTML を1枚作って開く。

使い方:
  task-board              今日の TODO から作って開く
  task-board 2026-11-18   その日の TODO から作る
  task-board --no-open    作るだけ（パスを表示）
  task-board --out PATH   出力先を変える（既定は ~/.cache/task-board/<日付>.html）

読むもの（どれも書き換えない）:
  ~/work/todo/<日付>.md の「### T<番号> タイトル」と「- 案件: / 目的: / 完了条件: / 目安: / 状態: / フォルダ:」
  フォルダの 進捗管理表.md（「| # | 作業 | … | 状態 |」の表と「全体」の表）
  フォルダの 作業ログ.md（「## HH:MM [行] 見出し」）
  フォルダの work/team/*/状況.json（team スキルの状況表）
"""
from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

HOME = Path.home()
TODO_DIR = HOME / "work" / "todo"
OUT_DIR = HOME / ".cache" / "task-board"


# ---------------------------------------------------------------- 読む

def parse_todo(path: Path) -> list[dict]:
    text = path.read_text(encoding="utf-8")
    tasks = []
    for m in re.finditer(r"^### (T\d+)\s+(.+?)\n(.*?)(?=^### T\d+|^## |\Z)", text, re.S | re.M):
        tid, title, body = m.group(1), m.group(2).strip(), m.group(3)
        fields: dict[str, str] = {}
        for fm in re.finditer(r"^- ([^:：\n]{1,12})[:：]\s*(.*)$", body, re.M):
            key = fm.group(1).strip()
            if key not in fields:
                fields[key] = fm.group(2).strip()
        tasks.append({"id": tid, "num": int(tid[1:]), "title": title, "f": fields})
    return tasks


def project_name(anken: str) -> str:
    return re.split(r"[（(\s]", anken or "", maxsplit=1)[0]


def resolve_folder(raw: str, anken: str) -> Path | None:
    if not raw or raw.startswith("なし"):
        return None
    raw = raw.strip()
    # フォルダ名に括弧が入ることがあるので、まず全体、だめなら後ろの補足（空白・括弧から先）を削って試す
    cands = [raw, re.split(r"\s", raw, maxsplit=1)[0], re.split(r"[（(]", raw, maxsplit=1)[0]]
    for c in dict.fromkeys(x.rstrip("/\\") for x in cands if x):
        p = _resolve_one(c, anken)
        if p:
            return p
    return None


def _resolve_one(raw: str, anken: str) -> Path | None:
    m = re.match(r"^([A-Za-z]):\\(.*)$", raw)
    if m:
        p = Path(f"/mnt/{m.group(1).lower()}") / m.group(2).replace("\\", "/")
    elif raw.startswith("~/"):
        p = HOME / raw[2:]
    elif raw.startswith("/"):
        p = Path(raw)
    elif raw.startswith("work/"):
        p = HOME / "project" / project_name(anken) / raw
    else:
        return None
    if p.is_dir():
        return p
    # 完了して archive に移った / まだ tasks にある、の揺れを吸収する
    s = str(p)
    for a, b in (("/work/tasks/", "/work/archive/"), ("/work/archive/", "/work/tasks/"),
                 ("\\work\\tasks\\", "\\work\\archive\\")):
        if a in s and Path(s.replace(a, b)).is_dir():
            return Path(s.replace(a, b))
    return None


def split_row(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def parse_wbs(path: Path) -> dict:
    out = {"overview": {}, "phases": [], "consult_open": 0}
    if not path.is_file():
        return out
    lines = path.read_text(encoding="utf-8").splitlines()
    heading = ""
    i = 0
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("<!--"):
            break  # 雛形の書き方見本から下は読まない
        if ln.startswith("## "):
            heading = ln[3:].strip()
        if ln.startswith("|") and i + 1 < len(lines) and re.match(r"^\|\s*:?-{3}", lines[i + 1]):
            head = split_row(ln)
            rows = []
            j = i + 2
            while j < len(lines) and lines[j].startswith("|"):
                rows.append(split_row(lines[j]))
                j += 1
            if heading == "全体" and head[:2] == ["項目", "状況"]:
                for r in rows:
                    if len(r) >= 2:
                        out["overview"][r[0]] = r[1]
            elif heading.startswith("相談事項"):
                if "状態" in head:
                    k = head.index("状態")
                    out["consult_open"] = sum(1 for r in rows if len(r) > k and r[k].startswith("未"))
            elif "#" in head and "作業" in head and "状態" in head:
                ki, kw, ks = head.index("#"), head.index("作業"), head.index("状態")
                kr = head.index("結果") if "結果" in head else None
                items = []
                for r in rows:
                    if len(r) <= max(ki, kw, ks) or not r[ki]:
                        continue
                    items.append({"no": r[ki], "work": r[kw], "state": r[ks],
                                  "result": r[kr] if kr is not None and len(r) > kr else ""})
                if items:
                    name = re.sub(r"^\d+\.\s*", "", heading)
                    out["phases"].append({"name": name, "rows": items})
            i = j
            continue
        i += 1
    return out


def parse_log(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    text = path.read_text(encoding="utf-8")
    text = text.split("<!--", 1)[0]
    entries = []
    for m in re.finditer(r"^## (\d{1,2}:\d{2})\s*(?:\[([^\]]*)\])?\s*(.*?)\n(.*?)(?=^## |\Z)", text, re.S | re.M):
        body = {}
        for bm in re.finditer(r"^- (やったこと|結果|判断|次)[:：]\s*(.*)$", m.group(4), re.M):
            body[bm.group(1)] = bm.group(2).strip()
        entries.append({"time": m.group(1), "rows": m.group(2) or "", "title": m.group(3).strip(), "body": body})
    return entries


def parse_teams(folder: Path) -> list[dict]:
    teams = []
    for p in sorted((folder / "work" / "team").glob("*/状況.json")):
        try:
            teams.append(json.loads(p.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError):
            continue
    return teams


# ---------------------------------------------------------------- 分類

DONE_STATES = ("済", "見送り", "対象外")
STALE_DAYS = 3  # これ以上さわっていない「進行中」は「止まってる」に分ける


def classify(state: str) -> str:
    s = state or ""
    if s.startswith(("完了", "見送り", "中止", "取り下げ")):
        return "done"
    if "待ち" in s:
        return "wait"
    if s.startswith("未"):
        return "todo"
    return "doing"


def wait_reason(state: str) -> str:
    m = re.search(r"[（(](.*)[）)]", state or "")
    if not m:
        return ""
    parts = [p for p in re.split(r"[。、]", m.group(1)) if "待ち" in p]
    return (parts[-1] if parts else m.group(1)).strip()


def row_kind(state: str) -> str:
    if state.startswith("済・バグ") or "NG" in state:
        return "bug"
    if state.startswith("済"):
        return "done"
    if state.startswith(("見送り", "対象外")):
        return "skip"
    if state.startswith("中"):
        return "doing"
    return "todo"


def enrich(task: dict) -> dict:
    f = task["f"]
    task["anken"] = project_name(f.get("案件", "")) or "その他"
    task["group"] = classify(f.get("状態", ""))
    task["wait"] = wait_reason(f.get("状態", "")) if task["group"] == "wait" else ""
    folder = resolve_folder(f.get("フォルダ", ""), f.get("案件", ""))
    task["folder"] = folder
    wbs = parse_wbs(folder / "進捗管理表.md") if folder else {"overview": {}, "phases": [], "consult_open": 0}
    task["wbs"] = wbs
    rows = [r for ph in wbs["phases"] for r in ph["rows"]]
    task["total"] = len(rows)
    task["done"] = sum(1 for r in rows if row_kind(r["state"]) in ("done", "skip", "bug"))
    cur = next((r for r in rows if row_kind(r["state"]) == "doing"), None) \
        or next((r for r in rows if row_kind(r["state"]) == "todo"), None)
    task["current"] = cur if task["group"] != "done" else None
    task["log"] = parse_log(folder / "作業ログ.md") if folder else []
    task["teams"] = parse_teams(folder) if folder else []
    # 最後に触った日時（表・ログ・状況表のうち一番新しいもの）
    mt = []
    if folder:
        for q in [folder / "進捗管理表.md", folder / "作業ログ.md", *(folder / "work" / "team").glob("*/状況.json")]:
            try:
                mt.append(q.stat().st_mtime)
            except OSError:
                pass
    task["mtime"] = max(mt) if mt else None
    age = (dt.datetime.now().timestamp() - task["mtime"]) / 86400 if task["mtime"] else None
    task["age"] = age
    if task["group"] == "doing" and age is not None and age >= STALE_DAYS:
        task["group"] = "stale"
    task["allrows"] = bool(task["total"]) and task["done"] == task["total"] and task["group"] != "done"
    return task


# ---------------------------------------------------------------- 書く

def e(s) -> str:
    return html.escape(str(s or ""), quote=True)


def short(s: str, n: int) -> str:
    s = re.sub(r"\s+", " ", s or "").strip()
    return s if len(s) <= n else s[: n - 1] + "…"


GROUPS = [("doing", "作業中"), ("wait", "待ち"), ("stale", "止まってる"), ("todo", "未着手"), ("done", "完了")]
GROUP_NOTE = {"stale": f"{STALE_DAYS}日以上さわっていない進行中"}
MEMBER_S = {"作業中": "doing", "起動中": "doing", "完了・待ち": "wait", "要確認": "alert", "停止": "off"}


def win_path(p: Path) -> str:
    s = str(p)
    m = re.match(r"^/mnt/([a-z])/(.*)$", s)
    if m:
        return f"{m.group(1).upper()}:\\" + m.group(2).replace("/", "\\")
    distro = os.environ.get("WSL_DISTRO_NAME")
    return f"\\\\wsl.localhost\\{distro}" + s.replace("/", "\\") if distro else s


def age_label(age: float | None) -> str:
    if age is None:
        return ""
    if age < 1 / 24:
        return "たった今"
    if age < 1:
        return f"{int(age * 24)}時間前"
    return f"{int(age)}日前"


def render_task(t: dict) -> str:
    f = t["f"]
    g = t["group"]

    # 1行目の右側: 進み具合・案件・最終更新
    meta = []
    if not t["total"]:
        meta.append('<span class="prog"></span>')
    else:
        pct = round(100 * t["done"] / t["total"])
        meta.append(f'<span class="prog{" full" if t["allrows"] else ""}" title="進捗管理表 {t["done"]}/{t["total"]} 行が済">'
                    f'<span class="track"><i style="width:{pct}%"></i></span><span class="num">{t["done"]}/{t["total"]}</span></span>')
    meta.append(f'<span class="anken">{e(t["anken"])}</span>')
    meta.append(f'<span class="age">{e(age_label(t["age"]))}</span>')

    # 2行目: いまの行・待ちの理由・注意（どれも無ければ出さない）
    sub = []
    if t["wait"]:
        sub.append(f'<span class="s-wait">{e(short(t["wait"], 60))}</span>')
    if t["current"] and g != "wait":
        c = t["current"]
        sub.append(f'<span class="s-now"><span class="mono">{e(c["no"])}</span> {e(short(c["work"], 70))}</span>')
    if t["allrows"]:
        sub.append('<span class="s-ok" title="進捗管理表の行が全部済。TODO を完了にしてよいか見る">全行済</span>')
    if t["wbs"]["consult_open"]:
        sub.append(f'<span class="s-alert">相談 {t["wbs"]["consult_open"]}</span>')
    for tm in t["teams"]:
        mem = "".join(f'<span class="mem" title="{e(m.get("name"))} · {e(m.get("state"))} · {e(m.get("summary"))}">'
                      f'<span class="dot sm" s="{MEMBER_S.get(m.get("state"), "off")}"></span>{e(m.get("role") or m.get("name"))}</span>'
                      for m in tm.get("members", []))
        sub.append(f'<span class="s-team">{mem}</span>')
    sub_html = f'<span class="sub">{"".join(sub)}</span>' if sub else ""

    # 開いたときの中身
    body = []
    kv = "".join(f'<dt>{label}</dt><dd>{e(f[key])}</dd>'
                 for key, label in (("目的", "目的"), ("完了条件", "完了条件"), ("成果物", "成果物"), ("目安", "目安")) if f.get(key))
    if kv:
        body.append(f'<dl class="kv">{kv}</dl>')
    if t["wbs"]["phases"]:
        cols = []
        for ph in t["wbs"]["phases"]:
            nd = sum(1 for r in ph["rows"] if row_kind(r["state"]) in ("done", "skip", "bug"))
            items = []
            for r in ph["rows"]:
                k = row_kind(r["state"])
                note = f'<span class="note">{e(short(r["result"], 90))}</span>' if r["result"] and k in ("doing", "bug") else ""
                items.append(f'<li k="{k}" title="{e(r["state"])}{(" · " + e(r["result"])) if r["result"] else ""}">'
                             f'<span class="box"></span><span class="mono no">{e(r["no"])}</span>'
                             f'<span class="w">{e(short(r["work"], 80))}{note}</span></li>')
            cols.append(f'<div class="phase"><h4>{e(ph["name"])}<span class="mono">{nd}/{len(ph["rows"])}</span></h4>'
                        f'<ul>{"".join(items)}</ul></div>')
        body.append(f'<div class="phases">{"".join(cols)}</div>')
    if t["teams"]:
        rows = "".join(f'<li><span class="dot sm" s="{MEMBER_S.get(m.get("state"), "off")}"></span>'
                       f'<span class="role">{e(m.get("role") or "-")}</span><span class="st">{e(m.get("state"))}</span>'
                       f'<span class="w">{e(m.get("summary") or "")}</span></li>'
                       for tm in t["teams"] for m in tm.get("members", []))
        body.append(f'<div class="block"><h4>チーム</h4><ul class="members">{rows}</ul></div>')
    if t["log"]:
        items = []
        for en in reversed(t["log"][-8:]):
            inner = "".join(f'<dt>{k}</dt><dd>{e(v)}</dd>' for k, v in en["body"].items() if v)
            items.append(f'<details class="log"><summary><span class="mono time">{e(en["time"])}</span>'
                         f'<span class="w">{e(en["title"])}</span></summary>'
                         f'{"<dl class=kv>" + inner + "</dl>" if inner else ""}</details>')
        more = f'<p class="muted">ほか {len(t["log"]) - 8} 件</p>' if len(t["log"]) > 8 else ""
        body.append(f'<div class="block"><h4>作業ログ</h4>{"".join(items)}{more}</div>')
    if t["folder"]:
        body.append(f'<div class="actions"><button class="link copy" data-path="{e(win_path(t["folder"]))}">フォルダのパスをコピー</button></div>')
    if not body:
        body.append('<p class="muted">フォルダなし</p>')

    q = e(f'{t["id"]} {t["title"]} {t["anken"]}'.lower())
    return (
        f'<details class="task" data-anken="{e(t["anken"])}" data-q="{q}">'
        f'<summary><span class="dot" s="{g}"></span>'
        f'<span class="main"><span class="line"><span class="mono tid">{e(t["id"])}</span>'
        f'<span class="title">{e(t["title"])}</span></span>{sub_html}</span>'
        f'<span class="meta">{"".join(meta)}</span></summary>'
        f'<div class="body">{"".join(body)}</div></details>'
    )


CSS = r"""
:root{
  color-scheme:dark;
  --bg:#1f1f1f;--panel:#181818;--hover:#2a2d2e;--open:#232323;--fg:#cccccc;--strong:#e7e7e7;--muted:#9d9d9d;--faint:#6e6e6e;
  --border:#2b2b2b;--border2:#3c3c3c;--input:#313131;
  --accent:#d97757;--green:#89d185;--amber:#cca700;--red:#f14c4c;--blue:#4daafc;
  --mono:"Cascadia Code","Cascadia Mono",Consolas,"SF Mono",Menlo,monospace;
}
@media (prefers-color-scheme:light){:root:not([data-theme=dark]){
  color-scheme:light;
  --bg:#ffffff;--panel:#f8f8f8;--hover:#f2f2f2;--open:#fafafa;--fg:#3b3b3b;--strong:#1f1f1f;--muted:#6f6f6f;--faint:#a0a0a0;
  --border:#e5e5e5;--border2:#d4d4d4;--input:#ffffff;
  --accent:#c15f3c;--green:#388a34;--amber:#946f00;--red:#cd3131;--blue:#005fb8;
}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg)}
body{font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe WPC","Segoe UI","Yu Gothic UI","Meiryo",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.mono{font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums}
button{font:inherit;color:inherit}
.wrap{max-width:1040px;margin:0 auto;padding:0 24px}

header{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--border)}
.bar1{display:flex;align-items:center;gap:12px;padding:18px 0 12px}
.mark{width:8px;height:8px;border-radius:2px;background:var(--accent);transform:rotate(45deg)}
h1{margin:0;font-size:14px;font-weight:600;color:var(--strong);letter-spacing:.01em}
.date{color:var(--muted)}
.stamp{margin-left:auto;color:var(--faint);font-size:12px}
.bar2{display:flex;align-items:center;gap:16px;padding:0 0 0}
.tabs{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none}
.tab{background:none;border:0;border-bottom:1px solid transparent;padding:6px 8px 8px;color:var(--muted);cursor:pointer;white-space:nowrap}
.tab:hover{color:var(--fg)}
.tab.on{color:var(--strong);border-bottom-color:var(--accent)}
#q{margin-left:auto;margin-bottom:6px;width:220px;max-width:40%;background:var(--input);color:var(--fg);border:1px solid var(--border2);border-radius:4px;padding:4px 8px;font:inherit;outline:none}
#q:focus{border-color:var(--accent)}
#q::placeholder{color:var(--faint)}

main{padding:8px 0 96px}
section{margin-top:14px}
.sec-h{display:flex;align-items:center;gap:8px;width:100%;background:none;border:0;padding:6px 0;cursor:pointer;color:var(--muted);text-align:left}
.sec-h:hover{color:var(--fg)}
.chev{width:12px;height:12px;flex:none;transition:transform .12s ease;color:var(--faint)}
section.closed .chev{transform:rotate(-90deg)}
.sec-h .label{font-size:11px;font-weight:600;letter-spacing:.06em}
.sec-h .count{font-family:var(--mono);font-size:11px;color:var(--faint)}
.sec-h .note{font-size:11px;color:var(--faint)}
section.closed .list{display:none}
.list{border-top:1px solid var(--border)}

details.task{border-bottom:1px solid var(--border)}
details.task>summary{list-style:none;display:grid;grid-template-columns:18px minmax(0,1fr) auto;gap:10px;align-items:start;padding:9px 8px;cursor:pointer;border-radius:4px}
details.task>summary::-webkit-details-marker{display:none}
details.task>summary:hover{background:var(--hover)}
details.task[open]{background:var(--open)}
details.task[open]>summary .title{color:var(--strong)}
.main{min-width:0;display:flex;flex-direction:column;gap:3px}
.line{display:flex;gap:10px;align-items:baseline;min-width:0}
.tid{color:var(--faint);flex:none}
.title{color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
details.task[open] .title{white-space:normal}
.sub{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;color:var(--muted);padding-left:calc(5ch + 10px)}
.s-now::before{content:"→ ";color:var(--faint)}
.s-now .mono{color:var(--faint);font-size:11px}
.s-wait{color:var(--amber)}
.s-ok{color:var(--green)}
.s-alert{color:var(--red)}
.s-team{display:inline-flex;gap:10px}
.mem{display:inline-flex;align-items:center;gap:5px}
.meta{display:grid;grid-template-columns:88px 112px 60px;gap:12px;align-items:center;color:var(--faint);font-size:12px;white-space:nowrap;padding-top:1px}
.anken{overflow:hidden;text-overflow:ellipsis}
.age{text-align:right}
.prog{display:inline-flex;align-items:center;gap:6px}
.track{width:44px;height:3px;border-radius:2px;background:var(--border2);overflow:hidden}
.track i{display:block;height:100%;background:var(--muted)}
.prog.full .track i{background:var(--green)}
.num{font-family:var(--mono);font-size:11px;min-width:34px}

.dot{width:8px;height:8px;border-radius:50%;margin-top:6px;justify-self:center;border:1.5px solid var(--faint)}
.dot.sm{width:7px;height:7px;margin-top:0}
.dot[s=doing]{background:var(--accent);border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)}
.dot[s=wait]{border-color:var(--amber);background:transparent}
.dot[s=stale]{border-color:var(--faint);border-style:dashed}
.dot[s=todo]{border-color:var(--faint)}
.dot[s=done]{background:var(--green);border-color:var(--green)}
.dot[s=alert]{background:var(--red);border-color:var(--red)}
.dot[s=off]{border-color:var(--faint)}
.dot.sm[s=doing]{animation:breathe 2s ease-in-out infinite;box-shadow:none}
@keyframes breathe{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){.dot.sm[s=doing]{animation:none}}

.body{padding:2px 8px 16px calc(18px + 10px + 8px)}
.kv{display:grid;grid-template-columns:72px minmax(0,1fr);gap:4px 12px;margin:4px 0 0}
.kv dt{color:var(--faint);font-size:12px}
.kv dd{margin:0;color:var(--fg);overflow-wrap:anywhere}
h4{margin:0 0 6px;font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--muted);display:flex;gap:8px;align-items:baseline}
h4 .mono{font-size:11px;color:var(--faint);font-weight:400}
.phases{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px 24px;margin-top:16px}
.phase ul,.members{list-style:none;margin:0;padding:0}
.phase li{display:grid;grid-template-columns:14px 28px minmax(0,1fr);gap:6px;align-items:start;padding:2px 0;font-size:12.5px}
.box{width:11px;height:11px;margin-top:4px;border:1px solid var(--faint);border-radius:2px;position:relative}
.phase li[k=done] .box{background:var(--muted);border-color:var(--muted)}
.phase li[k=done] .box::after{content:"";position:absolute;left:3px;top:0;width:3px;height:7px;border:solid var(--bg);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.phase li[k=done] .w{color:var(--faint)}
.phase li[k=doing] .box{border-color:var(--accent)}
.phase li[k=doing] .box::after{content:"";position:absolute;inset:2px;background:var(--accent);border-radius:1px}
.phase li[k=doing] .w{color:var(--strong)}
.phase li[k=skip] .w{color:var(--faint)}
.phase li[k=skip] .box{border-style:dashed}
.phase li[k=bug] .box{border-color:var(--red);background:color-mix(in srgb,var(--red) 30%,transparent)}
.no{color:var(--faint);font-size:11px;padding-top:1px}
.note{display:block;color:var(--muted);font-size:12px}
.block{margin-top:18px}
.members li{display:grid;grid-template-columns:12px 70px 80px minmax(0,1fr);gap:8px;align-items:center;padding:2px 0}
.role{color:var(--fg)}.st{color:var(--muted);font-size:12px}
details.log{margin:0}
details.log>summary{list-style:none;display:grid;grid-template-columns:44px minmax(0,1fr);gap:8px;padding:2px 0;cursor:pointer;color:var(--fg)}
details.log>summary::-webkit-details-marker{display:none}
details.log>summary:hover .w{color:var(--strong)}
details.log .time{color:var(--faint);padding-top:1px}
details.log .kv{margin:4px 0 10px 52px;font-size:12.5px}
details.log[open]>summary .w{color:var(--strong)}
.w{min-width:0;overflow-wrap:anywhere}
.muted{color:var(--faint);font-size:12px;margin:6px 0 0}
.actions{margin-top:16px}
.link{background:none;border:0;padding:0;color:var(--accent);cursor:pointer;font-size:12px}
.link:hover{text-decoration:underline}
.hide{display:none!important}
@media (max-width:720px){.wrap{padding:0 16px}.anken,.age{display:none}.meta{grid-template-columns:88px}#q{max-width:none;width:100%;margin-left:0}.bar2{flex-wrap:wrap}.sub{padding-left:0}.body{padding-left:8px}}
"""

JS = r"""
const $=s=>[...document.querySelectorAll(s)];
const store={get(k,d){try{const v=localStorage.getItem(k);return v?JSON.parse(v):d}catch(e){return d}},set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}};
let anken='すべて',q='',closed=new Set(store.get('tb-closed',['stale','done']));
function apply(){
  $('section').forEach(sec=>{
    let n=0;
    sec.querySelectorAll('details.task').forEach(c=>{
      const ok=(anken==='すべて'||c.dataset.anken===anken)&&(!q||c.dataset.q.includes(q));
      c.classList.toggle('hide',!ok);if(ok)n++;
    });
    sec.querySelector('.count').textContent=n;
    sec.classList.toggle('hide',n===0);
    sec.classList.toggle('closed',closed.has(sec.dataset.g)&&!q);
  });
  $('.tab').forEach(b=>b.classList.toggle('on',b.dataset.a===anken));
}
$('.sec-h').forEach(h=>h.onclick=()=>{const g=h.parentElement.dataset.g;closed.has(g)?closed.delete(g):closed.add(g);store.set('tb-closed',[...closed]);apply()});
$('.tab').forEach(b=>b.onclick=()=>{anken=b.dataset.a;apply()});
document.getElementById('q').oninput=ev=>{q=ev.target.value.trim().toLowerCase();apply()};
$('.copy').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.path);b.textContent='コピーした'}catch(e){prompt('コピーして使って',b.dataset.path)}});
document.addEventListener('keydown',ev=>{if(ev.key==='/'&&document.activeElement.id!=='q'){ev.preventDefault();document.getElementById('q').focus()}});
apply();
"""

CHEV = '<svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 6l4 4 4-4"/></svg>'


def render(date: str, tasks: list[dict]) -> str:
    ankens = sorted({t["anken"] for t in tasks}, key=lambda a: (-sum(1 for t in tasks if t["anken"] == a), a))
    tabs = '<button class="tab on" data-a="すべて">すべて</button>' + "".join(
        f'<button class="tab" data-a="{e(a)}">{e(a)}</button>' for a in ankens)
    secs = []
    for g, label in GROUPS:
        rows = "".join(render_task(t) for t in sorted((t for t in tasks if t["group"] == g),
                                                      key=lambda t: (-(t["mtime"] or 0), -t["num"])))
        note = f'<span class="note">{e(GROUP_NOTE[g])}</span>' if g in GROUP_NOTE else ""
        secs.append(f'<section data-g="{g}"><button class="sec-h">{CHEV}<span class="label">{label}</span>'
                    f'<span class="count"></span>{note}</button><div class="list">{rows}</div></section>')
    now = dt.datetime.now().strftime("%H:%M")
    return f"""<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tasks {e(date)}</title><style>{CSS}</style></head>
<body><header><div class="wrap"><div class="bar1"><span class="mark"></span><h1>Tasks</h1><span class="date mono">{e(date)}</span>
<span class="stamp">{now} 時点 · 更新は task-board</span></div>
<div class="bar2"><nav class="tabs">{tabs}</nav><input id="q" type="search" placeholder="絞り込み  /"></div></div></header>
<main class="wrap">{"".join(secs)}</main><script>{JS}</script></body></html>"""


# ---------------------------------------------------------------- 入口

def main() -> int:
    ap = argparse.ArgumentParser(description="task-intake のタスクを見える化した HTML を作って開く")
    ap.add_argument("date", nargs="?", default=dt.date.today().isoformat())
    ap.add_argument("--no-open", action="store_true")
    ap.add_argument("--out")
    a = ap.parse_args()
    todo = TODO_DIR / f"{a.date}.md"
    if not todo.is_file():
        print(f"TODO が無い: {todo}", file=sys.stderr)
        return 1
    tasks = [enrich(t) for t in parse_todo(todo)]
    out = Path(a.out) if a.out else OUT_DIR / f"{a.date}.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(render(a.date, tasks), encoding="utf-8")
    print(out)
    if not a.no_open:
        if shutil.which("wslpath") and shutil.which("explorer.exe"):
            win = subprocess.run(["wslpath", "-w", str(out)], capture_output=True, text=True).stdout.strip()
            subprocess.run(["explorer.exe", win], check=False)  # 成功しても 1 を返す
        else:
            import webbrowser
            webbrowser.open(out.as_uri())
    return 0


if __name__ == "__main__":
    sys.exit(main())
