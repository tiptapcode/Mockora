import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { placeMenu } from './menu-position';

/** Issue 4: every menu stays inside the viewport, including narrow and desktop sizes. */
describe('placeMenu', () => {
  const base = { width: 200, height: 120, viewportWidth: 1280, viewportHeight: 800 };

  it('opens at the pointer when it fits', () => {
    assert.deepEqual(placeMenu({ ...base, x: 100, y: 100 }), { left: 100, top: 100 });
  });

  it('flips left and up near the right and bottom edges', () => {
    assert.deepEqual(placeMenu({ ...base, x: 1250, y: 780 }), { left: 1050, top: 660 });
  });

  it('a button menu flips above the button, not above its own top', () => {
    assert.deepEqual(placeMenu({ ...base, x: 100, y: 760, flipAboveY: 730 }), { left: 100, top: 610 });
  });

  it('shifts inside the margin when neither side fits (narrow window)', () => {
    const p = placeMenu({ ...base, x: 150, y: 10, viewportWidth: 320 });
    assert.ok(p.left >= 8 && p.left + 200 <= 312, JSON.stringify(p));
  });

  it('a menu wider or taller than the viewport is capped and scrolls instead of being cut', () => {
    const p = placeMenu({ x: 10, y: 10, width: 400, height: 900, viewportWidth: 320, viewportHeight: 600 });
    assert.deepEqual(p, { left: 8, top: 8, maxWidth: 304, maxHeight: 584 });
  });

  it('sweep: every pointer position on several window sizes keeps the whole menu visible', () => {
    for (const [vw, vh] of [[320, 480], [375, 667], [768, 1024], [1024, 640], [1440, 900]] as const) {
      for (let x = 0; x <= vw; x += 7) {
        for (let y = 0; y <= vh; y += 11) {
          const p = placeMenu({ ...base, x, y, viewportWidth: vw, viewportHeight: vh });
          assert.ok(p.left >= 8 && p.left + 200 <= vw - 8, `x ${x} on ${vw}`);
          assert.ok(p.top >= 8 && p.top + 120 <= vh - 8, `y ${y} on ${vh}`);
        }
      }
    }
  });
});
