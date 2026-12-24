#!/usr/bin/env python3
"""図の断片（z-* タグ）を、部品キットを埋め込んだ 1 枚の HTML にして既定のブラウザで開く。

使い方:
  zukai.py --begin <名前> [--note メモ]           作業を始めた時刻だけを記録する（図は作らない）
  zukai.py <名前> [--title 題名] [--note メモ] [--no-open] [--out 出力先フォルダ] < 断片
  zukai.py <名前> --file 断片.html
出力: ~/learning/zukai/<YYYYMMDD>_<名前>.html（同じ名前は上書き）
作成記録: 出力先の .meta/<YYYYMMDD>_<名前>.json に、流した回ごとの時刻・メモ・かかった時間・部品の個数を追記し、HTML にも埋め込む。
かかった時間は --begin からの経過（--begin が無ければ前回の実行からの経過）。--note は流す側が優先
"""
import argparse
import datetime
import os
import pathlib
import re
import shutil
import subprocess
import sys

import zukai_meta

KIT = pathlib.Path(__file__).resolve().parent.parent / "kit"


def build(fragment: str, title: str) -> str:
    css = (KIT / "zukai.css").read_text(encoding="utf-8")
    js = (KIT / "zukai.js").read_text(encoding="utf-8")
    return (
        '<!doctype html>\n<html lang="ja">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
        f"<title>{title}</title>\n<style>\n{css}</style>\n</head>\n<body>\n<z-stage>\n"
        f"{fragment.strip()}\n</z-stage>\n{zukai_meta.EMPTY_BLOCK}\n<script>\n{js}</script>\n</body>\n</html>\n"
    )


def lint(fragment: str) -> list[str]:
    """ブラウザを開かずに、矢印とステップの参照先が断片の中にあるかを調べる。"""
    def attrs(tag):
        for m in re.finditer(rf"<{tag}\b([^>]*)>(.*?)</{tag}>", fragment, re.S):
            yield dict(re.findall(r'([\w-]+)="([^"]*)"', m.group(1))), m.group(2)

    ids = set(re.findall(r'\bid="([^"]+)"', fragment))
    refs = set()
    for a, body in attrs("z-table"):
        rows = [r for r in (x.strip() for x in body.splitlines()) if r]
        if not rows or "id" not in a:
            continue
        cols = [c.strip().lstrip("*^") for c in rows[0].split("|")]
        refs |= {f"{a['id']}:{c}" for c in cols}
        for i in range(1, len(rows)):
            refs.add(f"{a['id']}:{i}")
            refs |= {f"{a['id']}:{i}:{c}" for c in cols}
    for a, body in attrs("z-gantt"):
        if "id" in a:
            refs |= {f"{a['id']}:{l.split()[0]}" for l in body.splitlines() if l.strip() and not l.strip().startswith("now")}
    for a, body in attrs("z-timeline"):
        if "id" in a:
            n = len([l for l in body.splitlines() if l.strip()])
            refs |= {f"{a['id']}:{i}" for i in range(1, n + 1)}
    ok = lambda r: r in ids or r in refs
    if "<z-pert" in fragment or "<z-seq" in fragment:  # 自動で作られる id は調べない
        ok_auto = lambda r: ok(r) or re.match(r"(pert|tbl|gantt|tl)\d", r)
    else:
        ok_auto = ok
    out = []
    for a, _ in attrs("z-link"):
        for k in ("from", "to"):
            if not ok_auto(a.get(k, "")):
                out.append(f'z-link の {k}="{a.get(k, "")}" が見つからない')
    for _, body in attrs("z-steps"):
        for n, line in enumerate((l.strip() for l in body.splitlines() if l.strip()), 1):
            for part in line.split("|")[1:]:
                m = re.match(r"\s*(hl|flow|show|mark)\s*:(.*)", part)
                if not m:
                    out.append(f"ステップ {n}: 読めない指定「{part.strip()}」")
                    continue
                for r in re.split(r"[\s,]+", m.group(2).replace("&gt;", ">").strip()):
                    if r and not all(ok_auto(x) for x in r.split(">")):
                        out.append(f"ステップ {n}: {m.group(1)} の「{r}」が見つからない")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("--title")
    ap.add_argument("--file")
    ap.add_argument("--note", default="", help="この回で何を直したかの一言（作成記録に残る。省略可）")
    ap.add_argument("--begin", action="store_true", help="作業を始めた時刻だけを記録して終わる（図は作らない）。次に同じ名前で流した回の所要時間の起点になる")
    ap.add_argument("--out", default=os.environ.get("ZUKAI_OUT", str(pathlib.Path.home() / "learning" / "zukai")))
    ap.add_argument("--no-open", action="store_true")
    a = ap.parse_args()

    out = pathlib.Path(a.out)
    name = re.sub(r"[^\w\-]+", "_", a.name).strip("_") or "zu"
    path = out / f"{datetime.date.today():%Y%m%d}_{name}.html"
    note = " ".join(a.note.split())
    if a.begin:
        print(zukai_meta.record_begin(path, name, note))
        return 0

    fragment = pathlib.Path(a.file).read_text(encoding="utf-8") if a.file else sys.stdin.read()
    if not fragment.strip():
        print("断片が空", file=sys.stderr)
        return 1
    m = re.search(r"<z-title[^>]*>(.*?)</z-title>", fragment, re.S)
    title = a.title or (re.sub(r"<[^>]+>", "", m.group(1)).strip() if m else a.name)
    out.mkdir(parents=True, exist_ok=True)
    ade = os.environ.get("CLAUDE_ADE") == "1"  # claude-ade から動かした claude の中。図は ADE の図解の枠に出るのでブラウザは開かない
    zukai_meta.record_build(path, build(fragment, title), name, title, fragment, note, ade=ade)
    print(path)
    problems = lint(fragment)
    for x in problems:
        print("  警告:", x, file=sys.stderr)

    if not a.no_open and not ade:
        if shutil.which("wslpath") and shutil.which("explorer.exe"):
            win = subprocess.run(["wslpath", "-w", str(path)], capture_output=True, text=True).stdout.strip()
            subprocess.run(["explorer.exe", win], check=False)  # explorer.exe は成功しても 1 を返す
        elif sys.platform == "win32":
            os.startfile(str(path))  # noqa: S606
        else:
            import webbrowser
            webbrowser.open(path.as_uri())
    return 0


if __name__ == "__main__":
    sys.exit(main())
