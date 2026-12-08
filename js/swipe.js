// 左右スワイプで前後の項目へ移動するための共通ヘルパー（v0.7.41）。
// 水平スクロールできる要素の上では、その要素がその方向へまだスクロールできる間は
// 発火しない（スコア表などの閲覧を妨げない）。スクロール端まで来たときだけ移動する。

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
  let sx = 0, sy = 0, startTarget = null, tracking = false;
  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { tracking = false; return; }
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; startTarget = e.target; tracking = true;
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (!tracking) return;
    tracking = false;
    const t = e.changedTouches[0];
    if (!t) return;
    const dir = swipeDirection(t.clientX - sx, t.clientY - sy);
    if (!dir) return;
    if (canScrollFurther(startTarget, dir, el)) return;
    const fn = dir === 'next' ? nav.next : nav.prev;
    if (fn) fn();
    else bounce(el, dir);
  }, { passive: true });
}
