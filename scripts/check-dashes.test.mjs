// @vitest-environment node
/**
 * `scripts/check-dashes.mjs`: no em dash, and no en dash used as one, in the tree's text, except in
 * the shipped migrations' SQL. Each case is the smallest input that shows one rule. The glyphs are
 * built from their code points, so this file holds none and the check reads it like any other.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { ALLOWED, offending, scan } from './check-dashes.mjs';

const EM = String.fromCharCode(0x2014);
const EN = String.fromCharCode(0x2013);
const CHECK = join(dirname(fileURLToPath(import.meta.url)), 'check-dashes.mjs');
const MIGRATIONS = 'src-tauri/src/store/migrations.rs';

const scratch = mkdtempSync(join(tmpdir(), 'check-dashes-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let trees = 0;
/** A fresh directory with `files` (path to text or bytes) written into it, and no git. */
function tree(files) {
  const root = join(scratch, `tree-${trees++}`);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}
const lines = (path, text) => offending(path, text).map((hit) => hit.line);
const cli = (root) => spawnSync(process.execPath, [CHECK, root], { encoding: 'utf8' });

/** A migrations.rs shaped as check-name's frozenSpans reads it: the shipped text, then code after. */
const migrations = (sql, comment, after) =>
  [
    'const MIGRATIONS: &[(u32, &str)] = &[(',
    '    1,',
    '    r#"',
    `    -- ${sql}`,
    '    "#,',
    `    // ${comment}`,
    ')];',
    `// ${after}`,
  ].join('\n');

describe('a line', () => {
  it('is refused for an em dash anywhere on it', () => {
    expect(lines('a.ts', `// a ${EM} b`)).toEqual([1]);
    expect(lines('a.ts', `x\nconst s = 'a${EM}b';`)).toEqual([2]);
    expect(lines('a.md', `${EM}`)).toEqual([1]);
  });

  it('is refused for an en dash used as a dash: a space or the line edge on both sides', () => {
    expect(lines('a.md', `the field ${EN} and the row`)).toEqual([1]);
    expect(lines('a.md', `${EN} a bullet`)).toEqual([1]);
    expect(lines('a.md', `ends ${EN}`)).toEqual([1]);
  });

  // check-specs.py parses sizes like S–M, and the README names chords ⌘1–⌘4: a range is not a dash.
  it('keeps an en dash between two things with no space: a range', () => {
    expect(lines('a.md', `⌘1${EN}⌘4, sizes S${EN}M, pages 3${EN}5, and 10:00${EN}11:00`)).toEqual([]);
  });

  it('is left alone when the dash is written as its escape', () => {
    expect(lines('a.rs', 'const S: &str = " \\u{2014} cut short";')).toEqual([]);
    expect(lines('a.ts', "const s = ' \\u2014 cut short';")).toEqual([]);
    expect(lines('a.css', 'a::before { content: "\\2014"; }')).toEqual([]);
  });
});

describe('the shipped migrations', () => {
  it('may keep a dash in their SQL, and nowhere else in the file', () => {
    const text = migrations(`a column ${EM} the hash`, `a Rust comment ${EM} not SQL`, `after the spans ${EM} checked`);
    // Line 4 is SQL inside the frozen span; 6 is a // comment inside it; 8 is past it.
    expect(lines(MIGRATIONS, text)).toEqual([6, 8]);
  });

  it('are the only entry the allowlist has, and it says why', () => {
    expect(ALLOWED.map((entry) => entry.path)).toEqual([MIGRATIONS]);
    for (const entry of ALLOWED) expect(entry.why.length).toBeGreaterThan(20);
  });

  it('are exempt only at that exact path: a copy beside it is checked', () => {
    const text = migrations(`sql ${EM} here`, 'fine', 'fine');
    expect(lines('src-tauri/src/store/migrations_copy.rs', text)).toEqual([4]);
  });
});

describe('the tree', () => {
  it('walks a tree with no git, as the gates run it, skipping build output and binaries', () => {
    const root = tree({
      'src/a.ts': `// one ${EM} two\n`,
      'src/clean.ts': '// one, two\n',
      'node_modules/x/index.js': `// ${EM}\n`,
      'src-tauri/target/debug/out.txt': `${EM}\n`,
      'icon.png': `${EM}`,
      'blob.bin': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`${EM}`)]),
    });
    expect(scan(root).map((hit) => `${hit.path}:${hit.line}`)).toEqual(['src/a.ts:1']);
  });

  it('exits 0 on a clean tree and 1 on a dirty one, naming path:line', () => {
    const clean = cli(tree({ 'a.md': 'all said, with commas: and colons\n' }));
    expect(clean.status).toBe(0);
    expect(clean.stdout).toMatch(/no em dash/);
    const dirty = cli(tree({ 'a.md': 'fine\n', 'b/c.rs': `fn f() {}\n// a ${EM} b\n` }));
    expect(dirty.status).toBe(1);
    expect(dirty.stdout).toContain('b/c.rs:2: // a');
    expect(dirty.stderr).toMatch(/1 line has an em dash or a spaced en dash/);
  });
});
