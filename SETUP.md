# SETUP — Claude 向けセットアップ手順書

> このドキュメントは **Claude が読んで実行する** ための手順書。
> 人間が手で追ってもよいが、本来は `claude` 起動後に
> 「このリポジトリの SETUP.md を読んで、その通りにセットアップして」と言って任せる用。

## Claude への前提指示（必ず守る）

- **すべて冪等に**。2 回実行しても壊れないこと。各ステップは「既に済んでいるか」を確認してからやる。
- **破壊的操作の前にバックアップ**。既存ファイル（シンボリックリンクでない実体）を置き換えるときは `xxx.bak` に退避してから。
- **不明点・上書きは確認**。判断に迷う上書きや、想定外の既存状態を見つけたら止めてユーザーに聞く。
- **各ステップの結果を報告**。何をリンク／インストールしたか、スキップしたかを簡潔に伝える。
- 想定環境は **WSL2 / Linux**。`$REPO` はこのリポジトリのルート（例: `~/my-toolkit`）を指す。

---

## ステップ 0: 前提チェック

```bash
# 必須コマンド
command -v git curl
# Claude のホーム（無ければ一度 claude を起動してログインしてもらう）
ls -d ~/.claude
```

`~/.claude` が無ければ、先に `claude` を一度起動してログインするようユーザーに促して止まる。

---

## ステップ 1: Claude スキルをリンク

`$REPO/claude/skills/` 配下の各スキルを `~/.claude/skills/` にシンボリックリンクする。
編集が双方向で同期されるよう、コピーではなく symlink にする。

```bash
mkdir -p ~/.claude/skills
for skill_dir in "$REPO"/claude/skills/*/; do
  skill="$(basename "$skill_dir")"
  dest="$HOME/.claude/skills/$skill"
  # 実体（symlink でない）が既にあればバックアップ
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    mv "$dest" "$dest.bak"
    echo "バックアップ: $dest -> $dest.bak"
  fi
  ln -sfn "${skill_dir%/}" "$dest"
  echo "リンク: $dest -> ${skill_dir%/}"
done
```

リンクされるスキル: `cognitive-walkthrough` / `goal-locked-loop` / `magi` / `magi-brainstorm` /
`meeting-minutes` / `pdf2text` / `study-material-optimizer` / `tutor` / `anki` / `shared`（学習パイプラインの
共通リソース。SKILL.md を持たないが、optimizer/tutor/anki が参照する教材フォーマット規約が入っている）。

`magi`（討論・収束）と `magi-brainstorm`（構想・発散）は、共通の 5 機サブエージェント
（次のステップ 1b）に依存する。また両者の実ログ `log.md` は Git 追跡しない生ファイルなので、
無ければ雛形 `log.example.md` から作る（**既存の `log.md` は上書きしない**）:

```bash
for s in magi magi-brainstorm; do
  dir="$REPO/claude/skills/$s"
  if [ -f "$dir/log.example.md" ] && [ ! -e "$dir/log.md" ]; then
    cp "$dir/log.example.md" "$dir/log.md"
    echo "作成: $dir/log.md（雛形からコピー）"
  else
    echo "スキップ: $s/log.md は既にある or 雛形が無い"
  fi
done
```

---

## ステップ 1b: MAGI のサブエージェントをリンク

`magi`・`magi-brainstorm` スキルは、共通の 5 機エージェント（`melchior` / `balthasar` / `casper` /
`artaban` / `sibylla`。討論と構想の 2 モードを持つ）を `subagent_type` で呼ぶ。`$REPO/claude/agents/` 配下の各定義を `~/.claude/agents/`
にシンボリックリンクする（スキルと同じく双方向同期のため symlink）。

```bash
mkdir -p ~/.claude/agents
for agent_file in "$REPO"/claude/agents/*.md; do
  name="$(basename "$agent_file")"
  dest="$HOME/.claude/agents/$name"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    mv "$dest" "$dest.bak"
    echo "バックアップ: $dest -> $dest.bak"
  fi
  ln -sfn "$agent_file" "$dest"
  echo "リンク: $dest -> $agent_file"
done
```

---

## ステップ 2: シェル設定

### 2a. `.vimrc` をリンク

```bash
dest="$HOME/.vimrc"
if [ -e "$dest" ] && [ ! -L "$dest" ]; then
  mv "$dest" "$dest.bak"
  echo "バックアップ: $dest -> $dest.bak"
fi
ln -sfn "$REPO/shell/vimrc" "$dest"
echo "リンク: $dest -> $REPO/shell/vimrc"
```

### 2b. `.bashrc` に汎用ブロックを追記（冪等）

`shell/bashrc.snippet` は `# >>> my-toolkit` ... `# <<< my-toolkit` のマーカーで囲ってある。
**既にマーカーがある場合は追記しない**。

