// ラウンド記録（内蔵ビュー）：getRounds の一覧データだけで集計を表示する（引継書タスク 4-5）。
// スプレッドシート「ゴルフ ラウンド記録」は Mac 用に残置し、スマホではこのビューで完結させる。
// 肥大化を避けるため、既存の fetchRounds を再利用し、依存は追加しない。
import { fetchRounds } from './sync.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let _cache = null;
let _openSheet = () => {};
export function setRecordsSheetHandler(fn) { _openSheet = fn; }

const _filters = { year: '', course: '', partner: '' };

// --- 集計（純粋関数） ---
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
  const withPutts = rounds.filter(r => r.putts != null);
  return {
    count: rounds.length,
    avgScore: avg1(sc.map(r => r.score)),
    bestScore: sc.length ? Math.min(...sc.map(r => r.score)) : null,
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
    return {
      key, count: rs.length,
      avgScore: avg1(sc.map(r => r.score)),
      bestScore: sc.length ? Math.min(...sc.map(r => r.score)) : null,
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

// --- 画面 ---
export async function renderRecords(root) {
  if (_cache) { renderView(root, _cache); return; }
  root.innerHTML = '<div class="card"><p>読み込み中…</p></div>';
  try {
    _cache = await fetchRounds();
    renderView(root, _cache);
  } catch (e) {
    root.innerHTML = `<div class="card"><h3>ラウンド記録</h3>` +
      `<p class="warn">記録を取得できませんでした：${esc(e.message || e)}</p></div>`;
  }
}

function optionsHtml(values, current, allLabel) {
  return `<option value="">${allLabel}</option>` +
    values.map(v => `<option value="${esc(v)}" ${v === current ? 'selected' : ''}>${esc(v)}</option>`).join('');
}

function statsTableHtml(title, head, rows) {
  if (!rows.length) return '';
  return `<section class="card"><h3>${title}</h3><table class="score-table">` +
    `<tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>` +
    rows.join('') + `</table></section>`;
}

function renderView(root, rounds) {
  const years = [...new Set(rounds.map(r => String(r.date || '').slice(0, 4)).filter(Boolean))].sort().reverse();
  const courses = [...new Set(rounds.map(r => r.course_name).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));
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

  root.innerHTML = `
    <section class="card">
      <h3>ラウンド記録</h3>
      <div class="rec-filters">
        <label>期間 <select id="rec-f-year">${optionsHtml(years, _filters.year, '全期間')}</select></label>
        <label>コース <select id="rec-f-course">${optionsHtml(courses, _filters.course, '全コース')}</select></label>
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
    ${statsTableHtml('年別', ['年', '回数', '平均', 'ベスト'], yearRows)}
    ${statsTableHtml('コース別', ['コース', '回数', '平均', 'ベスト'], courseRows)}
    ${hasPartners ? statsTableHtml('同伴者別', ['同伴者', '回数', '本人平均', '同伴者平均'], partnerRows) : ''}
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
  root.querySelector('#rec-sheet-btn').addEventListener('click', () => _openSheet());
}
