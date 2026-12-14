// ホール入力画面（v0.4: ショット記録方式＋付随記録）
// - 本人のスコアはショット記録から自動算出（スコア/パットの直接入力は廃止）
// - 1打の記録 = 番手タップ → 結果タップ の2タップ。PT（パター）も他の番手と同じ扱いで結果をつけられる
// - OB・プレ4・1ペナ・バンカーはショットへの付随記録（ボタンで付け外し）：OB +1打、プレ4 +2打、1ペナ +1打、バンカー +0
// - FWはティーショット（1打目）の結果から自動導出するので、独立入力はない
// - 同伴者はスコアのみ（パットなし）
// - ホール移動は左右ボタンのみ（チップ列は廃止）。移動では確定しない。確定は「ホール確定」だけ
// - ホール確定時は完了状態をチェックし、未完了なら confirm で聞く（v0.7.58）。移動時は離れた
//   ホールが未完了ならトーストで知らせる（ブロックしない。同一ホール・同一状態で一度だけ）
// - 4人のときはトモダチの組分けと対象ポイントを上部に表示する
import { getState, scheduleSave, saveNow, rotateGeneration, totals, syncDerived, holeOutState } from './state.js';
import { saveDraft, fetchShotDistances } from './sync.js';
import { getMeta, setMeta } from './db.js';
import { calcTomodachi, playerList } from './game.js';
import { buildHalfShareData, shareHalfImage } from './book.js';
import { DEFAULT_CLUBS, SHOT_RESULTS } from './config.js';

let onNavigate = () => {};
export function setHoleNavHandler(fn) { onNavigate = fn; }

// --- 次の番手スマートハイライト（v0.7.57 Phase 2） ---
// ShotDistances 実績のクラブ別中央値。records.js と同じ meta キー 'clubDistV1' を
// キャッシュとして再利用する（ラウンド別 [{club, dist}]）。中央値なしの番手は候補外。
let _clubMedians = null; // Map(club -> median) | null（未読込）
let _clubMedState = 'idle'; // idle | loading | done
const NO_DIST_CLUBS = new Set(['PT', 'PT外', '50°', '54°', '58°']); // 飛距離を食わない打として0扱い

