// MyGolf 起動・画面遷移・Service Worker 登録
import { openDb, getMeta, setMeta } from './db.js';
import { APP_VERSION, ROUND_RECORDS_URL } from './config.js';
import { getState, setState, loadCurrent, saveNow, scheduleSave, totals, toRoundRecord, clearCurrent, summarize, materializePartnerPars } from './state.js';
import { gasUrl, setGasUrl, pendingList, flushPending, queuePending, saveRoundNow, fetchScoreBook, saveScorebookPdf, saveShareImage, fetchRounds, fetchRound } from './sync.js';
import { syncMaster, masterCount, getMembers, getPlayedCourses } from './master.js';
import { renderSetup, setSetupStartHandler } from './ui-setup.js';
import { renderHole, setHoleNavHandler, resetHoleModal } from './ui-hole.js';
import { calcTomodachi } from './game.js';
import { renderRestore, setRestoreHandler } from './ui-restore.js';
import { exportRoundJson } from './export.js';
import { generateArtifacts, tomoFromCalc, rebuildScoreBook } from './book.js';
import { renderBooks } from './books.js';
import { renderHistory } from './history.js';
import { renderRecords, setRecordsSheetHandler } from './records.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const $ = sel => document.querySelector(sel);

/**
 * PWAからGoogleスプレッドシートをOS別に最適な方法で開く
 * @param {string} rawUrl - 元のスプレッドシートURL
 * @param {Object} [options]
 * @param {'view'|'preview'|'app'} [options.mode='view'] - 'view': htmlview(推奨), 'preview': preview, 'app': アプリ起動
 * @param {boolean} [options.keepGid=true] - 特定タブ(gid)を維持するか（グラフシート等でエラーになる場合はfalse）
 */
