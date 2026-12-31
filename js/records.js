// ラウンド記録（内蔵ビュー）：getRounds の一覧データだけで集計を表示する（引継書タスク 4-5）。
// スプレッドシート「ゴルフ ラウンド記録」は Mac 用に残置し、スマホではこのビューで完結させる。
// 肥大化を避けるため、既存の fetchRounds を再利用し、依存は追加しない。
// クラブ別（v0.7.38）だけはショット記録が必要なため、開いたときに getRound をラウンド単位で
// 取得して集計する（取得結果は IndexedDB にキャッシュし、次回以降は差分だけ取得する）。
import { fetchRounds, fetchRound, fetchShotDistances } from './sync.js';
import { getMeta, setMeta } from './db.js';
import { DEFAULT_CLUBS, ROUND_RECORDS_URL } from './config.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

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


let _cache = null;

const _filters = { year: '', course: '', partner: '' };
// アコーディオンの開閉状態（フィルタ変更で再描画しても保つ。v0.7.37）
const _openSections = new Set();

// --- 集計（純粋関数） ---
// DB側に文字列で入っている数値（例：パット '40'）があると reduce が文字列連結になり
// 平均が Infinity 化する事故があったため、取り込み時に必ず数値化する（v0.7.36）。
const numOrNull = v => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
export function normalizeRounds(rounds) {
  return (rounds || []).map(r => ({ ...r, score: numOrNull(r.score), putts: numOrNull(r.putts) }));
}
// 18ホール完走ラウンドか（ホール数が分かる場合のみ判定。分からない場合は完走として扱う）
const isFull = r => r.holes == null || r.holes >= 18;
const scored = rounds => rounds.filter(r => r.score != null);
const avg1 = vals => vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10 : null;

export function filterRounds(rounds, f) {
  return rounds.filter(r =>
    (!f.year || String(r.date || '').startsWith(f.year)) &&
    (!f.course || r.course_name === f.course) &&
    (!f.partner || (r.partners || []).some(p => p.name === f.partner)));
}

export function summarizeRounds(rounds) {
  const sc = scored(rounds);
  // ベストは18ホール完走ラウンドだけを対象にする（9H部分レコードの 64 などが混ざらないように）
  const full = sc.filter(isFull);
  const withPutts = rounds.filter(r => r.putts != null);
  return {
    count: rounds.length,
    avgScore: avg1(sc.map(r => r.score)),
    bestScore: full.length ? Math.min(...full.map(r => r.score)) : null,
    avgPutts: avg1(withPutts.map(r => r.putts)),
  };
}

function groupStats(rounds, keyOf) {
  const map = new Map();
  for (const r of rounds) {
    const key = keyOf(r);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  return [...map.entries()].map(([key, rs]) => {
    const sc = scored(rs);
    const full = sc.filter(isFull);
    return {
      key, count: rs.length,
      avgScore: avg1(sc.map(r => r.score)),
      bestScore: full.length ? Math.min(...full.map(r => r.score)) : null,
    };
  });
}

export function groupByYear(rounds) {
  return groupStats(rounds, r => String(r.date || '').slice(0, 4)).sort((a, b) => b.key.localeCompare(a.key));
}

export function groupByCourse(rounds) {
  return groupStats(rounds, r => r.course_name || '')
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key, 'ja'));
}

export function groupByPartner(rounds) {
  const map = new Map();
  for (const r of rounds) {
    for (const p of (r.partners || [])) {
      if (!map.has(p.name)) map.set(p.name, { key: p.name, count: 0, selfScores: [], partnerScores: [] });
      const g = map.get(p.name);
      g.count++;
      if (r.score != null) g.selfScores.push(r.score);
      if (p.score != null) g.partnerScores.push(p.score);
    }
  }
  return [...map.values()].map(g => ({
    key: g.key, count: g.count,
    avgSelf: avg1(g.selfScores), avgPartner: avg1(g.partnerScores),
  })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key, 'ja'));
}

