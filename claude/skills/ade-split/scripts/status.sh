#!/usr/bin/env bash
# sessions.tsv に記録した子セッションの状態を表示する（生存 / busy・idle / cwd）。
# 使い方: status.sh <作業dir>
set -euo pipefail

workdir="${1:?usage: status.sh <workdir>}"
registry="$workdir/sessions.tsv"
[ -f "$registry" ] || { echo "no sessions.tsv in $workdir"; exit 0; }
command -v jq >/dev/null || { echo "jq が必要 (~/.local/bin/jq)" >&2; exit 2; }

live="$(claude agents --json 2>/dev/null || echo '[]')"
printf '%-30s %-9s %-12s %-14s %s\n' NAME ID MODE STATE CWD
tail -n +2 "$registry" | while IFS=$'\t' read -r name id sid mode prompt started; do
  row="$(printf '%s' "$live" | jq -r --arg n "$name" \
    '.[] | select(.name==$n) | "\(.status // "-")/\(.state // "-")\t\(.cwd // "-")"' | head -1)"
  if [ -n "$row" ]; then
    state="${row%%$'\t'*}"; cwd="${row#*$'\t'}"
  else
    state="gone"; cwd="-"
  fi
  printf '%-30s %-9s %-12s %-14s %s\n' "$name" "$id" "$mode" "$state" "$cwd"
done