function openGoogleSheet(rawUrl, options = {}) {
  const { mode = 'view', keepGid = true } = options;

  // 1. URLからスプレッドシートIDとgidを抽出
  const idMatch = rawUrl.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (!idMatch) {
    // 想定外のURL形式ならそのまま新規タブで開く
    window.open(rawUrl, '_blank', 'noopener,noreferrer');
    return;
  }
  const sheetId = idMatch[1];
  const gidMatch = rawUrl.match(/gid=(\d+)/);
  const gid = keepGid && gidMatch ? gidMatch[1] : null;
  const gidHash = gid ? `#gid=${gid}` : '';

  // 2. OS判別（iPadOSのデスクトップUAにも対応）
  const ua = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isMobile = isIOS || isAndroid;

  // 3. PC（Mac/Windows）は通常の編集画面を新しいタブで開く
  if (!isMobile) {
    const pcUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/edit${gidHash}`;
    window.open(pcUrl, '_blank', 'noopener,noreferrer');
    return;
  }

  // 4. モバイル端末の分岐
  if (mode === 'app') {
    // アプリ起動モード
    const editUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/edit${gidHash}`;
    if (isIOS) {
      // iOS: URLスキームでGoogleスプレッドシートアプリを直接起動
      window.location.href = `googlesheets://${editUrl}`;
    } else {
      // Android: 通常のHTTPSリンクを外部で開くとOS側でアプリにルーティングされる
      window.open(editUrl, '_blank', 'noopener,noreferrer');
    }
    return;
  }

  // 5. モバイル閲覧モード
  if (isAndroid) {
    // AndroidのPWAから window.open すると埋め込みブラウザ (Custom Tab) で開き、
    // Canvasタブが「埋め込みサイトでは利用不可」になるため、intent で Chrome 本体を開く。
    const editPath = `/spreadsheets/d/${sheetId}/edit${gid ? `?gid=${gid}` : ''}`;
    const fallback = encodeURIComponent(
      `https://docs.google.com/spreadsheets/d/${sheetId}/htmlview${gidHash}`);
    window.location.href =
      `intent://docs.google.com${editPath}#Intent;scheme=https;` +
      `package=com.android.chrome;S.browser_fallback_url=${fallback};end`;
    return;
  }
  if (isIOS && mode === 'view') {
    // htmlview は読み取り専用で、フィルターやタブ移動が使えないため編集画面で開く
    const editUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/edit${gidHash}`;
    window.open(editUrl, '_blank', 'noopener,noreferrer');
    return;
  }
  const viewPath = mode === 'preview' ? 'preview' : 'htmlview';
  const mobileUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/${viewPath}${gidHash}`;
  window.open(mobileUrl, '_blank', 'noopener,noreferrer');
}

function show(screen) {
  document.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === screen));
  document.querySelectorAll('.screen').forEach(el => { el.style.display = 'none'; });
  const el = $(`#screen-${screen}`);
  if (el) el.style.display = '';
  if (screen === 'home') renderHome();
  if (screen === 'books') renderBooks($('#books-body'));
  if (screen === 'history') renderHistory($('#history-body'));
  if (screen === 'records') renderRecords($('#records-body'));
  if (screen === 'hole') { resetHoleModal(); renderHole($('#screen-hole')); }
  if (screen === 'finish') renderFinish();
  if (screen === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

async function renderHome() {
  const s = getState();
  const [lastLocal, lastDraft, pending, mc, artifactJob, pdfUrlInit] = await Promise.all([
    getMeta('lastLocalSave', ''),
    getMeta('lastDraftSave', ''),
    pendingList(),
    masterCount(),
    getMeta('pendingArtifact', null),
    getMeta('scorebookPdfUrl', ''),
  ]);
  let pdfUrl = pdfUrlInit;
  const sum = s ? summarize(s) : null;
  $('#home-body').innerHTML = `
    ${pending.length ? `<div class="card warn-card">
      <h3>⚠️ 確定保存の保留が ${pending.length} 件あります</h3>
      <p>電波の良い場所で送信してください。</p>
      <button type="button" class="primary" id="flush-btn">保留を送信する</button>
    </div>` : ''}
    ${sum ? `<div class="card resume">
      <h3>進行中のラウンド</h3>
      <p>${esc(sum.course_name)}（${esc(sum.date)}）/ 現在 ${sum.currentHole}H / 入力済み ${sum.playedHoles}H / スコア計 ${sum.scoreSoFar}</p>
      <button type="button" class="primary" id="resume-btn">再開する</button>
      <button type="button" id="discard-btn">破棄する</button>
    </div>` : ''}
    ${artifactJob && artifactJob.record ? `<div class="card">
      <h3>スコアブック未作成のラウンド</h3>
      <p>${esc(artifactJob.record.course_name)}（${esc(artifactJob.record.date)}）のスコアブック／共有用画像が未作成です。電波の良い場所で作成してください。</p>
      <button type="button" class="primary" id="artifact-btn">スコアブックを作成する</button>
      <p id="artifact-home-msg"></p>
      <div id="artifact-home-links"></div>
    </div>` : ''}
    <div class="card">
      <button type="button" class="primary big" id="new-btn">新規ラウンド</button>
      <h3 class="home-section">記録・振り返り</h3>
      <div class="home-grid">
        <button type="button" id="books-btn">📖 スコアブック</button>
        <button type="button" id="book-pdf-btn">📄 累積PDF</button>
        <button type="button" id="history-btn">🗂 過去のスコア</button>
        <button type="button" id="records-btn">📊 ラウンド記録</button>
      </div>
      <p id="book-pdf-msg"></p>
      <div id="book-pdf-links"></div>
      <p><button type="button" id="book-rebuild-btn">📚 累積PDFを作り直す</button></p>
    </div>
    <p class="home-foot">ローカル保存: ${esc(lastLocal || '—')} / クラウド: ${esc(lastDraft || '—')} / マスタ: ${mc} 件</p>`;
  const resume = $('#resume-btn');
  if (resume) resume.addEventListener('click', () => show('hole'));
  const discard = $('#discard-btn');
  if (discard) discard.addEventListener('click', async () => {
    if (confirm('進行中のラウンドを破棄しますか？')) { await clearCurrent(); renderHome(); }
  });
  const artifactBtn = $('#artifact-btn');
  if (artifactBtn) artifactBtn.addEventListener('click', async () => {
    if (artifactBtn.disabled) return;
    artifactBtn.disabled = true;
    const msg = $('#artifact-home-msg');
    const linksEl = $('#artifact-home-links');
    const out = await generateArtifacts(artifactJob.record, artifactJob.tomo,
      { fetchScoreBook, saveScorebookPdf, saveShareImage },
      t => { if (msg) msg.textContent = t; });
    if (out.errors.length) {
      if (msg) msg.textContent = `一部作成できませんでした：${out.errors.join(' / ')}`;
      artifactBtn.disabled = false;
    } else {
      await setMeta('pendingArtifact', '');
      const links = [];
      if (out.bookUrl) links.push(`<p><a class="btn-link" href="${esc(out.bookUrl)}" target="_blank" rel="noopener">📖 スコアブックPDF</a></p>`);
      if (out.shareUrl) links.push(`<p><a class="btn-link" href="${esc(out.shareUrl)}" target="_blank" rel="noopener">🖼 共有用スコアカード画像</a></p>`);
      if (linksEl) linksEl.innerHTML = links.join('');
      if (msg) msg.textContent = 'スコアブックと共有用画像を作成しました。' +
        (out.warnings && out.warnings.length ? `（${out.warnings.join(' / ')}）` : '');
      artifactBtn.style.display = 'none';
    }
  });
  $('#new-btn').addEventListener('click', async () => { await renderSetup($('#screen-setup')); show('setup'); });
  $('#books-btn').addEventListener('click', () => show('books'));
  $('#history-btn').addEventListener('click', () => show('history'));
  $('#records-btn').addEventListener('click', () => show('records'));
  const bookPdfBtn = $('#book-pdf-btn');
  if (bookPdfBtn) bookPdfBtn.addEventListener('click', async () => {
    if (bookPdfBtn.disabled) return;
    const msg = $('#book-pdf-msg');
    // v0.7.35: 保存のたびにファイルIDが変わる方式になったため、キャッシュURLは使わず毎回取り直す
    bookPdfBtn.disabled = true;
    if (msg) msg.textContent = '累積PDFを探しています…';
    // 非同期取得後の window.open はポップアップブロックされやすいため、先に空タブを開いて遷移させる
    const win = window.open('', '_blank');
    let url = '';
    try {
      const res = await fetchScoreBook();
      if (res && res.exists && res.url) {
        url = res.url;
        await setMeta('scorebookPdfUrl', url);
      }
    } catch (e) { /* 取得できなければキャッシュURLで代替する */ }
    if (!url && pdfUrl) url = pdfUrl;
    if (url) {
      pdfUrl = url;
      if (msg) msg.textContent = '';
      if (win) win.location.href = url;
      else {
        const linksEl = $('#book-pdf-links');
        if (linksEl) linksEl.innerHTML = `<p><a class="btn-link" href="${esc(url)}" target="_blank" rel="noopener">📄 累積PDFを開く</a></p>`;
      }
      bookPdfBtn.disabled = false;
    } else {
      if (win) win.close();
      if (msg) msg.textContent = '累積PDFがまだありません。';
      bookPdfBtn.disabled = false;
    }
  });
  const rebuildBtn = $('#book-rebuild-btn');
  if (rebuildBtn) rebuildBtn.addEventListener('click', async () => {
    if (rebuildBtn.disabled) return;
    if (!confirm('累積PDFを作り直します。MyGolfで記録したラウンドのページをすべて再生成し、マイスコア時代のページ（176ページ）を引き継いで1つのPDFに再構成します。数分かかることがあります。実行しますか？')) return;
    rebuildBtn.disabled = true;
    const msg = $('#book-pdf-msg');
    try {
      const res = await rebuildScoreBook(
        { fetchRounds, fetchRound, fetchScoreBook, saveScorebookPdf },
        { calcTomodachi },
        t => { if (msg) msg.textContent = t; });
      if (res.pdfUrl) {
        pdfUrl = res.pdfUrl;
        await setMeta('scorebookPdfUrl', res.pdfUrl);
        const linksEl = $('#book-pdf-links');
        if (linksEl) linksEl.innerHTML = `<p><a class="btn-link" href="${esc(res.pdfUrl)}" target="_blank" rel="noopener">📄 累積PDFを開く</a></p>`;
      }
      if (msg) msg.textContent = `作り直しが完了しました（全${res.pages}ページ：MyGolf ${res.appCount}ページ＋マイスコア ${res.pages - res.appCount}ページ）。`;
    } catch (e) {
      if (msg) msg.textContent = `作り直しに失敗しました：${e.message || e}`;
    } finally {
      rebuildBtn.disabled = false;
    }
  });
  const flush = $('#flush-btn');
  if (flush) flush.addEventListener('click', async () => {
    if (flush.disabled) return;
    flush.disabled = true;
    const results = await flushPending();
    alert(results.map(r => `${r.round_id}: ${r.ok ? (r.duplicate ? '送信済み（重複なし）' : '送信完了') : '失敗 ' + (r.error || '')}`).join('\n') || '保留なし');
    renderHome();
  });
}

function renderFinish() {
  const s = getState();
  const root = $('#finish-body');
  if (!s) { root.innerHTML = '<p>進行中のラウンドがありません。</p>'; return; }
  // ホール確定を押していないホールの同伴者スコア（未入力=0）をパーで実体化してから表示・保存する
  materializePartnerPars(s);
  scheduleSave();
  const t = totals(s);
  root.innerHTML = `
    <div class="card">
      <h3>${esc(s.course_name)}（${esc(s.date)}）</h3>
      <table class="score-table">
        <tr><th></th><th>OUT</th><th>IN</th><th>合計</th><th>パット</th></tr>
        <tr><td>本人</td><td>${t.out_score}</td><td>${t.in_score}</td><td>${t.score}</td><td>${t.putts}</td></tr>
        ${s.partners.map(p => {
          const sc = p.scores, pt = p.putts;
          const sum = (a, f, u) => a.slice(f, u).reduce((x, y) => x + (y || 0), 0);
          return `<tr><td>${esc(p.name)}</td><td>${sum(sc, 0, 9)}</td><td>${sum(sc, 9, 18)}</td><td>${sum(sc, 0, 18)}</td><td>${pt.every(v => v == null) ? '—' : sum(pt, 0, 18)}</td></tr>`;
        }).join('')}
      </table>
      <p>OB ${t.ob} / ペナ ${t.pen} / バンカー ${t.bunker} / FWキープ率 ${t.fw_rate}%</p>
      ${(() => { const tomo = calcTomodachi(s); return tomo ? `<p>🤝 トモダチ：${tomo.players.map((n, ix) => `${esc(n)} ${tomo.totals[ix] > 0 ? '+' : ''}${tomo.totals[ix]}pt`).join(' ／ ')}</p>` : ''; })()}
      <button type="button" class="primary" id="save-round-btn">確定保存する</button>
      <button type="button" id="export-btn">JSON書き出し</button>
      <button type="button" id="back-hole-btn">ホール入力に戻る</button>
      <button type="button" id="make-book-btn">スコアブックを作成</button>
      <p class="hint">保存済みラウンド（復元したラウンドなど）のスコアブック／共有用画像を作成します。すでに作成済みの場合は押さないでください（ページが重複します）。</p>
      <p id="make-book-msg"></p>
      <div id="make-book-links"></div>
      <p id="finish-msg"></p>
    </div>`;
  $('#back-hole-btn').addEventListener('click', () => show('hole'));
  $('#export-btn').addEventListener('click', () => exportRoundJson(s));
  $('#make-book-btn').addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const msg = $('#make-book-msg');
    const record = toRoundRecord(s);
    const tomoCalc = calcTomodachi(s);
    const npByHole = {};
    if (s.game && s.game.nearpin) {
      Object.entries(s.game.nearpin).forEach(([h, n]) => { npByHole[Number(String(h).replace('H', ''))] = n; });
    }
    const tomo = tomoCalc ? tomoFromCalc(tomoCalc, s.game ? s.game.order : null, npByHole) : null;
    const out = await generateArtifacts(record, tomo,
      { fetchScoreBook, saveScorebookPdf, saveShareImage },
      t => { if (msg) msg.textContent = t; });
    if (out.errors.length) {
      await setMeta('pendingArtifact', { record, tomo });
      if (msg) msg.textContent = `一部作成できませんでした：${out.errors.join(' / ')}（ホームからも再作成できます）`;
      btn.disabled = false;
    } else {
      const pendingJob = await getMeta('pendingArtifact', null);
      if (pendingJob && pendingJob.record && pendingJob.record.round_id === record.round_id) {
        await setMeta('pendingArtifact', '');
      }
      const links = [];
      if (out.bookUrl) links.push(`<p><a class="btn-link" href="${esc(out.bookUrl)}" target="_blank" rel="noopener">📖 スコアブックPDF</a></p>`);
      if (out.shareUrl) links.push(`<p><a class="btn-link" href="${esc(out.shareUrl)}" target="_blank" rel="noopener">🖼 共有用スコアカード画像</a></p>`);
      $('#make-book-links').innerHTML = links.join('');
      if (msg) msg.textContent = 'スコアブックと共有用画像を作成しました。' +
        (out.warnings && out.warnings.length ? `（${out.warnings.join(' / ')}）` : '');
    }
  });
  $('#save-round-btn').addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true; // 弱電波下での連打による二重送信を防ぐ
    const msg = $('#finish-msg');
    const record = toRoundRecord(s);
    // 生成物（スコアブック／共有画像）は保存成功後に state が消える前に材料を捕捉しておく
    const tomoCalc = calcTomodachi(s);
    const npByHole = {};
    if (s.game && s.game.nearpin) {
      Object.entries(s.game.nearpin).forEach(([h, n]) => { npByHole[Number(String(h).replace('H', ''))] = n; });
    }
    const tomo = tomoCalc ? tomoFromCalc(tomoCalc, s.game ? s.game.order : null, npByHole) : null;
    try {
      const data = await saveRoundNow(record);
      await clearCurrent();
      renderSaved(record, tomo, !!data.duplicate);
    } catch (err) {
      await queuePending(record);
      msg.textContent = `送信できませんでした。保留キューに入れました（ホームから再送できます）：${err.message || err}`;
      btn.disabled = false;
    }
  });
}

