// MyGolf 起動・画面遷移・Service Worker 登録
import { openDb, getMeta, setMeta } from './db.js';
import { APP_VERSION } from './config.js';
import { getState, setState, loadCurrent, saveNow, scheduleSave, totals, toRoundRecord, clearCurrent, summarize, materializePartnerPars, holeOutState } from './state.js';
import { gasUrl, setGasUrl, pendingList, flushPending, queuePending, queueAppendBook, saveRoundNow, appendBookPage, saveBookPage, saveShareImage, fetchRounds, fetchNextGolfEvent, fetchBookAppendStatus } from './sync.js';
import { syncMaster, masterCount, getMembers, getPlayedCourses } from './master.js';
import { renderSetup, setSetupStartHandler } from './ui-setup.js';
import { renderHole, setHoleNavHandler, resetHoleModal } from './ui-hole.js';
import { calcTomodachi } from './game.js';
import { renderRestore, setRestoreHandler } from './ui-restore.js';
import { exportRoundJson } from './export.js';
import { generateArtifacts, tomoFromCalc } from './book.js';
import { renderReview, goReviewTab, setReviewShowHandler } from './review.js';
import { CHANGELOG } from './changelog.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const $ = sel => document.querySelector(sel);

function show(screen) {
  document.querySelectorAll('[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === screen));
  document.querySelectorAll('.screen').forEach(el => { el.style.display = 'none'; });
  const el = $(`#screen-${screen}`);
  if (el) el.style.display = '';
  if (screen === 'home') renderHome();
  if (screen === 'review') renderReview($('#review-body'));
  if (screen === 'hole') { resetHoleModal(); renderHole($('#screen-hole')); }
  if (screen === 'finish') renderFinish();
  if (screen === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

async function renderHome() {
  const s = getState();
  const [lastLocal, lastDraft, pending, mc, artifactJob] = await Promise.all([
    getMeta('lastLocalSave', ''),
    getMeta('lastDraftSave', ''),
    pendingList(),
    masterCount(),
    getMeta('pendingArtifact', null),
  ]);
  const sum = s ? summarize(s) : null;
  $('#home-body').innerHTML = `
    ${pending.length ? `<div class="card warn-card">
      <h3>⚠️ 保留が ${pending.length} 件あります</h3>
      <p>確定保存・累積PDF追加の送信待ちです。電波の良い場所で送信してください。</p>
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
      <div id="home-mini-slot"></div>
      <h3 class="home-section">記録・振り返り</h3>
      <div class="home-list">
        <button type="button" id="books-btn">📖 スコアブック</button>
        <button type="button" id="history-btn">🗂 過去のスコア</button>
        <button type="button" id="records-btn">📊 ラウンド記録</button>
      </div>
    </div>
    <div id="next-round-slot"></div>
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
    const out = await runArtifacts(artifactJob.record, artifactJob.tomo, {
      statusEl: $('#artifact-home-msg'),
      linksEl: $('#artifact-home-links'),
      onError: 'keep',
      onSuccess: 'clear-always',
    });
    if (out.errors.length) {
      artifactBtn.disabled = false;
    } else {
      artifactBtn.style.display = 'none';
    }
  });
  $('#new-btn').addEventListener('click', async () => { await renderSetup($('#screen-setup')); show('setup'); });
  $('#books-btn').addEventListener('click', () => goReviewTab('books'));
  $('#history-btn').addEventListener('click', () => goReviewTab('history'));
  $('#records-btn').addEventListener('click', () => goReviewTab('records'));
  // 直近ラウンドのミニカード（v0.7.50 Phase 1）。fetchRounds は renderHome の
  // Promise.all には含めない（失敗がホーム全体の描画を止めないようにするため）。
  // 取得失敗・0件時はいずれも表示しない（ホームの描画を壊さない）。
  (async () => {
    const slot = document.querySelector('#home-mini-slot');
    if (!slot) return;
    try {
      const rounds = await fetchRounds();
      const r = (rounds || [])[0];
      if (!r) return;
      slot.innerHTML = `<button type="button" class="home-mini" id="home-mini-btn">` +
        `<span class="home-mini-label">前回のラウンド</span>` +
        `<span class="home-mini-date">📅 ${esc(r.date || '')}</span>` +
        `<span class="home-mini-course">${esc(r.course_name || '')}</span>` +
        `<span class="home-mini-score">${r.score != null ? r.score : '—'}（パット ${r.putts != null ? r.putts : '—'}） ›</span></button>`;
      slot.querySelector('#home-mini-btn').addEventListener('click', () =>
        goReviewTab('history', { roundId: r.round_id }));
    } catch (e) { /* ミニカード無しでホームを表示する */ }
  })();
  // 「次回のラウンド」カード（v0.7.66）。カレンダーから次のゴルフ行事を1件表示する。
  // 取得失敗・予定なしのときはカードを出さない。タップでラウンド設定画面へ遷移し、
  // コース・日付・スタート時間を入力まで実施する（applySetupPreset）。
  (async () => {
    const slot = document.querySelector('#next-round-slot');
    if (!slot) return;
    let ev = null;
    try { ev = await fetchNextGolfEvent(); } catch (e) { /* カード無しでホームを表示する */ }
    if (!ev) return;
    const md = String(ev.date || '');
    const dateText = md.length >= 10 ? `${Number(md.slice(5, 7))}/${Number(md.slice(8, 10))}` : md;
    // 同伴者の提案（v0.7.68）：confirmed／fixed の名前を並べ、人数が分かれば未定分を添える
    const partnerNames = [...new Set((Array.isArray(ev.partners) ? ev.partners : [])
      .filter(p => p && (p.confidence === 'confirmed' || p.confidence === 'fixed') && p.name)
      .map(p => String(p.name).replace(/\s+/g, '')))];
    const restCount = ev.player_count ? ev.player_count - 1 - partnerNames.length : 0;
    const partnersLine = partnerNames.length
      ? `<span class="home-mini-score">同伴者：${esc(partnerNames.join('・'))}${restCount > 0 ? ` ほか${restCount}名未定` : ''}</span>`
      : '';
    slot.innerHTML = `<div class="card"><button type="button" class="home-mini" id="next-round-btn">` +
      `<span class="home-mini-date">⛳ 次回のラウンド ${esc(dateText)}${ev.start_time ? ` ${esc(ev.start_time)}スタート` : ''}</span>` +
      `<span class="home-mini-course">${esc(ev.course || '')}</span>` +
      partnersLine +
      `<span class="home-mini-score">タップしてラウンド設定へ ›</span></button></div>`;
    slot.querySelector('#next-round-btn').addEventListener('click', async () => {
      const root = $('#screen-setup');
      // v0.7.69：タップ時に次のラウンドを再取得する。ホーム描画時が GAS デプロイ前で
      // 古い ev（partners なし）だった場合でも、タップ時点の最新データで同伴者が入る。
      // 再取得に失敗した場合は描画時の ev で従来どおり遷移する（ネットワーク不良時でも設定画面へ行ける）。
      let latest = ev;
      try {
        const fresh = await fetchNextGolfEvent();
        if (fresh) latest = fresh;
      } catch (e) { /* フォールバック：描画時の ev を使う */ }
      await renderSetup(root, latest);
      show('setup');
    });
  })();
  const flush = $('#flush-btn');
  if (flush) flush.addEventListener('click', async () => {
    if (flush.disabled) return;
    flush.disabled = true;
    const results = await flushPending();
    const label = r => (r.kind === 'appendBook' ? '累積PDF追加' : '確定保存');
    alert(results.map(r => `${label(r)} ${r.round_id}: ${r.ok ? (r.duplicate ? '送信済み（重複なし）' : '送信完了') : '失敗 ' + (r.error || '')}`).join('\n') || '保留なし');
    renderHome();
  });
}

// 成果物生成（スコアブックPDF＋共有用画像）の共通処理。
// 呼び出し元の違いは options で吸収する。ボタン制御と duplicate 判定は呼び出し元に残す。
// v0.7.49 でホームの未作成カード／終了画面／保存完了画面の3箇所を1本化（挙動は変更なし）。
async function runArtifacts(record, tomo, {
  statusEl,           // 進捗・結果文言を出す要素（msg / status）
  linksEl,            // リンクを描画する要素
  errorSuffix = '',   // 終了画面のみ '（ホームからも再作成できます）'
  onError = 'keep',   // 'keep'（ホーム：pending を触らない）/ 'set-pending'（終了・保存完了）
  onSuccess = 'clear-if-same', // 'clear-always'（ホーム）/ 'clear-if-same'（終了・保存完了）
  pollAppend = false, // 保存完了画面のみ true：GAS 側の結合完了をポーリングする
}) {
  const out = await generateArtifacts(record, tomo,
    { appendBookPage, saveBookPage, saveShareImage },
    t => { if (statusEl) statusEl.textContent = t; });
  // 追加の依頼に失敗して1ページだけ保存できた場合は、結合を保留キューへ入れる。
  // ホームの保留カードから再試行できる（確定保存の保留と同じ仕組み）。
  if (out.appendPending) await queueAppendBook(out.appendPending);
  if (out.errors.length) {
    // v0.7.6: 作成に失敗したら材料を残し、ホームから再作成できるようにする（弱電波対策）
    if (onError === 'set-pending') await setMeta('pendingArtifact', { record, tomo });
  } else if (onSuccess === 'clear-always') {
    await setMeta('pendingArtifact', '');
  } else {
    const pendingJob = await getMeta('pendingArtifact', null);
    if (pendingJob && pendingJob.record && pendingJob.record.round_id === record.round_id) {
      await setMeta('pendingArtifact', '');
    }
  }
  const links = [];
  if (out.pageUrl) links.push(`<p><a class="btn-link" href="${esc(out.pageUrl)}" target="_blank" rel="noopener">📄 このラウンドの1ページPDF</a></p>`);
  if (out.bookUrl) links.push(`<p><a class="btn-link" href="${esc(out.bookUrl)}" target="_blank" rel="noopener">📄 累積PDFを開く</a></p>`);
  if (out.shareUrl) links.push(`<p><a class="btn-link" href="${esc(out.shareUrl)}" target="_blank" rel="noopener">🖼 共有用スコアカード画像</a></p>`);
  if (linksEl) linksEl.innerHTML = links.join('');
  if (statusEl) {
    statusEl.textContent = out.errors.length
      ? `一部作成できませんでした：${out.errors.join(' / ')}${errorSuffix}`
      : out.appendQueued
        ? 'スコアブックと共有用画像を作成しました。累積PDFへの追加を依頼しました（反映まで数分かかることがあります）。' +
          (out.warnings && out.warnings.length ? `（${out.warnings.join(' / ')}）` : '')
        : 'スコアブックと共有用画像を作成しました。' +
          (out.warnings && out.warnings.length ? `（${out.warnings.join(' / ')}）` : '');
  }
  // 保存完了画面のみ：GAS 側の結合が終わるまでポーリングし、終わったら
  // 累積PDFへのリンクを差し替えて表示する（最大3分）。
  if (pollAppend && out.appendQueued && out.roundId) {
    pollBookAppend(out.roundId, statusEl, linksEl);
  }
  return out;
}

// 累積PDFへの追加ジョブの完了をポーリングする（15秒間隔・最大12回）。
// done になったら累積PDFへのリンクを出し、URLをキャッシュする。
// 画面が変わったら（要素が DOM から外れたら）止める。
async function pollBookAppend(roundId, statusEl, linksEl) {
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 15000));
    if (statusEl && !statusEl.isConnected) return;
    let st = null;
    try { st = await fetchBookAppendStatus(roundId); } catch (e) { /* 次の回で再試行する */ }
    if (!st || !st.exists) continue;
    if (st.status === 'done' && st.pdfUrl) {
      await setMeta('scorebookPdfUrl', st.pdfUrl);
      if (linksEl && linksEl.isConnected) {
        linksEl.innerHTML += `<p><a class="btn-link" href="${esc(st.pdfUrl)}" target="_blank" rel="noopener">📄 累積PDFを開く</a></p>`;
      }
      if (statusEl && statusEl.isConnected) {
        statusEl.textContent = `スコアブックと共有用画像を作成しました。累積PDFへ追加しました（全${st.pages}ページ）。`;
      }
      return;
    }
    if (st.status === 'failed') {
      if (statusEl && statusEl.isConnected) {
        statusEl.textContent += ' 累積PDFへの追加に失敗しました。ホームの保留から再試行できます。';
      }
      return;
    }
  }
}