```bash
if ! grep -q ">>> my-toolkit" ~/.bashrc 2>/dev/null; then
  printf '\n' >> ~/.bashrc
  cat "$REPO/shell/bashrc.snippet" >> ~/.bashrc
  echo "追記: ~/.bashrc に my-toolkit ブロックを追加"
else
  echo "スキップ: ~/.bashrc は既に設定済み"
fi
```

> 注意: 会社固有の CA 証明書（`NODE_EXTRA_CA_CERTS`）などは **このリポジトリには含めない**。
> 必要な環境では各自で `~/.bashrc` に追記すること。

### 2c. Claude Code ステータスライン

`claude/statusline.py`（Python 3 標準ライブラリのみ）を `~/.claude/statusline.py` に
symlink し、`settings.json` に `statusLine` キーだけを冪等に足す。
ステータスラインは 2 行で、上段に `ctx / モデル・effort・コスト`、下段に
`5h / 7d / モデル別週次リミット`（`ラベル: N% / 残り時間`）を出す。
使用率のグラデーション等は無効化した白黒表示。

```bash
# symlink（スキルと同じく双方向同期。実体があればバックアップ）
dest="$HOME/.claude/statusline.py"
if [ -e "$dest" ] && [ ! -L "$dest" ]; then
  mv "$dest" "$dest.bak"
  echo "バックアップ: $dest -> $dest.bak"
fi
ln -sfn "$REPO/claude/statusline.py" "$dest"
echo "リンク: $dest -> $REPO/claude/statusline.py"
```

`settings.json` は全体を触らず、`statusLine` キーだけを足す（既にあれば上書きしない）:

```bash
python3 - <<'PY'
import json, os
p = os.path.expanduser("~/.claude/settings.json")
d = json.load(open(p, encoding="utf-8")) if os.path.exists(p) else {}
if "statusLine" not in d:
    d["statusLine"] = {"type": "command", "command": "python3 ~/.claude/statusline.py"}
    json.dump(d, open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("追記: settings.json に statusLine を追加")
else:
    print("スキップ: statusLine は既にある")
PY
```

> 週次リミットのバー（`Fable: 100% ...`）は `https://api.anthropic.com/api/oauth/usage` を
> `~/.claude/.credentials.json` のトークンで叩いた結果を `/tmp` に 120 秒キャッシュして表示する
> （取得はバックグラウンドの子プロセス、メインは非ブロッキング）。トークンや credentials は
> **このリポジトリには含めない**。取れない環境では週次バーだけ静かに省略される。

### 2d. Codex CLI ステータスライン（Codex を使う場合）

`codex` がインストールされている場合は、`codex/config.toml.snippet` の `[tui]` にある
`status_line` と `status_line_use_colors` だけを
`${CODEX_HOME:-$HOME/.codex}/config.toml` の既存 `[tui]` テーブルへマージする。

```toml
[tui]
status_line = [
  "five-hour-limit",
  "weekly-limit",
  "context-remaining",
  "model-with-reasoning",
]
status_line_use_colors = false
```

必ず次のルールで適用する:

- `config.toml` または `[tui]` が無ければ作成する。
- `config.toml` 全体のコピーや symlink はしない。モデル・sandbox・MCP・project など既存設定を保持する。
- 対象キーが未設定なら追加し、同じ値ならスキップする。異なる値が既にある場合は上書きせずユーザーに確認する。
- 変更前に既存ファイルを `config.toml.bak` へバックアップする（既存の `.bak` は上書きしない）。
- 書き戻す前後に Codex 自身の設定読み込み、または Python 3.11 以降の `tomllib` で
  TOML として parse できることを確認する。
- `~/.codex/auth.json`、sessions、logs は読まない・コピーしない・リンクしない。

これは Codex のネイティブ機能なので、Claude 版のような OAuth API 呼び出しやキャッシュ用子プロセスは不要。
ChatGPT アカウントでログインしていると `5h N% left` / `weekly N% left` を表示し、利用枠情報が
提供されない認証方式では該当項目だけ静かに省略される。Codex のフッターは 1 行のため、狭い端末でも
残量が見えるよう利用枠 2 項目を先頭に置く。

---

## ステップ 3: rtk（トークン圧縮プロキシ）+ フック