function medianOf(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function mediansFromDistMap(byRound) {
  const byClub = new Map();
  for (const list of byRound.values()) {
    for (const d of list || []) {
      if (!d || !Number.isFinite(d.dist)) continue;
      if (!byClub.has(d.club)) byClub.set(d.club, []);
      byClub.get(d.club).push(d.dist);
    }
  }
  const out = new Map();
  for (const [club, dists] of byClub) {
    if (dists.length >= 5) out.set(club, medianOf(dists)); // 対象5打未満は中央値なし（records.js と同じ閾値）
  }
  return out;
}

// ShotDistances 行から records.js と同一の除外規則でラウンド別配列を作る
// （GAS の行は dist_yd。キャッシュへは records.js と同じ {club, dist} 形で保存する）
function distShotsByRound(shots) {
  const byRound = new Map();
  for (const s of shots || []) {
    const clubRaw = String((s && s.club) || '').trim();
    const club = DEFAULT_CLUBS.find(d => d.toLowerCase() === clubRaw.toLowerCase()) || clubRaw;
    const dist = Number(s && s.dist_yd);
    if (!club || !Number.isFinite(dist)) continue;
    if (s && (s.pen || s.ob)) continue; // ペナルティ／OBのショットは除外（v0.7.47）
    if (dist < 10) continue; // 10yd未満は誤検出として除外（v0.7.47）
    const kind = String((s && s.kind) || 'id');
    if (!(kind === 'id' || kind === 'ref' || (kind === 'unknown' && !clubRaw.includes('/')))) continue;
    if (!byRound.has(s.round_id)) byRound.set(s.round_id, []);
    byRound.get(s.round_id).push({ club, dist });
  }
  return byRound;
}

async function ensureClubMedians(root) {
  if (_clubMedState !== 'idle') return;
  _clubMedState = 'loading';
  try {
    let byRound = null;
    try {
      const saved = await getMeta('clubDistV1', null);
      if (saved) byRound = new Map(Object.entries(saved));
    } catch (_) { /* キャッシュ読み失敗は取得へ進む */ }
    if (!byRound || !byRound.size) {
      const shots = await fetchShotDistances();
      byRound = distShotsByRound(shots);
      try { await setMeta('clubDistV1', Object.fromEntries(byRound)); } catch (_) { /* 保存失敗は次回取得で吸収 */ }
    }
    _clubMedians = mediansFromDistMap(byRound);
  } catch (_) {
    // GAS 未更新・通信失敗時は中央値なし（ハイライトなし）で続行する
    if (!_clubMedians) _clubMedians = new Map();
  }
  _clubMedState = 'done';
  // 取得完了後に現在のホールを再描画する（ホールが変わっていても renderHole が現ホールを描く）
  if (root && root.isConnected && getState()) renderHole(root);
}

// 2打目以降の候補番手（最大2つ）。推定残距離＋中央値＋Par で決める。
// 番手遷移は v0.7.57 では使わない（設計書 §3-4）。
function suggestClubs(s, i) {
  if (!_clubMedians) return [];
  const shots = s.shots[i] || [];
  if (!shots.length) return []; // ティーショットではハイライトしない
  if (!(s.yards[i] > 0)) return []; // 距離0のホールではハイライトしない
  const med = c => _clubMedians.get(c);
  let remain = s.yards[i];
  for (const sh of shots) {
    const c = sh && sh.club;
    if (!c || NO_DIST_CLUBS.has(c)) continue;
    const m = med(c);
    if (m) remain -= m;
  }
  if (remain < 0) remain = 0;
  const par = s.pars[i] || 4;
  const second = shots.length === 1;
  let pool;
  if (second) pool = par === 3 ? ['W', '50°', '54°', '58°', 'ChipR', '8i', '9i'] : ['5W', '5H', '6i', '7i', '8i', '9i', 'W'];
  else pool = ['W', '50°', '54°', '58°', 'ChipR', '9i', '8i'];
  return pool
    .filter(c => med(c) != null)
    .map(c => ({ club: c, gap: Math.abs(med(c) - remain) }))
    .sort((a, b) => a.gap - b.gap)
    .slice(0, 2)
    .map(x => x.club);
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let pendingClub = '';
let pendingHole = 0; // pendingClub が属するホール（ホールが変わったらリセット）
let selShot = -1;    // 付随記録の対象ショット（-1 = 最後のショット）
let modalOpen = null; // 'score' | 'tomo' | 'strategy' | null

// --- 移動時通知トースト（v0.7.58 B1） ---
// _toast: {hole, state} | null（離れた未完了ホールの番号と状態）。表示は renderHole が
// 行い、消去はタイマーまたは「戻る」ボタンが DOM 要素を直接外す（再描画しない＝
// メモ入力中のフォーカスを奪わない）。_notified: hole index -> 最後に通知した状態
// （セッション内のみ。完了したら消す。リロードでリセット）。
let _toast = null;
let _toastTimer = null;
const _notified = new Map();
const TOAST_MS = 4000;

function toastHtml() {
  if (!_toast) return '';
  const h = _toast.hole + 1;
  const msg = _toast.state === 'none' ? `⚠️ ${h}Hはまだ入力されていません` : `⚠️ ${h}Hはパットが未入力です`;
  return `<div id="hole-toast" class="hole-toast"><span>${msg}</span><button type="button" id="toast-back">${h}Hに戻る</button></div>`;
}

function showToast(hole, state) {
  if (_notified.get(hole) === state) return;
  _notified.set(hole, state);
  if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; }
  _toast = { hole, state };
  _toastTimer = setTimeout(() => {
    _toast = null;
    _toastTimer = null;
    document.querySelector('#hole-toast')?.remove();
  }, TOAST_MS);
}

function clearToast() {
  if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; }
  _toast = null;
  document.querySelector('#hole-toast')?.remove();
}

// 画面遷移時にモーダル状態を持ち越さない（開いたまま別タブへ行って戻ると残るのを防ぐ）
export function resetHoleModal() { modalOpen = null; }

function miniStepper(label, value, kind, extra = '') {
  return `<span class="mini-stepper">
    <span class="mini-label">${label}</span>
    <button type="button" class="mini-btn" data-step="-1" data-kind="${kind}" ${extra}>−</button>
    <span class="mini-value">${value}</span>
    <button type="button" class="mini-btn" data-step="1" data-kind="${kind}" ${extra}>＋</button>
  </span>`;
}

