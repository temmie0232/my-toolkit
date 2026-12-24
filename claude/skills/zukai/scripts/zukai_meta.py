"""図解の作成記録（右上の「i」ボタンで開くパネルの中身）を読み書きする。zukai.py と check.py から使う。

記録は出力先の `.meta/<日付>_<名前>.json` が正本で、同じ内容を HTML の
`<script type="application/json" id="zukai-meta">` にも埋め込む（kit/zukai.js が読んでパネルを描く）。

作業の所要時間は、zukai.py --begin が json に書く「始めた時刻（pending）」から、次に流した回までで測る。
pending は 1 回使ったら消す。無かったときは前回の実行からの経過で測る（builds[].basis が "prev"）。
"""
import datetime
import json
import os
import pathlib
import re
from collections import Counter

BLOCK = re.compile(r'<script type="application/json" id="zukai-meta">.*?</script>', re.S)
EMPTY_BLOCK = '<script type="application/json" id="zukai-meta">{}</script>'


def now() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def parts_of(fragment: str) -> dict:
    """断片に出てくる z-* タグの個数。多い順、同数は名前順。"""
    c = Counter(re.findall(r"<(z-[a-z][\w-]*)", fragment))
    return dict(sorted(c.items(), key=lambda kv: (-kv[1], kv[0])))


def meta_path(html: pathlib.Path) -> pathlib.Path:
    return html.parent / ".meta" / f"{html.stem}.json"


def load(path: pathlib.Path):
    """json を読む。無い・壊れている・形が違うときは None。"""
    try:
        data = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and isinstance(data.get("builds"), list) else None


def embedded(html_text: str):
    """HTML に埋め込まれた記録を読む。無ければ None。"""
    m = BLOCK.search(html_text)
    if not m:
        return None
    try:
        data = json.loads(re.sub(r"^<script[^>]*>|</script>$", "", m.group(0)))
    except ValueError:
        return None
    return data if isinstance(data, dict) and isinstance(data.get("builds"), list) else None


