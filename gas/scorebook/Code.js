// ScoreBook Viewer GAS — Drive 内の ScoreBook_*.html を PWA / MyGolf へ渡す橋渡し。
// フォルダには依存せず、ファイル名で検索する（置き場所は Drive のどこでもよい）。
// デプロイ: 本人（実行）／アクセス: 全員（URLが実質の鍵）。
const NAME_PREFIX = 'ScoreBook_';

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'list';
  try {
    if (action === 'list') return json_(list_());
    if (action === 'get') return text_(get_(e.parameter.id));
    return json_({ ok: false, error: 'unknown action: ' + action });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function list_() {
  const it = DriveApp.searchFiles("title contains '" + NAME_PREFIX + "'");
  const files = [];
  while (it.hasNext()) {
    const f = it.next();
    const name = f.getName();
    if (name.indexOf(NAME_PREFIX) === 0 && /\.html$/i.test(name) && !f.isTrashed()) {
      files.push({
        id: f.getId(),
        name: name,
        modified: f.getLastUpdated().toISOString(),
        size: f.getSize()
      });
    }
  }
  files.sort(function (a, b) { return b.name.localeCompare(a.name); });
  return { ok: true, files: files };
}

function get_(id) {
  if (!id) throw new Error('id required');
  const f = DriveApp.getFileById(id);
  if (f.getName().indexOf(NAME_PREFIX) !== 0 || f.isTrashed()) throw new Error('not a scorebook');
  return f.getBlob().getDataAsString('UTF-8');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function text_(s) {
  return ContentService.createTextOutput(s)
    .setMimeType(ContentService.MimeType.TEXT);
}
