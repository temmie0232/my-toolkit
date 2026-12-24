#!/usr/bin/env bash
# 子セッションを起動して sessions.tsv に記録する。
# 使い方: spawn.sh <作業dir> <セッション名> <permission-mode|same> <初期プロンプトのファイル>
# `claude --bg` で背景起動し、`claude agents --json` から id / sessionId を引く。
#
# permission-mode に same を渡すと、司令塔（このスクリプトを呼んだ claude）と同じモードで起動する。
# SendMessage は司令塔と子のモードが違うと保留されて届かないので、既定は same にする。
# bypassPermissions は、司令塔がすでに bypassPermissions のときだけ通す（子が司令塔より強い権限を持たないように）。
#
# 子のモデルと effort は環境変数で指定する（空なら claude の設定どおり）:
#   CHILD_MODEL=opus|sonnet|haiku   CHILD_EFFORT=low|medium|high|xhigh|max
set -euo pipefail

if [ $# -ne 4 ]; then
  echo "usage: spawn.sh <workdir> <name> <permission-mode|same> <prompt-file>" >&2
  exit 2
fi
workdir="$1"; name="$2"; mode="$3"; prompt_file="$4"

# 司令塔の claude プロセスの引数から権限モードを読む。引数に無ければ設定ファイルの defaultMode。
# 会話の途中で Shift+Tab などで切り替えたモードは読めない。
commander_mode() {
  local p=$$ args i
  for i in 1 2 3 4 5 6 7 8; do
    p="$(awk '{print $4}' "/proc/$p/stat" 2>/dev/null)" || break
    [ -n "$p" ] && [ "$p" -gt 1 ] || break
    args="$(tr '\0' '\n' < "/proc/$p/cmdline" 2>/dev/null)" || continue
    if printf '%s\n' "$args" | head -1 | grep -q 'claude$\|/claude/versions/'; then
      if printf '%s\n' "$args" | grep -qx -- '--dangerously-skip-permissions'; then echo bypassPermissions; return; fi
      local m; m="$(printf '%s\n' "$args" | grep -A1 -x -- '--permission-mode' | sed -n 2p)"
      if [ -n "$m" ]; then echo "$m"; return; fi
      local cwd f; cwd="$(readlink "/proc/$p/cwd" 2>/dev/null || echo "$PWD")"
      local root; root="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null || echo "$cwd")"
      for f in "$root/.claude/settings.local.json" "$root/.claude/settings.json" "$HOME/.claude/settings.json"; do
        [ -f "$f" ] || continue
        m="$(jq -r '.permissions.defaultMode // empty' "$f" 2>/dev/null || true)"
        if [ -n "$m" ]; then echo "$m"; return; fi
      done
      echo default; return
    fi
  done
  echo ""
}

command -v jq >/dev/null || { echo "jq が必要 (~/.local/bin/jq)" >&2; exit 2; }
cmode="$(commander_mode)"
if [ "$mode" = same ]; then
  [ -n "$cmode" ] || { echo "司令塔の claude プロセスが見つからない。モードを明示して起動する" >&2; exit 2; }
  mode="$cmode"
fi

case "$mode" in
  plan|acceptEdits|auto|default|dontAsk) ;;
  bypassPermissions)
    if [ "$cmode" != bypassPermissions ]; then
      echo "bypassPermissions は司令塔が bypassPermissions のときだけ（司令塔: ${cmode:-不明}）" >&2; exit 2
    fi ;;
  *) echo "unknown permission mode: $mode" >&2; exit 2 ;;
esac
if [ -n "$cmode" ] && [ "$mode" != "$cmode" ]; then
  echo "note: 司令塔（$cmode）と子（$mode）のモードが違う。SendMessage が保留されて届かないことがある" >&2
fi
[ -f "$prompt_file" ] || { echo "prompt file not found: $prompt_file" >&2; exit 2; }
child_model="${CHILD_MODEL:-}"; child_effort="${CHILD_EFFORT:-}"
case "$child_model" in ""|opus|sonnet|haiku) ;; *) echo "CHILD_MODEL は opus / sonnet / haiku のどれか: $child_model" >&2; exit 2 ;; esac
case "$child_effort" in ""|low|medium|high|xhigh|max) ;; *) echo "CHILD_EFFORT は low / medium / high / xhigh / max のどれか: $child_effort" >&2; exit 2 ;; esac
extra=()
[ -z "$child_model" ] || extra+=(--model "$child_model")
[ -z "$child_effort" ] || extra+=(--effort "$child_effort")
mkdir -p "$workdir"
registry="$workdir/sessions.tsv"
[ -f "$registry" ] || printf 'name\tid\tsessionId\tmode\tprompt\tstarted\n' > "$registry"

record() {  # id sessionId
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$1" "$2" "$mode" "$prompt_file" "$(date +%H:%M)" >> "$registry"
}

board() {  # state [summary]。状況表（board.sh init 済み）があるときだけ子の行を更新する
  [ -f "$workdir/状況.json" ] || return 0
  local role=""
  case "$name" in *-writer-*) role=writer ;; *-reviewer-*) role=reviewer ;; *-verifier-*) role=verifier ;; esac
  bash "$(dirname "$0")/board.sh" set "$workdir" "$name" role="$role" mode="$mode" state="$1" ${2:+summary="$2"} || true
}

if claude agents --json 2>/dev/null | jq -e --arg n "$name" '.[] | select(.name==$n)' >/dev/null; then
  echo "同名のセッションが既に動いている: $name" >&2
  exit 1
fi

find_session() {  # name -> "id<TAB>sessionId" (空なら未登録)
  claude agents --json 2>/dev/null | jq -r --arg n "$name" \
    '.[] | select(.kind=="background" and .name==$n) | "\(.id)\t\(.sessionId)"' | head -1
}

if git -C "$PWD" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "note: git リポジトリ内なので子は .claude/worktrees/ 配下の worktree に隔離される（未コミットの変更は子から見えない）" >&2
fi

# stdin を閉じる（while read のループの中で呼ばれたとき、claude にループの入力を食われないように）
claude --bg -n "$name" --permission-mode "$mode" ${extra[@]+"${extra[@]}"} "$(cat "$prompt_file")" </dev/null >/dev/null 2>&1 || true

found=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  found="$(find_session)"
  [ -n "$found" ] && break
  sleep 1
done

if [ -z "$found" ]; then
  record "?" "?"
  board 要確認 "起動を確認できない（claude agents --json で確認）"
  echo "10秒待っても一覧に出ない: $name。起動している可能性はあるので 'claude agents --json' で確認する" >&2
  exit 1
fi
id="${found%%$'\t'*}"; sid="${found#*$'\t'}"
record "$id" "$sid"
board 作業中
echo "started: $name ($id) mode=$mode${child_model:+ model=$child_model}${child_effort:+ effort=$child_effort}"
echo "  attach: claude attach $id   resume: claude --resume $sid"
