// 振り返りエリア：過去のスコア / スコアブック / 記録 / 累積PDF を1画面に集約する（v0.7.50 Phase 1）。
// 下部タブ「📊 振り返り」から入る。上部サブタブで切り替え、ホームへ戻らず行き来できる。
// 累積PDFへのリンクは画面上部に常時表示する（v0.7.66。ホームのボタンから移したもの）。
import { fetchScoreBook } from './sync.js';
import { getMeta, setMeta } from './db.js';
import { renderBooks } from './books.js';
import { renderHistory, openHistoryDetail } from './history.js';
import { renderRecords } from './records.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let _tab = 'history'; // 初期値は「過去のスコア」
let _pendingRoundId = null; // ホームのミニカードから直接詳細へ飛ぶ場合の round_id
let _onShow = () => {};
export function setReviewShowHandler(fn) { _onShow = fn; }

const TABS = [
  ['history', '過去のスコア'],
  ['books', 'スコアブック'],
  ['records', '記録'],
];

// サブタブを切り替えて振り返り画面を表示する。opts.roundId がある場合は
// 該当ラウンドの詳細を直接開く（ホームのミニカードからの遷移用）。
export function goReviewTab(tab, opts = {}) {
  _tab = tab;
  _pendingRoundId = opts.roundId || null;
  _onShow();
}

export async function renderReview(root) {
  root.innerHTML = `
    <p id="review-pdf-line" class="review-pdf-line">📄 累積PDFを確認中…</p>
    <nav class="review-subtab">
      ${TABS.map(([id, label]) => `<button type="button" data-tab="${id}"${_tab === id ? ' class="active"' : ''}>${label}</button>`).join('')}
    </nav>
    <div id="review-content"></div>`;
  root.querySelectorAll('[data-tab]').forEach(b =>
    b.addEventListener('click', () => { if (!b.disabled) goReviewTab(b.dataset.tab); }));
  // 累積PDFへのリンクを上部に常時表示する。URLは毎回 GAS から取り直す
  // （結合のたびにファイルIDが変わるため。キャッシュURLは取得失敗時の代替）。
  const line = root.querySelector('#review-pdf-line');
  let url = '';
  try {
    const res = await fetchScoreBook();
    if (res && res.exists && res.url) {
      url = res.url;
      await setMeta('scorebookPdfUrl', url);
    }
  } catch (e) { /* 取得できなければキャッシュURLで代替する */ }
  if (!url) { try { url = await getMeta('scorebookPdfUrl', ''); } catch (e) { /* なし */ } }
  if (line.isConnected) {
    line.innerHTML = url
      ? `<a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener">📄 累積PDFを開く</a>`
      : '📄 累積PDFはまだありません。';
  }
  const content = root.querySelector('#review-content');
  if (_tab === 'history') {
    if (_pendingRoundId) {
      const id = _pendingRoundId;
      _pendingRoundId = null;
      await openHistoryDetail(content, id);
    } else {
      await renderHistory(content);
    }
  } else if (_tab === 'books') {
    await renderBooks(content);
  } else if (_tab === 'records') {
    await renderRecords(content);
  }
  window.scrollTo(0, 0);
}