// v0.2以前の下書き（スコアだけあってショットが無いホール）をショット配列へ変換する（編集を始めたときだけ）。
// 既存の集計（番手・FW・OB・ペナ・バンカー）が syncDerived で消えないよう、ダミーショットへ情報を種付けする。
// ※旧形式ではプレ4と1ペナの内訳が残っていないため、ペナはすべて+1打として再現する（近似）。
function ensureShots(s, i) {
  if ((s.shots[i] || []).length > 0) return;
  if ((s.scores[i] || 0) <= 0) return;
  const putts = Math.min(s.putts[i] || 0, s.scores[i]);
  const ob = s.ob[i] || 0, pen = s.pen[i] || 0, bunker = s.bunker[i] || 0;
  const base = Math.max(s.scores[i] - putts - ob - pen, 0);
  const mk = club => ({ club, res: '', isBunker: false, type: 'club', ob: false, pre4: false, pen: false });
  const arr = [];
  for (let k = 0; k < base; k++) arr.push(mk(''));
  for (let k = 0; k < putts; k++) arr.push(mk('PT'));
  if (arr.length) {
    if (arr[0].club !== 'PT' && s.clubs[i]) arr[0].club = s.clubs[i];
    const RES_FROM_FW = { K: '◯', L: '左', R: '右', S: '短', O: '奥' };
    if (s.pars[i] >= 4 && s.fw[i] && RES_FROM_FW[s.fw[i]]) arr[0].res = RES_FROM_FW[s.fw[i]];
    for (let k = 0; k < Math.min(ob, arr.length); k++) arr[k].ob = true;
    for (let k = 0; k < Math.min(pen, arr.length); k++) arr[k].pen = true;
    for (let k = 0; k < Math.min(bunker, arr.length); k++) arr[k].isBunker = true;
  }
  s.shots[i] = arr;
}

