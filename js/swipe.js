// 左右スワイプで前後の項目へ移動するための共通ヘルパー（v0.7.41、判定を v0.7.42 で改修）。
// 水平スクロールできる要素の上では、その要素がその方向へまだスクロールできる間は
// 発火しない（スコア表などの閲覧を妨げない）。
// v0.7.42：そのタッチで横スクロールが実際に動いた場合は移動しない（スクロールして
// 端まで行った拍子に切り替わる違和感への対策）。端に到達済みの状態から新たに始めた
// スワイプ（スクロールが動かない）でのみ移動する。

export const SWIPE_MIN_X = 60; // 発火に必要な水平移動量(px)
export const SWIPE_MAX_Y = 40; // これを超える縦移動は縦スクロールとみなして発火しない

// スワイプ判定（純粋関数）。戻り値 'next' | 'prev' | null
// 左スワイプ（dx<0）= 次へ、右スワイプ（dx>0）= 前へ。
export function swipeDirection(dx, dy) {
  if (Math.abs(dx) < SWIPE_MIN_X) return null;
  if (Math.abs(dy) > SWIPE_MAX_Y) return null;
  if (Math.abs(dy) * 2 > Math.abs(dx)) return null;
  return dx < 0 ? 'next' : 'prev';
}

// target から boundary までの祖先をたどり、スワイプ方向へまだ横スクロールできる
// 要素があれば true（その場合はスワイプ移動を発火しない）。
export function canScrollFurther(target, dir, boundary) {
  let el = target;
  while (el && el.nodeType === 1) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const max = el.scrollWidth - el.clientWidth;
      if (dir === 'next' && el.scrollLeft < max - 1) return true;
      if (dir === 'prev' && el.scrollLeft > 1) return true;
    }
    if (el === boundary) break;
    el = el.parentElement;
  }
  return false;
}

// スワイプ開始時点で、target から boundary までの祖先にある横スクロール可能な
// 要素の scrollLeft を記録する（v0.7.42）。
export function snapshotScrollLefts(target, boundary) {
  const list = [];
  let el = target;
  while (el && el.nodeType === 1) {
    if (el.scrollWidth > el.clientWidth + 1) {
      list.push({ el, left: el.scrollLeft });
    }
    if (el === boundary) break;
    el = el.parentElement;
  }
  return list;
}

// 記録時点からどれか1つでも scrollLeft が変わっていれば true。
// そのタッチで横スクロールが実際に起きたことの判定に使う。
export function scrollMovedSince(snapshot) {
  return snapshot.some(s => s.el.scrollLeft !== s.left);
}

// 先頭／末尾で移動できないときの軽いバウンス表示
export function bounce(el, dir) {
  if (!el || typeof el.animate !== 'function') return;
  const x = dir === 'next' ? -14 : 14;
  el.animate([
    { transform: 'translateX(0)' },
    { transform: `translateX(${x}px)` },
    { transform: 'translateX(0)' },
  ], { duration: 260, easing: 'ease-out' });
}

// el にスワイプ移動を取り付ける。nav = { next: fn|null, prev: fn|null }
// 移動先が無い方向へスワイプした場合はバウンスだけ返す（ループしない）。
export function attachSwipeNav(el, nav) {
  if (!el) return;
  let sx = 0, sy = 0, startTarget = null, startScrolls = [], tracking = false;
  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { tracking = false; return; }
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; startTarget = e.target;
    startScrolls = snapshotScrollLefts(e.target, el);
    tracking = true;
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (!tracking) return;
    tracking = false;
    const t = e.changedTouches[0];
    if (!t) return;
    const dir = swipeDirection(t.clientX - sx, t.clientY - sy);
    if (!dir) return;
    // そのタッチで横スクロールが実際に動いた場合は移動しない（v0.7.42）。
    // 端に到達済みの状態から新たに始めたスワイプ（スクロールが動かない）でのみ移動する。
    if (scrollMovedSince(startScrolls)) return;
    if (canScrollFurther(startTarget, dir, el)) return;
    const fn = dir === 'next' ? nav.next : nav.prev;
    if (fn) fn();
    else bounce(el, dir);
  }, { passive: true });
}
