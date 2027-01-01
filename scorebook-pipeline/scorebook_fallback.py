#!/usr/bin/env python3
"""ScoreBook フォールバック実行ラッパー（MyGolf タスク4-14・副系）。

毎日 18:30 に Mac mini の launchd
（com.osa6ku.mygolf.scorebook-fallback.plist）から呼ばれる。
当日分のスコアブックが Drive に未作成の場合のみ生成する。

判定（引継書 4-14 の条件）:
  (1) MyGolf に当日のラウンドが確定保存されていること（getRounds）
  (2) 当日分のスコアブックが Drive にまだ無いこと
  (1) が無ければ「ラウンドなし」で正常終了する（exit 0・通知なし）。
  (2) が既にあれば「作成済み」で正常終了する（exit 0・通知なし）。
  両方満たす場合のみ scorebook_for_date.py を実行する。
  生成に失敗した場合はその終了コードを返し、NG 通知の対象とする。

Usage:
  scorebook_fallback.py [--date YYYY-MM-DD] [--dry-run]

  --date: 対象ラウンド日。省略時は JST 当日。
  --dry-run: 生成せず、判定結果と実行予定を表示するだけ。

Drive の「作成済み」判定:
  DRIVE_SYNC_DIR が設定されている場合（Mac モード）は同期フォルダ配下の
  年フォルダ（例：スコアブック/2027/）に ScoreBook_<日付>_*.html が
  あるかどうかで判定する（ローカルのみ・ネットワーク不要）。
  未設定の場合（VM・gws モード）は Drive を名前検索する
  （name contains 'ScoreBook_<日付>'）。検索に失敗した場合は
  「未作成」とみなして生成へ進む（安全側）。

通知（LINE Messaging API）:
  .env に LINE_CHANNEL_ACCESS_TOKEN と LINE_USER_ID が設定されている
  場合のみ、生成の成功・失敗を LINE へ送る。未設定の場合は送らない
  （ログのみ）。トークンは本人が .env へ入れる（未提供のため現時点では無効）。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

HOME = Path.home()
PIPELINE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(PIPELINE_DIR))

from scorebook_for_date import find_round_id, get_gas_url  # noqa: E402
from upload_scorebook import (  # noqa: E402
    DRIVE_SYNC_DIR,
    SCOREBOOK_FOLDER_ID,
    GWS_CLI,
)


def _load_dotenv() -> None:
    """scorebook-pipeline/.env を読んで未設定の環境変数だけ補う。"""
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

JST = timezone(timedelta(hours=9))
LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push"


def log(msg: str) -> None:
    print(msg, flush=True)


def today_jst() -> str:
    return datetime.now(JST).strftime("%Y-%m-%d")


def drive_already_created(date: str) -> bool:
    """当日分のスコアブックが Drive に既にあるかどうか。"""
    year = date[:4]
    if DRIVE_SYNC_DIR:
        sync_dir = Path(DRIVE_SYNC_DIR).expanduser()
        target_dir = sync_dir / year
        if not target_dir.is_dir():
            return False
        return bool(list(target_dir.glob(f"ScoreBook_{date}_*.html")))
    # gws モード：Drive を名前検索する（読み取り専用）。
    try:
        q = f"name contains 'ScoreBook_{date}' and trashed = false"
        proc = subprocess.run(
            [GWS_CLI, "drive", "files", "list",
             "--params", json.dumps({"q": q, "fields": "files(id,name)"})],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=120,
        )
        if proc.returncode != 0:
            log(f"  [warn] Drive 検索に失敗したため「未作成」とみなす: {proc.stderr.strip()[:200]}")
            return False
        files = json.loads(proc.stdout).get("files", [])
        return bool(files)
    except Exception as e:  # noqa: BLE001 - 検索失敗は生成へ進む（安全側）
        log(f"  [warn] Drive 検索で例外のため「未作成」とみなす: {e}")
        return False


def line_push(text: str) -> None:
    """LINE へ1通送る。トークン・送信先が未設定なら何もしない。"""
    token = os.environ.get("LINE_CHANNEL_ACCESS_TOKEN", "").strip()
    user_id = os.environ.get("LINE_USER_ID", "").strip()
    if not token or not user_id:
        return
    body = json.dumps(
        {"to": user_id, "messages": [{"type": "text", "text": text}]},
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        LINE_PUSH_URL, data=body,
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            resp.read()
    except Exception as e:  # noqa: BLE001 - 通知失敗は生成結果に影響させない
        log(f"  [warn] LINE 通知に失敗: {e}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ScoreBook フォールバック実行ラッパー（4-14・副系）。")
    ap.add_argument("--date", default="", help="対象ラウンド日（YYYY-MM-DD）。省略時は JST 当日。")
    ap.add_argument("--dry-run", action="store_true", help="生成せず、判定結果と実行予定を表示するだけ。")
    args = ap.parse_args(argv)

    date = args.date or today_jst()
    log(f"=== ScoreBook fallback ({date}) ===")

    # (1) MyGolf に当日のラウンドが確定保存されているか
    try:
        round_id = find_round_id(date)
    except Exception as e:  # noqa: BLE001 - GAS 到達不可は失敗として扱う
        log(f"ERROR: MyGolf getRounds の取得に失敗しました: {e}")
        line_push(f"[MyGolf Fallback NG] {date} 失敗：MyGolf getRounds の取得に失敗")
        return 1
    if not round_id:
        log(f"  [skip] MyGolf に {date} のラウンドがありません（ラウンドなしのため生成しません）。")
        return 0
    log(f"  [ok] MyGolf に {date} のラウンドがあります（round_id={round_id}）。")

    # (2) 当日分のスコアブックが Drive にまだ無いこと
    if drive_already_created(date):
        log(f"  [skip] 当日分のスコアブックは Drive に既にあります（作成済みのため生成しません）。")
        return 0
    log("  [ok] 当日分のスコアブックは Drive にまだありません。")

    if args.dry_run:
        log(f"DRY-RUN: scorebook_for_date.py --date {date} を実行予定（生成しませんでした）。")
        return 0

    # 生成する
    log(f"  $ scorebook_for_date.py --date {date}")
    proc = subprocess.run(
        [sys.executable, str(PIPELINE_DIR / "scorebook_for_date.py"),
         "--date", date],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    if proc.stdout:
        for line in proc.stdout.rstrip("\n").split("\n"):
            log(f"    {line}")
    if proc.returncode != 0:
        log(f"ERROR: scorebook_for_date.py が失敗しました (exit={proc.returncode})。")
        line_push(f"[MyGolf Fallback NG] {date} 失敗 (rc={proc.returncode})")
        return proc.returncode
    link = ""
    for line in proc.stdout.rstrip("\n").split("\n"):
        if line.startswith("https://drive.google.com/file/d/"):
            link = line.strip()
    log(f"OK: スコアブックを生成・納品しました。{link}")
    if link:
        line_push(f"[MyGolf Fallback OK] {date} スコアブックを作成しました\n{link}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