export function renderHole(root) {
  const s = getState();
  if (!s) { root.innerHTML = '<p>進行中のラウンドがありません。</p>'; return; }
  const i = s.currentHole - 1;
  if (pendingHole !== s.currentHole) { pendingClub = ''; pendingHole = s.currentHole; selShot = -1; }
  const t = totals(s);
  const half = i < 9 ? 0 : 1;
  const subName = s.half_names[half];
  const shots = s.shots[i] || [];
  const puttCount = shots.filter(sh => sh.club === 'PT').length;
  const tomo = calcTomodachi(s);
  const tomoHole = tomo ? tomo.perHole[i] : null;
  const names = playerList(s).map(p => p.name);
  // 打順番号（v0.7.32）: 4人のときはトモダチ計算のそのホールの打順、4人以外は設定時の打順を全ホール共通で使う
  const orderNumOf = (() => {
    if (tomo) {
      const ord = tomo.perHole[i].order; // ティー順のプレイヤーindex配列
      return pi => ord.indexOf(pi) + 1;
    }
    const base = (s.game && s.game.order) || s.order || [];
    const norm = n => String(n || '').replace(/\s/g, '');
    return pi => { const ix = base.findIndex(n => norm(n) === norm(names[pi])); return ix >= 0 ? ix + 1 : 0; };
  })();
  const orderBadge = pi => { const n = orderNumOf(pi); return n > 0 ? `<span class="order-badge">${n}</span>` : ''; };
  // 前半9Hの入力が全員分そろっているか（ハーフシェアボタンの表示条件）
  const frontComplete = Array.from({ length: 9 }, (_, h) => h)
    .every(h => (s.scores[h] || 0) > 0 && s.partners.every(p => (p.scores[h] || 0) > 0));
  const n2 = n => esc(String(n).replace(/\s/g, '').slice(0, 2)); // トモダチ表示は名前2文字
  const tomoShort = (tomo, hi) => {
    const r = tomo.perHole[hi];
    if (!r) return '';
    if (!r.complete) return r.carryIn > 0 ? `対象${r.bet}pt（持越+${r.carryIn}）` : `対象${r.bet}pt`;
    if (r.winner === 'TIE') return hi === 17 ? '引分' : '引分 次で確定';
    if (r.carryWin) return `${r.winner}組勝ち（持越） +${r.par}pt`;
    return r.carryIn > 0 ? `${r.winner}組勝ち +${r.par}pt（持越込み+${r.bet}）` : `${r.winner}組勝ち +${r.par}pt`;
  };

  const strategy = ((s.strategies && s.strategies[i]) || '').replace(/\s+/g, ' ').trim();
  // 次の番手ハイライト：2打目以降で中央値が読み込めていれば候補を出す
  if (shots.length && _clubMedState === 'idle') ensureClubMedians(root);
  const suggested = suggestClubs(s, i);
  // 付随記録の対象ショット（選択中がなければ最後のショット）
  const target = shots.length ? (selShot >= 0 && selShot < shots.length ? selShot : shots.length - 1) : -1;
  const tsh = target >= 0 ? shots[target] : null;
  const extras = shots.length ? (s.scores[i] || 0) - shots.length : 0;
  const RES_CLASS = { '◯': 'res-good', '左': 'res-miss', '右': 'res-miss', '短': 'res-short', '奥': 'res-over', 'ダ': 'res-bad', 'ト': 'res-bad' };
  const shotBox = (sh, k) => `<span class="shot-box ${RES_CLASS[sh.res] || ''} ${k === target ? 'target' : ''}" data-shotbox="${k}"><span class="shot-no2">${k + 1}打</span><b>${esc(sh.club || '—')}</b><span class="shot-res">${esc(sh.res || '')}</span>${sh.ob ? '<span class="badge b-ob">OB</span>' : ''}${sh.pre4 ? '<span class="badge b-pre4">プレ4</span>' : ''}${sh.pen ? '<span class="badge b-pen">1ペナ</span>' : ''}${sh.isBunker ? '<span class="badge b-bunker">バンカー</span>' : ''}<button type="button" class="shot-x" data-shot="${k}">✕</button></span>`;

  let html = `
  <div class="hole-head">
    <button type="button" id="hole-prev" ${i === 0 ? 'disabled' : ''}>◀ 前</button>
    <button type="button" class="hole-title-btn" id="hole-title">
      <span class="hole-course">${esc(s.course_name)}</span>
      <span class="hole-name">${esc(subName)} ${i % 9 + 1}H <span class="hole-no">（${s.currentHole}H）</span>${strategy ? '<span class="strategy-badge">📝</span>' : ''} <span class="hole-pick-mark">▾</span></span>
      <span class="hole-meta">${s.yards[i]}y ・ Hdcp ${s.hdcp[i]}</span>
    </button>
    <label class="par-head"><span>Par</span><select id="par-sel">${[3, 4, 5, 6].map(v => `<option value="${v}" ${v === s.pars[i] ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <button type="button" id="hole-next" ${i === 17 ? 'disabled' : ''}>次 ▶</button>
  </div>
  <button type="button" id="open-score" class="totals-bar btn-bar">OUT ${t.out_score}（${t.out_putts}） / IN ${t.in_score}（${t.in_putts}） / 合計 ${t.score} ・ パット ${t.putts}</button>
  ${tomoHole ? `<button type="button" id="open-tomo" class="tomo-bar btn-bar">A ${n2(names[tomoHole.teamA[0]])}・${n2(names[tomoHole.teamA[1]])} / B ${n2(names[tomoHole.teamB[0]])}・${n2(names[tomoHole.teamB[1]])} ｜ ${esc(tomoShort(tomo, i))} ｜ 本人 ${tomo.totals[0] > 0 ? '+' : ''}${tomo.totals[0]}pt</button>` : ''}

  <section class="card compact">
    <div class="score-line">
      <span>${orderBadge(0)}スコア <b>${s.scores[i] || 0}</b> ・ パット <b>${shots.length ? puttCount : (s.putts[i] || 0)}</b>${extras > 0 ? ` <span class="hint">（罰打 +${extras}）</span>` : ''}</span>
      <button type="button" id="undo-shot" class="undo-inline" ${shots.length ? '' : 'disabled'}>↩ 1打戻す</button>
    </div>
    <div class="shots-list">${shots.map(shotBox).join('') || '<span class="hint">まだショットがありません</span>'}</div>
    <div class="club-grid">${DEFAULT_CLUBS.map(c =>
      `<button type="button" class="club-btn ${pendingClub === c ? 'active' : ''} ${suggested.includes(c) ? 'suggest' : ''}" data-club="${c}">${c}</button>`).join('')}</div>
    <div class="res-grid">${SHOT_RESULTS.map(r =>
      `<button type="button" class="res-btn" data-res="${r}">${r}</button>`).join('')}</div>
    <div id="shot-msg" class="warn" style="display:none">まず番手を選んでください</div>
    <div class="mod-row">
      <span class="mini-label">ハザード：</span>
      <button type="button" class="mod-btn ${tsh && tsh.ob ? 'active' : ''}" data-mod="ob" ${target < 0 ? 'disabled' : ''}>OB +1</button>
      <button type="button" class="mod-btn ${tsh && tsh.pre4 ? 'active' : ''}" data-mod="pre4" ${target < 0 ? 'disabled' : ''}>プレ4 +2</button>
      <button type="button" class="mod-btn ${tsh && tsh.pen ? 'active' : ''}" data-mod="pen" ${target < 0 ? 'disabled' : ''}>1ペナ +1</button>
      <button type="button" class="mod-btn ${tsh && tsh.isBunker ? 'active' : ''}" data-mod="bunker" ${target < 0 ? 'disabled' : ''}>バンカー</button>
    </div>
  </section>

  ${s.pars[i] === 3 && s.game ? `<section class="card compact">
    <div class="elem-row">
      <span class="mini-label">ニアピン</span>
      <select id="nearpin-sel">
        <option value="">なし</option>
        ${names.map(n => `<option value="${esc(n)}" ${s.game.nearpin['H' + (i + 1)] === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}
      </select>
    </div>
  </section>` : ''}

  ${s.partners.length ? `<section class="card compact">
    ${s.partners.map((p, pi) => `
    <div class="p-line">
      <span class="p-name">${orderBadge(pi + 1)}${esc(p.name)}</span>
      <div class="par-btns">${[-1, 0, 1, 2, 3].map(d => {
        const score = Math.min(20, Math.max(1, s.pars[i] + d));
        const active = (p.scores[i] || 0) > 0 && p.scores[i] === score;
        return `<button type="button" class="par-btn ${active ? 'active' : ''}" data-par-delta="${d}" data-partner="${pi}">${score}</button>`;
      }).join('')}</div>
      <span class="mini-stepper"><button type="button" class="mini-btn" data-kind="p-score" data-partner="${pi}" data-step="-1">−</button><span class="mini-value">${p.scores[i] || s.pars[i]}</span><button type="button" class="mini-btn" data-kind="p-score" data-partner="${pi}" data-step="1">＋</button></span>
    </div>`).join('')}
  </section>` : ''}

  <section class="card compact memo-row">
    <textarea id="hole-memo" rows="2" maxlength="100" placeholder="例：右、ショート、ワンパット／次回：左はOB">${esc(s.holeMemos[i])}</textarea>
    <div class="memo-btns">
      <button type="button" id="hole-confirm" class="primary">ホール確定</button>
      <button type="button" id="go-finish">確認・終了へ</button>
    </div>
  </section>

  ${frontComplete ? `<div class="hole-actions">
    <button type="button" id="half-share-btn">📤 前半をシェア</button>
  </div>
  <p id="half-share-msg" class="hint"></p>` : ''}
  ${modalOpen === 'score' ? buildScoreModal(s) : ''}
  ${modalOpen === 'tomo' && tomo ? buildTomoModal(s, tomo) : ''}
  ${modalOpen === 'holes' ? buildHolePickerModal(s) : ''}
  ${toastHtml()}`;

  root.innerHTML = html;
  bindHoleEvents(root);
}

// スコアカード形式（横長・本物のカード風）：ホール番号／Par／各プレイヤーのスコア／本人のパット
function scorecardHead(s, title) {
  return `<div class="sc-head">
    <div class="sc-course">${esc(s.course_name)}</div>
    <div class="sc-sub2">${esc(s.date)} ・ ${s.half_names.map(esc).join(' → ')} ・ ティー ${esc(s.tee || '—')} ／ グリーン ${esc(s.green || '—')} ・ ${esc(title)}</div>
  </div>`;
}

function scHeaderRow() {
  const th = (label, cls = '') => `<th class="${cls}">${label}</th>`;
  let cells = '';
  for (let h = 1; h <= 9; h++) cells += th(h);
  cells += th('OUT', 'sc-sub');
  for (let h = 10; h <= 18; h++) cells += th(h);
  cells += th('IN', 'sc-sub') + th('TOTAL', 'sc-total');
  return `<tr><th class="sc-name">HOLE</th>${cells}</tr>`;
}

function scRow(label, values, pars, isParRow = false) {
  const sum = (a, b) => values.slice(a, b).reduce((x, y) => x + (y || 0), 0);
  const cell = (v, h) => {
    if (isParRow) return `<td>${v || ''}</td>`;
    if (!v) return '<td>−</td>';
    const d = pars ? v - pars[h] : 0;
    const cls = pars && d < 0 ? 'sc-under' : (pars && d >= 2 ? 'sc-over2' : '');
    return `<td class="${cls}">${v}</td>`;
  };
  let cells = '';
  for (let h = 0; h < 9; h++) cells += cell(values[h], h);
  cells += `<td class="sc-sub">${sum(0, 9) || '−'}</td>`;
  for (let h = 9; h < 18; h++) cells += cell(values[h], h);
  cells += `<td class="sc-sub">${sum(9, 18) || '−'}</td><td class="sc-total">${sum(0, 18) || '−'}</td>`;
  return `<tr${isParRow ? ' class="sc-par"' : ''}><td class="sc-name">${esc(label)}</td>${cells}</tr>`;
}

function buildScoreModal(s) {
  const players = playerList(s);
  const rows = [
    scRow('Par', s.pars, null, true),
    ...players.map(p => scRow(p.name, p.scores, s.pars)),
    scRow('パット（本人）', s.putts, null),
  ].join('');
  return `<div class="modal-overlay" id="modal-overlay"><div class="modal-box wide">
    ${scorecardHead(s, 'スコアカード')}
    <div class="sc-wrap"><table class="scorecard">${scHeaderRow()}${rows}</table></div>
    <button type="button" class="primary modal-close">閉じる</button>
  </div></div>`;
}

function buildTomoModal(s, tomo) {
  const short = n => String(n).replace(/\s/g, '');
  // プレイヤー×ホールのポイントをスコアカード形式で
  const ptValues = tomo.players.map((_, pi) => tomo.perHole.map(r => (r.complete ? r.pts[pi] : 0)));
  const ptCell = (v, r) => {
    if (!r.complete) return '<td>−</td>';
    return `<td class="${v > 0 ? 'sc-under' : (v < 0 ? 'sc-over2' : '')}">${v > 0 ? '+' + v : v}</td>`;
  };
  const ptRow = (name, pi) => {
    const vals = ptValues[pi];
    const sum = (a, b) => vals.slice(a, b).reduce((x, y) => x + (y || 0), 0);
    let cells = '';
    for (let h = 0; h < 9; h++) cells += ptCell(vals[h], tomo.perHole[h]);
    cells += `<td class="sc-sub">${sum(0, 9)}</td>`;
    for (let h = 9; h < 18; h++) cells += ptCell(vals[h], tomo.perHole[h]);
    cells += `<td class="sc-sub">${sum(9, 18)}</td><td class="sc-total">${tomo.totals[pi] > 0 ? '+' : ''}${tomo.totals[pi]}</td>`;
    return `<tr><td class="sc-name">${esc(short(name))}</td>${cells}</tr>`;
  };
  const npEntries = Object.entries((s.game && s.game.nearpin) || {})
    .sort((a, b) => parseInt(a[0].slice(1), 10) - parseInt(b[0].slice(1), 10));
  const npHtml = npEntries.length
    ? npEntries.map(([h, n]) => `${h} ${esc(short(n))}`).join(' ／ ')
    : '記録なし';
  return `<div class="modal-overlay" id="modal-overlay"><div class="modal-box wide">
    ${scorecardHead(s, 'トモダチ')}
    <div class="sc-wrap"><table class="scorecard">${scHeaderRow()}${tomo.players.map((n, pi) => ptRow(n, pi)).join('')}</table></div>
    <div class="tomo-lines">ニアピン獲得者：${npHtml}</div>
    <button type="button" class="primary modal-close">閉じる</button>
  </div></div>`;
}

function buildHolePickerModal(s) {
  const ci = s.currentHole - 1;
  const st = s.strategies[ci];
  const btn = h => {
    const played = (s.scores[h] || 0) > 0;
    const cur = s.currentHole === h + 1;
    const hasMemo = !!(s.holeMemos[h] && String(s.holeMemos[h]).trim());
    return `<button type="button" class="hole-pick ${cur ? 'cur' : ''} ${played ? 'done' : ''}" data-hole="${h + 1}"><span class="hp-no">${h + 1}H</span><span class="hp-sub">Par${s.pars[h]}${played ? ` ・ ${s.scores[h]}打 ✓` : ''}${hasMemo ? ' ・ 📝' : ''}</span></button>`;
  };
  const cells = Array.from({ length: 18 }, (_, h) => btn(h)).join('');
  return `<div class="modal-overlay" id="modal-overlay"><div class="modal-box">
    <h3>ホール選択（移動だけでは確定しません）</h3>
    <p class="hint">緑＝入力済み ／ 濃緑＝現在のホール ／ グレー＝未入力 ／ 📝＝ホールメモ記入済み</p>
    <div class="hole-pick-grid">${cells}</div>
    ${st ? `<div class="strategy-box"><h4>📖 ${s.currentHole}H 攻略メモ</h4><p>${esc(st)}</p></div>` : ''}
    <button type="button" class="primary modal-close">閉じる</button>
  </div></div>`;
}

function bindHoleEvents(root) {
  const s = getState();
  const i = s.currentHole - 1;
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  // Parの当日変更：state.pars を直接書き換えて保存し、画面（合計・ニアピン表示など）を更新する
  const parSel = root.querySelector('#par-sel');
  if (parSel) parSel.addEventListener('change', async () => {
    s.pars[i] = Number(parSel.value);
    await saveNow().catch(() => {});
    renderHole(root);
  });

  // 番手 → 結果 の2タップで1打追加
  root.querySelectorAll('.club-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      pendingClub = pendingClub === btn.dataset.club ? '' : btn.dataset.club;
      root.querySelectorAll('.club-btn').forEach(b => b.classList.toggle('active', b.dataset.club === pendingClub));
    });
  });
  root.querySelectorAll('.res-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!pendingClub) {
        const msg = root.querySelector('#shot-msg');
        if (msg) { msg.style.display = ''; setTimeout(() => { msg.style.display = 'none'; }, 1500); }
        return;
      }
      ensureShots(s, i);
      s.shots[i].push({ club: pendingClub, res: btn.dataset.res, isBunker: false, type: 'club', ob: false, pre4: false, pen: false });
      pendingClub = ''; // 記録したら番手選択を解除する（同じ番手を続けて入れられるように）
      selShot = -1; // 付随記録の対象は、いま入れたショットにする
      syncDerived(s, i);
      scheduleSave();
      renderHole(root);
    });
  });
  root.querySelectorAll('.shot-x').forEach(btn => {
    btn.addEventListener('click', () => {
      ensureShots(s, i);
      s.shots[i].splice(Number(btn.dataset.shot), 1);
      selShot = -1;
      syncDerived(s, i);
      scheduleSave();
      renderHole(root);
    });
  });

  // Undo：直前の1打を取り消す（個別✕と同じ処理。対象は最後の打）
  const undoBtn = root.querySelector('#undo-shot');
  if (undoBtn) undoBtn.addEventListener('click', () => {
    ensureShots(s, i);
    if (!s.shots[i].length) return;
    s.shots[i].splice(s.shots[i].length - 1, 1);
    selShot = -1;
    syncDerived(s, i);
    scheduleSave();
    renderHole(root);
  });

  // ショットの囲みをタップすると、そのショットが付随記録の対象になる
  root.querySelectorAll('[data-shotbox]').forEach(box => {
    box.addEventListener('click', e => {
      if (e.target.classList.contains('shot-x')) return;
      selShot = Number(box.dataset.shotbox);
      renderHole(root);
    });
  });

  // 付随記録（OB・プレ4・1ペナ・バンカー）：対象ショットへの付け外し
  root.querySelectorAll('[data-mod]').forEach(btn => {
    btn.addEventListener('click', () => {
      ensureShots(s, i);
      const shots = s.shots[i];
      if (!shots.length) return;
      const t = (selShot >= 0 && selShot < shots.length) ? selShot : shots.length - 1;
      const sh = shots[t];
      const kind = btn.dataset.mod;
      // OBとプレ4は同じ扱いのため相互排他にする（2026-12-14決定）。両方付けると打数が+3になるのを防ぐ。
      if (kind === 'ob') { sh.ob = !sh.ob; if (sh.ob) sh.pre4 = false; }
      else if (kind === 'pre4') { sh.pre4 = !sh.pre4; if (sh.pre4) sh.ob = false; }
      else if (kind === 'pen') sh.pen = !sh.pen;
      else if (kind === 'bunker') sh.isBunker = !sh.isBunker;
      syncDerived(s, i);
      scheduleSave();
      renderHole(root);
    });
  });

  // 同伴者スコア
  root.querySelectorAll('[data-step]').forEach(btn => {
    btn.addEventListener('click', () => {
      const d = Number(btn.dataset.step);
      const kind = btn.dataset.kind;
      if (kind === 'p-score') { const p = s.partners[Number(btn.dataset.partner)]; const base = p.scores[i] || s.pars[i]; p.scores[i] = clamp(base + d, 1, 20); }
      scheduleSave();
      renderHole(root);
    });
  });

  // 同伴者スコア：現在Par基準1タップ（Par-1 / Par / Par+1 / Par+2 / Par+3 の実スコア表示）
  root.querySelectorAll('[data-par-delta]').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = s.partners[Number(btn.dataset.partner)];
      if (!p) return;
      p.scores[i] = clamp(s.pars[i] + Number(btn.dataset.parDelta), 1, 20);
      scheduleSave();
      renderHole(root);
    });
  });

  // ホール移動の一本化（v0.7.58）。移動は保存だけして、確定はしない。
  // 離れるホールの完了状態を記録し、未完了なら移動先でトーストを出す（ブロックしない）。
  // 先にホール番号を境界内に収めて state へ反映してから保存する（保存後に変えると、
  // 直後にアプリが落ちたとき移動が保存されない。処理中はボタンを無効化して連打を防ぐ）。
  const prev = root.querySelector('#hole-prev');
  const next = root.querySelector('#hole-next');
  const leaveHole = async target => {
    target = clamp(target, 1, 18);
    if (target === s.currentHole) { if (modalOpen) { modalOpen = null; renderHole(root); } return; }
    const left = s.currentHole - 1;
    const leftState = holeOutState(s, left);
    if (leftState === 'holed') _notified.delete(left);
    // 移動するたびに古いトーストは消す（次のホールに前の通知が残らないように）
    clearToast();
    if (prev) prev.disabled = true;
    if (next) next.disabled = true;
    modalOpen = null;
    s.currentHole = target;
    await saveNow().catch(() => {});
    if (leftState === 'none' || leftState === 'open') showToast(left, leftState);
    renderHole(root);
  };
  const moveHole = delta => leaveHole(s.currentHole + delta);
  if (prev) prev.addEventListener('click', () => moveHole(-1));
  if (next) next.addEventListener('click', () => moveHole(1));

  const nearpin = root.querySelector('#nearpin-sel');
  if (nearpin) nearpin.addEventListener('change', () => {
    if (!s.game) return;
    if (nearpin.value) s.game.nearpin['H' + (i + 1)] = nearpin.value;
    else delete s.game.nearpin['H' + (i + 1)];
    scheduleSave();
    renderHole(root);
  });

  const memo = root.querySelector('#hole-memo');
  if (memo) memo.addEventListener('input', () => { s.holeMemos[i] = memo.value; scheduleSave(); });

  // 確定はこのボタンだけ（世代退避＋クラウド下書き）。処理中の連打は無効化する。
  // ホール毎ガード（v0.7.58）：未完了のホールは confirm で聞く。Cancel なら何もしない
  // （世代退避・下書き保存・ホール送りを行わない）。ガードは無効化より先に行うため、
  // Cancel した場合はボタンの再有効化は不要。
  const confirmBtn = root.querySelector('#hole-confirm');
  if (confirmBtn) confirmBtn.addEventListener('click', async () => {
    if (confirmBtn.disabled) return;
    const st = holeOutState(s, i);
    if (st !== 'holed') {
      const msg = st === 'none'
        ? `${i + 1}Hはまだショットがありません。このまま確定しますか？`
        : `${i + 1}Hはパットが未入力です（現在${s.scores[i] || 0}打）。このまま確定して次へ進みますか？`;
      if (!confirm(msg)) return;
    }
    // 確定して次ホールへ進むため、表示中のトーストは消す
    clearToast();
    confirmBtn.disabled = true;
    // 未保存の編集を先に current へ書き切ってから世代退避する（prev が「確定直前の状態」と一致するように）
    await saveNow().catch(() => {});
    await rotateGeneration();
    // 同伴者スコアの未入力はパーで確定する（デフォルト＝パー）
    s.partners.forEach(p => { if (!p.scores[i]) p.scores[i] = s.pars[i]; });
    await saveNow().catch(() => {});
    saveDraft(s).catch(() => {});
    if (s.currentHole < 18) { s.currentHole++; scheduleSave(); }
    renderHole(root);
  });

  const finishBtn = root.querySelector('#go-finish');
  if (finishBtn) finishBtn.addEventListener('click', () => onNavigate('finish'));

  // ハーフでシェア（v0.7.32）: 前半9Hのスコアカード画像を作って共有する
  const halfBtn = root.querySelector('#half-share-btn');
  if (halfBtn) halfBtn.addEventListener('click', async () => {
    if (halfBtn.disabled) return;
    halfBtn.disabled = true;
    const msg = root.querySelector('#half-share-msg');
    try {
      const data = buildHalfShareData(s, calcTomodachi(s));
      const res = await shareHalfImage(data);
      if (msg) msg.textContent = res === 'shared' ? '前半のスコアカードを共有しました。' : '共有に対応していないため、画像をダウンロードしました。';
    } catch (e) {
      if (e && e.name === 'AbortError') { /* 共有シートを閉じただけ */ }
      else if (msg) msg.textContent = '共有できませんでした：' + (e.message || e);
    }
    halfBtn.disabled = false;
  });

  // ホール名タップでホール選択モーダル（移動だけ。確定はしない）
  const holeTitle = root.querySelector('#hole-title');
  if (holeTitle) holeTitle.addEventListener('click', () => { modalOpen = 'holes'; renderHole(root); });
  root.querySelectorAll('[data-hole]').forEach(btn => {
    btn.addEventListener('click', () => leaveHole(Number(btn.dataset.hole)));
  });

  // 移動時通知トーストの「戻る」ボタン：離れた未完了ホールへ直接戻る。
  // leaveHole は通らない（戻って直しに来た操作のため）。通知フラグはリセットしない。
  const toastBack = root.querySelector('#toast-back');
  if (toastBack) toastBack.addEventListener('click', () => {
    const hole = _toast ? _toast.hole : null;
    clearToast();
    if (hole == null) return;
    s.currentHole = hole + 1;
    saveNow().catch(() => {});
    renderHole(root);
  });

  // 詳細モーダル（下部のボタンから開く。見切れる位置でよい）
  const openScore = root.querySelector('#open-score');
  if (openScore) openScore.addEventListener('click', () => { modalOpen = 'score'; renderHole(root); });
  const openTomo = root.querySelector('#open-tomo');
  if (openTomo) openTomo.addEventListener('click', () => { modalOpen = 'tomo'; renderHole(root); });
  const overlay = root.querySelector('#modal-overlay');
  if (overlay) {
    overlay.addEventListener('click', e => { if (e.target === overlay) { modalOpen = null; renderHole(root); } });
    const closeBtn = overlay.querySelector('.modal-close');
    if (closeBtn) closeBtn.addEventListener('click', () => { modalOpen = null; renderHole(root); });
  }
}
