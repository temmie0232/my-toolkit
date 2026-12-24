#!/usr/bin/env python3
"""作った図解の一覧ページを開く。一覧から 1 件ずつ・全部を消せる（消したものは .trash に移す）。

使い方:
  gallery.py            一覧をブラウザで開く（裏のサーバーが止まっていれば起動する）
  gallery.py --serve    サーバー本体（直接は使わない。2 時間使われなければ自分で止まる）
  gallery.py --stop     サーバーを止める
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("ZUKAI_PORT", "8765"))
OUT = pathlib.Path(os.environ.get("ZUKAI_OUT", str(pathlib.Path.home() / "learning" / "zukai")))
PAGE = pathlib.Path(__file__).resolve().parent.parent / "kit" / "gallery.html"
URL = f"http://localhost:{PORT}/"
IDLE = 2 * 60 * 60


def alive() -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/ping", timeout=0.5) as r:
            return r.read() == b"zukai"
    except OSError:
        return False


def open_browser(url: str) -> None:
    if shutil.which("wslpath") and shutil.which("explorer.exe"):
        subprocess.run(["explorer.exe", url], check=False)
    elif sys.platform == "win32":
        os.startfile(url)  # noqa: S606
    else:
        import webbrowser
        webbrowser.open(url)


def title_of(p: pathlib.Path) -> str:
    try:
        head = p.read_text(encoding="utf-8", errors="ignore")[:4000]
    except OSError:
        return p.stem
    m = re.search(r"<title>(.*?)</title>", head, re.S)
    return m.group(1).strip() if m else p.stem


def figures() -> list[pathlib.Path]:
    return sorted((p for p in OUT.glob("*.html") if p.is_file()), key=lambda p: p.stat().st_mtime, reverse=True)


def to_trash(paths: list[pathlib.Path]) -> int:
    trash = OUT / ".trash"
    trash.mkdir(exist_ok=True)
    n = 0
    for p in paths:
        dest = trash / p.name
        if dest.exists():
            dest = trash / f"{p.stem}_{int(time.time() * 1000)}{p.suffix}"
        shutil.move(str(p), str(dest))
        meta = p.parent / ".meta" / f"{p.stem}.json"  # 作成記録も一緒に移す（同名で作り直したとき古い履歴を引き継がないため）
        if meta.is_file():
            shutil.move(str(meta), str(dest.with_suffix(".json")))
        n += 1
    return n


class Handler(SimpleHTTPRequestHandler):
    last = time.time()

    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(OUT), **k)

    def log_message(self, *a):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        Handler.last = time.time()
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/ping":
            body = b"zukai"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/api/list":
            self._json([{"name": p.name, "title": title_of(p), "mtime": p.stat().st_mtime} for p in figures()])
        elif path in ("/", "/index.html"):
            body = PAGE.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif "/.trash" in path or "/.meta" in path:
            self.send_error(404)
        else:
            super().do_GET()

    def do_POST(self):
        Handler.last = time.time()
        origin = self.headers.get("Origin", "")
        if origin not in (f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"):
            return self._json({"error": "origin"}, 403)
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/stop":
            self._json({"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        try:
            data = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self._json({"error": "json"}, 400)
        if path == "/api/delete":
            names = {n for n in data.get("names", []) if isinstance(n, str)}
            targets = [p for p in figures() if p.name in names]
            return self._json({"deleted": to_trash(targets)})
        if path == "/api/clear":
            return self._json({"deleted": to_trash(figures())})
        self._json({"error": "not found"}, 404)


def serve() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)

    def watchdog():
        while True:
            time.sleep(60)
            if time.time() - Handler.last > IDLE:
                srv.shutdown()
                return

    threading.Thread(target=watchdog, daemon=True).start()
    srv.serve_forever()


def start_background() -> None:
    args = [sys.executable, str(pathlib.Path(__file__).resolve()), "--serve"]
    if sys.platform == "win32":
        exe = pathlib.Path(sys.executable).with_name("pythonw.exe")
        if exe.exists():
            args[0] = str(exe)
        subprocess.Popen(args, creationflags=0x00000008 | 0x00000200, close_fds=True)  # DETACHED_PROCESS | NEW_PROCESS_GROUP
    else:
        subprocess.Popen(args, start_new_session=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


def main() -> int:
    if "--serve" in sys.argv:
        serve()
        return 0
    if "--stop" in sys.argv:
        if alive():
            req = urllib.request.Request(f"http://127.0.0.1:{PORT}/api/stop", data=b"{}", method="POST",
                                         headers={"Origin": f"http://127.0.0.1:{PORT}"})
            urllib.request.urlopen(req, timeout=2).read()
        print("止めた")
        return 0
    if not alive():
        start_background()
        for _ in range(50):
            if alive():
                break
            time.sleep(0.1)
        else:
            print("サーバーが起動しなかった", file=sys.stderr)
            return 1
    if "--no-open" not in sys.argv:
        open_browser(URL)
    print(URL)
    return 0


if __name__ == "__main__":
    sys.exit(main())
