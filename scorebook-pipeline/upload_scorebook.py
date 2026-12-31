#!/usr/bin/env python3
"""ScoreBook HTML を Drive「MyGolf/スコアブック/<年>」フォルダへアップロードする。

使い方:
  python3 upload_scorebook.py --date YYYY-MM-DD [--dry-run]
  python3 upload_scorebook.py --file <path> [--dry-run]

  --date: garmin-review/<日付>/ または goals/garmin-myscore-post-round-review/files/
          から ScoreBook_<日付>_*.html を探してアップロードする
          （複数見つかった場合は最終更新が最新のものを選ぶ）
  --file: アップロードする HTML ファイルを直接指定する（Drive 上の名前はその basename）
  --dry-run: アップロードせず、対象ファイルと送り先（新規作成／上書き）を表示するだけ

  送り先は MyGolf 内の「スコアブック」フォルダ配下の年フォルダ
  （例：2026）。ファイル名 ScoreBook_YYYY-MM-DD_... から年を読み取る。
  同名ファイルがその年フォルダに既にある場合は、新規作成ではなく
  files update で内容を置き換える（二重化しない。ファイル ID・共有リンクは維持される）。
  gws CLI の files create は name/parents を適用しないことがあるため、
  作成後は name/parent を検証し、ずれていれば files update で付け直す。

  Mac（Drive for Desktop 同期フォルダ）モード:
  環境変数 DRIVE_SYNC_DIR に同期済み「スコアブック」フォルダのパスを指定すると、
  gws CLI を使わず、そのフォルダ配下の年フォルダへファイルをコピーする
  （同名があれば上書き）。同期クライアントが Drive へ反映するため、
  ファイル ID・共有リンクはスクリプトからは分からない
  （`SYNCED: <パス>` を出力する。ラッパーは fileId が無い場合でも
  これを成功として扱い、リンクの代わりに同期先を示す）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path


def _load_dotenv() -> None:
    """scorebook-pipeline/.env を読んで未設定の環境変数だけ補う（依存なし）。

    ラッパー（scorebook_for_date.py）経由で呼ばれるときはラッパー側が既に
    .env を読んでいるが、単体で呼ばれたときはここで読む。無ければ何もしない。
    """
    env_file = Path(__file__).resolve().parent / ".env"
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


SCOREBOOK_FOLDER_ID = os.environ.get("DRIVE_SCOREBOOK_FOLDER_ID", "1WbR41RNl4MZ0T3bsMIqtFrT4T1Dqjwow")
GWS_CLI = os.environ.get("GWS_CLI", "/opt/hatch/bin/hatch_gws_cli")
DRIVE_SYNC_DIR = os.environ.get("DRIVE_SYNC_DIR", "")
DEFAULT_WORKSPACE = Path(os.environ.get("MYGOLF_WORKSPACE", str(Path.home() / "workspace")))


def year_from_name(name: str) -> str | None:
    """ScoreBook_YYYY-MM-DD_... から年（YYYY）を読み取る。読めなければ None。"""
    m = re.match(r"ScoreBook_(\d{4})-\d{2}-\d{2}", name)
    return m.group(1) if m else None


def run_gws(argv: list[str]) -> dict:
    proc = subprocess.run(
        [GWS_CLI] + argv,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if proc.returncode != 0:
        print(f"ERROR: gws {' '.join(argv)} が失敗しました (exit={proc.returncode})", file=sys.stderr)
        if proc.stderr:
            print(proc.stderr, file=sys.stderr)
        if proc.stdout:
            print(proc.stdout, file=sys.stderr)
        sys.exit(proc.returncode)
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError:
        print(f"ERROR: gws の出力が JSON ではありません: {proc.stdout[:500]}", file=sys.stderr)
        sys.exit(1)


def find_scorebook(workspace: Path, date: str) -> Path | None:
    candidates: list[Path] = []
    for base in (workspace / "garmin-review" / date,
                 workspace / "goals" / "garmin-myscore-post-round-review" / "files"):
        if not base.is_dir():
            continue
        candidates += sorted(base.glob(f"ScoreBook_{date}_*.html"))
    if not candidates:
        return None
    # 複数ある場合は最終更新が最新のものを選ぶ（直前に生成されたもの）
    return max(candidates, key=lambda p: p.stat().st_mtime)


def drive_find_by_name(name: str, folder_id: str) -> str | None:
    escaped = name.replace("'", "\\'")
    q = f"name = '{escaped}' and '{folder_id}' in parents and trashed = false"
    result = run_gws([
        "drive", "files", "list",
        "--params", json.dumps({"q": q, "fields": "files(id,name)"}),
    ])
    files = result.get("files", [])
    if not files:
        return None
    if len(files) > 1:
        print(f"ERROR: Drive に同名ファイルが {len(files)} 件あります: {name}", file=sys.stderr)
        sys.exit(1)
    return files[0]["id"]


def drive_year_folder(year: str) -> str:
    """「スコアブック」フォルダ配下の年フォルダ（例：2026）の ID を返す。無ければ作る。"""
    q = (f"name = '{year}' and '{SCOREBOOK_FOLDER_ID}' in parents "
         f"and mimeType = 'application/vnd.google-apps.folder' and trashed = false")
    result = run_gws([
        "drive", "files", "list",
        "--params", json.dumps({"q": q, "fields": "files(id,name)"}),
    ])
    files = result.get("files", [])
    if files:
        return files[0]["id"]
    created = run_gws([
        "drive", "files", "create",
        "--json", json.dumps({"name": year, "mimeType": "application/vnd.google-apps.folder",
                              "parents": [SCOREBOOK_FOLDER_ID]}, ensure_ascii=False),
    ])
    folder_id = created.get("id")
    if not folder_id:
        print(f"ERROR: 年フォルダの作成結果にファイル ID がありません: {created}", file=sys.stderr)
        sys.exit(1)
    meta = drive_get(folder_id)
    if SCOREBOOK_FOLDER_ID not in (meta.get("parents") or []):
        run_gws([
            "drive", "files", "update",
            "--params", json.dumps({"fileId": folder_id, "addParents": SCOREBOOK_FOLDER_ID}),
            "--json", "{}",
        ])
    return folder_id


def drive_get(file_id: str) -> dict:
    result = run_gws([
        "drive", "files", "get",
        "--params", json.dumps({"fileId": file_id, "fields": "id,name,parents,mimeType"}),
    ])
    return result


def upload_create(local_path: Path, name: str, folder_id: str) -> str:
    body = {"name": name, "parents": [folder_id], "mimeType": "text/html"}
    result = run_gws([
        "drive", "files", "create",
        "--json", json.dumps(body, ensure_ascii=False),
        "--upload", str(local_path),
        "--upload-content-type", "text/html",
    ])
    file_id = result.get("id")
    if not file_id:
        print(f"ERROR: 作成結果にファイル ID がありません: {result}", file=sys.stderr)
        sys.exit(1)
    # gws CLI の files create は name/parents を適用しないことがあるため検証する
    meta = drive_get(file_id)
    fixes: dict[str, str] = {}
    if meta.get("name") != name:
        fixes["name"] = name
    if folder_id not in (meta.get("parents") or []):
        # addParents は --params（クエリパラメータ）で渡す
        run_gws([
            "drive", "files", "update",
            "--params", json.dumps({"fileId": file_id, "addParents": folder_id}),
            "--json", json.dumps(fixes, ensure_ascii=False) if fixes else "{}",
        ])
    elif fixes:
        run_gws([
            "drive", "files", "update",
            "--params", json.dumps({"fileId": file_id}),
            "--json", json.dumps(fixes, ensure_ascii=False),
        ])
    return file_id


def upload_update(file_id: str, local_path: Path) -> str:
    run_gws([
        "drive", "files", "update",
        "--params", json.dumps({"fileId": file_id}),
        "--upload", str(local_path),
        "--upload-content-type", "text/html",
    ])
    return file_id


def sync_copy(local_path: Path, name: str, sync_dir: Path, year: str | None) -> Path:
    """Drive for Desktop の同期フォルダ配下の年フォルダへコピーする（Mac モード）。

    同名ファイルがあれば上書きする。同期クライアントが Drive へ反映し、
    既存ファイルなら同じ Drive ファイルの新バージョンになる（リンク維持）。
    年が読めない場合は同期フォルダ直下へコピーする。
    """
    if not sync_dir.is_dir():
        print(f"ERROR: 同期フォルダが見つかりません: {sync_dir}", file=sys.stderr)
        sys.exit(1)
    target_dir = sync_dir / year if year else sync_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / name
    shutil.copy2(local_path, target)
    return target


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ScoreBook HTML を Drive「MyGolf/スコアブック/<年>」フォルダへアップロードする。")
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--date", help="対象ラウンド日（YYYY-MM-DD）。ScoreBook_<日付>_*.html を探す。")
    group.add_argument("--file", help="アップロードする HTML ファイルを直接指定する。")
    ap.add_argument("--workspace", default=str(DEFAULT_WORKSPACE), help="基準ワークスペース（既定: ~/workspace）")
    ap.add_argument("--dry-run", action="store_true", help="アップロードせず、対象ファイルと送り先を表示するだけ。")
    args = ap.parse_args(argv)

    if args.file:
        local_path = Path(args.file).expanduser()
    else:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.date):
            print(f"ERROR: --date は YYYY-MM-DD 形式で指定してください: {args.date}", file=sys.stderr)
            return 2
        found = find_scorebook(Path(args.workspace).expanduser(), args.date)
        if found is None:
            print(f"ERROR: ScoreBook_{args.date}_*.html が見つかりません。", file=sys.stderr)
            return 1
        local_path = found
    if not local_path.is_file():
        print(f"ERROR: ファイルが見つかりません: {local_path}", file=sys.stderr)
        return 1
    if local_path.stat().st_size == 0:
        print(f"ERROR: ファイルが空です: {local_path}", file=sys.stderr)
        return 1

    name = local_path.name
    year = year_from_name(name)
    if DRIVE_SYNC_DIR:
        # Mac モード：同期フォルダ配下の年フォルダへコピーする（gws CLI を使わない）
        sync_dir = Path(DRIVE_SYNC_DIR).expanduser()
        target_dir = sync_dir / year if year else sync_dir
        target = target_dir / name
        action = "上書き (sync copy)" if target.exists() else "新規作成 (sync copy)"
        print(f"file: {local_path} ({local_path.stat().st_size} bytes)")
        print(f"target: 同期フォルダ {target_dir} / {name} [{action}]")
        if args.dry_run:
            print("DRY-RUN: コピーしませんでした。")
            return 0
        synced = sync_copy(local_path, name, sync_dir, year)
        print(f"OK: {action} SYNCED: {synced}")
        return 0

    if year:
        folder_id = drive_year_folder(year)
        dest_label = f"Drive「スコアブック/{year}」({folder_id})"
    else:
        folder_id = SCOREBOOK_FOLDER_ID
        dest_label = f"Drive「スコアブック」({folder_id})"
    existing_id = drive_find_by_name(name, folder_id)
    action = "上書き (files update)" if existing_id else "新規作成 (files create)"
    print(f"file: {local_path} ({local_path.stat().st_size} bytes)")
    print(f"target: {dest_label} / {name} [{action}]")
    if args.dry_run:
        print("DRY-RUN: アップロードしませんでした。")
        return 0

    if existing_id:
        file_id = upload_update(existing_id, local_path)
    else:
        file_id = upload_create(local_path, name, folder_id)
    print(f"OK: {action} fileId={file_id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
