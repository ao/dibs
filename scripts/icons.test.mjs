// @vitest-environment node
/**
 * One mark, the D tile, everywhere Dibs shows one: the bundle's icons are rendered from
 * src-tauri/icons/source/dibs-icon.svg, and the web build's favicon (public/favicon.svg, which
 * index.html links) draws the same tile and the same D. The regression this catches is the one
 * that happened: the favicon was a dark tile with the earlier product's initial set in a font,
 * left behind when the app's icon became the D tile, and nothing compared the two.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const SOURCE = read('src-tauri/icons/source/dibs-icon.svg');
const FAVICON = read('public/favicon.svg');

/** The parts of the mark: the D's path and stroke, the tile's corner, and every gradient stop. */
function mark(svg) {
  const d = /<path d="([^"]+)"/.exec(svg)?.[1];
  const stroke = /<path[^>]*stroke-width="([^"]+)"/.exec(svg)?.[1];
  const rx = [...svg.matchAll(/<rect [^>]*rx="([^"]+)"/g)].map((m) => m[1]);
  const stops = [...svg.matchAll(/<stop ([^>]+)\/>/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());
  return { d, stroke, rx, stops };
}

describe('the favicon', () => {
  it("draws the icon source's tile and D, in the source's colours", () => {
    const source = mark(SOURCE);
    expect(source.d).toBeTruthy();
    expect(mark(FAVICON)).toEqual(source);
  });

  it('is a drawing, with no letter set in a font', () => {
    // A <text> glyph depends on whichever font the browser finds, and was how the old tile drew
    // its initial.
    expect(FAVICON).not.toMatch(/<text\b/);
    expect(read('index.html')).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />');
  });
});