// 確定保存の完了画面：スコアブックPDFと共有用画像を生成し、リンクを出す
async function renderSaved(record, tomo, duplicate) {
  const root = $('#finish-body');
  root.innerHTML = `
    <div class="card">
      <h3>保存完了</h3>
      <p>${esc(record.course_name)}（${esc(record.date)}）を${duplicate ? '保存済みでした（二重登録なし）' : '確定保存しました'}。</p>
      <p id="artifact-status">${duplicate ? 'すでに保存済みのラウンドのため、スコアブックへの追記はスキップしました。' : 'スコアブックと共有用画像を作成しています…'}</p>
      <div id="artifact-links"></div>
      <button type="button" class="primary" id="saved-home-btn">ホームへ</button>
    </div>`;
  $('#saved-home-btn').addEventListener('click', () => show('home'));
  if (duplicate) return;
  const statusEl = $('#artifact-status');
  const linksEl = $('#artifact-links');
  const out = await generateArtifacts(record, tomo,
    { fetchScoreBook, saveScorebookPdf, saveShareImage },
    t => { if (statusEl) statusEl.textContent = t; });
  if (out.bookUrl) await setMeta('scorebookPdfUrl', out.bookUrl);
  // v0.7.6: 作成に失敗したら材料を残し、ホームから再作成できるようにする（弱電波対策）
  if (out.errors.length) {
    await setMeta('pendingArtifact', { record, tomo });
  } else {
    const pendingJob = await getMeta('pendingArtifact', null);
    if (pendingJob && pendingJob.record && pendingJob.record.round_id === record.round_id) {
      await setMeta('pendingArtifact', '');
    }
  }
  const links = [];
  if (out.bookUrl) links.push(`<p><a class="btn-link" href="${esc(out.bookUrl)}" target="_blank" rel="noopener">📖 スコアブックPDF</a></p>`);
  if (out.shareUrl) links.push(`<p><a class="btn-link" href="${esc(out.shareUrl)}" target="_blank" rel="noopener">🖼 共有用スコアカード画像</a></p>`);
  if (linksEl) linksEl.innerHTML = links.join('');
  if (statusEl) {
    statusEl.textContent = out.errors.length
      ? `一部作成できませんでした：${out.errors.join(' / ')}`
      : 'スコアブックと共有用画像を作成しました。' +
        (out.warnings && out.warnings.length ? `（${out.warnings.join(' / ')}）` : '');
  }
}

