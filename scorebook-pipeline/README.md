# ScoreBook pipeline

スコアブック（HTML）生成の正本。MyGolf タスク4-14（Muse／アングの二重化）の
共有ソース。Muse の VM でも Mac mini でも、同じ版・同じ条件・同じ出力先で動く。

## 使い方

```sh
# 初回のみ：1つの .venv を作る（2つの venv を統合済み）
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
# 環境変数（.env.example を .env へコピーして記入。コミットしないこと）
cp .env.example .env   # GAS URL・Garminトークン・Drive など
# 生成（--date 省略時は JST 当日。--dry-run で確認だけ、--skip-upload で納品なし）
.venv/bin/python scorebook_for_date.py [--date YYYY-MM-DD] [--dry-run] [--skip-upload]
```

ラウンド当日の運用：Muse 主系が 17:00 頃に自動生成＋リンク送付、
Mac mini 副系が 18:30 頃に Drive 上へ当日分が未作成の場合のみフォールバック実行。

## ファイル

| ファイル | 役割 |
|---|---|
| `scorebook_for_date.py` | 汎用ラッパー（入口）。Phase A 準備 → B 生成 → C 納品・リンク出力 |
| `make_scorebook.py` | スコアブック HTML 生成（テンプレート。4引数で直接実行） |
| `build_shotmap.py` | `shotmap_holes.json` 生成（`extract_shots.label_shots` を使用） |
| `extract_shots.py` | FIT 由来のショットへ番手ラベルを付ける `label_shots` の本体（`build_shotmap.py` が読み込む。旧 2026-11-28 ラウンドフォルダにだけあった隠れた依存のため、ここへ集約） |
| `calc_tomodachi.mjs` | トモダチ計算（アプリの `js/game.js` の `calcTomodachi` を流用。相対 import `../js/game.js`） |
| `fetch_golf.py` | Garmin Connect からラウンド取得（`raw/<日付>/` へ保存・`state.json` 更新） |
| `cloud_extract.py` | Garmin JSON → FIT 由来の中間形式（`shots_raw.json`・`pins.json`） |
| `fetch_device_record.py` | デバイス記録（移動距離・心拍・気温・湿度）取得（`raw/<日付>/device_record.json`） |
| `upload_scorebook.py` | Drive「MyGolf/スコアブック/<年>」フォルダへアップロード（同名があれば `files.update` で上書き） |
| `requirements.txt` | 統合依存（1つの `.venv` でまかなう） |
| `.env.example` | 環境変数の雛形（`.env` は gitignore 対象） |

## データの置き場所（コードと分離）

コードだけがこのフォルダにあり、データは外に置く。

- ラウンドフォルダ：`$MYGOLF_WORKSPACE/garmin-review/<YYYY-MM-DD>/`
  （`mygolf_record.json`・`shots_raw.json`・`shotmap_holes.json`・生成された HTML）
- Garmin 生データ：`$GARMIN_CLOUD_DIR/raw/<YYYY-MM-DD>/`（既定は `garmin-cloud/raw/`）
- 既定のワークスペースは `~/workspace`。`MYGOLF_WORKSPACE` で変更できる。

## 秘密情報

秘密情報はリポジトリに含めない。必要なものは環境変数（`.env`）かファイルで渡す。

- GAS URL：`GAS_URL`（優先）または `GAS_URL_FILE`（既定 `~/workspace/mygolf/GAS_URL.txt`）
- Garmin 認証：`GARMIN_TOKEN_FILE`（既定 `~/.garminconnect/garmin_tokens.json`。パスワードはスクリプトに書かない）
- Drive：gws CLI（`GWS_CLI`）の認証を使う。OAuth トークンはスクリプトに無い
- Drive（Mac）：`DRIVE_SYNC_DIR` に Drive for Desktop の同期済み「スコアブック」フォルダ（MyGolf 内）を指定すると、gws CLI を使わずその配下の年フォルダへコピーする。同名上書きは Drive 上で新バージョンになり、リンクは維持される。fileId はスクリプトからは分からないため、ラッパーは同期先のパスを示す（共有リンクは Drive で確認する）
- フォント：`SCOREBOOK_FONT_BOLD`（既定は Linux の Noto。Mac ではヒラギノ等の .ttc を指定）