Claude Code のコマンド出力を圧縮してトークン消費を抑える [rtk](https://github.com/rtk-ai/rtk) を入れ、
`settings.json` にフックを登録する。`settings.json` 全体は触らず、**rtk のフックだけ**を足す。

```bash
RTK_BIN="$(command -v rtk || echo "$HOME/.local/bin/rtk")"
if [ ! -x "$RTK_BIN" ]; then
  echo "rtk をインストール..."
  curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh
  RTK_BIN="$(command -v rtk || echo "$HOME/.local/bin/rtk")"
fi
if [ -x "$RTK_BIN" ]; then
  "$RTK_BIN" init -g --hook-only --auto-patch
  echo "rtk フック登録済み（~/.claude/settings.json の PreToolUse/Bash）"
else
  echo "警告: rtk が見つからない。~/.local/bin を PATH に追加して再実行（ステップ 2b 反映後に新しいシェルで）"
fi
```

---

## ステップ 4: playwright-mcp + Chromium（cognitive-walkthrough 用）

`cognitive-walkthrough` スキルがブラウザ操作に使う MCP サーバとブラウザを入れて、Claude に登録する。

```bash
# 1) MCP サーバ本体（グローバル）
npm install -g @playwright/mcp@latest
command -v playwright-mcp   # バイナリ名を確認（環境により mcp-server-playwright の場合あり）

# 2) Chromium 本体
npx playwright install chromium

# 3) インストールされた chrome のパスを検出
CHROME="$(ls ~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1)"
echo "chrome: $CHROME"
```

検出した `$CHROME` を使って、`~/.claude/.mcp.json` に playwright サーバを登録する。
**既存の `~/.claude/.mcp.json` があれば、その `mcpServers` にマージする**（丸ごと上書きしない）。

```jsonc
{
  "mcpServers": {
    "playwright": {
      "command": "playwright-mcp",
      "args": [
        "--executable-path", "<検出した $CHROME のパス>",
        "--browser", "chromium",
        "--ignore-https-errors"
      ]
    }
  }
}
```

> `--executable-path` のパスはマシンごとに変わる（`chromium-1223` 等のバージョン番号が違う）。
> 必ず上で検出した実パスを埋めること。

---

## ステップ 5: Anthropic 製スキル（任意）

`frontend-design` / `frontend-design-review` / `skill-creator` は配布物なので、このリポジトリには同梱していない。
必要なら公式から取得して `~/.claude/skills/` に置く。

```bash
git clone --depth 1 https://github.com/anthropics/skills.git /tmp/anthropic-skills
# 使いたいものだけコピー（例）
cp -r /tmp/anthropic-skills/skills/frontend-design ~/.claude/skills/ 2>/dev/null || true
```

> どれを入れるかはユーザーに確認してから。不要なら丸ごとスキップしてよい。

---

## ステップ 6: 検証

```bash
echo "=== スキルのリンク ==="; ls -la ~/.claude/skills | grep -E "cognitive-walkthrough|goal-locked-loop|magi|meeting-minutes|pdf2text|study-material-optimizer|tutor|anki|shared"
echo "=== MAGI サブエージェント ==="; ls -la ~/.claude/agents | grep -E "melchior|balthasar|casper|artaban|sibylla"
echo "=== MAGI 実ログ ==="; ls -la ~/.claude/skills/magi/log.md 2>/dev/null || echo "log.md 未作成（初回 /magi 前なら OK）"
echo "=== vimrc ==="; ls -la ~/.vimrc
echo "=== bashrc ==="; grep -c ">>> my-toolkit" ~/.bashrc
echo "=== statusline ==="; ls -la ~/.claude/statusline.py; grep -c '"statusLine"' ~/.claude/settings.json
echo '{}' | python3 ~/.claude/statusline.py >/dev/null && echo "statusline: 空JSONでもエラー無し"
echo "=== Codex statusline（Codex 利用時） ==="
if command -v codex >/dev/null 2>&1; then
  codex --version
  if python3 -c 'import tomllib' >/dev/null 2>&1; then
    python3 - <<'PY'
import os, pathlib, tomllib
p = pathlib.Path(os.environ.get("CODEX_HOME", pathlib.Path.home() / ".codex")) / "config.toml"
if not p.is_file():
    raise SystemExit("codex statusline: config.toml が無い")
d = tomllib.loads(p.read_text(encoding="utf-8"))
tui = d.get("tui", {})
expected = ["five-hour-limit", "weekly-limit", "context-remaining", "model-with-reasoning"]
if tui.get("status_line") == expected and tui.get("status_line_use_colors") is False:
    print("codex statusline: OK（反映は新しい Codex セッションで確認）")
elif "status_line" in tui or "status_line_use_colors" in tui:
    print("codex statusline: 既存のカスタム設定を維持（必要なら /statusline で確認）")
else:
    raise SystemExit("codex statusline: 未設定")
PY
  else
    echo "codex statusline: Python 3.11 未満のため TOML 検証をスキップ（/statusline で確認）"
  fi
else
  echo "スキップ: codex は未インストール"
fi
echo "=== rtk ==="; command -v rtk && grep -c "rtk hook" ~/.claude/settings.json
echo "=== playwright ==="; command -v playwright-mcp; ls ~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome 2>/dev/null | head -1
```

最後に「何を入れて／リンクして／スキップしたか」をまとめて報告する。
`~/.bashrc` を変更した場合は、新しいシェルを開くか `source ~/.bashrc` するようユーザーに伝える。
Codex のステータスラインを変更した場合は、新しい Codex セッションを開くよう伝える。必要なら
`/statusline` で現在の項目と順序、`/status` で利用枠の詳細を確認できる。