async function renderSettings() {
  const root = $('#settings-body');
  const url = await gasUrl();
  let usage = '—';
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      usage = `${Math.round((est.usage || 0) / 1024)} KB / ${Math.round((est.quota || 0) / 1024 / 1024)} MB`;
    }
  } catch (e) { /* ignore */ }
  root.innerHTML = `
    <div class="card">
      <h3>GAS URL</h3>
      <input type="url" id="gas-url" value="${esc(url)}" placeholder="https://script.google.com/macros/s/.../exec">
      <button type="button" id="gas-save">保存</button>
      <p class="hint">MyGolf_DB に紐づく GAS のウェブアプリ URL。未設定でもローカル保存だけで使えます。</p>
    </div>
    <div class="card">
      <h3>コースマスタ</h3>
      <p id="master-count">コース現在 ${await masterCount()} 件 / メンバー ${(await getMembers()).length} 名 / プレー済み ${(await getPlayedCourses()).length} コース</p>
      <button type="button" id="master-sync">マスタ同期</button>
      <p id="master-msg"></p>
    </div>
    <div class="card">
      <h3>ストレージ</h3>
      <p>使用量（目安）：${usage}</p>
    </div>`;
  $('#gas-save').addEventListener('click', async () => { await setGasUrl($('#gas-url').value); alert('保存しました'); });
  $('#master-sync').addEventListener('click', async () => {
    const msg = $('#master-msg');
    msg.textContent = '同期中…';
    try {
      const n = await syncMaster();
      const playedMerged = (await getPlayedCourses()).length; // 名寄せ後の件数で表示を統一する
      msg.textContent = `コース ${n.courses} 件 / メンバー ${n.members} 名 / プレー済み ${playedMerged} コースを同期しました。`;
      const mc = document.querySelector('#master-count');
      if (mc) mc.textContent = `コース現在 ${n.courses} 件 / メンバー ${n.members} 名 / プレー済み ${playedMerged} コース`;
    } catch (err) {
      msg.textContent = `失敗：${err.message || err}`;
    }
  });
}

