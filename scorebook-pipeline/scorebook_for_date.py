#!/usr/bin/env python3
"""ScoreBook on-demand generator (Step 2, 2026-12-16).

「スコアブック作って」の一言で、ラウンド別スコアブック（HTML）の生成〜
Drive保存〜共有リンク提示までを回す汎用ラッパー。

Usage:
  scorebook_for_date.py [--date YYYY-MM-DD] [--dry-run] [--skip-upload]

  --date: 対象ラウンド日。省略時は JST 当日。
  --dry-run: 実行せず、準備状況と実行予定コマンド・タイトル／サブタイトルを表示するだけ。
  --skip-upload: Drive納品（Phase C）をスキップする（HTML生成まで）。

Phases:
  A: 準備 — ラウンドフォルダが無ければ作成し、不足している入力
     （mygolf_record.json・mygolf_holes.json・tomodachi_display.json・
      shotmap_holes.json、任意で device_record.json）のみを取得・生成する。
     既存ファイルはスキップする（冪等）。MyGolf 未確定保存や Garmin 未同期の
     場合は、何が足りないかを明示して終了する。
  B: 生成 — 親 make_scorebook.py を 4引数で直接実行し、
     ScoreBook_<日付>_<コース名>.html を生成する（スクリプトのコピーはしない）。
  C: 納品・リンク出力 — upload_scorebook.py --file で Drive へ上げ、
     返却 ID から https://drive.google.com/file/d/<id>/view を組み立てて
     最終行に出力する。

親スクリプト（テンプレート）は scorebook-pipeline/make_scorebook.py（同じフォルダ）。
ラウンド別スクリプト（2026-11-20／11-28 の旧プロトタイプ）は使わない。
データ（ラウンドフォルダ・Garmin生データ）はコードと分離し、$MYGOLF_WORKSPACE 配下に置く。
環境変数は .env（このフォルダ。gitignore 対象）か export で渡す。詳細は README.md。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

HOME = Path.home()
PIPELINE_DIR = Path(__file__).resolve().parent


def _load_dotenv() -> None:
    """scorebook-pipeline/.env を読んで未設定の環境変数だけ補う（依存なし）。
    .env が無ければ何もしない。既に export 済みの値は上書きしない。"""
    env_file = PIPELINE_DIR / ".env"
    if not env_file.is_file():
        return
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key, val = key.strip(), val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


_load_dotenv()

# データ置き場（コードと分離。既定は ~/workspace 配下の従来位置）。
WORKSPACE = Path(os.environ.get("MYGOLF_WORKSPACE", str(HOME / "workspace")))
GARMIN_REVIEW = WORKSPACE / "garmin-review"          # ラウンドフォルダ <日付>/
GARMIN_CLOUD = Path(os.environ.get("GARMIN_CLOUD_DIR",
                                   str(WORKSPACE / "garmin-cloud")))
# 実行するスクリプトはすべて同じフォルダ（scorebook-pipeline/）にある。
PARENT_BOOK = PIPELINE_DIR / "make_scorebook.py"
TOMO_HELPER = PIPELINE_DIR / "calc_tomodachi.mjs"
UPLOAD_SCRIPT = PIPELINE_DIR / "upload_scorebook.py"
FETCH_GOLF = PIPELINE_DIR / "fetch_golf.py"
CLOUD_EXTRACT = PIPELINE_DIR / "cloud_extract.py"
FETCH_DEVICE = PIPELINE_DIR / "fetch_device_record.py"
BUILD_SHOTMAP = PIPELINE_DIR / "build_shotmap.py"
GAS_URL_FILE = Path(os.environ.get("GAS_URL_FILE",
                                   str(WORKSPACE / "mygolf" / "GAS_URL.txt")))
GWS_CLI = os.environ.get("GWS_CLI", "/opt/hatch/bin/hatch_gws_cli")


def _resolve_venv() -> str:
    """パイプライン用 Python。SCOREBOOK_VENV_PYTHON → .venv → sys.executable。"""
    env = os.environ.get("SCOREBOOK_VENV_PYTHON", "").strip()
    if env:
        return env
    venv_py = PIPELINE_DIR / ".venv" / "bin" / "python"
    if venv_py.is_file():
        return str(venv_py)
    return sys.executable


PY_SYSTEM = sys.executable
PY_VENV = _resolve_venv()
NODE = "node"

JST = timezone(timedelta(hours=9))
REQUIRED_INPUTS = ["mygolf_holes.json", "mygolf_record.json",
                   "tomodachi_display.json", "shotmap_holes.json"]


def log(msg: str) -> None:
    print(msg, flush=True)


def fail(msg: str, hint: str = "") -> int:
    print(f"ERROR: {msg}", file=sys.stderr)
    if hint:
        print(f"  -> {hint}", file=sys.stderr)
    return 1


def run(cmd: list[str], cwd: str | None = None, check: bool = True) -> subprocess.CompletedProcess:
    log(f"  $ {' '.join(cmd)}")
    proc = subprocess.run(cmd, cwd=cwd, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, text=True)
    if proc.stdout:
        for line in proc.stdout.rstrip("\n").split("\n"):
            log(f"    {line}")
    if check and proc.returncode != 0:
        raise RuntimeError(f"command failed (exit={proc.returncode}): {' '.join(cmd)}")
    return proc


def get_gas_url() -> str:
    env = os.environ.get("GAS_URL", "").strip()
    if env:
        return env
    txt = GAS_URL_FILE.read_text()
    for line in txt.splitlines():
        line = line.strip()
        if line.startswith("https://"):
            return line
    raise RuntimeError(f"GAS URL が見つかりません: {GAS_URL_FILE}")


def gas_get(action: str, params: dict | None = None) -> dict:
    import requests
    url = get_gas_url()
    q = {"action": action}
    if params:
        q.update(params)
    r = requests.get(url, params=q, timeout=120)
    r.raise_for_status()
    return r.json()


def find_round_id(date: str) -> str | None:
    """GAS getRounds から指定日の round_id を探す。無ければ None。"""
    d = gas_get("getRounds")
    if not d.get("ok"):
        raise RuntimeError(f"getRounds が失敗しました: {d.get('error')}")
    for x in d.get("rounds", []):
        if x.get("date") == date:
            return x.get("round_id")
    return None


def fetch_mygolf_record(date: str, round_dir: Path, dry_run: bool) -> dict:
    """MyGolf のラウンドレコードを取得し、mygolf_record.json と
    mygolf_holes.json（holes_json そのもの）を書き出す。"""
    rec_path = round_dir / "mygolf_record.json"
    holes_path = round_dir / "mygolf_holes.json"
    if rec_path.exists() and holes_path.exists():
        log("  [skip] mygolf_record.json / mygolf_holes.json（既存）")
        return json.loads(rec_path.read_text())
    if dry_run:
        log("  [dry-run] MyGolf getRound で取得予定（mygolf_record.json / mygolf_holes.json）")
        return json.loads(rec_path.read_text()) if rec_path.exists() else {}
    round_id = find_round_id(date)
    if not round_id:
        raise RuntimeError(
            f"MyGolf に {date} のラウンドがありません。"
            "（確定保存されていない可能性があります）")
    d = gas_get("getRound", {"id": round_id})
    if not d.get("ok"):
        raise RuntimeError(f"getRound が失敗しました: {d.get('error')}")
    rec = d["record"]
    # ローカルの mygolf_record.json は device キー無しの形式に揃える
    rec_out = {k: v for k, v in rec.items() if k != "device"}
    rec_path.write_text(json.dumps(rec_out, ensure_ascii=False, indent=1) + "\n")
    holes_path.write_text(json.dumps(rec["holes_json"], ensure_ascii=False, indent=1) + "\n")
    log(f"  [ok] mygolf_record.json / mygolf_holes.json を取得（round_id={round_id}）")
    return rec_out


def fetch_garmin_shots(date: str, round_dir: Path, dry_run: bool) -> None:
    """Garmin クラウドからショットを取得し、shots_raw.json / pins.json を作る。"""
    shots_path = round_dir / "shots_raw.json"
    pins_path = round_dir / "pins.json"
    if shots_path.exists() and pins_path.exists():
        log("  [skip] shots_raw.json / pins.json（既存）")
        return
    raw_dir = GARMIN_CLOUD / "raw" / date
    if dry_run:
        log("  [dry-run] fetch_golf.py --date + cloud_extract.py で取得予定"
            "（shots_raw.json / pins.json）")
        return
    # fetch_golf.py --date で raw/<日付>/ を取得（既にあれば再取得しても冪等）
    proc = run([PY_VENV, str(FETCH_GOLF),
                "--date", date], check=False)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Garmin の取得に失敗しました（fetch_golf.py exit={proc.returncode}）。"
            "トークン切れの場合は Mac での再ログインが必要です")
    if not list(raw_dir.glob("golf_shots_*.json")):
        raise RuntimeError(
            f"Garmin に {date} のラウンドがありません。"
            "（まだ同期されていない可能性があります。Garmin Connect で同期してからもう一度）")
    excl = round_dir / "excluded_practice.json"
    cmd = [PY_SYSTEM, str(CLOUD_EXTRACT),
           str(raw_dir), str(round_dir)]
    if excl.exists():
        cmd += ["--exclude", str(excl)]
    run(cmd)
    log("  [ok] shots_raw.json / pins.json を作成")


def build_shotmap(round_dir: Path, dry_run: bool) -> None:
    """build_shotmap.py で shotmap_holes.json を作る。"""
    out = round_dir / "shotmap_holes.json"
    if out.exists():
        log("  [skip] shotmap_holes.json（既存）")
        return
    if dry_run:
        log("  [dry-run] build_shotmap.py で生成予定（shotmap_holes.json）")
        return
    run([PY_VENV, str(BUILD_SHOTMAP), str(round_dir)])
    log("  [ok] shotmap_holes.json を作成")


def build_tomodachi(round_dir: Path, dry_run: bool) -> None:
    """calc_tomodachi.mjs で tomodachi.json / tomodachi_display.json を作る。
    4人でないラウンドではトモダチは無く、perHole 空のスタブを書いて続行する
    （2026-12-30：ひととのや3名で対応。make_scorebook.py はスタブのとき
    トモダチのチップと帯を出さない）。"""
    out = round_dir / "tomodachi_display.json"
    if out.exists():
        log("  [skip] tomodachi_display.json（既存）")
        return
    if dry_run:
        log("  [dry-run] calc_tomodachi.mjs で生成予定（tomodachi_display.json）")
        return
    proc = run([NODE, str(TOMO_HELPER),
                str(round_dir / "mygolf_record.json"), str(round_dir)], check=False)
    if proc.returncode != 0:
        rec = json.loads((round_dir / "mygolf_record.json").read_text())
        partners = rec.get("partners_json") or []
        if isinstance(partners, str):
            partners = json.loads(partners)
        n_players = 1 + len(partners)
        if n_players < 4:
            names = ["桑木 修"] + [p.get("name", "") for p in partners]
            stub = {"players": names, "totals": [0] * n_players, "perHole": []}
            out.write_text(json.dumps(stub, ensure_ascii=False))
            log(f"  [note] {n_players}名ラウンドのためトモダチなし。"
                "perHole 空のスタブを書き、トモダチ表示なしで続行")
            return
        raise RuntimeError(
            "トモダチの計算に失敗しました。"
            "（4人でないラウンドではトモダチを計算できません）")
    log("  [ok] tomodachi.json / tomodachi_display.json を作成")


def fetch_device_record(date: str, round_dir: Path, dry_run: bool) -> None:
    """device_record.json をベストエフォートで取得する（無くても続行）。"""
    out = round_dir / "device_record.json"
    raw_out = GARMIN_CLOUD / "raw" / date / "device_record.json"
    if out.exists():
        log("  [skip] device_record.json（既存）")
        return
    if raw_out.exists():
        # raw 側にあればラウンドフォルダへコピーする（make_scorebook.py は両方見る）
        if not dry_run:
            out.write_text(raw_out.read_text())
        log("  [ok] device_record.json を raw/<日付>/ からコピー")
        return
    if dry_run:
        log("  [dry-run] fetch_device_record.py で取得を試みる予定（任意・無くても続行）")
        return
    proc = run([PY_VENV, str(FETCH_DEVICE),
                "--date", date], check=False)
    if proc.returncode == 0 and raw_out.exists():
        out.write_text(raw_out.read_text())
        log("  [ok] device_record.json を取得")
    else:
        log("  [note] device_record.json は取得できませんでした（無くても続行します）")


def calendar_event_name(date: str) -> str | None:
    """その日のカレンダーから ⛳️付き行事の名前を取る（⛳️と空白を除く）。
    取れなければ None（コース名で代用する）。"""
    try:
        proc = subprocess.run(
            [GWS_CLI, "calendar", "events", "list", "--params", json.dumps({
                "calendarId": "primary",
                "timeMin": f"{date}T00:00:00+09:00",
                "timeMax": f"{date}T23:59:59+09:00",
                "singleEvents": True,
            })],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        if proc.returncode != 0:
            return None
        d = json.loads(proc.stdout)
        for e in d.get("items", []):
            title = e.get("summary", "")
            if "⛳" in title:
                return title.replace("⛳", "").replace("️", "").replace(" ", "").strip()
        return None
    except Exception:
        return None


def build_title_subtitle(rec: dict, date: str) -> tuple[str, str, str]:
    """TITLE・SUBTITLE・OUTNAME を組み立てる。"""
    course = rec.get("course_name") or ""
    title = f"{date} {course}".strip()
    event = calendar_event_name(date) or course
    half = rec.get("half_names") or []
    half1 = half[0] if len(half) > 0 else ""
    half2 = half[1] if len(half) > 1 else ""
    tee = rec.get("tee") or ""
    green = rec.get("green") or ""
    weather = rec.get("weather") or ""
    partners = [p.get("name", "") for p in (rec.get("partners_json") or []) if p.get("name")]
    parts = []
    if event:
        parts.append(event)
    if half1 and half2:
        parts.append(f"{half1} → {half2}")
    elif half1:
        parts.append(half1)
    if tee:
        parts.append(f"{tee}ティー")
    if green:
        parts.append(f"{green}グリーン")
    if weather:
        parts.append(weather)
    if partners:
        parts.append("同伴：" + "・".join(partners))
    subtitle = " ／ ".join(parts)
    outname = f"ScoreBook_{date}_{course}.html"
    return title, subtitle, outname


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="スコアブックを日付指定だけで生成〜Drive納品する。")
    ap.add_argument("--date", default="", help="対象ラウンド日（YYYY-MM-DD）。省略時は JST 当日。")
    ap.add_argument("--dry-run", action="store_true", help="実行せず準備状況と実行予定を表示するだけ。")
    ap.add_argument("--skip-upload", action="store_true", help="Drive納品（Phase C）をスキップする。")
    args = ap.parse_args(argv)

    if args.date:
        date = args.date
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
            return fail(f"--date は YYYY-MM-DD 形式で指定してください: {date}")
    else:
        date = datetime.now(JST).strftime("%Y-%m-%d")

    round_dir = GARMIN_REVIEW / date
    log(f"=== ScoreBook on-demand ({date}) ===")
    if args.dry_run:
        log("  *** DRY-RUN: 実行せず確認だけ行います ***")

    # ---- Phase A: 準備 ----
    log("\n[Phase A] 準備")
    if not round_dir.exists():
        if args.dry_run:
            log(f"  [dry-run] ラウンドフォルダを作成予定: {round_dir}")
        else:
            round_dir.mkdir(parents=True, exist_ok=True)
            log(f"  [ok] ラウンドフォルダを作成: {round_dir}")
    else:
        log(f"  ラウンドフォルダ: {round_dir}（既存）")
    try:
        rec = fetch_mygolf_record(date, round_dir, args.dry_run)
        fetch_garmin_shots(date, round_dir, args.dry_run)
        build_shotmap(round_dir, args.dry_run)
        build_tomodachi(round_dir, args.dry_run)
        fetch_device_record(date, round_dir, args.dry_run)
    except RuntimeError as e:
        return fail(str(e))
    if not args.dry_run:
        missing = [f for f in REQUIRED_INPUTS if not (round_dir / f).exists()]
        if missing:
            return fail(f"必須入力が揃いませんでした: {', '.join(missing)}")

    # ---- Phase B: 生成 ----
    log("\n[Phase B] 生成")
    if args.dry_run and not (round_dir / "mygolf_record.json").exists():
        log("  [dry-run] mygolf_record.json が無いためタイトル／サブタイトルは組み立てられません")
        log("DRY-RUN OK: 準備フェーズの確認が終わりました。")
        return 0
    if not rec:
        rec = json.loads((round_dir / "mygolf_record.json").read_text())
    title, subtitle, outname = build_title_subtitle(rec, date)
    outpath = round_dir / outname
    log(f"  TITLE: {title}")
    log(f"  SUBTITLE: {subtitle}")
    log(f"  OUT: {outpath}")
    book_cmd = [PY_VENV, str(PARENT_BOOK),
                str(round_dir), title, subtitle, outname]
    if args.dry_run:
        log(f"  [dry-run] 実行予定: {' '.join(book_cmd)}")
        log(f"  [dry-run] 納品予定: {UPLOAD_SCRIPT} --file {outpath}")
        log("DRY-RUN OK: 全フェーズの確認が終わりました。")
        return 0
    run(book_cmd)
    if not outpath.is_file() or outpath.stat().st_size == 0:
        return fail(f"スコアブックの生成に失敗しました: {outpath}")
    log(f"  [ok] 生成: {outpath} ({outpath.stat().st_size} bytes)")

    # ---- Phase C: 納品・リンク出力 ----
    if args.skip_upload:
        log("\n[Phase C] スキップ（--skip-upload）")
        log(f"HTML: {outpath}")
        return 0
    log("\n[Phase C] 納品")
    proc = run([PY_SYSTEM, str(UPLOAD_SCRIPT), "--file", str(outpath)], check=False)
    if proc.returncode != 0:
        return fail("Drive へのアップロードに失敗しました")
    m = re.search(r"fileId=([A-Za-z0-9_-]+)", proc.stdout or "")
    if m:
        file_id = m.group(1)
        link = f"https://drive.google.com/file/d/{file_id}/view"
        log(f"\nSHARE LINK: {link}")
        return 0
    s = re.search(r"SYNCED: (.+)", proc.stdout or "")
    if s:
        # Mac モード（Drive for Desktop 同期フォルダへコピー）：fileId は
        # スクリプトからは分からないため、同期先を示して成功とする。
        # 共有リンクは Drive で確認する（既存ファイルならリンクは変わらない）。
        log(f"\nSYNCED: {s.group(1).strip()}")
        log("共有リンクは Drive の「スコアブック」フォルダで確認してください。")
        return 0
    return fail("アップロードは成功しましたが fileId が取得できませんでした")


if __name__ == "__main__":
    raise SystemExit(main())
