#!/usr/bin/env bash
# チームの状況表を更新する。書くのは司令塔だけ（子には呼ばせない）。
# 正は 状況.json。状況.md は json から毎回作り直すので、手で直さない。
# 書き込みは flock で直列化し、一時ファイルに書いてから mv で置き換える（読む側に書きかけを見せない）。
#
# 使い方:
#   board.sh init <作業dir> <tag> <司令塔名> [目的]
#       状況.json を新規作成する。既にあれば拒否する（同じ tag のチームを上書きしないため）。
#   board.sh set  <作業dir> <子の名前> key=value ...
#       子の行を作るか更新する。key は role / mode / state / summary / detail。
#       state の値: 起動中 / 作業中 / 完了・待ち / 要確認 / 停止
#   board.sh show <作業dir>
#       状況.md を表示する。
set -euo pipefail

command -v jq >/dev/null || { echo "jq が必要 (~/.local/bin/jq)" >&2; exit 2; }

cmd="${1:-}"; workdir="${2:-}"
[ -n "$cmd" ] && [ -n "$workdir" ] || {
  echo "usage: board.sh init <workdir> <tag> <commander> [purpose] | set <workdir> <name> key=value ... | show <workdir>" >&2
  exit 2
}
json="$workdir/状況.json"
md="$workdir/状況.md"
lock="$workdir/.状況.lock"
now() { date +%H:%M; }

render() {  # json -> md（一時ファイル＋mv）
  jq -r '
    def cell: (. // "-" | tostring | gsub("\\|"; "／") | gsub("\n"; " ") | if . == "" then "-" else . end);
    "# team: \(.tag)（司令塔: \(.commander)）",
    "",
    "<!-- 状況.json から自動生成。手で直さない（次の更新で消える） -->",
    "",
    (if (.purpose // "") != "" then "目的: \(.purpose)\n" else empty end),
    "更新 \(.updated)",
    "",
    "| 子セッション | 役割 | 状態 | 結論（1行） | 詳細 | 更新 |",
    "|---|---|---|---|---|---|",
    (.members[] | "| \(.name|cell) | \(.role|cell) | \(.state|cell) | \(.summary|cell) | \(.detail|cell) | \(.updated|cell) |")
  ' "$json" > "$md.tmp"
  mv "$md.tmp" "$md"
}

case "$cmd" in
  init)
    [ $# -ge 4 ] || { echo "usage: board.sh init <workdir> <tag> <commander> [purpose]" >&2; exit 2; }
    tag="$3"; commander="$4"; purpose="${5:-}"
    mkdir -p "$workdir"
    exec 9>"$lock"; flock 9
    if [ -e "$json" ]; then
      echo "既に状況表がある: $json（同じ tag のチームが残っている。別の tag にするか、前のチームを片付けてから）" >&2
      exit 1
    fi
    jq -n --arg tag "$tag" --arg c "$commander" --arg p "$purpose" --arg t "$(now)" \
      '{tag:$tag, commander:$c, purpose:$p, updated:$t, members:[]}' > "$json.tmp"
    mv "$json.tmp" "$json"
    render
    echo "board: $md"
    ;;
  set)
    [ $# -ge 4 ] || { echo "usage: board.sh set <workdir> <name> key=value ..." >&2; exit 2; }
    name="$3"; shift 3
    [ -f "$json" ] || { echo "状況表が無い: $json（先に board.sh init）" >&2; exit 1; }
    patch='{}'
    for kv in "$@"; do
      key="${kv%%=*}"; val="${kv#*=}"
      [ "$key" != "$kv" ] || { echo "key=value の形で渡す: $kv" >&2; exit 2; }
      case "$key" in
        role|mode|summary|detail) ;;
        state)
          case "$val" in 起動中|作業中|完了・待ち|要確認|停止) ;;
            *) echo "state は 起動中 / 作業中 / 完了・待ち / 要確認 / 停止 のどれか: $val" >&2; exit 2 ;;
          esac ;;
        *) echo "知らない key: $key（role / mode / state / summary / detail）" >&2; exit 2 ;;
      esac
      patch="$(jq -c --arg k "$key" --arg v "$val" '. + {($k): $v}' <<<"$patch")"
    done
    exec 9>"$lock"; flock 9
    t="$(now)"
    jq --arg n "$name" --arg t "$t" --argjson p "$patch" '
      .updated = $t
      | if any(.members[]; .name == $n)
        then .members |= map(if .name == $n then . + $p + {updated:$t} else . end)
        else .members += [{name:$n, role:"", mode:"", state:"起動中", summary:"", detail:""} + $p + {updated:$t}]
        end
    ' "$json" > "$json.tmp"
    mv "$json.tmp" "$json"
    render
    ;;
  show)
    [ -f "$md" ] || { echo "状況表が無い: $md" >&2; exit 1; }
    cat "$md"
    ;;
  *)
    echo "unknown command: $cmd" >&2; exit 2 ;;
esac
