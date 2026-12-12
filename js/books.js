// スコアブック（衛星写真つきHTML）の一覧・表示。
// 置き場所は Google Drive。ScoreBook 用 GAS が Drive からの一覧取得と
// 中身の受け渡しを担い、この画面はその窓口（2026-11-20 v0.7.5）。
import { SCOREBOOK_GAS_URL } from './config.js';
import { attachSwipeNav, bounce } from './swipe.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function parseName(name) {
  // ScoreBook_2026-11-20_ゴールデンレイクス.html
  const base = String(name).replace(/\.html$/i, '');
  const m = base.match(/^ScoreBook_(\d{4}-\d{2}-\d{2})_(.+)$/);
  if (m) return { date: m[1], course: m[2] };
  // ScoreBook_2026-11-20.html（コース名なし。ビューア側フォルダの旧名）
  const bare = base.match(/^ScoreBook_(\d{4}-\d{2}-\d{2})$/);
  if (bare) return { date: bare[1], course: '' };
  return { date: '', course: name };
}

// 同じ日付のラウンドが複数フォルダに置かれていると GAS の一覧に重複して
// 返ってくる（GAS は Drive 全体をファイル名で検索するため）。
// 日付で1件に寄せ、コース名付きのファイル名を優先する（v0.7.40）。
function dedupeBooks(files) {
  const byDate = new Map();
  const noDate = [];
  for (const f of files) {
    const p = parseName(f.name);
    if (!p.date) { noDate.push(f); continue; }
    const cur = byDate.get(p.date);
    if (!cur) { byDate.set(p.date, f); continue; }
    const curP = parseName(cur.name);
    const hasCourse = p.course ? 1 : 0;
    const curHasCourse = curP.course ? 1 : 0;
    if (hasCourse > curHasCourse ||
        (hasCourse === curHasCourse && String(f.modified || '') > String(cur.modified || ''))) {
      byDate.set(p.date, f);
    }
  }
  const dated = [...byDate.values()].sort((a, b) =>
    parseName(b.name).date.localeCompare(parseName(a.name).date));
  return dated.concat(noDate);
}

// 日付が一致するスコアブックを一覧から探して開く（過去のスコア詳細の 📖 ボタン用）。
// 戻り値：開けた場合 true、該当するスコアブックが無い場合 false。取得失敗時は Error を投げる。
export async function openBookByDate(date) {
  if (!_books.length) {
    const res = await fetch(SCOREBOOK_GAS_URL + '?action=list');
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'list failed');
    _books = dedupeBooks(data.files || []);
  }
  const idx = _books.findIndex(f => parseName(f.name).date === date);
  if (idx < 0) return false;
  openBook(idx);
  return true;
}

export async function renderBooks(root) {
  root.innerHTML = `
    <div class="card">
      <h3>📖 スコアブック</h3>
      <p class="hint">Googleドライブに置いたスコアブック（衛星写真つき）の一覧です。</p>
      <p id="books-msg">読み込み中…</p>
    </div>
    <div id="books-list"></div>`;
  const msg = root.querySelector('#books-msg');
  const listEl = root.querySelector('#books-list');
  try {
    const res = await fetch(SCOREBOOK_GAS_URL + '?action=list');
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'list failed');
    if (!data.files.length) {
      msg.textContent = 'まだスコアブックがありません。';
      return;
    }
    msg.textContent = '';
    _books = dedupeBooks(data.files);
    _books.forEach((f, i) => {
      const p = parseName(f.name);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'book-item';
      b.innerHTML = `<span class="book-date">${esc(p.date)}</span>` +
        `<span class="book-course">${esc(p.course)}</span>` +
        `<span class="book-meta">${(f.size / 1048576).toFixed(1)} MB</span>`;
      b.addEventListener('click', () => openBook(i));
      listEl.appendChild(b);
    });
  } catch (e) {
    msg.textContent = `一覧を取得できませんでした：${e.message || e}`;
  }
}

// --- スコアブック表示中のスワイプ移動（v0.7.41、判定を v0.7.42 で改修） ---
// 一覧の並び順（日付の新しい順）のまま、左スワイプ＝次の1件、右スワイプ＝前の1件。
// 表示本体は iframe のためタッチが親へ届かない。そこでスコアブックHTMLへ
// スワイプ検出スクリプトを差し込み、postMessage で方向だけを受け取る。
// 差し込むスクリプトにも「横スクロールできる要素がその方向へまだ動ける間は送らない」
// 判定を入れてあるため、スコア表の横スクロールは妨げない。
// v0.7.42：タッチ開始時点の scrollLeft を記録し、そのタッチで横スクロールが実際に
// 動いた場合は送らない（スクロールして端まで行った拍子に切り替わる違和感への対策）。
// バーには前後ボタン（◀ ▶）も追加し、タップでも移動できるようにした。
let _books = [];
let _bookIdx = -1;
let _bookFrame = null;
let _bookLoadSeq = 0;