// 変更履歴（バージョン表示ボタンのモーダル用。新しい順）
const CHANGELOG = [
  ['0.7.48', '2026-12-13', ['「過去のスコア」の詳細画面に「共有用画像を作成」ボタンを追加：確認・終了画面を通らずに共有用画像だけを作れるようにした（PDFには触れない）']],
  ['0.7.47', '2026-12-13', ['「クラブ別」の飛距離集計から、ペナルティ／OBのショットと10yd未満の誤検出を除外するようにした（スコアブックと同じ規則。ShotDistancesシートにpen/ob列を追加し、投入時にMyGolfの打記録と突き合わせて付ける）']],
  ['0.7.46', '2026-12-12', ['共有用スコアカード画像と前半シェア画像の形式を PNG から JPEG に変更した（LINE 内で画像として表示されないため）']],
  ['0.7.45', '2026-12-11', ['トモダチのキャリーオーバー表示を修正：引き分けホールは次のホールの勝ち組がそのホールも勝ちとして、点数を引き分けホール自体に付けるようにした（従来は次のホールに合算して表示していたため、7ptのような数値や全員0のホールが出ていた）。合計ポイントは変わらない']],
  ['0.7.44', '2026-12-09', ['「クラブ別」で、飛距離を計算しない番手（ウェッジと、対象が5打未満のクラブ）を表に表示しないようにした']],
  ['0.7.43', '2026-12-09', ['「クラブ別」の飛距離集計にルールを追加：外れ値（中央値の60%未満・140%超）を除いて平均・最大を出し、対象が5打未満のクラブは平均・最大を表示しないようにした。あわせて集計の対象数を列に追加した', 'ウェッジ（50°・54°・58°）は短く打つショットが大半のため、飛距離集計の対象外にした（本数と最終使用は従来どおり表示）']],
  ['0.7.42', '2026-12-08', ['スワイプ移動の判定を修正：スコア表などを横スクロールしている最中の指の動きでは、前後のラウンドへ切り替わらないようにした（スクロールが実際に動いた場合は切り替えない。端まで来た状態から新たにスワイプしたときだけ切り替わる）', 'スコアブック表示中と「過去のスコア」の詳細に、前後のラウンドへ移動する ◀ ▶ ボタンを追加した（先頭・末尾では押せない表示になる）']],
  ['0.7.41', '2026-12-08', ['スコアブック表示中と「過去のスコア」の詳細で、左右スワイプで前後のラウンドへ移動できるようにした（左スワイプ＝次、右スワイプ＝前。一覧の並び順どおり。スコア表が横にスクロールできる間はそちらが優先される）', '「過去のスコア」の詳細とスコアブックPDFにFW（ティーショットの方向）を追加：全18ホール（パー3含む）を ○＝キープ、←左、→右、↓手前、↑奥、記録なしは「−」の記号で表示する']],
  ['0.7.40', '2026-12-06', ['スコアブック一覧の重複を修正：同じラウンドのスコアブックが複数の場所に置かれている場合に2件表示されていたのを、日付で1件にまとめるようにした（コース名付きの表示を優先）']],
  ['0.7.39', '2026-12-06', ['「クラブ別」コーナーに飛距離の平均・最大を追加：Garmin で記録したショットを取り込んだラウンドから、クラブごとに平均(yd)と最大(yd)を集計して表示する（同定・推定できたショットのみ。取り込み済みラウンドから順次表示）']],
  ['0.7.38', '2026-12-06', ['ラウンド記録の上部メニュー（リボン）を画面上部に固定し、どのコーナーを開いていても常時表示されるようにした', '「クラブ別」コーナーを追加：クラブごとの使用本数と最終使用日を、期間・コース・同伴者の絞り込みに連動して表示する（ショット記録から集計。飛距離は MyGolf の記録に含まれていないため表示されません）']],
  ['0.7.37', '2026-11-30', ['ラウンド記録の各コーナー（年別・コース別・同伴者別・分析）をアコーディオン式にした：見出しをタップすると開閉でき、上部のメニュー（年別・コース別・同伴者別・分析）からも各コーナーを開いて移動できる。縦スクロールの負担を減らすための変更']],
  ['0.7.36', '2026-11-30', ['ラウンド記録を改善：コースの絞り込みをラウンド数の多い順にし、件数も表示。平均パットが異常な値になる不具合と、9ホールだけの記録がベストスコアに混ざる問題を修正（後者はGASの更新も必要）。コース選択欄が画面からはみ出す問題も直した', '「分析」コーナーを追加：スコア帯の分布、年別の平均パット、ベスト3を表示。クラブ別の分析は今後ここに追加していく', 'プレイング4（プレ4）をOBとして数えるよう変更した（打数の計算は従来どおり+2打）']],
  ['0.7.35', '2026-11-29', ['累積PDFが壊れる事故の真因（サーバー側でPDFを保存する方法の問題）を修正しました。あわせて「累積PDF」ボタンが古いファイルを開くことがないよう、毎回最新のファイルを開くようにしました ※サーバー側の修正にはGASの差し替えと再デプロイが必要です']],
  ['0.7.34', '2026-11-29', ['ニアピンを2〜3人でも記録できるようにした：パー3のホールで獲得者を選べ、スコアブックにも掲載される（ポイント計算は4人のトモダチのみで、少人数では付けない）', '「ラウンド記録」をアプリ内表示に変更：期間・コース・同伴者で絞り込みでき、平均スコアやベスト、年別・コース別・同伴者別の集計をアプリ内で完結して見られるようにした。スプレッドシート版は記録画面内のボタンから開ける（同伴者別の表示にはGASの更新が必要）']],
  ['0.7.32', '2026-11-29', ['ホール入力画面に打順番号を表示：同伴者は名前の先頭、本人は「スコア」の前に、そのホールの打順（1〜4番）をバッジで表示する。4人のときはトモダチのローテーション（前ホールまでのスコア順）、4人以外は設定時の打順を全ホール共通で使う', '「前半をシェア」を追加：前半9ホールの入力が全員分そろうと、ホール入力画面にボタンが出て、前半のスコアカード画像（スコア表・本人のパット・ニアピン・トモダチのホール別ポイント）を作成してそのまま共有できる', 'ホールメモ欄の初期表示を3行分の高さにした。入力済みメモが1行で切れて読めない問題への対策']],
  ['0.7.31', '2026-11-26', ['Android（Pixel）で全画面のスクロールができなくなる事象への対策。横スクロール防止の指定（overflow-x: hidden）が Android Chrome でページ全体のスクロールを止めてしまうため、スクロールを妨げない clip 指定に切り替えた']],
  ['0.7.30', '2026-11-26', ['コース選択が確定した時点で、検索欄のキーボードを明示的に閉じるよう修正した。Android（Pixel）でコース検索のあとにキーボードを閉じる際の表示崩れにより、スクロールや入力ができなくなる事象への対策。プレー済みコースをプルダウンから選んだ場合も同じ処理を通る']],
  ['0.7.29', '2026-11-23', ['ホーム画面を刷新：復元ボタン（タブバーと重複）を削除し、新規ラウンドの下に「記録・振り返り」4ボタンを2×2グリッドで配置。「スコアブックPDF」は「累積PDF」に改称し、常に同じボタンから開くよう統一した。保存ステータスは最下部の1行表示に圧縮し、確定保存の保留があるときだけ上部に警告カードを出すようにした']],
  ['0.7.28', '2026-11-22', ['「ラウンド記録」ボタン：iPhoneでも編集画面で開くよう変更した。閲覧用表示（htmlview）は読み取り専用で、フィルターやタブ移動が使えないため']],
  ['0.7.27', '2026-11-22', ['「ラウンド記録」ボタンの飛び先をサマリーに戻した。CanvasダッシュボードはMacで見る専用にした']],
  ['0.7.26', '2026-11-22', ['「ラウンド記録」ボタン：Androidでは埋め込みブラウザでCanvasが表示できないため、Chrome本体で開くよう変更した']],
  ['0.7.25', '2026-11-22', ['「ラウンド記録」ボタンの開き方をOS別に最適化。スマホでは閲覧用（htmlview）で開き、Canvasダッシュボードが開けない問題を回避した']],
  ['0.7.24', '2026-11-22', ['「ラウンド記録」ボタンのリンク先を、スプレッドシートのCanvasダッシュボード（ゴルフラウンド分析ダッシュボード）に直接開くよう変更した']],
  ['0.7.23', '2026-11-22', ['過去のスコア：トモダチ結果が出ていなかったのを修正。移行ラウンドは保存済みポイントを、MyGolfのラウンドは打順とスコアから再計算して表示する']],
  ['0.7.22', '2026-11-22', ['過去のスコア：詳細にトモダチ結果（ホール別ポイント）を追加した']],
  ['0.7.21', '2026-11-22', ['iPhone上部のモヤ対策：モヤの出ないライフログと設定を比べ、不足していたステータスバーの表示指定（標準）を追加した']],
  ['0.7.20', '2026-11-22', ['iPhone上部のモヤはiOS側の表示として受け入れ、対策を打ち切った。前回入れた画面外側の濃緑は、短い画面に濃緑の空白が出るため取りやめ、地色を本文とそろえた']],
  ['0.7.19', '2026-11-22', ['iPhoneのホーム画面アイコンから開いたときに画面いっぱいに表示されるよう、全画面表示の宣言を追加。起動時の背景色も緑に合わせた']],
  ['0.7.18', '2026-11-22', ['iPhoneで画面の上がモヤっと白み、下に白い帯が出る問題に対応。ステータスバーまわりと画面の外側の地色を、ヘッダーと同じ緑にした']],
  ['0.7.17', '2026-11-21', ['v0.7.16のステータスバー透過指定を取り消し、モヤのなかった表示に戻した']],
  ['0.7.16', '2026-11-21', ['iPhoneで画面上部（時刻や電池の表示まわり）にかかっていた白いモヤを解消。ヘッダーの緑をステータスバーの領域まで広げた']],
  ['0.7.15', '2026-11-21', ['「ラウンド記録」ボタンのリンク先を、スペースからスプレッドシート版（年別・コース別・同伴者別・トモダチ集計）に切り替えた']],
  ['0.7.14', '2026-11-21', ['ホームに「ラウンド記録」ボタンを追加。期間別集計・同伴者別・トモダチの分析スペースを開けるようにした']],
  ['0.7.13', '2026-11-20', ['過去のスコア：FWキープ率の表示を修正（ホール別データから算出）。OB・ペナ・バンカーを合計ではなくホール別の行で表示するようにした']],
  ['0.7.12', '2026-11-20', ['「過去のスコア」を追加。保存済みラウンドの一覧から、ホール別のスコアカードを閲覧できるようにした（GAS側の更新も必要）']],
  ['0.7.11', '2026-11-20', ['ホームのスコアブックPDFを、リンクが分かっている場合は最初からリンク表示にして1タップで開けるようにした']],
  ['0.7.10', '2026-11-20', ['変更履歴に「更新を確認」ボタンを追加。更新バナーが出ないときでも、手動で最新版を確認して更新できるようにした']],
  ['0.7.9', '2026-11-20', ['ホームに「スコアブックPDF」ボタンを追加。累積スコアブック（新しいラウンドが先頭）をいつでも開けるようにした']],
  ['0.7.8', '2026-11-20', ['既存のスコアブックPDFが壊れていて読めない場合に、行き詰まらず新規に作り直すよう修正']],
  ['0.7.7', '2026-11-20', ['終了画面に「スコアブックを作成」ボタンを追加。保存済み・復元したラウンドでもスコアブックと共有用画像を作成できるようにした']],
  ['0.7.6', '2026-11-20', ['スコアブック作成の通信リトライを強化（弱電波で失敗しにくく）。作成に失敗したラウンドは、ホームから後で作成し直せるようにした']],
  ['0.7.5', '2026-11-20', ['スコアブック（衛星写真つき）をホームのボタンから開けるようにした。ファイルの置き場所はGoogleドライブのまま']],
  ['0.7.4', '2026-11-19', ['iPhone（ホーム画面アプリ）で画面上部がステータスバーに重なり、更新バナーなどが押せない問題を修正']],
  ['0.7.3', '2026-11-19', ['結果ボタン（◯・左・右など）を青系に色分けし、番手と見分けやすくした', '復元タブのアイコンを📥に変更']],
  ['0.7.2', '2026-11-18', ['バージョン表示をボタンにし、タップでこの変更履歴を開けるようにした']],
  ['0.7.1', '2026-11-18', ['下タブバーを濃緑バー＋アイコンに変更し、開いているタブに琥珀色のラインを表示']],
  ['0.7.0', '2026-11-18', ['デザインB（グリーン基調）：全体の色遣いとボタンの見た目を見直し。PTは緑、PT外は琥珀色に色分け']],
  ['0.6.9', '2026-11-17', ['ゴールデンレイクスのハーフ自動決定（オレンジ→グリーン）を登録', 'Par変更をホール画面のヘッダー内へ移し、設定画面をコンパクトに']],
  ['0.6.8', '2026-11-17', ['ホール画面でParを当日変更できるようにした']],
  ['0.6.7', '2026-11-17', ['後半ハーフの手動選択を残し、検索に出ないコースをその場で新規追加できるようにした']],
  ['0.6.6', '2026-11-17', ['ハーフ選択を連動（前半を選ぶと後半の候補を自動調整）']],
  ['0.6.5', '2026-11-16', ['アプリ更新フローを修正し、新バージョンが確実に反映されるようにした']],
  ['0.6.4', '2026-11-16', ['Android Chromeの文字自動拡大を無効化']],
  ['0.6.3', '2026-11-16', ['アプリ内バージョンチェックと「新しいバージョンがあります」バナーを追加']],
  ['0.6.2', '2026-11-16', ['クラブに「PT外」を追加（グリーン外のパター用。パット数はPTのみ集計）']],
  ['0.6.1', '2026-11-16', ['長いコース名でヘッダーの表示が重なる問題を修正']],
  ['0.6.0', '2026-11-16', ['確定保存時にスコアブックPDFと共有用画像を生成するようにした']],
  ['0.5.2', '2026-11-15', ['本番運用に合わせた文言の整備']],
  ['0.5.1', '2026-11-15', ['ホール確定時の保存順序を厳密化するなど、安定性の修正']],
  ['0.5.0', '2026-11-15', ['レビュー指摘の修正（保存の競合、同伴者スコアのパー補完、マスタ同期の原子化）']],
  ['0.4.9', '2026-11-15', ['プレー済みコースの名前解決を修正']],
  ['0.4.8', '2026-11-15', ['ホール選択でメモのあるホールが分かるようにした。マスカブルアイコン対応']],
  ['0.4.7', '2026-11-15', ['攻略メモのあるホールをホール選択に表示']],
  ['0.4.6', '2026-11-15', ['プレー済みコースを名前で解決するよう修正']],
  ['0.4.5', '2026-11-15', ['プレー済みコースをプルダウン化。ホール名をボタン化']],
  ['0.4.4', '2026-11-15', ['プレー済みコースを折りたたみ表示・プレー回数順に']],
  ['0.4.3', '2026-11-15', ['ダブルタップズームを無効化。ホール名タップでホール選択モーダル']],
  ['0.4.2', '2026-11-15', ['同伴者スコアの初期値をパーに。速報バーをタップでモーダル表示に']],
  ['0.4.1', '2026-11-15', ['ショット結果ボタンの整理。トモダチバーを1行表示に']],
  ['0.4.0', '2026-11-15', ['攻略メモ、ショットへのOB／プレ4／ペナルティ／バンカー付記、スコアカード表示を追加']],
  ['0.3.6', '2026-11-15', ['ラウンド設定をラウンド中にも変更できるようにした']],
  ['0.3.5', '2026-11-15', ['タブバーの高さに合わせた表示位置の調整']],
  ['0.3.4', '2026-11-15', ['設定タブに現在の設定を表示。アプリアイコンの整備']],
  ['0.3.3', '2026-11-15', ['ホール画面を圧縮し、スコア／トモダチをモーダル表示に']],
  ['0.3.2', '2026-11-15', ['クラブ一覧を本人の13本＋PT外の構成に固定']],
  ['0.3.1', '2026-11-15', ['ティーとグリーンの選択を分離']],
  ['0.3.0', '2026-11-15', ['ショット単位の記録方式に刷新。プレー済みコース一覧、打順表示、トモダチ自動計算']],
  ['0.2.0', '2026-11-15', ['ヘッダーにバージョン表示。同伴者（メンバー）選択を追加']],
  ['0.1.0', '2026-11-15', ['初版：ホール入力、ローカル保存とクラウド同期の土台']],
];