// --- クラブ別集計（v0.7.38／飛距離は v0.7.39） ---
// MyGolf のショット記録（holes_json.shots）にはクラブ名と結果だけで、飛距離は含まれない。
// 使用本数と最終使用日はそこから集計する。飛距離は Garmin の検出ショットを別シート
// （ShotDistances）に取り込んだものを使い、クラブごとに平均・最大を出す（v0.7.39）。
// 飛距離の集計対象はスコアブックと同じ規則：kind が 'id'（同定）/'ref'（推定）のものと、
// 'unknown' でもクラブ名が単一に絞れている（'/' を含まない）ものだけを含める。
const NON_CLUB_MARKERS = new Set(['バンカー', 'プレ4', 'OB', 'ペナ', '1ペナ']);
function canonClub(raw) {
  const c = String(raw || '').trim();
  if (!c) return '';
  const hit = DEFAULT_CLUBS.find(d => d.toLowerCase() === c.toLowerCase());
  return hit || c;
}
// 1ラウンド分のレコードからクラブ別使用本数を数える（パット系とマーカーは除く）
export function clubCountsFromRecord(record) {
  let hj = record && record.holes_json;
  if (typeof hj === 'string') { try { hj = JSON.parse(hj); } catch (e) { hj = null; } }
  const counts = {};
  for (const hole of (hj && hj.shots) || []) {
    for (const sh of hole || []) {
      const c = canonClub(sh && sh.club);
      if (!c || c === 'PT' || c === 'PT外' || NON_CLUB_MARKERS.has(c)) continue;
      counts[c] = (counts[c] || 0) + 1;
    }
  }
  return counts;
}
// 番手別ミス方向傾向（v0.7.50 Phase 1）：1ラウンド分のレコードからクラブ別・
// 結果（res）別の本数を数える。除外規則は clubCountsFromRecord と同一。
// 戻り値 { [club]: { total, miss: { [res]: n } } }（total は ◯ を含む全ショット数）
export function clubMissFromRecord(record) {
  let hj = record && record.holes_json;
  if (typeof hj === 'string') { try { hj = JSON.parse(hj); } catch (e) { hj = null; } }
  const out = {};
  for (const hole of (hj && hj.shots) || []) {
    for (const sh of hole || []) {
      const c = canonClub(sh && sh.club);
      if (!c || c === 'PT' || c === 'PT外' || NON_CLUB_MARKERS.has(c)) continue;
      const res = (sh && sh.res) || '';
      if (!res) continue;
      if (!out[c]) out[c] = { total: 0, miss: {} };
      out[c].total++;
      if (res !== '◯') out[c].miss[res] = (out[c].miss[res] || 0) + 1;
    }
  }
  return out;
}

// 現役クラブ（v0.7.75 タスク4-18）：ホール入力のクラブグリッド（DEFAULT_CLUBS）から
// パット系（PT／PT外）を除いたもの。旧ラベル（3H・PW・AW・52°など）はここに無く、
// クラブ別3セクション（FW／ON／ミス）の集計から外れる。飛距離表は対象外（直近4ラウンドに旧ラベルは無い）。
const ACTIVE_CLUBS = new Set(DEFAULT_CLUBS.filter(c => c !== 'PT' && c !== 'PT外'));
// ミス種別の同数時の並び順（固定）
const MISS_ORDER = ['左', '右', '短', '奥', 'ダ', 'ト'];
// entries: [{date, counts, miss}] → [{club, total, missTotal, missRate, breakdown: [{res, n}]}]
// 表示対象は total 5打以上・ミス1打以上の番手のみ。ウェッジも含める（飛距離表とは別ルール）。
// v0.7.74 タスク4-17：breakdown は上位2方向だけでなく全ミス種別（左・右・短・奥・ダ・ト）を
// 本数順に出す（ミス率と内訳の合計が一致する）。並びはミス率の降順（同率ならバッグ順）。
export function aggregateClubMiss(entries) {
  const map = new Map();
  for (const e of entries || []) {
    for (const [club, m] of Object.entries(e.miss || {})) {
      if (!ACTIVE_CLUBS.has(club)) continue; // v0.7.75 タスク4-18：現役クラブのみ
      if (!map.has(club)) map.set(club, { club, total: 0, miss: {} });
      const a = map.get(club);
      a.total += m.total || 0;
      for (const [res, n] of Object.entries(m.miss || {})) a.miss[res] = (a.miss[res] || 0) + n;
    }
  }
  const order = c => { const i = DEFAULT_CLUBS.indexOf(c); return i < 0 ? 100 : i; };
  return [...map.values()]
    .map(a => {
      const missTotal = Object.values(a.miss).reduce((s, n) => s + n, 0);
      const breakdown = Object.entries(a.miss)
        .sort((x, y) => y[1] - x[1] || MISS_ORDER.indexOf(x[0]) - MISS_ORDER.indexOf(y[0]))
        .map(([res, n]) => ({ res, n }));
      return { club: a.club, total: a.total, missTotal, missRate: a.total ? Math.round(missTotal / a.total * 100) : 0, breakdown };
    })
    .filter(a => a.total >= 5 && a.missTotal >= 1)
    .sort((a, b) => b.missRate - a.missRate || order(a.club) - order(b.club) || b.total - a.total || a.club.localeCompare(b.club, 'ja'));
}

// 番手別 FWキープ率（v0.7.61 Phase 3）：Par4/5 の1打目が対象。
// 戻り値 { [club]: { total, hit } }
export function clubFwFromRecord(record) {
  let hj = record && record.holes_json;
  if (typeof hj === 'string') { try { hj = JSON.parse(hj); } catch (e) { hj = null; } }
  const shotsArr = (hj && hj.shots) || [];
  const pars = (hj && hj.pars) || [];
  const fws = (hj && hj.fw) || [];
  const out = {};
  for (let h = 0; h < shotsArr.length; h++) {
    const par = Number(pars[h]) || 4;
    if (par < 4) continue;
    const hole = shotsArr[h] || [];
    const sh = hole[0];
    if (!sh) continue;
    const c = canonClub(sh.club);
    if (!c || c === 'PT' || c === 'PT外' || NON_CLUB_MARKERS.has(c)) continue;
    const hit = sh.res ? sh.res === '◯' : fws[h] === 'K';
    if (!out[c]) out[c] = { total: 0, hit: 0 };
    out[c].total++;
    if (hit) out[c].hit++;
  }
  return out;
}

