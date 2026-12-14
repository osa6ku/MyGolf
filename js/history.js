// 過去のスコア：保存済みラウンドの一覧と、読み取り専用のスコアカード表示。
// データは GAS の getRounds / getRound から取得する（閲覧専用、現在のラウンドには触らない）。
import { fetchRounds, fetchRound, saveShareImage } from './sync.js';
import { buildBookData, createShareImage, createShareImageBlob, uploadShareImage, tomoFromCalc } from './book.js';
import { openBookByDate } from './books.js';
import { calcTomodachi } from './game.js';
import { attachSwipeNav } from './swipe.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ショット列のマーカーを含むショット全体を色付きspanにする（v0.7.54。v0.7.53はマーカー部分だけだったが、
// 実機で色が見えにくい／見えないとの指摘を受け、ショット全体に広げた）。
// esc済みの文字列を「 → 」で分割し、マーカーを含むショットだけをspanで囲む。区切り文字はショット内に現れない。
// 色はスコアブックのホール見出しバッジに合わせる：ペナ＝橙 #e67e22、OB・プレ4＝赤 #c02828、バンカー＝金 #b59a55
// （2026-12-14決定。優先度は赤＞橙＞金。プレ4はOBと同じ扱い）。
const colorShotMarkers = s => s.split(' → ').map(shot => {
  const cls = shot.includes('（OB）') ? 'shot-ob'
    : shot.includes('（プレ4）') ? 'shot-pre4'
    : shot.includes('（ペナ）') ? 'shot-pen'
    : shot.includes('（バンカー）') ? 'shot-bk' : null;
  return cls ? `<span class="${cls}">${shot}</span>` : shot;
}).join(' → ');

let _listCache = null;
// 一覧フィルタ（モジュール変数で保持し、詳細→戻りで復元する。records.js の _filters と同じ方式）
let _histFilters = { year: '', course: '' };
let _filteredList = null; // フィルタ適用後の並び（前後移動・スワイプはこの中で行う）
let _listScrollY = 0; // 詳細へ遷移する直前の一覧スクロール位置

export async function renderHistory(root) {
  if (_listCache) { renderList(root, _listCache); return; }
  root.innerHTML = '<div class="card"><p>読み込み中…</p></div>';
  try {
    _listCache = await fetchRounds();
    renderList(root, _listCache);
  } catch (e) {
    root.innerHTML = `<div class="card"><h3>過去のスコア</h3>` +
      `<p class="warn">一覧を取得できませんでした：${esc(e.message || e)}</p>` +
      `<p class="hint">GAS 側に getRounds / getRound の追加が反映されていないと取得できません。</p></div>`;
  }
}

function applyHistFilters(rounds) {
  return (rounds || []).filter(r =>
    (!_histFilters.year || String(r.date || '').startsWith(_histFilters.year)) &&
    (!_histFilters.course || r.course_name === _histFilters.course));
}