function openChangelog() {
  if (document.querySelector('#changelog-overlay')) return;
  const ov = document.createElement('div');
  ov.className = 'modal-overlay';
  ov.id = 'changelog-overlay';
  ov.innerHTML = `<div class="modal-box"><h3>変更履歴</h3>` +
    CHANGELOG.map(([v, d, notes]) =>
      `<div class="cl-ver">v${esc(v)} <span class="cl-date">${esc(d)}</span></div><ul class="cl-list">` +
      notes.map(n => `<li>${esc(n)}</li>`).join('') + `</ul>`).join('') +
    `<p><button type="button" id="update-check-btn">更新を確認</button></p>` +
    `<p id="update-check-msg"></p>` +
    `<button type="button" class="primary modal-close">閉じる</button></div>`;
  ov.addEventListener('click', e => { if (e.target === ov || e.target.closest('.modal-close')) ov.remove(); });
  document.body.appendChild(ov);
  const btn = ov.querySelector('#update-check-btn');
  const msg = ov.querySelector('#update-check-msg');
  let pendingVersion = null;
  btn.addEventListener('click', async () => {
    if (pendingVersion) { applyUpdate(); return; }
    btn.disabled = true;
    msg.textContent = '確認中…';
    const r = await checkForUpdate(true);
    btn.disabled = false;
    if (r.status === 'newer') {
      pendingVersion = r.version;
      msg.textContent = `新しいバージョン v${r.version} があります`;
      btn.textContent = '更新する';
    } else if (r.status === 'latest') {
      msg.textContent = `最新です（v${APP_VERSION}）`;
    } else {
      msg.textContent = '確認できませんでした（通信状態を確認してください）';
    }
  });
}

