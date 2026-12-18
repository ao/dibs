#!/usr/bin/env node
/**
 * check-dashes.mjs: no em dash (U+2014), and no en dash (U+2013) used as one, in any text file of
 * the tree, outside the short list below.
 *
 *   node scripts/check-dashes.mjs [ROOT]   every file of the tree: git's list where ROOT is a
 *                                          checkout's top, else a walk (the gates' archive has no git)
 *
 * Prints `check-dashes: no em dash, and no spaced en dash.` and exits 0; or one line per hit,
 * `path:line: text`, then the count on stderr, and exits 1.
 *
 * Why. Ruling R4 of the one-repository plan (2026-12-18): this repository is public, and its text
 * says what it says without em dashes, by the owner's rule. One stream rewrote every sentence a
 * person reads by hand, and the next rewrote the rest (comments, test titles, the recorded
 * baselines' ids) by one deterministic function. Without a check, the next comment brings the
 * glyph back.
 *
 * What counts:
 *   - U+2014 anywhere on a line;
 *   - U+2013 with whitespace, or the line's edge, on both sides: a dash. An en dash between two
 *     things with no space ("⌘1–⌘4", "S–M", "3–5") is a range and stays.
 *
 * Text a program must still compare or process writes the glyph as its language's escape
 * (`\u{2014}` in Rust, `\u2014` in JavaScript and JSON, `\2014` in CSS), so the bytes are the same
 * and the source holds no glyph. A file with a NUL in its first 8 KB, or an image, font or archive
 * by its name, is not text and is not read.
 *
 * Where a dash may still stand (ALLOWED), each with its reason:
 *   - the shipped migrations' SQL in store/migrations.rs, check-name's frozen spans: a database has
 *     already run that text and it is never edited (AGENTS.md §1.6). A Rust `//` comment inside
 *     those spans is not migration text and is checked like any other line.
 * Not needed, so not listed: check-name's frozen constants are byte arrays (no glyph in the
 * source), and no file format here lacks an escape for one.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frozenSpans } from './check-name.mjs';

const MIGRATIONS_RS = 'src-tauri/src/store/migrations.rs';

/** The only places a dash may stand, and why. */
export const ALLOWED = [
  {
    path: MIGRATIONS_RS,
    where: "the SQL inside check-name's frozen spans (frozenSpans), not a // comment line among it",
    why: 'shipped migrations are never edited: a database has already run their text (AGENTS.md §1.6)',
  },
];

/** A line's dashes: an em dash anywhere, or an en dash with whitespace or the line's edge on both sides. */
const DASH = /\u2014|(?:^|\s)\u2013(?=\s|$)/;

/** `[{ line, text }]` for the file at `path` (relative, with `/`) holding `text`. */
export function offending(path, text) {
  const spans = path === MIGRATIONS_RS ? frozenSpans(text) : [];
  const out = [];
  text.split('\n').forEach((raw, i) => {
    if (!DASH.test(raw)) return;
    const line = i + 1;
    const frozen = spans.some(([from, to]) => line >= from && line <= to) && !/^\s*\/\//.test(raw);
    if (!frozen) out.push({ line, text: raw.trim() });
  });
  return out;
}

const BINARY = /\.(png|icns|ico|jpe?g|gif|webp|pdf|woff2?|ttf|otf|db|sqlite|gz|tgz|zip|dmg|tar|car|nib|tiff?|wasm|node)$/i;
/** Build output and dependencies, for a tree with no git to ask. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'dist-ssr', 'gen', 'release', 'test-results', 'playwright-report', 'blob-report', 'coverage']);

function walk(root, dir = root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, join(dir, entry.name), out);
    } else if (entry.isFile()) out.push(relative(root, join(dir, entry.name)).split(sep).join('/'));
  }
  return out;
}

/** git's list when `root` is a checkout's top, else a walk; as check-name.mjs reads a tree. */
function files(root) {
  if (existsSync(join(root, '.git'))) {
    try {
      const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 });
      return listed.split('\0').filter(Boolean).sort();
    } catch {
      // no git to ask: walk it
    }
  }
  return walk(root).sort();
}

/** `[{ path, line, text }]` for the tree under `root`. */
export function scan(root) {
  const found = [];
  for (const path of files(root)) {
    if (BINARY.test(path)) continue;
    const full = join(root, path);
    let bytes;
    try {
      if (!lstatSync(full).isFile()) continue;
      bytes = readFileSync(full);
    } catch {
      continue; // listed by git and deleted in the working tree
    }
    if (bytes.subarray(0, 8192).includes(0)) continue;
    for (const hit of offending(path, bytes.toString('utf8'))) found.push({ path, ...hit });
  }
  return found;
}

/** Prints the hits, then the count on stderr once stdout has taken them (check-name.mjs's report). */
function report(hits) {
  if (hits.length === 0) {
    process.stdout.write('check-dashes: no em dash, and no spaced en dash.\n');
    return;
  }
  process.exitCode = 1;
  const body = hits.map((hit) => `${hit.path}:${hit.line}: ${hit.text.length > 200 ? `${hit.text.slice(0, 200)}…` : hit.text}`);
  process.stdout.write(`${body.join('\n')}\n`, () => {
    process.stderr.write(
      `\ncheck-dashes: ${hits.length} line${hits.length === 1 ? ' has' : 's have'} an em dash or a spaced en dash. ` +
        'Say it with a colon, a comma, parentheses or a full stop; where a program needs the character, ' +
        "write its escape. The only places one may stand are listed in scripts/check-dashes.mjs.\n",
    );
  });
}

function main(args) {
  if (args.length > 1 || args[0]?.startsWith('-')) {
    process.stderr.write('usage: check-dashes.mjs [ROOT]\n');
    process.exitCode = 2;
    return;
  }
  const root = args[0] ? resolve(args[0]) : join(fileURLToPath(new URL('.', import.meta.url)), '..');
  report(scan(root));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2));
