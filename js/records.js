// ラウンド記録（内蔵ビュー）：getRounds の一覧データだけで集計を表示する（引継書タスク 4-5）。
// スプレッドシート「ゴルフ ラウンド記録」は Mac 用に残置し、スマホではこのビューで完結させる。
// 肥大化を避けるため、既存の fetchRounds を再利用し、依存は追加しない。
import { fetchRounds } from './sync.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let _cache = null;
let _openSheet = () => {};
export function setRecordsSheetHandler(fn) { _openSheet = fn; }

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
    <p class="hint">クラブ別飛距離などの分析は、今後このコーナーに追加されます。</p>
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

  // セクションメニュー（タップでそのコーナーを開いて移動する。v0.7.37）
  const navItems = [
    ...(yearRows.length ? [['year', '年別']] : []),
    ...(courseRows.length ? [['course', 'コース別']] : []),
    ...(hasPartners && partnerRows.length ? [['partner', '同伴者別']] : []),
    ...(analysis ? [['analysis', '分析']] : []),
  ];
  const navHtml = navItems.length
    ? `<nav class="rec-nav">${navItems.map(([id, label]) => `<button type="button" data-nav="${id}">${label}</button>`).join('')}</nav>`
    : '';

  root.innerHTML = `
    <section class="card">
      <h3>ラウンド記録</h3>
      ${navHtml}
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
  root.querySelectorAll('.rec-acc-head').forEach(h =>
    h.addEventListener('click', () => setOpen(h.dataset.acc, !_openSections.has(h.dataset.acc))));
  root.querySelectorAll('[data-nav]').forEach(b =>
    b.addEventListener('click', () => {
      setOpen(b.dataset.nav, true);
      const sec = root.querySelector(`#rec-sec-${b.dataset.nav}`);
      if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
}
