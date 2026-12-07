import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { THEME, THEME_CSS_VARS } from '@mockora/shared';

/**
 * TH-1: Studio's globals.css and the invitation emails share one set of
 * theme tokens (@mockora/shared THEME). This fails when either side changes
 * without the other.
 */
const css = readFileSync(fileURLToPath(new URL('../app/globals.css', import.meta.url)), 'utf8');

function block(selector: RegExp): string {
  const m = css.match(selector);
  assert.ok(m, `missing ${selector}`);
  return m[1]!;
}
function value(src: string, name: string): string | undefined {
  return src.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();
}

describe('TH-1 theme tokens match globals.css', () => {
  it(':root brand tokens', () => {
    const root = block(/^:root \{([\s\S]*?)^\}/m);
    for (const [v, key] of Object.entries(THEME_CSS_VARS.root)) {
      assert.equal(value(root, v), THEME[key], v);
    }
  });

  it('dark and light surfaces, ink, muted and line', () => {
    const dark = block(/^:root,\n\[data-theme='dark'\] \{([\s\S]*?)^\}/m);
    const light = block(/^\[data-theme='light'\] \{([\s\S]*?)^\}/m);
    for (const [v, key] of Object.entries(THEME_CSS_VARS.scheme)) {
      assert.equal(value(dark, v), THEME.dark[key], `dark ${v}`);
      assert.equal(value(light, v), THEME.light[key], `light ${v}`);
    }
  });
});