function histOptionsHtml(values, current, allLabel) {
  return `<option value="">${allLabel}</option>` +
    values.map(v => {
      const val = typeof v === 'object' ? v.value : v;
      const label = typeof v === 'object' ? v.label : v;
      return `<option value="${esc(val)}" ${val === current ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');
}

function renderList(root, rounds) {
  const all = rounds || [];
  if (!all.length) {
    root.innerHTML = `<div class="card"><h3>過去のスコア</h3><p>まだラウンド記録がありません。</p></div>`;
    return;
  }
  const years = [...new Set(all.map(r => String(r.date || '').slice(0, 4)).filter(Boolean))].sort().reverse();
  const courseCounts = new Map();
  for (const r of all) {
    const c = r.course_name || '';
    if (c) courseCounts.set(c, (courseCounts.get(c) || 0) + 1);
  }
  const courses = [...courseCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'));
  // フィルタ選択肢が消えた場合はリセットする（records.js と同じ方式）
  if (_histFilters.year && !years.includes(_histFilters.year)) _histFilters.year = '';
  if (_histFilters.course && !courseCounts.has(_histFilters.course)) _histFilters.course = '';
  _filteredList = applyHistFilters(all);
  const total = all.length;
  const shown = _filteredList.length;
  root.innerHTML = `<div class="card"><h3>過去のスコア（${shown}件／全${total}件）</h3>` +
    `<div class="hist-filters">` +
    `<label>年 <select id="hist-f-year">${histOptionsHtml(years, _histFilters.year, 'すべて')}</select></label>` +
    `<label>コース <select id="hist-f-course">${histOptionsHtml(courses.map(([c, n]) => ({ value: c, label: `${c}（${n}）` })), _histFilters.course, 'すべて')}</select></label>` +
    `</div>` +
    `<p class="hint">タップでスコアカードを表示します。</p>` +
    (shown ? '' : '<p class="hint">この条件のラウンドはありません。</p>') +
    `</div><div id="hist-list"></div>`;
  const listEl = root.querySelector('#hist-list');
  for (const r of _filteredList) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'book-item';
    b.innerHTML = `<span class="book-date">${esc(r.date)}</span>` +
      `<span class="book-course">${esc(r.course_name)}</span>` +
      `<span class="book-meta">スコア ${r.score ?? '—'}${r.putts != null ? ` / パット ${r.putts}` : ''}</span>`;
    b.addEventListener('click', () => { _listScrollY = window.scrollY; renderDetail(root, r.round_id); });
    listEl.appendChild(b);
  }
  const onFilter = e => {
    if (e.target.id === 'hist-f-year') _histFilters.year = e.target.value;
    else _histFilters.course = e.target.value;
    renderList(root, all);
    window.scrollTo(0, 0); // フィルタ変更時は一覧を先頭から表示する
  };
  root.querySelector('#hist-f-year').addEventListener('change', onFilter);
  root.querySelector('#hist-f-course').addEventListener('change', onFilter);
}

// 一覧へ戻る（フィルタ状態はモジュール変数のため残る。遷移前のスクロール位置も復元する）
function backToList(root) {
  renderList(root, _listCache || []);
  window.scrollTo(0, _listScrollY || 0);
}

// 指定ラウンドの詳細を直接開く（ホームのミニカードからの遷移用）
export async function openHistoryDetail(root, roundId) {
  if (!_listCache) {
    root.innerHTML = '<div class="card"><p>読み込み中…</p></div>';
    try {
      _listCache = await fetchRounds();
    } catch (e) {
      root.innerHTML = `<div class="card"><h3>過去のスコア</h3>` +
        `<p class="warn">一覧を取得できませんでした：${esc(e.message || e)}</p></div>`;
      return;
    }
  }
  if (!_filteredList) _filteredList = _listCache;
  renderDetail(root, roundId);
}


function sumRange(arr, from, to) {
  let s = 0, any = false;
  for (let i = from; i <= to; i++) {
    if (arr[i] != null) { s += arr[i]; any = true; }
  }
  return any ? s : null;
}

const cell = v => (v == null ? '—' : v);

function parseJsonField(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return fallback; }
  }
  return v;
}

// 保存済みラウンドのトモダチ結果を用意する。
// 移行ラウンドは game_json にポイントが保存済みなのでそれを使い、
// MyGolf のラウンド（打順とニアピンだけが保存される）はスコアから再計算する。
function tomoForRecord(rec, d) {
  const game = parseJsonField(rec.game_json, null);
  if (!game) return null;
  if (Array.isArray(game.my_points)) {
    const pp = game.partner_points || {};
    const rows = [{ name: '桑木修', pts: game.my_points, total: game.my_total_points ?? null }];
    for (const p of d.partners) {
      const e = pp[p.name];
      if (e && Array.isArray(e.points)) rows.push({ name: p.name, pts: e.points, total: e.total ?? null });
    }
    return rows.length === 4 ? { rows } : null;
  }
  if (game.initial_order) {
    const order = String(game.initial_order).split(',')
      .map(x => x.trim()).filter(Boolean)
      .map(x => { const m = x.match(/^\d+\s*[:：]\s*(.+)$/); return m ? m[1].trim() : x; });
    const npObj = {};
    Object.entries(d.nearpin || {}).forEach(([h, n]) => { npObj['H' + h] = n; });
    const hj = parseJsonField(rec.holes_json, {}) || {};
    const calc = calcTomodachi({
      scores: hj.scores || [],
      pars: hj.pars || [],
      partners: d.partners.map(p => ({ name: p.name, scores: p.scores || [] })),
      game: { order, nearpin: npObj },
    });
    return calc ? tomoFromCalc(calc, order, d.nearpin) : null;
  }
  return null;
}

function scoreRow(label, values, pars, isScore) {
  const tds = [];
  for (let half = 0; half < 2; half++) {
    for (let i = half * 9; i < half * 9 + 9; i++) {
      let cls = '';
      if (isScore && values[i] != null && pars[i] != null) {
        if (values[i] < pars[i]) cls = ' class="sc-under"';
        else if (values[i] >= pars[i] + 2) cls = ' class="sc-over2"';
      }
      tds.push(`<td${cls}>${cell(values[i])}</td>`);
    }
    tds.push(`<td class="sc-sub">${cell(sumRange(values, half * 9, half * 9 + 8))}</td>`);
  }
  const total = sumRange(values, 0, 17);
  return `<tr><td class="sc-name">${esc(label)}</td>${tds.join('')}<td class="sc-total">${cell(total)}</td></tr>`;
}

// FW行：全18ホール（パー3含む）を ScoreBook 標準形式の記号で出す（v0.7.41）。
// 記号への変換は book.js の buildBookData（d.fw）が済ませてある。集計列は標準形式と同じく空欄。
function fwRow(syms) {
  const tds = [];
  for (let half = 0; half < 2; half++) {
    for (let i = half * 9; i < half * 9 + 9; i++) {
      tds.push(`<td>${esc((syms && syms[i]) || '−')}</td>`);
    }
    tds.push('<td class="sc-sub"></td>');
  }
  return `<tr><td class="sc-name">FW</td>${tds.join('')}<td class="sc-total"></td></tr>`;
}

// OB・ペナ・バンカー用：あったホールだけ数字を出し、0は空白にする（どこで起きたかを見るための表）。
// その種別が1件も無いラウンドでは行自体を出さない。
// 数字に統一パレットの色を付ける（2026-12-14決定：OB＝赤 #c02828、ペナ＝橙 #e67e22、バンカー＝金 #b59a55）。
// プレ4はOBと同じ扱いのため別行なし（ob配列にプレ4が含まれる）。
function troubleRow(label, values) {
  const total = sumRange(values, 0, 17);
  if (total == null || total === 0) return '';
  const color = label === 'OB' ? '#c02828' : label === 'ペナ' ? '#e67e22' : label === 'バンカー' ? '#b59a55' : '';
  const td = v => `<td${v && color ? ` style="color:${color};font-weight:700"` : ''}>${v ? v : ''}</td>`;
  const tds = [];
  for (let half = 0; half < 2; half++) {
    for (let i = half * 9; i < half * 9 + 9; i++) {
      tds.push(td(values[i]));
    }
    const sub = sumRange(values, half * 9, half * 9 + 8);
    tds.push(`<td class="sc-sub"${sub && color ? ` style="color:${color};font-weight:700"` : ''}>${sub ? sub : ''}</td>`);
  }
  return `<tr><td class="sc-name">${esc(label)}</td>${tds.join('')}<td class="sc-total"${color ? ` style="color:${color}"` : ''}>${total}</td></tr>`;
}


// その場シェア（v0.7.50）：Web Share API（files）に対応していれば共有シートを開き、
// 成功後は裏で Drive へも保存する。キャンセル（AbortError）は何もしない。
// 非対応・その他の失敗時は従来どおり Drive 保存＋リンク表示へフォールバックする。
// PDF には一切触れない。
async function shareScorecard(rec, d, btn, msgEl, linksEl) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    if (msgEl) msgEl.textContent = '';
    if (linksEl) linksEl.innerHTML = '';
    const { blob, bytes, fileName } = await createShareImageBlob(rec, d.tomo);
    const file = new File([blob], fileName, { type: 'image/jpeg' });
    if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'スコアカード' });
        // 共有成功：裏で Drive へも保存する（共有自体は済んでいるため失敗は hint だけにする）
        if (msgEl) msgEl.textContent = '共有シートを開きました。Driveへも保存しています…';
        try {
          const up = await uploadShareImage(bytes, fileName, { saveShareImage });
          if (up.shareUrl) {
            if (linksEl) linksEl.innerHTML =
              `<p><a class="btn-link" href="${esc(up.shareUrl)}" target="_blank" rel="noopener">🖼 共有用スコアカード画像</a></p>`;
            if (msgEl) msgEl.textContent = '共有用画像を作成しました。';
          } else if (msgEl) {
            msgEl.textContent = '共有はできましたが、Driveへの保存に失敗しました。';
          }
        } catch (e) {
          if (msgEl) msgEl.textContent = '共有はできましたが、Driveへの保存に失敗しました。';
        }
        return;
      } catch (e) {
        // AbortError（ユーザーが共有シートを閉じた）だけは何もしない
        if (e && e.name === 'AbortError') return;
        // その他の失敗（NotAllowedError 等）はフォールバックへ進む
      }
    }
    // フォールバック：従来どおり Drive 保存＋リンク表示
    const out = await createShareImage(rec, d.tomo, { saveShareImage },
      t => { if (msgEl) msgEl.textContent = t; });
    if (out.errors.length) {
      if (msgEl) msgEl.textContent = `作成できませんでした：${out.errors.join(' / ')}`;
    } else {
      if (linksEl && out.shareUrl) linksEl.innerHTML =
        `<p><a class="btn-link" href="${esc(out.shareUrl)}" target="_blank" rel="noopener">🖼 共有用スコアカード画像</a></p>`;
      if (msgEl) msgEl.textContent = '共有用画像を作成しました。';
    }
  } catch (e) {
    if (msgEl) msgEl.textContent = `作成できませんでした：${e.message || e}`;
  } finally {
    btn.disabled = false;
  }
}

async function renderDetail(root, id) {
  root.innerHTML = '<div class="card"><p>読み込み中…</p></div>';
  try {
    const rec = await fetchRound(id);
    if (!rec) throw new Error('ラウンドが見つかりません');
    const d = buildBookData(rec, null);
    d.tomo = tomoForRecord(rec, d);
    const head = ['', ...Array.from({ length: 9 }, (_, i) => i + 1), 'OUT',
      ...Array.from({ length: 9 }, (_, i) => i + 10), 'IN', '計'];
    const headRow = head.map((h, i) =>
      `<th${i === 0 ? ' class="sc-name"' : ''}>${h}</th>`).join('');
    const rows = [
      scoreRow('Par', d.pars, d.pars, false),
      scoreRow('本人', d.selfScores, d.pars, true),
      scoreRow('パット', d.selfPutts, d.pars, false),
      fwRow(d.fw),
      troubleRow('OB', d.ob || []),
      troubleRow('ペナ', d.pen || []),
      troubleRow('バンカー', d.bunker || []),
      ...d.partners.map(p => scoreRow(p.name, p.scores, d.pars, true)),
    ].join('');
    // FWキープ率は holes_json.fw から数える。保存済み fw_rate は本アプリ分が「%値（41.7）」で
    // 旧表示は ×100 して 4170% になっていた。移行ラウンドでは保存値が 0 のこともあり信用しない。
    // fw が無いラウンドのみ、保存値を桁（1以下なら割合、それ以上なら%値）で吸収して使う。
    const hj = typeof rec.holes_json === 'string'
      ? JSON.parse(rec.holes_json || '{}') : (rec.holes_json || {});
    let fwKeep = 0, fwTotal = 0;
    (hj.fw || []).forEach(v => {
      if (v && v !== '-') { fwTotal++; if (v === 'K') fwKeep++; }
    });
    let stats = '';
    if (fwTotal) {
      stats = `FWキープ率 ${(fwKeep / fwTotal * 100).toFixed(1)}%（${fwKeep}/${fwTotal}）`;
    } else if (rec.fw_rate != null) {
      const pct = rec.fw_rate <= 1 ? rec.fw_rate * 100 : rec.fw_rate;
      stats = `FWキープ率 ${pct.toFixed(1)}%`;
    }
    const np = Object.entries(d.nearpin || {})
      .map(([h, n]) => `H${h}: ${n}`).join('、');
    // トモダチ結果（4人そろい、計算できたラウンドのみ d.tomo が入る）
    const tomoHtml = (d.tomo && d.tomo.rows && d.tomo.rows.length)
      ? `<h4>トモダチ結果</h4><div style="overflow-x:auto"><table class="scorecard"><tr>${headRow}</tr>${
          d.tomo.rows.map(r => scoreRow(r.name, r.pts, d.pars, false)).join('')}</table></div>`
      : '';
    // メモはそのまま表示（チップ化しない）。ショット列とメモを2段に分け、「メモ」ラベルを付ける。
    const memos = (d.holeLines || [])
      .map((l, i) => {
        if (!l.memo && !l.shots) return '';
        const shotsLine = `<p>H${i + 1}：${colorShotMarkers(esc(l.shots))}</p>`;
        const memoLine = l.memo ? `<p class="hist-memo"><span>メモ</span> ${esc(l.memo)}</p>` : '';
        return shotsLine + memoLine;
      })
      .filter(Boolean).join('');
    // 一覧内での位置（前後ボタンとスワイプ移動で使う。v0.7.42 でボタンを追加）
    // フィルタ適用時はフィルタ済み一覧の中で移動する（v0.7.50）
    const list = (_filteredList && _filteredList.length) ? _filteredList : (_listCache || []);
    const idx = list.findIndex(r => r.round_id === id);
    const navBtns = idx >= 0 ? `
        <span class="hist-nav">
          <button type="button" id="hist-prev" aria-label="前のラウンド"${idx <= 0 ? ' disabled' : ''}>◀</button>
          <button type="button" id="hist-next" aria-label="次のラウンド"${idx >= list.length - 1 ? ' disabled' : ''}>▶</button>
        </span>` : '';
    root.innerHTML = `
      <div class="card">
        <div class="hist-sticky">
          <button type="button" id="hist-back">← 一覧</button>
          <button type="button" class="hist-share" id="hist-share-btn">🖼 共有画像</button>
          <button type="button" id="hist-book-btn" aria-label="スコアブックを開く">📖</button>${navBtns}
        </div>
        <p id="hist-share-msg"></p>
        <div id="hist-share-links"></div>
        <h3>${esc(d.courseName)}</h3>
        <p>${esc(d.date)} / ティー ${esc(d.tee)} / グリーン ${esc(d.green)} / ${esc(d.weather)}・風 ${esc(d.wind)}</p>
        ${stats ? `<p>${esc(stats)}</p>` : ''}
        ${np ? `<p>ニアピン：${esc(np)}</p>` : ''}
        <div style="overflow-x:auto">
          <table class="scorecard"><tr>${headRow}</tr>${rows}</table>
        </div>
        ${tomoHtml}
        ${memos ? `<h4>ホールメモ</h4>${memos}` : ''}
        <button type="button" id="make-share-btn">共有用画像を作成</button>
        <p id="make-share-msg"></p>
        <div id="make-share-links"></div>
      </div>`;
    root.querySelector('#hist-back').addEventListener('click', () => backToList(root));
    // 共有用画像だけを作成する（v0.7.48）。PDF には一切触れない。
    // 上部 sticky バーの 🖼 と下部ボタンで shareScorecard を共用する（v0.7.50）。
    const stickyShareBtn = root.querySelector('#hist-share-btn');
    if (stickyShareBtn) stickyShareBtn.addEventListener('click', () => shareScorecard(rec, d, stickyShareBtn,
      root.querySelector('#hist-share-msg'), root.querySelector('#hist-share-links')));
    const shareBtn = root.querySelector('#make-share-btn');
    if (shareBtn) shareBtn.addEventListener('click', () => shareScorecard(rec, d, shareBtn,
      root.querySelector('#make-share-msg'), root.querySelector('#make-share-links')));
    // 同じラウンドのスコアブックへ飛ぶ（v0.7.50）
    const bookBtn = root.querySelector('#hist-book-btn');
    if (bookBtn) bookBtn.addEventListener('click', async () => {
      if (bookBtn.disabled) return;
      bookBtn.disabled = true;
      const msgEl = root.querySelector('#hist-share-msg');
      if (msgEl) msgEl.textContent = 'スコアブックを探しています…';
      try {
        const found = await openBookByDate(d.date);
        if (msgEl) msgEl.textContent = found ? '' : 'この日のスコアブックはまだありません。';
      } catch (e) {
        if (msgEl) msgEl.textContent = `スコアブックを開けませんでした：${e.message || e}`;
      } finally {
        bookBtn.disabled = false;
      }
    });
    // 前後ボタン（◀ ▶）でもスワイプと同じ移動をする（v0.7.42）
    const prevBtn = root.querySelector('#hist-prev');
    if (prevBtn && idx > 0) prevBtn.addEventListener('click', () => renderDetail(root, list[idx - 1].round_id));
    const nextBtn = root.querySelector('#hist-next');
    if (nextBtn && idx >= 0 && idx < list.length - 1) nextBtn.addEventListener('click', () => renderDetail(root, list[idx + 1].round_id));
    // 左右スワイプで一覧の並び順どおり前後のラウンドへ移動する（v0.7.41）。
    // スコア表が横スクロールできる間はそちらが優先される（swipe.js 側で判定）。
    const card = root.querySelector('.card');
    if (idx >= 0 && card) {
      attachSwipeNav(card, {
        next: idx < list.length - 1 ? () => renderDetail(root, list[idx + 1].round_id) : null,
        prev: idx > 0 ? () => renderDetail(root, list[idx - 1].round_id) : null,
      });
    }
  } catch (e) {
    root.innerHTML = `<div class="card"><button type="button" id="hist-back">← 一覧に戻る</button>` +
      `<p class="warn">取得できませんでした：${esc(e.message || e)}</p></div>`;
    const back = root.querySelector('#hist-back');
    if (back) back.addEventListener('click', () => backToList(root));
  }
}