const SWIPE_MSG_TYPE = 'mygolf-book-swipe';
const SWIPE_INJECT = `<script>(function(){
var sx=0, sy=0, tgt=null, on=false, startScrolls=[];
function collectScrolls(){
  var list=[];
  var el=tgt;
  while(el && el.nodeType===1){
    if(el.scrollWidth > el.clientWidth + 1) list.push([el, el.scrollLeft]);
    el = el.parentElement;
  }
  var de = document.scrollingElement || document.documentElement;
  if(de && de.scrollWidth > de.clientWidth + 1){
    var seen=false;
    for(var i=0;i<list.length;i++) if(list[i][0]===de) seen=true;
    if(!seen) list.push([de, de.scrollLeft]);
  }
  return list;
}
function scrollMoved(){
  for(var i=0;i<startScrolls.length;i++){
    if(startScrolls[i][0].scrollLeft !== startScrolls[i][1]) return true;
  }
  return false;
}
function canFurther(dir){
  var el=tgt;
  while(el && el.nodeType===1){
    if(el.scrollWidth > el.clientWidth + 1){
      var max = el.scrollWidth - el.clientWidth;
      if(dir==='next' && el.scrollLeft < max - 1) return true;
      if(dir==='prev' && el.scrollLeft > 1) return true;
    }
    el = el.parentElement;
  }
  var de = document.scrollingElement || document.documentElement;
  if(de && de.scrollWidth > de.clientWidth + 1){
    var dmax = de.scrollWidth - de.clientWidth;
    if(dir==='next' && de.scrollLeft < dmax - 1) return true;
    if(dir==='prev' && de.scrollLeft > 1) return true;
  }
  return false;
}
document.addEventListener('touchstart', function(e){
  if(e.touches.length!==1){ on=false; return; }
  sx=e.touches[0].clientX; sy=e.touches[0].clientY; tgt=e.target; on=true;
  startScrolls=collectScrolls();
}, {passive:true});
document.addEventListener('touchend', function(e){
  if(!on) return; on=false;
  var t=e.changedTouches[0]; if(!t) return;
  var dx=t.clientX-sx, dy=t.clientY-sy;
  if(Math.abs(dx)<60 || Math.abs(dy)>40 || Math.abs(dy)*2>Math.abs(dx)) return;
  var dir = dx<0 ? 'next' : 'prev';
  if(scrollMoved()) return;
  if(canFurther(dir)) return;
  parent.postMessage({type:'${SWIPE_MSG_TYPE}', dir:dir}, '*');
}, {passive:true});
})();<\/script>`;

function injectSwipe(html) {
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, SWIPE_INJECT + '</body>');
  return html + SWIPE_INJECT;
}

function onBookSwipeMessage(e) {
  if (!_bookFrame || e.source !== _bookFrame.contentWindow) return;
  if (!e.data || e.data.type !== SWIPE_MSG_TYPE) return;
  goBook(e.data.dir);
}

function goBook(dir) {
  const ni = _bookIdx + (dir === 'next' ? 1 : -1);
  if (ni < 0 || ni >= _books.length) { bounce(_bookFrame, dir); return; }
  loadBook(ni);
}

async function loadBook(idx) {
  const f = _books[idx];
  if (!f) return;
  _bookIdx = idx;
  const p = parseName(f.name);
  const ov = document.querySelector('#books-overlay');
  if (!ov) return;
  const titleEl = ov.querySelector('.books-title');
  if (titleEl) titleEl.textContent = `${p.date} ${p.course}`;
  const prevBtn = ov.querySelector('#books-prev');
  const nextBtn = ov.querySelector('#books-next');
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx >= _books.length - 1;
  const load = ov.querySelector('#books-load');
  if (load) load.style.display = '';
  const seq = ++_bookLoadSeq;
  try {
    const res = await fetch(SCOREBOOK_GAS_URL + '?action=get&id=' + encodeURIComponent(f.id));
    const html = await res.text();
    if (seq !== _bookLoadSeq) return; // 連続スワイプで古い読み込みが後から上書きしないように
    if (_bookFrame) _bookFrame.srcdoc = injectSwipe(html);
  } catch (e) {
    if (seq !== _bookLoadSeq) return;
    if (_bookFrame) _bookFrame.srcdoc = `<p style="font-family:sans-serif;padding:20px">読み込めませんでした（${esc(e.message || e)}）</p>`;
  } finally {
    if (seq === _bookLoadSeq && load) load.style.display = 'none';
  }
}

function openBook(idx) {
  closeBook();
  const ov = document.createElement('div');
  ov.className = 'books-overlay';
  ov.id = 'books-overlay';
  ov.innerHTML = `
    <div class="books-bar">
      <button type="button" id="books-close">← 戻る</button>
      <span class="books-title"></span>
      <span class="books-nav">
        <button type="button" id="books-prev" aria-label="前のスコアブック">◀</button>
        <button type="button" id="books-next" aria-label="次のスコアブック">▶</button>
      </span>
    </div>
    <div class="books-load" id="books-load">読み込み中…</div>
    <iframe class="books-frame" id="books-frame" sandbox="allow-scripts"></iframe>`;
  document.body.appendChild(ov);
  ov.querySelector('#books-close').addEventListener('click', closeBook);
  ov.querySelector('#books-prev').addEventListener('click', () => goBook('prev'));
  ov.querySelector('#books-next').addEventListener('click', () => goBook('next'));
  _bookFrame = ov.querySelector('#books-frame');
  window.addEventListener('message', onBookSwipeMessage);
  // バー部分など iframe 外のタッチはこちら側でも受ける（iframe 内は差し込みスクリプト担当）
  attachSwipeNav(ov, { next: () => goBook('next'), prev: () => goBook('prev') });
  loadBook(idx);
}

function closeBook() {
  window.removeEventListener('message', onBookSwipeMessage);
  _bookFrame = null;
  _bookIdx = -1;
  const ov = document.querySelector('#books-overlay');
  if (ov) ov.remove();
}
