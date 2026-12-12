// 振り返りエリア：過去のスコア / スコアブック / 記録 / 累積PDF を1画面に集約する（v0.7.50 Phase 1）。
// 下部タブ「📊 振り返り」から入る。上部サブタブで切り替え、ホームへ戻らず行き来できる。
// 累積PDF だけは画面切替ではなく新規タブに開くアクション（iOS PWA での iframe 表示が不安定なため）。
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

// 累積PDFを開く（ホームのボタンとサブタブから共用）。main.js から現行の挙動をそのまま移したもの。
// 非同期取得後の window.open はポップアップブロックされやすいため、先に空タブを開いて遷移させる。
// 取得に失敗した場合は保存済みのキャッシュURLで代替する。
export async function openCumulativePdf({ msgEl, linksEl, btnEl }) {
  if (btnEl && btnEl.disabled) return;
  if (btnEl) btnEl.disabled = true;
  if (msgEl) msgEl.textContent = '累積PDFを探しています…';
  if (linksEl) linksEl.innerHTML = '';
  // v0.7.35: 保存のたびにファイルIDが変わる方式になったため、キャッシュURLは使わず毎回取り直す
  const win = window.open('', '_blank');
  let url = '';
  let pdfUrl = '';
  try { pdfUrl = await getMeta('scorebookPdfUrl', ''); } catch (e) { /* 読めなくても取得へ進む */ }
  try {
    const res = await fetchScoreBook();
    if (res && res.exists && res.url) {
      url = res.url;
      await setMeta('scorebookPdfUrl', url);
    }
  } catch (e) { /* 取得できなければキャッシュURLで代替する */ }
  if (!url && pdfUrl) url = pdfUrl;
  if (url) {
    if (msgEl) msgEl.textContent = '';
    if (win) win.location.href = url;
    else if (linksEl) linksEl.innerHTML = `<p><a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener">📄 累積PDFを開く</a></p>`;
  } else {
    if (win) win.close();
    if (msgEl) msgEl.textContent = '累積PDFがまだありません。';
  }
  if (btnEl) btnEl.disabled = false;
}

// サブタブを切り替えて振り返り画面を表示する。opts.roundId がある場合は
// 該当ラウンドの詳細を直接開く（ホームのミニカードからの遷移用）。
export function goReviewTab(tab, opts = {}) {
  _tab = tab;
  _pendingRoundId = opts.roundId || null;
  _onShow();
}

export async function renderReview(root) {
  root.innerHTML = `
    <nav class="review-subtab">
      ${TABS.map(([id, label]) => `<button type="button" data-tab="${id}"${_tab === id ? ' class="active"' : ''}>${label}</button>`).join('')}
      <button type="button" id="review-pdf-btn">📄 累積PDF</button>
    </nav>
    <p id="review-pdf-msg"></p>
    <div id="review-pdf-links"></div>
    <div id="review-content"></div>`;
  root.querySelectorAll('[data-tab]').forEach(b =>
    b.addEventListener('click', () => { if (!b.disabled) goReviewTab(b.dataset.tab); }));
  const pdfBtn = root.querySelector('#review-pdf-btn');
  if (pdfBtn) pdfBtn.addEventListener('click', () => openCumulativePdf({
    msgEl: root.querySelector('#review-pdf-msg'),
    linksEl: root.querySelector('#review-pdf-links'),
    btnEl: pdfBtn,
  }));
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
