/**
 * Issue 4: where a menu opened at (x, y) goes so all of it stays on screen.
 * It opens right/down from the pointer, flips left/up when that would
 * overflow, then shifts inside the margin; a menu taller than the viewport
 * is pinned to the top and scrolls.
 */
export type MenuPlacement = { left: number; top: number; maxHeight?: number; maxWidth?: number };

export function placeMenu(input: {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  /** a menu under a button flips to above the button's top, not above y */
  flipAboveY?: number;
}): MenuPlacement {
  const m = input.margin ?? 8;
  const vw = Math.max(0, input.viewportWidth);
  const vh = Math.max(0, input.viewportHeight);
  const out: MenuPlacement = { left: input.x, top: input.y };

  const roomW = Math.max(0, vw - 2 * m);
  const w = Math.min(input.width, roomW);
  if (input.width > roomW) out.maxWidth = roomW;
  let left = input.x;
  if (left + w > vw - m) left = input.x - w; // flip to the left of the pointer
  out.left = Math.round(Math.max(m, Math.min(left, vw - m - w)));

  const roomH = Math.max(0, vh - 2 * m);
  if (input.height > roomH) {
    out.top = m;
    out.maxHeight = roomH;
  } else {
    let top = input.y;
    if (top + input.height > vh - m) top = (input.flipAboveY ?? input.y) - input.height; // flip above
    out.top = Math.round(Math.max(m, Math.min(top, vh - m - input.height)));
  }
  return out;
}
