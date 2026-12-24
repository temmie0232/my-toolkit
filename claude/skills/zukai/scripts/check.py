#!/usr/bin/env python3
"""作った図を画面なしのブラウザで開き、エラーの有無を調べて各ステップを画像にする（崩れの確認用）。

使い方: check.py <図.html> [--out 画像の出力先] [--max 撮るステップ数の上限]
作成記録のある図（zukai.py が作ったもの）には、流した時刻・所要秒数・問題件数を .meta の json と HTML の記録に追記する。
"""
import argparse
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

import zukai_meta


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("html")
    ap.add_argument("--out", default=None)
    ap.add_argument("--max", type=int, default=40)
    a = ap.parse_args()
    src = pathlib.Path(a.html).resolve()
    out = pathlib.Path(a.out) if a.out else src.parent / "_check"
    out.mkdir(parents=True, exist_ok=True)
    problems = []
    t0 = time.monotonic()
    with sync_playwright() as p:
        b = p.chromium.launch()
        try:
            pg = b.new_page(viewport={"width": 1600, "height": 900})
            pg.on("console", lambda m: problems.append(m.text) if m.type in ("error", "warning") else None)
            pg.on("pageerror", lambda e: problems.append(f"例外: {e}"))
            pg.goto(src.as_uri())
            pg.wait_for_timeout(300)
            n = pg.evaluate("window.zukai ? window.zukai.steps.length : -1")
            if n < 0:
                problems.append("zukai.js が最後まで動いていない")
            for i in range(max(1, min(n, a.max))):
                if n > 0:
                    pg.evaluate(f"window.zukai.go({i})")
                    pg.wait_for_timeout(450)
                pg.screenshot(path=str(out / f"{src.stem}_{i + 1:02d}.png"), full_page=True)
            size = pg.evaluate("[document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight]")
        finally:
            b.close()
    zukai_meta.record_check(src, time.monotonic() - t0, len(problems))
    print(f"ステップ {n} / ページ {size[0]}x{size[1]}（画面 {size[2]}x{size[3]}）/ 問題 {len(problems)} 件 / 画像 {out}")
    for x in dict.fromkeys(problems):
        print("  -", x)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