function renderFinish() {
  const s = getState();
  const root = $('#finish-body');
  if (!s) { root.innerHTML = '<p>進行中のラウンドがありません。</p>'; return; }
  // ホール確定を押していないホールの同伴者スコア（未入力=0）をパーで実体化してから表示・保存する
  materializePartnerPars(s);
  scheduleSave();
  const t = totals(s);
  // 未入力ホールガード（v0.7.57 Phase 2＋v0.7.58 F2）：本人スコアが0のホールと、
  // スコアはあるがホールアウトしていないホールがある間は確定保存へ進めない
  const missing = [];
  const openHoles = [];
  for (let h = 0; h < 18; h++) {
    if (!(s.scores[h] > 0)) missing.push(h + 1);
    else if (holeOutState(s, h) === 'open') openHoles.push(h + 1);
  }
  const hasGap = missing.length + openHoles.length > 0;
  root.innerHTML = `
    <div class="card">
      <h3>${esc(s.course_name)}（${esc(s.date)}）</h3>
      ${hasGap ? `<div class="warn-card">
        <h3>⚠️ 未入力のホールがあります</h3>
        ${missing.length ? `<p>未入力のホールが ${missing.length}ホールあります。入力してから確定保存してください。</p>
        <div class="missing-holes">${missing.map(h => `<button type="button" data-missing-hole="${h}">${h}H</button>`).join('')}</div>` : ''}
        ${openHoles.length ? `<p>パット未入力のホールが ${openHoles.length}ホールあります。ホールアウトを確認してから確定保存してください。</p>
        <div class="missing-holes">${openHoles.map(h => `<button type="button" data-missing-hole="${h}">${h}H（パット）</button>`).join('')}</div>` : ''}
        <p><button type="button" id="save-anyway-btn">未入力のまま保存する</button></p>
      </div>` : ''}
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
      <button type="button" class="primary" id="save-round-btn" ${hasGap ? 'disabled' : ''}>確定保存する</button>
      <button type="button" id="export-btn">JSON書き出し</button>
      <button type="button" id="back-hole-btn">ホール入力に戻る</button>
      <button type="button" id="make-book-btn">スコアブックを作成</button>
      <p class="hint">保存済みラウンド（復元したラウンドなど）のスコアブック／共有用画像を作成します。すでに作成済みの場合は押さないでください（ページが重複します）。</p>
      <p id="make-book-msg"></p>
      <div id="make-book-links"></div>
      <p id="finish-msg"></p>
    </div>`;
  // 未入力ホールへのジャンプ（タップでそのホールへ移動する）
  root.querySelectorAll('[data-missing-hole]').forEach(btn => {
    btn.addEventListener('click', async () => {
      s.currentHole = Number(btn.dataset.missingHole);
      await saveNow().catch(() => {});
      show('hole');
    });
  });
  // 迂回導線：confirm 付きで未入力のまま保存する（雨天中断などのため）。件数は両群を反映する
  const saveBtn = $('#save-round-btn');
  const anywayBtn = $('#save-anyway-btn');
  if (anywayBtn && saveBtn) anywayBtn.addEventListener('click', () => {
    const parts = [];
    if (missing.length) parts.push(`未入力 ${missing.length}ホール`);
    if (openHoles.length) parts.push(`パット未入力 ${openHoles.length}ホール`);
    if (!confirm(`${parts.join('・')}があります。このまま確定保存しますか？`)) return;
    saveBtn.disabled = false;
    saveBtn.click();
  });
  $('#back-hole-btn').addEventListener('click', () => show('hole'));
  $('#export-btn').addEventListener('click', () => exportRoundJson(s));
  $('#make-book-btn').addEventListener('click', async ev => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const record = toRoundRecord(s);
    const tomoCalc = calcTomodachi(s);
    const npByHole = {};
    if (s.game && s.game.nearpin) {
      Object.entries(s.game.nearpin).forEach(([h, n]) => { npByHole[Number(String(h).replace('H', ''))] = n; });
    }
    const tomo = tomoCalc ? tomoFromCalc(tomoCalc, s.game ? s.game.order : null, npByHole) : null;
    const out = await runArtifacts(record, tomo, {
      statusEl: $('#make-book-msg'),
      linksEl: $('#make-book-links'),
      errorSuffix: '（ホームからも再作成できます）',
      onError: 'set-pending',
      onSuccess: 'clear-if-same',
    });
    if (out.errors.length) btn.disabled = false;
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
  await runArtifacts(record, tomo, {
    statusEl: $('#artifact-status'),
    linksEl: $('#artifact-links'),
    onError: 'set-pending',
    onSuccess: 'clear-if-same',
    pollAppend: true,
  });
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
      <h3>復元</h3>
      <p class="hint">進行中のラウンドを端末内・クラウド下書きから復元します。</p>
      <button type="button" id="restore-open-btn">復元画面を開く</button>
    </div>
    <div class="card">
      <h3>ストレージ</h3>
      <p>使用量（目安）：${usage}</p>
    </div>`;
  $('#restore-open-btn').addEventListener('click', async () => {
    await renderRestore($('#screen-restore'));
    show('restore');
  });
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


function openChangelog() {
  if (document.querySelector('#changelog-overlay')) return;
  const ov = document.createElement('div');
  ov.className = 'modal-overlay';
  ov.id = 'changelog-overlay';
  ov.innerHTML = `<div class="modal-box"><h3>変更履歴</h3>` +
    `<p class="cl-update-top"><button type="button" id="update-check-btn">更新を確認</button></p>` +
    `<p id="update-check-msg"></p>` +
    CHANGELOG.map(([v, d, notes]) =>
      `<div class="cl-ver">v${esc(v)} <span class="cl-date">${esc(d)}</span></div><ul class="cl-list">` +
      notes.map(n => `<li>${esc(n)}</li>`).join('') + `</ul>`).join('') +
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

  setReviewShowHandler(() => show('review'));
  setSetupStartHandler(() => show('hole'));
  setHoleNavHandler(screen => show(screen));
  setRestoreHandler(() => show('hole'));

  document.querySelectorAll('[data-nav]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const target = btn.dataset.nav;
      if (target === 'setup') await renderSetup($('#screen-setup'));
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