// バージョン確認：PWA は再開時にページを読み直さないため、サーバーの version.json と
// 明示的に比べないと更新に気づけない。新しければバナーを出し、タップで更新する。
let lastVersionCheck = 0;
async function checkForUpdate(force = false) {
  const now = Date.now();
  if (!force && now - lastVersionCheck < 10 * 60 * 1000) return { status: 'throttled' };
  lastVersionCheck = now;
  try {
    const res = await fetch('./version.json', { cache: 'no-store' });
    if (!res.ok) return { status: 'error' };
    const data = await res.json();
    if (data.version && data.version !== APP_VERSION) {
      // 新 SW のインストールを先に走らせておく（「更新する」を押した時点で waiting にしておく）
      navigator.serviceWorker.getRegistration().then(r => { if (r) r.update().catch(() => {}); }).catch(() => {});
      showUpdateBanner(data.version);
      return { status: 'newer', version: data.version };
    }
    return { status: 'latest' };
  } catch (_) { /* オフライン時は何もしない */
    return { status: 'error' };
  }
}
function showUpdateBanner(v) {
  if ($('#update-banner')) return;
  const bar = document.createElement('div');
  bar.id = 'update-banner';
  bar.className = 'banner';
  bar.innerHTML = `新しいバージョン v${esc(v)} があります <button type="button" id="update-apply" class="small">更新する</button>`;
  document.body.prepend(bar);
  $('#update-apply').addEventListener('click', applyUpdate);
}
async function applyUpdate() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg) {
      let reloaded = false;
      const reloadOnce = () => { if (!reloaded) { reloaded = true; location.reload(); } };
      navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
      await reg.update().catch(() => {});
      const sw = reg.waiting || reg.installing;
      if (sw) {
        // インストール完了（waiting 化）を待ってから有効化する。即チェックすると
        // まだ installing で waiting が無く、古い版のまま再読み込みしてしまう。
        const target = reg.waiting || sw;
        if (target.state === 'installed') {
          target.postMessage('SKIP_WAITING');
        } else {
          target.addEventListener('statechange', () => {
            if (target.state === 'installed') target.postMessage('SKIP_WAITING');
          });
        }
        setTimeout(reloadOnce, 6000); // 切り替わらない場合の保険
        return;
      }
    }
  } catch (_) { /* そのまま再読み込みする */ }
  location.reload();
}