// 番手別 グリーンオン率（v0.7.61 Phase 3／v0.7.62 対象条件修正）：
// 対象ショットは「Par3 の1打目（k === 0）、または Par4/5 の2打目以降（k >= 1）」に限定。
// Par4/5 の1打目（1W等のティーショット）は分母・分子から完全除外（FWキープ率側で評価）。
// 最初の PT 到達以降は除外。次打が PT（PT外除く）またはチップイン（最終打かつ ◯ でパット0）をオン成功とする。
// 戻り値 { [club]: { total, hit } }
export function clubGirFromRecord(record) {
  let hj = record && record.holes_json;
  if (typeof hj === 'string') { try { hj = JSON.parse(hj); } catch (e) { hj = null; } }
  const shotsArr = (hj && hj.shots) || [];
  const pars = (hj && hj.pars) || [];
  const putts = (hj && hj.putts) || [];
  const out = {};
  for (let h = 0; h < shotsArr.length; h++) {
    const par = Number(pars[h]) || 4;
    const hole = shotsArr[h] || [];
    const holePutts = putts[h] != null ? Number(putts[h]) : 0;
    for (let k = 0; k < hole.length; k++) {
      const sh = hole[k];
      const c = canonClub(sh && sh.club);
      if (c === 'PT') break; // グリーンオン到達後のパット以降は対象外
      if (!c || c === 'PT外' || NON_CLUB_MARKERS.has(c)) continue;
      const isTarget = (par === 3 && k === 0) || (par >= 4 && k >= 1);
      if (!isTarget) continue;
      const nextClub = k + 1 < hole.length ? canonClub(hole[k + 1] && hole[k + 1].club) : '';
      const isChipIn = k === hole.length - 1 && sh && sh.res === '◯' && holePutts === 0;
      const hit = nextClub === 'PT' || isChipIn;
      if (!out[c]) out[c] = { total: 0, hit: 0 };
      out[c].total++;
      if (hit) out[c].hit++;
    }
  }
  return out;
}

// entries: [{fw|gir}] → [{club, total, hit, rate}]（対象5打以上）
// v0.7.74 タスク4-17：並びは率の降順（同率ならバッグ順）。集計値そのものは変えない。
function aggregateClubRate(entries, field) {
  const map = new Map();
  for (const e of entries || []) {
    for (const [club, r] of Object.entries((e && e[field]) || {})) {
      if (!ACTIVE_CLUBS.has(club)) continue; // v0.7.75 タスク4-18：現役クラブのみ
      if (!map.has(club)) map.set(club, { club, total: 0, hit: 0 });
      const a = map.get(club);
      a.total += r.total || 0;
      a.hit += r.hit || 0;
    }
  }
  const order = c => { const i = DEFAULT_CLUBS.indexOf(c); return i < 0 ? 100 : i; };
  return [...map.values()]
    .filter(a => a.total >= 5)
    .map(a => ({ ...a, rate: Math.round(a.hit / a.total * 100) }))
    .sort((a, b) => b.rate - a.rate || order(a.club) - order(b.club) || b.total - a.total || a.club.localeCompare(b.club, 'ja'));
}
export function aggregateClubFw(entries) { return aggregateClubRate(entries, 'fw'); }
export function aggregateClubGir(entries) { return aggregateClubRate(entries, 'gir'); }

