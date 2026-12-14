#!/usr/bin/env python3
"""MyGolf ラウンド後ワンストップ実行パイプライン（v0.7.61 Phase 3）

以下の5ステップを1コマンドで順次実行する：
  Step 1: ペイロード作成（build_payloads.py --date）
  Step 2: Garmin 飛距離データの GAS 投入（send_shot_distances.py --date）
  Step 3: スコアブック HTML 生成（make_scorebook.py）
  Step 4: スコアブックの Drive「Golf」フォルダへの納品（upload_scorebook.py --date）
  Step 5: 集計スプレッドシート「ゴルフ ラウンド記録」更新（build_sheet.py）

特徴：
  - Preflight 事前検証（対象日の必要スクリプト・入力ファイル確認。欠損時は開始前に停止）
  - フェイルファスト（いずれかのステップが非0終了した時点で後続を自動停止）
  - 冪等性前提の途中再開（--from-step 1..5 / --skip-payloads / --skip-dist / --skip-book / --skip-upload / --skip-sheet）
  - --dry-run によるコマンド・パス事前確認
  - --test による通しテスト（Step 2 は --dry-run、Step 3 は ScoreBook_TEST.html へ出力し納品物を上書きしない、Step 4 はテストファイルを --dry-run で確認、Step 5 はスキップ）
  - ログ出力（logs/post_round_<YYYY-MM-DD>.log、テスト時は logs/post_round_<YYYY-MM-DD>_test.log）
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import re
import subprocess
import sys
from pathlib import Path


DEFAULT_WORKSPACE = Path(os.environ.get("MYGOLF_WORKSPACE", str(Path.home() / "workspace")))


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="MyGolf ラウンド後処理（ペイロード作成 → 飛距離投入 → スコアブック生成 → Drive納品 → 集計シート更新）をワンストップ実行します。"
    )
    p.add_argument("--date", required=True, help="対象ラウンド日（YYYY-MM-DD）")
    p.add_argument("--workspace", default=str(DEFAULT_WORKSPACE), help="基準ワークスペース（既定: ~/workspace）")
    p.add_argument("--python", default=sys.executable, help="使用する Python 実行ファイル")
    p.add_argument("--payloads-script", default="", help="build_payloads.py のパス上書き")
    p.add_argument("--dist-script", default="", help="send_shot_distances.py のパス上書き")
    p.add_argument("--book-script", default="", help="make_scorebook.py のパス上書き")
    p.add_argument("--upload-script", default="", help="upload_scorebook.py のパス上書き")
    p.add_argument("--sheet-script", default="", help="build_sheet.py のパス上書き")
    p.add_argument("--from-step", type=int, choices=[1, 2, 3, 4, 5], default=1, help="開始ステップ（1:ペイロード作成 2:飛距離投入 3:スコアブック 4:Drive納品 5:集計シート）")
    p.add_argument("--skip-payloads", action="store_true", help="Step 1（ペイロード作成）をスキップ")
    p.add_argument("--skip-dist", action="store_true", help="Step 2（飛距離投入）をスキップ")
    p.add_argument("--skip-book", action="store_true", help="Step 3（スコアブック生成）をスキップ")
    p.add_argument("--skip-upload", action="store_true", help="Step 4（Drive納品）をスキップ")
    p.add_argument("--skip-sheet", action="store_true", help="Step 5（集計シート更新）をスキップ")
    p.add_argument("--dry-run", action="store_true", help="実行せず検証と予定コマンド表示のみ行う")
    p.add_argument("--test", action="store_true", help="テストモードで実行する（Step 2 は --dry-run、Step 3 は ScoreBook_TEST.html へ出力し納品物を上書きしない、Step 4 はテストファイルを --dry-run で確認、Step 5 はスキップ。ログは post_round_<日付>_test.log）")
    p.add_argument("--log-dir", default="", help="ログ保存先ディレクトリ（既定: <workspace>/mygolf/logs）")
    return p.parse_args(argv)


def resolve_paths(args: argparse.Namespace) -> dict[str, Path]:
    ws = Path(args.workspace).expanduser()
    date_str = args.date
    payloads_script = Path(args.payloads_script).expanduser() if args.payloads_script else ws / "mygolf" / "shot-distances" / "build_payloads.py"
    dist_script = Path(args.dist_script).expanduser() if args.dist_script else ws / "mygolf" / "shot-distances" / "send_shot_distances.py"
    book_dir = ws / "garmin-review" / date_str
    book_script = Path(args.book_script).expanduser() if args.book_script else book_dir / "make_scorebook.py"
    # upload_scorebook.py はパイプラインと同じリポジトリ内（scripts/）にある
    upload_script = Path(args.upload_script).expanduser() if args.upload_script else Path(__file__).resolve().parent / "upload_scorebook.py"
    sheet_script = Path(args.sheet_script).expanduser() if args.sheet_script else ws / "goruhu-rounds-sync" / "build_sheet.py"
    gas_url_file = ws / "mygolf" / "GAS_URL.txt"
    log_dir = Path(args.log_dir).expanduser() if args.log_dir else ws / "mygolf" / "logs"
    return {
        "workspace": ws,
        "payloads_script": payloads_script,
        "dist_script": dist_script,
        "book_dir": book_dir,
        "book_script": book_script,
        "upload_script": upload_script,
        "sheet_script": sheet_script,
        "gas_url_file": gas_url_file,
        "log_dir": log_dir,
    }


def build_plan(args: argparse.Namespace, paths: dict[str, Path]) -> list[dict]:
    # --test: Step 2 は --dry-run（GAS へ送らない）、Step 3 はテスト用出力先へ
    # （納品物を上書きしない）、Step 4 はテストファイルを --dry-run で確認
    # （アップロードしない）、Step 5 はスキップ（build_sheet.py に --dry-run がないため）
    test_outpath = str(paths["book_dir"] / "ScoreBook_TEST.html")
    dist_cmd = [args.python, str(paths["dist_script"]), "--date", args.date]
    if args.test:
        dist_cmd.append("--dry-run")
    book_cmd = [args.python, str(paths["book_script"])]
    if args.test:
        book_cmd.append(test_outpath)
    upload_cmd = [args.python, str(paths["upload_script"]), "--date", args.date]
    if args.test:
        upload_cmd = [args.python, str(paths["upload_script"]), "--file", test_outpath, "--dry-run"]
    steps = [
        {
            "no": 1,
            "name": "ペイロード作成 (build_payloads.py)",
            "enabled": args.from_step <= 1 and not args.skip_payloads,
            "script": paths["payloads_script"],
            "cwd": paths["payloads_script"].parent,
            "cmd": [args.python, str(paths["payloads_script"]), "--date", args.date],
            "required_files": [paths["payloads_script"],
                               paths["book_dir"] / "shotmap_holes.json",
                               paths["book_dir"] / "mygolf_holes.json"],
        },
        {
            "no": 2,
            "name": "飛距離データ投入 (send_shot_distances.py)",
            "enabled": args.from_step <= 2 and not args.skip_dist,
            "script": paths["dist_script"],
            "cwd": paths["dist_script"].parent,
            "cmd": dist_cmd,
            "required_files": [paths["dist_script"], paths["gas_url_file"]],
        },
        {
            "no": 3,
            "name": "スコアブック生成 (make_scorebook.py)",
            "enabled": args.from_step <= 3 and not args.skip_book,
            "script": paths["book_script"],
            "cwd": paths["book_script"].parent,
            "cmd": book_cmd,
            "required_files": [paths["book_script"]],
        },
        {
            "no": 4,
            "name": "Drive納品 (upload_scorebook.py)",
            "enabled": args.from_step <= 4 and not args.skip_upload,
            "script": paths["upload_script"],
            "cwd": paths["upload_script"].parent,
            "cmd": upload_cmd,
            "required_files": [paths["upload_script"]],
        },
        {
            "no": 5,
            "name": "集計スプレッドシート更新 (build_sheet.py)",
            "enabled": args.from_step <= 5 and not args.skip_sheet and not args.test,
            "script": paths["sheet_script"],
            "cwd": paths["sheet_script"].parent,
            "cmd": [args.python, str(paths["sheet_script"])],
            "required_files": [paths["sheet_script"]],
        },
    ]
    return steps


def preflight(steps: list[dict]) -> list[str]:
    errors: list[str] = []
    for st in steps:
        if not st["enabled"]:
            continue
        for req in st["required_files"]:
            if not req.exists():
                errors.append(f"Step {st['no']} 必須ファイルが見つかりません: {req}")
            elif req.is_file() and req.stat().st_size == 0:
                errors.append(f"Step {st['no']} 必須ファイルが空です: {req}")
    return errors


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.date):
        print(f"ERROR: --date は YYYY-MM-DD 形式で指定してください: {args.date}", file=sys.stderr)
        return 2

    paths = resolve_paths(args)
    steps = build_plan(args, paths)

    active_steps = [s for s in steps if s["enabled"]]
    if not active_steps:
        print("INFO: 実行対象のステップがありません（すべてスキップ指定）。")
        return 0

    print(f"=== MyGolf Post-Round Pipeline ({args.date}) ===")
    if args.test:
        print("  *** TEST MODE: Step 2 は --dry-run、Step 3 は ScoreBook_TEST.html へ出力、Step 4 はテストファイルを --dry-run で確認、Step 5 はスキップ ***")
    for st in steps:
        mark = "RUN " if st["enabled"] else "SKIP"
        print(f"  [{mark}] Step {st['no']}: {st['name']}")
        if st["enabled"]:
            print(f"         cmd: {' '.join(st['cmd'])}")

    errors = preflight(steps)
    if errors:
        print("\nPREFLIGHT FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        if args.dry_run:
            print("\n(--dry-run のため終了コード 1 で終了します)", file=sys.stderr)
        return 1

    if args.dry_run:
        print("\nDRY-RUN OK: 全ステップの事前検証を通過しました。")
        return 0

    paths["log_dir"].mkdir(parents=True, exist_ok=True)
    log_name = f"post_round_{args.date}_test.log" if args.test else f"post_round_{args.date}.log"
    log_path = paths["log_dir"] / log_name
    started = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    with log_path.open("a", encoding="utf-8") as logf:
        logf.write(f"\n=== START {started} date={args.date} ===\n")
        for st in active_steps:
            banner = f"\n--- Step {st['no']}: {st['name']} ---"
            print(banner)
            logf.write(banner + "\n")
            logf.flush()
            proc = subprocess.run(
                st["cmd"],
                cwd=str(st["cwd"]),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
            )
            if proc.stdout:
                print(proc.stdout, end="")
                logf.write(proc.stdout)
            logf.write(f"[Step {st['no']} exit={proc.returncode}]\n")
            logf.flush()
            if proc.returncode != 0:
                print(
                    f"\nERROR: Step {st['no']} が失敗しました (exit={proc.returncode})。後続ステップを停止します。\n"
                    f"再開例: python3 {Path(__file__).name} --date {args.date} --from-step {st['no']}\n"
                    f"ログ: {log_path}",
                    file=sys.stderr,
                )
                return proc.returncode

    print(f"\nALL STEPS COMPLETED (log: {log_path})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
