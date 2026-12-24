#!/usr/bin/env bash
# sessions.tsv に記録した子セッションを全部止め、消えたことを確認する。
# `claude stop <id>` で止める。会話は残る（claude attach <id> / claude --resume <sessionId> で再開できる）。
# 会話ごと消すのは claude rm <id>（worktree も消える）で、ユーザー指示時のみ。
# 使い方: stop.sh <作業dir>
set -euo pipefail

workdir="${1:?usage: stop.sh <workdir>}"
registry="$workdir/sessions.tsv"
[ -f "$registry" ] || { echo "no sessions.tsv in $workdir"; exit 0; }
command -v jq >/dev/null || { echo "jq が必要 (~/.local/bin/jq)" >&2; exit 2; }

alive_id() {  # name -> id (空なら生きていない)
  claude agents --json 2>/dev/null | jq -r --arg n "$1" '.[] | select(.name==$n) | .id' | head -1
}

board_stopped() {  # name。状況表があれば状態を「停止」にする（結論・詳細は残す）
  [ -f "$workdir/状況.json" ] || return 0
  bash "$(dirname "$0")/board.sh" set "$workdir" "$1" state=停止 >/dev/null || true
}

while IFS=$'\t' read -r name id sid mode prompt started; do
  cur="$(alive_id "$name")"
  if [ -n "$cur" ]; then
    if claude stop "$cur" >/dev/null 2>&1; then echo "stopped: $name ($cur)"; board_stopped "$name"
    else echo "stop failed: $name ($cur)" >&2; fi
  else
    echo "already gone: $name ($id)"; board_stopped "$name"
  fi
done < <(tail -n +2 "$registry")

sleep 1
left=0
while IFS=$'\t' read -r name id sid mode prompt started; do
  if [ -n "$(alive_id "$name")" ]; then echo "still alive: $name" >&2; left=1; fi
done < <(tail -n +2 "$registry")
if [ "$left" -eq 0 ]; then
  echo "done: 全員停止"
else
  echo "残っている子がある。'claude agents --json' で確認して 'claude stop <id>' を手で実行する" >&2
  exit 1
fi
