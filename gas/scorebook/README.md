# ScoreBook Viewer GAS（ScoreBook for MyGolf）

Google Drive 上の `ScoreBook_*.html` を MyGolf の「振り返り → スコアブック」画面（`js/books.js`）へ渡すブリッジ用 Apps Script（スタンドアロン）。

## プロジェクト情報
- 名前: `ScoreBook for MyGolf`
- Script ID: `1H0amCOMjMrMepIk2tqukZARy01VpmNjgK4NYPzxUWMHK6f6T-bR7j_6u`
- Drive 保管場所: `Golf / MyGolf / gas_scorebook`（clasp 同期フォルダ）および本ディレクトリ（Git 管理正本）

## デプロイ設定（必須）
ウェブアプリとしてデプロイする際は、必ず以下を設定すること。設定を誤ると CORS エラー（`Failed to fetch`）になる。
- 次のユーザーとして実行: **自分（オーナー）**（`USER_DEPLOYING`）
- アクセスできるユーザー: **全員（Anyone）**（`ANYONE_ANONYMOUS`）

※ 初回または権限変更時は Apps Script エディタ上で権限承認およびデプロイ反映が必要。

## API
| action | 方式 | 内容 |
|---|---|---|
| `list` | GET | Drive 内の `ScoreBook_*.html`（ゴミ箱除外）一覧を `{ ok: true, files: [...] }` で返却 |
| `get` | GET | `id` 指定の `ScoreBook_*.html` 本文を UTF-8 テキストで返却 |
