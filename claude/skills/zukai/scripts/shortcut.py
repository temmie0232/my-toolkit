#!/usr/bin/env python3
"""デスクトップに図解の一覧を開くショートカット（図解.lnk）を作る。WSL と Windows の両方で動く。

使い方: shortcut.py [--name 図解]
"""
import argparse
import os
import pathlib
import shutil
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
GALLERY = HERE / "gallery.py"
# ~/.claude/skills/zukai からリンクされていれば、そのパスで登録する（実体を動かしてもショートカットが切れない）
_link = pathlib.Path.home() / ".claude" / "skills" / "zukai" / "scripts" / "gallery.py"
if _link.exists() and _link.resolve() == GALLERY:
    GALLERY = _link
WSL = bool(shutil.which("wslpath"))


def ps(cmd: str) -> str:
    exe = "powershell.exe" if WSL else "powershell"
    for i in range(4):  # WSL から Windows のコマンドを呼ぶと、たまに起動でタイムアウトする
        r = subprocess.run([exe, "-NoProfile", "-Command", cmd], capture_output=True, text=True, cwd=str(pathlib.Path.home()) if not WSL else "/mnt/c")
        if r.returncode == 0:
            return r.stdout.strip()
        time.sleep(1 + i)
    raise RuntimeError(f"powershell が失敗した: {r.stderr.strip()[:300]}")


def to_local(win_path: str) -> pathlib.Path:
    """Windows のパスを、このスクリプトから書けるパスに直す。"""
    if WSL:
        return pathlib.Path(subprocess.run(["wslpath", "-u", win_path], capture_output=True, text=True, check=True).stdout.strip())
    return pathlib.Path(win_path)


def make_icon(dest: pathlib.Path) -> bool:
    """箱 3 つを線でつないだ絵のアイコンを作る。Pillow が無ければ作らない。"""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return False
    s = 256
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((8, 8, s - 8, s - 8), radius=56, fill=(255, 255, 255, 255), outline=(214, 219, 225, 255), width=6)
    line, box, edge = (125, 133, 145, 255), (241, 245, 251, 255), (125, 150, 190, 255)
    d.line((84, 96, 172, 96), fill=line, width=10)
    d.line((84, 96, 128, 176), fill=line, width=10)
    d.line((172, 96, 128, 176), fill=line, width=10)
    for cx, cy in ((84, 96), (172, 96), (128, 176)):
        d.rounded_rectangle((cx - 34, cy - 26, cx + 34, cy + 26), radius=12, fill=box, outline=edge, width=7)
    dest.parent.mkdir(parents=True, exist_ok=True)
    img.save(dest, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    return True


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", default="図解")
    a = ap.parse_args()

    desktop = ps("[Environment]::GetFolderPath('Desktop')")
    local_app = ps("$env:LOCALAPPDATA")
    icon_win = local_app + r"\zukai\zukai.ico"
    has_icon = make_icon(to_local(icon_win))

    if WSL:
        distro = os.environ.get("WSL_DISTRO_NAME", "")
        target = r"C:\Windows\System32\wsl.exe"
        args = (f"-d {distro} " if distro else "") + f'-e python3 "{GALLERY}"'
        style = 7  # 最小化で起動して、すぐ閉じる
    else:
        exe = pathlib.Path(sys.executable)
        target = str(exe.with_name("pythonw.exe") if exe.with_name("pythonw.exe").exists() else exe)
        args = f'"{GALLERY}"'
        style = 7
    lnk = desktop + "\\" + a.name + ".lnk"
    q = lambda s: s.replace("'", "''")
    ps(
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('" + q(lnk) + "');"
        f"$s.TargetPath='{q(target)}';$s.Arguments='{q(args)}';$s.WindowStyle={style};"
        "$s.Description='作った図解の一覧を開く';"
        + (f"$s.IconLocation='{q(icon_win)},0';" if has_icon else "")
        + "$s.Save()"
    )
    print(lnk)
    return 0


if __name__ == "__main__":
    sys.exit(main())