// 飛距離集計のルール（v0.7.43、ユーザー決定。v0.7.47でペナルティ／OB除外と10yd未満除外を追加）:
// ・ウェッジ（50°/54°/58°）は短く打つショットが大半で飛距離の意味が薄いため集計対象外。
// ・それ以外は中央値を基準に外れ値（中央値の60%未満・140%超）を除いてから平均・最大を出す
//   （ダフリ・刻み・チップと計測異常を落とす）。
// ・外れ値除去後の対象が5打未満のクラブは平均・最大を出さない（対象数だけ表示）。
// ・ペナルティ／OBおよびその直後の打ち直し（after_pen）のショットは集計から除外する（v0.7.47 / v0.7.73）。
//   ShotDistancesのpen/ob/after_pen列は投入時にMyGolfの打記録（holes_json.shots）と
//   突き合わせて付けたもの（スコアブックの集計と同一ロジック。連続ペナルティ時は連鎖して除外）。
//   旧データ（pen/ob/after_pen列なし）は除外なしとして扱う。
// ・10yd未満のショットは誤検出として集計から除外する（v0.7.47。スコアブックと同一）。
const WEDGE_CLUBS = new Set(['50°', '54°', '58°']);
const DIST_MIN_N = 5;
// entries: [{date, counts, dists}] → [{club, count, last, distN, avgDist, maxDist}]
// （バッグ構成の順 → その他は本数順）。dists は [{club, dist}]（Garmin飛距離、対象分のみ）
// distN は外れ値除去後の対象数（ウェッジは null＝対象外）。
export function aggregateClubs(entries) {
  const map = new Map();
  const ensure = club => {
    if (!map.has(club)) map.set(club, { club, count: 0, last: '', distAll: [], byDate: new Map() });
    return map.get(club);
  };
  for (const e of entries || []) {
    for (const [club, n] of Object.entries(e.counts || {})) {
      const a = ensure(club);
      a.count += n;
      if (e.date && e.date > a.last) a.last = e.date;
    }
    const dk = e.date || '';
    for (const d of e.dists || []) {
      if (!d || !Number.isFinite(d.dist)) continue;
      const a = ensure(d.club);
      a.distAll.push(d.dist);
      if (dk) {
        if (!a.byDate.has(dk)) a.byDate.set(dk, []);
        a.byDate.get(dk).push(d.dist);
        if (dk > a.last) a.last = dk;
      }
    }
  }
  for (const a of map.values()) {
    const all = a.distAll;
    const byDate = a.byDate;
    delete a.distAll;
    delete a.byDate;
    a.distN = WEDGE_CLUBS.has(a.club) ? null : 0;
    a.avgDist = null;
    a.maxDist = null;
    a.trend = null; // 直近3ラウンド平均 − それ以前平均（yd）
    if (a.distN === null || !all.length) continue;
    const sorted = [...all].sort((x, y) => x - y);
    const mid = sorted.length >> 1;
    const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const lo = med * 0.6, hi = med * 1.4;
    const kept = sorted.filter(v => v >= lo && v <= hi);
    a.distN = kept.length;
    if (kept.length >= DIST_MIN_N) {
      a.avgDist = Math.round(kept.reduce((s, v) => s + v, 0) / kept.length);
      a.maxDist = kept[kept.length - 1];
      // 直近3ラウンド vs それ以前の飛距離トレンド（双方3打以上あるときのみ）
      const dates = [...byDate.keys()].sort();
      if (dates.length >= 2) {
        const recentSet = new Set(dates.slice(-3));
        const recent = [], prev = [];
        for (const [dt, vals] of byDate) {
          for (const v of vals) {
            if (v < lo || v > hi) continue;
            (recentSet.has(dt) ? recent : prev).push(v);
          }
        }
        if (recent.length >= 3 && prev.length >= 3) {
          const rAvg = recent.reduce((s, v) => s + v, 0) / recent.length;
          const pAvg = prev.reduce((s, v) => s + v, 0) / prev.length;
          a.trend = Math.round(rAvg - pAvg);
        }
      }
    }
  }
  const order = c => { const i = DEFAULT_CLUBS.indexOf(c); return i < 0 ? 100 : i; };
  return [...map.values()].sort((a, b) =>
    order(a.club) - order(b.club) || b.count - a.count || a.club.localeCompare(b.club, 'ja'));
}

// ラウンド単位のクラブ本数キャッシュ（メモリ＋IndexedDB。ラウンドは保存後に変わらない前提）
// v0.7.50：miss を追加して V2 へ。v0.7.61：fw・gir を追加して V3 へ。v0.7.62：gir 対象条件修正に伴い clubCountsV4 へ切替
let _clubPerRound = null; // Map<round_id, {date, counts, miss, fw, gir}>
let _clubLoad = null;     // {status:'loading'|'done', done, total, failed}
const _clubFailed = new Set();

async function loadClubCache() {
  if (_clubPerRound) return _clubPerRound;
  _clubPerRound = new Map();
  try {
    const saved = await getMeta('clubCountsV4', null);
    if (saved) for (const [id, v] of Object.entries(saved)) _clubPerRound.set(id, v);
  } catch (e) { /* キャッシュが読めなくても取得し直せばよい */ }
  return _clubPerRound;
}

// Garmin飛距離（ラウンド単位）。Map<round_id, [{club, dist}]>
// 集計に含める kind の規則はスコアブックと同一（上記コメント参照）。
let _clubDist = null;
let _distState = 'idle'; // idle | loading | done

const isTruthyFlag = v => v === true || v === 1 || v === '1';

export function distShotsForAggregation(shots) {
  const byRound = new Map();
  for (const s of shots || []) {
    const clubRaw = String((s && s.club) || '');
    const club = canonClub(clubRaw);
    const dist = Number(s && s.dist_yd);
    if (!club || !Number.isFinite(dist)) continue;
    if (s && (isTruthyFlag(s.pen) || isTruthyFlag(s.ob) || isTruthyFlag(s.after_pen))) continue; // ペナルティ／OB／直後打ち直しは除外（v0.7.47 / v0.7.73）
    if (dist < 10) continue; // 10yd未満は誤検出として除外（v0.7.47）
    const kind = String((s && s.kind) || 'id');
    if (!(kind === 'id' || kind === 'ref' || (kind === 'unknown' && !clubRaw.includes('/')))) continue;
    if (!byRound.has(s.round_id)) byRound.set(s.round_id, []);
    byRound.get(s.round_id).push({ club, dist });
  }
  return byRound;
}