async function init() {
  const verEl = document.querySelector('#app-version');
  if (verEl) { verEl.textContent = 'v' + APP_VERSION; verEl.addEventListener('click', openChangelog); }
  await openDb();
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }
  const cur = await loadCurrent();
  if (cur) setState(cur);

  setSetupStartHandler(() => show('hole'));
  setHoleNavHandler(screen => show(screen));
  setRestoreHandler(() => show('hole'));
  setRecordsSheetHandler(() => openGoogleSheet(ROUND_RECORDS_URL));

  document.querySelectorAll('[data-nav]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.nav;
      if (target === 'setup') await renderSetup($('#screen-setup'));
      if (target === 'restore') await renderRestore($('#screen-restore'));
      show(target);
    });
  });

  // 保存ステータスのバナー（失敗は出し続ける）
  const banner = $('#save-banner');
  window.addEventListener('mygolf-save-status', e => {
    if (e.detail.ok) { banner.style.display = 'none'; }
    else { banner.style.display = ''; banner.textContent = `⚠️ ローカル保存に失敗しています：${e.detail.error}`; }
  });
  const saveStatus = $('#save-status');
  window.addEventListener('mygolf-save-status', e => {
    if (e.detail.ok) saveStatus.textContent = `保存済み ${new Date(e.detail.at).toLocaleTimeString('ja-JP')}`;
  });
  window.addEventListener('mygolf-draft-status', e => {
    if (e.detail.ok) saveStatus.textContent = `下書き保存済み ${new Date(e.detail.at).toLocaleTimeString('ja-JP')}`;
  });

  // ホール移動・非表示・終了時に即時フラッシュ
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow().catch(() => {}); });
  window.addEventListener('pagehide', () => { saveNow().catch(() => {}); });

  // Service Worker：新バージョンは自動で有効化しない（ラウンド中の差し替え防止）
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  checkForUpdate();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });

  show('home');
}

init();