def embed(html_text: str, meta: dict) -> str:
    """HTML の記録ブロックを meta で差し替える。meta["html_bytes"] は差し替え後の実サイズに合わせる。"""
    size = 0
    out = html_text
    for _ in range(6):  # サイズ自体が記録に入るので、桁が変わらなくなるまで数回回す
        meta["html_bytes"] = size
        shown = {k: v for k, v in meta.items() if k != "pending"}  # 開始待ちの記録は json にだけ持つ
        data = json.dumps(shown, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
        block = f'<script type="application/json" id="zukai-meta">{data}</script>'
        out = BLOCK.sub(lambda _m: block, html_text, count=1)
        n = len(out.encode("utf-8"))
        if n == size:
            break
        size = n
    return out


KEYS = ("v", "name", "title", "created", "updated", "parts", "html_bytes", "builds", "checks")


def save(html: pathlib.Path, html_text: str, meta: dict) -> None:
    """記録を HTML に埋め込んで書き、`.meta` の json も書く。"""
    ordered = {k: meta[k] for k in KEYS if k in meta}
    ordered.update({k: v for k, v in meta.items() if k not in ordered})
    meta.clear()
    meta.update(ordered)  # json を読むときの並びをそろえる
    html.write_bytes(embed(html_text, meta).encode("utf-8"))
    write_json(html, meta)


def write_json(html: pathlib.Path, meta: dict) -> None:
    p = meta_path(html)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes((json.dumps(meta, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def seconds_between(a: str, b: str):
    """時刻 a − 時刻 b を秒で。読めなければ None。"""
    try:
        d = datetime.datetime.fromisoformat(a) - datetime.datetime.fromisoformat(b)
    except (TypeError, ValueError):
        return None
    return max(0, round(d.total_seconds()))


TOKEN_KEYS = (("input_tokens", "in"), ("cache_creation_input_tokens", "cache_w"),
              ("cache_read_input_tokens", "cache_r"), ("output_tokens", "out"))


def transcript() -> "pathlib.Path | None":
    """今動いている Claude Code のセッションの会話記録（jsonl）。claude の外で動かしたときは None。"""
    sid = os.environ.get("CLAUDE_CODE_SESSION_ID", "")
    if not re.fullmatch(r"[0-9a-f-]{36}", sid):
        return None
    base = pathlib.Path(os.environ.get("CLAUDE_CONFIG_DIR", pathlib.Path.home() / ".claude")) / "projects"
    hits = sorted(base.glob(f"*/{sid}.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    return hits[0] if hits else None


def tokens_between(start: str, end: str, path=None):
    """会話記録から、start〜end の間に返ってきた応答の使用量を足す。読めなければ None。
    1 つの応答は複数行に分かれて同じ usage が重なるので、message.id ごとに最後の 1 行だけ数える。
    サブエージェントの分は別の記録なので入らない。"""
    path = path or transcript()
    try:
        t0 = datetime.datetime.fromisoformat(start)
        t1 = datetime.datetime.fromisoformat(end)
    except (TypeError, ValueError):
        return None
    if path is None or t0.tzinfo is None or t1.tzinfo is None:
        return None
    usage = {}
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                if '"usage"' not in line:
                    continue
                try:
                    d = json.loads(line)
                    t = datetime.datetime.fromisoformat(d["timestamp"].replace("Z", "+00:00"))
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
                msg = d.get("message") if isinstance(d, dict) else None
                if d.get("type") != "assistant" or not isinstance(msg, dict) or not isinstance(msg.get("usage"), dict):
                    continue
                if t0 <= t <= t1:
                    usage[msg.get("id") or len(usage)] = msg["usage"]
    except OSError:
        return None
    tot = {short: sum(int(u.get(k) or 0) for u in usage.values()) for k, short in TOKEN_KEYS}
    tot["calls"] = len(usage)
    return tot


def record_begin(html: pathlib.Path, name: str, note: str) -> pathlib.Path:
    """zukai.py --begin。図は作らず、作業を始めた時刻（と内容）だけを json に書く。json が無ければ作る。
    もう一度 --begin すると、始めた時刻は新しいほうに置き換わる。"""
    meta = load(meta_path(html)) if html.exists() else None
    if meta is None:
        meta = {"v": 1, "name": name, "builds": [], "checks": []}
    meta["pending"] = {"at": now(), "note": note}
    write_json(html, meta)
    return meta_path(html)


def record_build(html: pathlib.Path, html_text: str, name: str, title: str, fragment: str, note: str, ade: bool = False) -> dict:
    """zukai.py が HTML を書くとき。前回までの記録（同じ名前・同じ日付）に今回の回を追記して書く。
    かかった時間は、--begin の記録があればそこから今回まで（basis "begin"）、無ければ前回の実行から今回まで（"prev"）。
    HTML が無い（消した・.trash に移した）ときは、残っている回の記録を引き継がず作り直す（--begin の記録だけは使う）。"""
    old = load(meta_path(html))
    meta = old if html.exists() else None
    pend = (old or {}).get("pending")
    t = now()
    if meta is None:
        meta = {"v": 1, "created": t, "builds": [], "checks": []}
    meta.pop("pending", None)  # 1 回使ったら消す
    if not meta["builds"]:
        meta["created"] = t  # --begin だけで作られた json は、最初の図ができた時刻が「最初に作った」
    meta.setdefault("checks", [])
    if pend and isinstance(pend, dict) and pend.get("at"):
        start, basis = pend["at"], "begin"
        note = note or pend.get("note") or ""
    elif meta["builds"]:
        start, basis = meta["builds"][-1].get("at"), "prev"
    else:
        start, basis = None, None
    took = seconds_between(t, start) if start else None
    meta.update(name=name, title=title, updated=t, parts=parts_of(fragment))
    if ade:  # claude-ade が動かした claude から作った回。ADE がこの印を見て図解の枠に出す
        meta["ade"] = True
    else:
        meta.pop("ade", None)
    entry = {"at": t, "note": note, "took": took, "basis": basis if took is not None else None}
    tokens = tokens_between(start, t) if took is not None else None
    if tokens is not None:
        entry["tokens"] = tokens  # 区間は took と同じ。claude の外で流したときは付かない
    meta["builds"].append(entry)
    save(html, html_text, meta)
    return meta


def record_check(html: pathlib.Path, seconds: float, problems: int):
    """check.py が流し終わったとき。記録のある図にだけ追記して、書いたら meta を返す（記録の無い古い図は触らない）。"""
    text = html.read_bytes().decode("utf-8")
    emb = embedded(text)
    if emb is None:
        return None
    meta = load(meta_path(html)) or emb
    meta.setdefault("checks", []).append({"at": now(), "seconds": round(seconds, 1), "problems": problems})
    save(html, text, meta)
    return meta
