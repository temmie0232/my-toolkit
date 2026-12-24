#!/usr/bin/env bash
# AdeOverlay.exe（claude-ade を最小化したときの小窓）をビルドし、Windows のスタートアップに登録して起動し直す。WSL から実行する。
# 置き場所: %LOCALAPPDATA%\claude-ade-overlay\（exe・config.json）。ユーザーごとの値（server.json の場所・wsl.exe の引数）は
# ここで求めて config.json に書く（ソースには書かない）。
#   ./install.sh            ビルド・登録・起動
#   ./install.sh uninstall  止めて、スタートアップの登録と exe を消す（config.json は残す）
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd /mnt/c   # cmd.exe・powershell.exe を WSL のフォルダから呼ぶと UNC の警告が出るため

lad_win=$(cmd.exe /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')
dir_win="$lad_win\\claude-ade-overlay"
dir=$(wslpath -u "$dir_win")
exe_win="$dir_win\\AdeOverlay.exe"
lnk_ps='[Environment]::GetFolderPath("Startup") + "\AdeOverlay.lnk"'
csc=/mnt/c/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe

taskkill.exe /IM AdeOverlay.exe /F >/dev/null 2>&1 || true   # 動いている小窓を止める（exe を上書きするため）

if [ "${1:-}" = "uninstall" ]; then
  powershell.exe -NoProfile -Command "Remove-Item -ErrorAction SilentlyContinue (${lnk_ps})"
  rm -f "$dir/AdeOverlay.exe" "$dir/AdeOverlay.cs"
  echo "消した: $dir_win\\AdeOverlay.exe とスタートアップの登録"
  exit 0
fi

mkdir -p "$dir"
cp "$here/AdeOverlay.cs" "$dir/AdeOverlay.cs"
"$csc" /nologo /target:winexe /optimize+ /out:"$exe_win" \
  /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll "$dir_win\\AdeOverlay.cs" | tr -d '\r'

# 設定。位置（left・bottom）など既にある値は残す
server_json=$(wslpath -w "${CLAUDE_ADE_DIR:-$HOME/.cache/claude-ade}/server.json")
launcher=$(readlink -f "$(dirname "$here")/claude-ade")
python3 - "$dir/config.json" "$server_json" "-d ${WSL_DISTRO_NAME} -e ${launcher} open" <<'PY'
import json, sys
p, server_json, open_args = sys.argv[1:]
try:
    d = json.load(open(p, encoding="utf-8"))
except (OSError, ValueError):
    d = {}
d.update({"server_json": server_json, "open_args": open_args})
open(p, "w", encoding="utf-8").write(json.dumps(d, ensure_ascii=False))
PY

# スタートアップに登録して起動
powershell.exe -NoProfile -Command "\$s = (New-Object -ComObject WScript.Shell).CreateShortcut((${lnk_ps})); \$s.TargetPath = '${exe_win}'; \$s.WorkingDirectory = '${dir_win}'; \$s.Save()"
powershell.exe -NoProfile -Command "Start-Process -FilePath '${exe_win}'"
echo "入れた: ${exe_win}（スタートアップに登録済み）"