async function loadDistances() {
  if (_distState === 'loading' || _distState === 'done') return;
  _distState = 'loading';
  try {
    const shots = await fetchShotDistances();
    _clubDist = distShotsForAggregation(shots);
    try { await setMeta('clubDistV1', Object.fromEntries(_clubDist)); } catch (e) { /* 保存失敗は次回取得で吸収 */ }
  } catch (e) {
    // GAS 未更新・通信失敗時はキャッシュで代替する（無ければ飛距離なし表示）
    if (!_clubDist) {
      try {
        const saved = await getMeta('clubDistV1', null);
        if (saved) _clubDist = new Map(Object.entries(saved));
      } catch (e2) { /* 読めなくても本数集計は続行できる */ }
    }
    if (!_clubDist) _clubDist = new Map();
  }
  _distState = 'done';
}

function updateClubProgress(root) {
  const el = root.querySelector('#rec-club-status');
  if (el && _clubLoad) {
    el.textContent = `ショット記録を読み込み中… ${_clubLoad.done}/${_clubLoad.total} ラウンド`;
  }
}

async function ensureClubData(root, rounds) {
  if (_clubLoad && _clubLoad.status === 'loading') return;
  const cache = await loadClubCache();
  const targets = rounds.filter(r => !cache.has(r.round_id) && !_clubFailed.has(r.round_id));
  if (!targets.length) {
    _clubLoad = { status: 'done', done: rounds.length, total: rounds.length, failed: 0 };
    await loadDistances();
    if (document.body.contains(root)) renderView(root, _cache);
    return;
  }
  _clubLoad = { status: 'loading', done: rounds.length - targets.length, total: rounds.length, failed: 0 };
  if (document.body.contains(root)) renderView(root, _cache); // 進捗表示に切り替える
  updateClubProgress(root);
  let idx = 0;
  const worker = async () => {
    while (idx < targets.length) {
      const r = targets[idx++];
      try {
        const rec = await fetchRound(r.round_id);
        cache.set(r.round_id, {
          date: r.date,
          counts: clubCountsFromRecord(rec),
          miss: clubMissFromRecord(rec),
          fw: clubFwFromRecord(rec),
          gir: clubGirFromRecord(rec),
        });
      } catch (e) {
        _clubLoad.failed++;
        _clubFailed.add(r.round_id); // 今回は諦める（次回表示時に再挑戦）
      }
      _clubLoad.done++;
      updateClubProgress(root);
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  await loadDistances();
  _clubLoad.status = 'done';
  try { await setMeta('clubCountsV4', Object.fromEntries(cache)); } catch (e) { /* 保存失敗は次回再取得で吸収 */ }
  if (document.body.contains(root)) renderView(root, _cache);
}

function clubNeedsLoad(filtered) {
  if (_clubLoad && _clubLoad.status === 'loading') return false;
  if (_distState === 'idle') return true;
  if (!_clubPerRound) return true;
  return filtered.some(r => !_clubPerRound.has(r.round_id) && !_clubFailed.has(r.round_id));
}

// 率バー（v0.7.74 タスク4-17）：幅＝率%、色は良し悪しで3段階。
// FW/ON は率が高いほど良い（50%以上＝緑、30〜49%＝黄、30%未満＝赤）。
// ミスは率が低いほど良いので色を反転する（50%以上＝赤、30〜49%＝黄、30%未満＝緑）。
export function rateBarClass(rate, invert) {
  if (invert) return rate >= 50 ? 'rec-rate-bad' : (rate >= 30 ? 'rec-rate-mid' : 'rec-rate-good');
  return rate >= 50 ? 'rec-rate-good' : (rate >= 30 ? 'rec-rate-mid' : 'rec-rate-bad');
}
export function rateBarHtml(rate, invert) {
  return `<span class="rec-rate-bar"><span class="rec-rate-fill ${rateBarClass(rate, invert)}" style="width:${rate}%"></span></span>`;
}

// 番手別ミス傾向の表示セクション（v0.7.50）。飛距離表の下に別セクションとして出す。
// ミス＝res ≠ ◯（ダ／ト含む）。全ショット対象（ティーショット以外も含む）。
// v0.7.74 タスク4-17：率バー＋ミス率の降順＋全ミス種別の内訳（合計がミス率と一致）。
// 母数10打未満の行は薄く表示する（rec-miss-dim）。
export function missSectionHtml(entries) {
  const rows = aggregateClubMiss(entries);
  if (!rows.length) return `<p class="hint">ミス傾向を表示できる番手はまだありません（対象5打以上）。</p>`;
  return `<h4>番手別ミス傾向（全ショット対象）</h4>` +
    rows.map(a =>
      `<div class="rec-miss${a.total < 10 ? ' rec-miss-dim' : ''}"><span class="rec-miss-club">${esc(a.club)}</span>　${rateBarHtml(a.missRate, true)}${a.total}打　` +
      `${a.breakdown.map(t => `${esc(t.res)}${t.n}`).join('・')}　ミス ${a.missRate}%</div>`).join('');
}

export function fwSectionHtml(entries) {
  const rows = aggregateClubFw(entries);
  if (!rows.length) return '';
  return `<h4>番手別 FWキープ率（Par4/5・1打目）</h4>` +
    rows.map(a =>
      `<div class="rec-miss${a.total < 10 ? ' rec-miss-dim' : ''}"><span class="rec-miss-club">${esc(a.club)}</span>　${rateBarHtml(a.rate, false)}FW ${a.rate}%（${a.hit}/${a.total}）</div>`).join('');
}

export function girSectionHtml(entries) {
  const rows = aggregateClubGir(entries);
  if (!rows.length) return '';
  return `<h4>番手別 グリーンオン率（Par3・1打目／Par4・5・2打目以降）</h4>` +
    rows.map(a =>
      `<div class="rec-miss${a.total < 10 ? ' rec-miss-dim' : ''}"><span class="rec-miss-club">${esc(a.club)}</span>　${rateBarHtml(a.rate, false)}ON ${a.rate}%（${a.hit}/${a.total}）</div>`).join('');
}

function fmtTrend(t) {
  if (t == null) return '—';
  if (t >= 2) return `↗+${t}`;
  if (t <= -2) return `↘${t}`;
  return '→±0';
}

function clubSectionHtml(filtered) {
  const open = _openSections.has('clubs');
  let body;
  if (_clubLoad && _clubLoad.status === 'done' && _clubPerRound && !clubNeedsLoad(filtered)) {
    const entries = filtered.map(r => {
      const c = _clubPerRound.get(r.round_id);
      if (!c) return null;
      return { date: c.date, counts: c.counts, miss: c.miss, fw: c.fw, gir: c.gir, dists: (_clubDist && _clubDist.get(r.round_id)) || [] };
    }).filter(Boolean);
    const rows = aggregateClubs(entries);
    const roundsWithShots = entries.filter(e => Object.keys(e.counts || {}).length).length;
    const totalShots = rows.reduce((a, r) => a + r.count, 0);
    const distRounds = entries.filter(e => (e.dists || []).length).length;
    const distShots = rows.reduce((a, r) => a + (r.distN || 0), 0);
    if (rows.length) {
      // 飛距離を計算しない番手（ウェッジ・対象5打未満）は表に出さない（v0.7.44、ユーザー指示）
      const shown = rows.filter(r => r.avgDist != null);
      const trs = shown.map(r =>
        `<tr><td>${esc(r.club)}</td><td>${r.count}</td><td>${r.distN ? r.distN : '—'}</td><td>${r.avgDist}</td><td>${r.maxDist}</td><td>${fmtTrend(r.trend)}</td></tr>`).join('');
      body = (shown.length
        ? `<table class="score-table"><tr><th>クラブ</th><th>本数</th><th>対象</th><th>平均(yd)</th><th>最大(yd)</th><th>傾向</th></tr>${trs}</table>`
        : `<p class="hint">飛距離の集計対象（対象5打以上）があるクラブはまだありません。</p>`) +
        `<p class="hint">集計対象：${filtered.length}ラウンド中、ショット記録のある${roundsWithShots}ラウンド・計${totalShots}打（フィルタ連動）。` +
        (distRounds
          ? `飛距離（平均・最大）は Garmin で記録した${distRounds}ラウンドのショットから、ペナルティ／OBのショットと10yd未満の誤検出を除き、外れ値（中央値の60%未満・140%超）を除いて集計しています（対象数${distShots}打、同定・推定できたショットのみ）。傾向は直近3ラウンドとそれ以前の平均差（双方3打以上）。対象が5打以上あるクラブだけを表に表示し、ウェッジ（50°・54°・58°）は飛距離集計の対象外です。`
          : `飛距離は Garmin 記録を取り込んだラウンドから順次表示されます（この条件ではまだ対象ラウンドがありません）。`) +
        `パット（PT）とグリーン外パット（PT外）は除いて集計しています。` +
        `MyScore 時代のラウンドはショット記録が部分的なため、本数が少なめに出ます。</p>` +
        fwSectionHtml(entries) +
        girSectionHtml(entries) +
        missSectionHtml(entries);
    } else {
      body = '<p class="hint">この条件ではショット記録のあるラウンドがありません。</p>';
    }
  } else if (_clubLoad && (_clubLoad.status === 'loading' || clubNeedsLoad(filtered))) {
    body = `<p class="hint" id="rec-club-status">ショット記録を読み込み中… ${_clubLoad.done}/${_clubLoad.total} ラウンド</p>`;
  } else {
    body = '<p class="hint">開くとショット記録を読み込んで集計します（初回はラウンド数分の取得で少し時間がかかります。次回からはキャッシュで速くなります）。</p>';
  }
  return `<section class="card rec-acc" id="rec-sec-clubs"><h3 class="rec-acc-head" data-acc="clubs">クラブ別<span class="rec-acc-arrow">${open ? '▾' : '▸'}</span></h3>` +
    `<div class="rec-acc-body" ${open ? '' : 'hidden'}>${body}</div></section>`;
}

// --- 画面 ---
export async function renderRecords(root) {
  if (_cache) { renderView(root, _cache); return; }
  root.innerHTML = '<div class="card"><p>読み込み中…</p></div>';
  try {
    _cache = normalizeRounds(await fetchRounds());
    renderView(root, _cache);
  } catch (e) {
    root.innerHTML = `<div class="card"><h3>ラウンド記録</h3>` +
      `<p class="warn">記録を取得できませんでした：${esc(e.message || e)}</p></div>`;
  }
}

function optionsHtml(values, current, allLabel) {
  return `<option value="">${allLabel}</option>` +
    values.map(v => {
      const val = typeof v === 'object' ? v.value : v;
      const label = typeof v === 'object' ? v.label : v;
      return `<option value="${esc(val)}" ${val === current ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');
}

// 各コーナーはアコーディオン（見出しタップで開閉）。上部メニューからも開いて移動できる（v0.7.37）
function statsTableHtml(id, title, head, rows) {
  if (!rows.length) return '';
  const open = _openSections.has(id);
  return `<section class="card rec-acc" id="rec-sec-${id}"><h3 class="rec-acc-head" data-acc="${id}">${title}<span class="rec-acc-arrow">${open ? '▾' : '▸'}</span></h3>` +
    `<div class="rec-acc-body" ${open ? '' : 'hidden'}><table class="score-table">` +
    `<tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>` +
    rows.join('') + `</table></div></section>`;
}

// --- 分析コーナー（v0.7.36：データが充実したらクラブ別などもここへ足していく受け皿） ---
function analysisHtml(rounds) {
  const full = scored(rounds).filter(isFull);
  if (!full.length) return '';
  const bands = [['〜99', s => s <= 99], ['100–109', s => s >= 100 && s <= 109],
                 ['110–119', s => s >= 110 && s <= 119], ['120〜', s => s >= 120]];
  const bandRows = bands.map(([label, f]) => {
    const n = full.filter(r => f(r.score)).length;
    const pct = Math.round(n / full.length * 100);
    return `<div class="rec-band"><span class="rec-band-label">${label}</span>` +
      `<span class="rec-band-bar"><span style="width:${pct}%"></span></span>` +
      `<span class="rec-band-num">${n}回</span></div>`;
  }).join('');
  const byYear = new Map();
  for (const r of rounds) {
    if (r.putts == null) continue;
    const y = String(r.date || '').slice(0, 4);
    if (!y) continue;
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(r.putts);
  }
  const puttRows = [...byYear.entries()].sort((a, b) => b[0].localeCompare(a[0]))
    .map(([y, ps]) => `<tr><td>${esc(y)}年</td><td>${avg1(ps)}</td></tr>`).join('');
  const best3 = [...full].sort((a, b) => a.score - b.score || String(a.date).localeCompare(String(b.date)))
    .slice(0, 3)
    .map(r => `<tr><td>${esc(r.date)}</td><td class="rec-name">${esc(r.course_name)}</td><td>${r.score}</td></tr>`).join('');
  const open = _openSections.has('analysis');
  return `<section class="card rec-acc" id="rec-sec-analysis"><h3 class="rec-acc-head" data-acc="analysis">分析<span class="rec-acc-arrow">${open ? '▾' : '▸'}</span></h3>
    <div class="rec-acc-body" ${open ? '' : 'hidden'}>
    <h4>スコア帯（18ホール完走のみ）</h4>${bandRows}
    ${puttRows ? `<h4>年別 平均パット</h4><table class="score-table"><tr><th>年</th><th>平均パット</th></tr>${puttRows}</table>` : ''}
    ${best3 ? `<h4>ベスト3</h4><table class="score-table"><tr><th>日付</th><th>コース</th><th>スコア</th></tr>${best3}</table>` : ''}
    <p class="hint">クラブ別の使用本数は「クラブ別」コーナーで見られます。</p>
    </div>
  </section>`;
}

function renderView(root, rounds) {
  const years = [...new Set(rounds.map(r => String(r.date || '').slice(0, 4)).filter(Boolean))].sort().reverse();
  // コースはラウンド数の多い順に並べ、件数も表示する（v0.7.36）
  const courseStats = groupByCourse(rounds);
  const courses = courseStats.map(g => g.key);
  const courseOptions = courseStats.map(g => ({ value: g.key, label: `${g.key}（${g.count}）` }));
  const hasPartners = rounds.some(r => (r.partners || []).length);
  const partnerNames = hasPartners
    ? [...new Set(rounds.flatMap(r => (r.partners || []).map(p => p.name)))].sort((a, b) => a.localeCompare(b, 'ja'))
    : [];
  // フィルタ選択肢が消えた場合はリセットする
  if (_filters.year && !years.includes(_filters.year)) _filters.year = '';
  if (_filters.course && !courses.includes(_filters.course)) _filters.course = '';
  if (_filters.partner && !partnerNames.includes(_filters.partner)) _filters.partner = '';

  const filtered = filterRounds(rounds, _filters);
  const kpi = summarizeRounds(filtered);
  const fmt = v => (v == null ? '—' : v);

  const yearRows = groupByYear(filtered).map(g =>
    `<tr><td>${esc(g.key)}年</td><td>${g.count}</td><td>${fmt(g.avgScore)}</td><td>${fmt(g.bestScore)}</td></tr>`);
  const courseRows = groupByCourse(filtered).map(g =>
    `<tr><td class="rec-name">${esc(g.key)}</td><td>${g.count}</td><td>${fmt(g.avgScore)}</td><td>${fmt(g.bestScore)}</td></tr>`);
  const partnerRows = groupByPartner(filtered).map(g =>
    `<tr><td class="rec-name">${esc(g.key)}</td><td>${g.count}</td><td>${fmt(g.avgSelf)}</td><td>${fmt(g.avgPartner)}</td></tr>`);
  const analysis = analysisHtml(filtered);
  const clubs = clubSectionHtml(filtered);

  // セクションリボン（タップでそのコーナーを開いて移動する。v0.7.37／v0.7.38で上部固定化）
  const navItems = [
    ...(yearRows.length ? [['year', '年別']] : []),
    ...(courseRows.length ? [['course', 'コース別']] : []),
    ...(hasPartners && partnerRows.length ? [['partner', '同伴者別']] : []),
    ...(analysis ? [['analysis', '分析']] : []),
    ['clubs', 'クラブ別'],
  ];
  const navHtml = `<nav class="rec-nav">${navItems.map(([id, label]) => `<button type="button" data-nav="${id}">${label}</button>`).join('')}</nav>`;

  root.innerHTML = `
    ${navHtml}
    <section class="card">
      <h3>ラウンド記録</h3>
      <div class="rec-filters">
        <label>期間 <select id="rec-f-year">${optionsHtml(years, _filters.year, '全期間')}</select></label>
        <label>コース <select id="rec-f-course">${optionsHtml(courseOptions, _filters.course, '全コース')}</select></label>
        ${hasPartners ? `<label>同伴者 <select id="rec-f-partner">${optionsHtml(partnerNames, _filters.partner, '全員')}</select></label>` : ''}
      </div>
      <div class="rec-kpi">
        <div class="rec-kpi-box"><span class="rec-kpi-num">${kpi.count}</span><span class="rec-kpi-label">ラウンド</span></div>
        <div class="rec-kpi-box"><span class="rec-kpi-num">${fmt(kpi.avgScore)}</span><span class="rec-kpi-label">平均スコア</span></div>
        <div class="rec-kpi-box"><span class="rec-kpi-num">${fmt(kpi.bestScore)}</span><span class="rec-kpi-label">ベスト</span></div>
        <div class="rec-kpi-box"><span class="rec-kpi-num">${fmt(kpi.avgPutts)}</span><span class="rec-kpi-label">平均パット</span></div>
      </div>
      ${!hasPartners ? '<p class="hint">同伴者別の集計は、GAS（getRounds）の更新後に表示されます。</p>' : ''}
    </section>
    ${statsTableHtml('year', '年別', ['年', '回数', '平均', 'ベスト'], yearRows)}
    ${statsTableHtml('course', 'コース別', ['コース', '回数', '平均', 'ベスト'], courseRows)}
    ${hasPartners ? statsTableHtml('partner', '同伴者別', ['同伴者', '回数', '本人平均', '同伴者平均'], partnerRows) : ''}
    ${analysis}
    ${clubs}
    <section class="card">
      <p class="hint">詳しい集計（グラフなど）はスプレッドシート版で見られます。</p>
      <button type="button" id="rec-sheet-btn">スプレッドシートで開く</button>
    </section>`;

  const onFilter = () => {
    _filters.year = root.querySelector('#rec-f-year').value;
    _filters.course = root.querySelector('#rec-f-course').value;
    const p = root.querySelector('#rec-f-partner');
    _filters.partner = p ? p.value : '';
    renderView(root, rounds);
  };
  root.querySelector('#rec-f-year').addEventListener('change', onFilter);
  root.querySelector('#rec-f-course').addEventListener('change', onFilter);
  const pSel = root.querySelector('#rec-f-partner');
  if (pSel) pSel.addEventListener('change', onFilter);
  root.querySelector('#rec-sheet-btn').addEventListener('click', () => openGoogleSheet(ROUND_RECORDS_URL));

  // アコーディオン開閉とメニューの配線（v0.7.37）
  const setOpen = (id, open) => {
    const sec = root.querySelector(`#rec-sec-${id}`);
    if (!sec) return;
    if (open) _openSections.add(id); else _openSections.delete(id);
    const body = sec.querySelector('.rec-acc-body');
    if (body) body.hidden = !open;
    const arrow = sec.querySelector('.rec-acc-arrow');
    if (arrow) arrow.textContent = open ? '▾' : '▸';
  };
  const maybeLoadClubs = id => {
    if (id === 'clubs' && clubNeedsLoad(filtered)) ensureClubData(root, filtered);
  };
  root.querySelectorAll('.rec-acc-head').forEach(h =>
    h.addEventListener('click', () => {
      const open = !_openSections.has(h.dataset.acc);
      setOpen(h.dataset.acc, open);
      if (open) maybeLoadClubs(h.dataset.acc);
    }));
  root.querySelectorAll('[data-nav]').forEach(b =>
    b.addEventListener('click', () => {
      setOpen(b.dataset.nav, true);
      maybeLoadClubs(b.dataset.nav);
      const sec = root.querySelector(`#rec-sec-${b.dataset.nav}`);
      if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
  // フィルタ変更で再描画された際、クラブ別が開いたままなら不足分を取得する
  if (_openSections.has('clubs')) maybeLoadClubs('clubs');
}
