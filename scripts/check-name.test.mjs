// @vitest-environment node
/**
 * `scripts/check-name.mjs`: every former product name — Magpie, Magpad, Ataiva HQ and the prefixes
 * and magic derived from them — refused in the whole tree, in the built web assets and in the built
 * bundle, except in the few places the 0.5.1 design names. Each case is the smallest input that
 * shows one rule, as the check sees it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EXCEPTED_PATHS,
  REFUSED,
  allowedLiterals,
  bundleExceptions,
  frozenSpans,
  offending,
  scan,
  scanBundle,
  stringsOf,
} from './check-name.mjs';
import { makeApp } from './lib/fake-app.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = join(REPO, 'scripts', 'check-name.mjs');
const MIGRATIONS = 'src-tauri/src/store/migrations.rs';

const scratch = mkdtempSync(join(tmpdir(), 'check-name-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let trees = 0;
/** A fresh directory, with `files` (path → text or bytes) written into it. */
function tree(files = {}) {
  const root = join(scratch, `tree-${trees++}`);
  mkdirSync(root, { recursive: true });
  for (const [path, body] of Object.entries(files)) put(root, path, body);
  return root;
}
function put(root, path, body) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
const names = (path, text, options) => offending(path, text, options).map((hit) => hit.name);
const flagged = (path, text, options) => offending(path, text, options).length > 0;
const cli = (...args) => spawnSync(process.execPath, [CHECK, ...args], { encoding: 'utf8' });

/** A Rust `[u8; N]` constant spelling `text` as bytes only, as capture/pipeline.rs spells its tag. */
const byteConstant = (name, text) => {
  const bytes = [...Buffer.from(text, 'latin1')].map((b) => `0x${b.toString(16).padStart(2, '0')}`);
  return `const ${name}: [u8; ${bytes.length}] = [\n    ${bytes.join(', ')},\n];\n`;
};

/** The five frozen constants' files, as fixtures: each spells a made-up value holding the old name. */
const FROZEN_FIXTURES = {
  'src-tauri/src/capture/pipeline.rs': byteConstant('IMAGE_PAIR_TAG', 'magpie: a fixture image tag\0'),
  'src-tauri/src/capture/rebuild.rs':
    byteConstant('MEANING_DOMAIN', 'magpie fixture meaning 1\0') + byteConstant('RENDERING_DOMAIN', 'magpie fixture rendering 2\0'),
  'src-tauri/src/links.rs': `pub ${byteConstant('OLD_CLIP', 'magpie fixture link/')}`,
  'src-tauri/src/vault/privacy.rs': byteConstant('OLD_PRIVATE_LINE', 'magpie fixture: private'),
};

describe('what the check refuses', () => {
  // The 0.5.0 check refused only a capitalised "Magpie" a person could read, because every
  // identity name was still lower-case `magpie`. 0.5.1 renames those too, so every spelling is a
  // stray: in any case, inside an identifier, and in a file's name, where a sed over contents
  // never looks.
  it('refuses every former name in any case, inside identifiers, and in file names', () => {
    expect(offending('src/x.ts', 'const said = "Magpie is great";')).toEqual([
      { line: 1, text: 'const said = "Magpie is great";', name: 'Magpie' },
    ]);
    for (const line of [
      'config_dir.join("magpie.db")',
      'MAGPIE_VERSION="${MAGPIE_VERSION:-}"',
      'if (holdsMagpiesData(path))',
      'fn magpies_own_folders() {}',
      'swift/MagpieNative/Probe.swift',
      'import { x } from "@magpie/api";',
      '[the clip](magpie://clip/42)',
    ]) {
      expect(names('src/x.ts', line), line).toEqual(['Magpie']);
    }
    for (const line of ['About Magpad', 'Mixed case: MagPad', 'MAGPAD_VERSION=1', 'https://github.com/ao/magpad-releases']) {
      expect(names('src/x.ts', line), line).toEqual(['Magpad']);
    }
    for (const line of [
      'About Ataiva HQ',
      'Ataiva-HQ.zip',
      'ATAIVA_HQ_VERSION="0.5.0"',
      'struct AtaivaHqInstall;',
      'pub const NEW_DIR: &str = "com.ataiva.hq";',
      'https://github.com/ao/hq-releases/releases/latest/download/latest.json',
      'https://github.com/ao/hq-app',
      // A regex literal escapes the dots and the space; it still names the old app.
      '/com\\.ataiva\\.hq/',
      '/Ataiva\\ HQ/',
    ]) {
      expect(names('src/x.ts', line), line).toEqual(['Ataiva HQ']);
    }
    // A file's own name is line 0, so a renamed folder is found even when every line in it is clean.
    expect(offending('src-tauri/swift/MagpieNative/Probe.swift', 'import Foundation\n')).toEqual([
      { line: 0, text: 'src-tauri/swift/MagpieNative/Probe.swift', name: 'Magpie' },
    ]);
    expect(offending('docs/plans/2026-11-03-magpad-r1-rename.md', 'Magpad\n').map((h) => h.line)).toEqual([0, 1]);
    // The product's own name, its identifiers and its link scheme are what every one becomes.
    for (const line of ['About Dibs', '"identifier": "com.ataiva.dibs",', 'dibs://clip/42', 'config_dir.join("dibs.db")']) {
      expect(flagged('src/x.ts', line), line).toBe(false);
    }
  });

  // The prefixes are short, so each pattern carries a boundary: without it `bmp`, `temp-file` and
  // `amp-` would be strays, and the worklist would be noise nobody reads to the end.
  it('refuses the MAG- id prefix, the mpc-, mpa-, mps-, mpf- and mp- prefixes, with or without `--`, and MGPNEST, and not bmp, temp-, amp-, a bare HQ or mp', () => {
    for (const [line, name] of [
      ['Scenario: MAG-066 a pasted image keeps its caption', 'the MAG- id prefix'],
      ['// Spec: MAG-M42', 'the MAG- id prefix'],
      ['.mpc-rename { color: red; }', 'the mpc- prefix'],
      ['<div className="mpc-hub">', 'the mpc- prefix'],
      ['color: var(--mp-accent);', 'the mp- prefix'],
      // A custom property is `--` then the prefix. The boundary keeps `-` out so `x-mpc-` is no hit,
      // and a rule that forgot the `--` case let `--mpc-preview-w` through the first CSS rename.
      ['style={{ "--mpc-preview-w": w }}', 'the mpc- prefix'],
      ['height: var(--mpc-header-h);', 'the mpc- prefix'],
      ['.mpa-root { color: red; }', 'the mpa-, mps- and mpf- prefixes'],
      ['color: var(--mpa-hl-color);', 'the mpa-, mps- and mpf- prefixes'],
      ['<span className="mps-dot">', 'the mpa-, mps- and mpf- prefixes'],
      ['.mpf-choice { }', 'the mpa-, mps- and mpf- prefixes'],
      ['<li class="mp-row">', 'the mp- prefix'],
      // `\n` in a string literal is a line break to a reader; the prefix after it starts a word.
      ['const css = "a\\nmp-row";', 'the mp- prefix'],
      ['const MAGIC: &[u8] = b"MGPNEST";', 'MGPNEST'],
    ]) {
      expect(names('src/x.ts', line), line).toEqual([name]);
    }
    for (const line of [
      'icon.bmp',
      'mktemp -d temp-XXXX',
      'the amp-hour',
      '&amp-sign',
      'the HQ office',
      'mp',
      'mp3',
      'IMAG-1',
      'DIBS-066 and DIBS-M42',
      'var(--dibs-accent); .dibs-hub-rename',
      'var(--dibs-hub-preview-w); .dibs-actions-root; .dibs-sync-dot; .dibs-files-choice',
      'x-mpc-y and x-mpa-y and a-mps-b',
      'mpg-1 and mpa and mps_x',
      'DIBNEST',
    ]) {
      expect(flagged('src/x.ts', line), line).toBe(false);
    }
    // Every refused name is one entry with a name, so a hit says which it is.
    expect(new Set(REFUSED.map((r) => r.name)).size).toBe(REFUSED.length);
  });

  // The 0.5.1 final review's F5. Two rules wanted a particular character after the dash, so the
  // features README's placeholder `MAG-###` and a plan's `--mp-*:` passed. `MAG-` is refused before
  // anything now, and the mp prefixes before anything but a space.
  it('refuses MAG- before anything, and the mp prefixes before anything but a space', () => {
    for (const [line, name] of [
      ['1. `features/<domain>/MAG-###-<slug>.feature`', 'the MAG- id prefix'],
      ['The scenario name ends with `[MAG-### #n]`', 'the MAG- id prefix'],
      ['30-capabilities/*/MAG-*.md', 'the MAG- id prefix'],
      ['collect each `--mp-*:` in `:root`', 'the mp- prefix'],
      ['.mp-2 { }', 'the mp- prefix'],
      ['var(--mpa-*)', 'the mpa-, mps- and mpf- prefixes'],
      ['"mps-_x"', 'the mpa-, mps- and mpf- prefixes'],
    ]) {
      expect(names('src/x.ts', line), line).toEqual([name]);
    }
    // A space after the dash is prose naming the prefix, and the boundary still keeps words out.
    for (const line of ['the mp- prefix', 'an mpa- or mps- class', 'IMAG-1', 'temp-*', 'bmp-1']) {
      expect(flagged('src/x.ts', line), line).toBe(false);
    }
  });
});

describe('where a former name may stand', () => {
  // The design's list (§ "How a stray name is kept out") and nothing else. The places the 0.5.0
  // check let the old name stand (dated documents, release notes, the spec suite's copies, the
  // baselines, the identity pins) are refused now: each was renamed by a later task of the plan.
  // The design and its plan were exceptions too until 2026-12-18, when the plans left this public
  // repository for the maintainer's private one: a copy put back here is not an exception.
  it('allows a former name only in the check, its test and the shipped migrations', () => {
    expect(EXCEPTED_PATHS.map((entry) => entry.path)).toEqual(['scripts/check-name.mjs', 'scripts/check-name.test.mjs']);
    const every = 'Magpie, magpad, Ataiva HQ, MAG-066, .mpc-x, --mpc-x, --mp-x, .mpa-x, --mpa-x, mps-x, mpf-x, MGPNEST';
    for (const { path, why } of EXCEPTED_PATHS) {
      expect(offending(path, every), path).toEqual([]);
      expect(why, path).toMatch(/\w{3}/);
    }
    for (const path of [
      'docs/superpowers/plans/2026-09-17-x.md',
      'docs/superpowers/specs/2026-11-03-magpad-0.5.0-design.md',
      'docs/superpowers/HANDOFF.md',
      'docs/superpowers/specs/2026-12-08-dibs-0-5-1-one-name-design.md',
      'docs/superpowers/plans/2026-12-08-dibs-0-5-1-one-name.md',
      'release/v0.5.0/notes.md',
      'spec-trace.tsv',
      'baselines/v0.4.0/vitest.json',
      'src-tauri/tests/identity.rs',
      // The bridge from 0.5.0 was an exception until 0.5.2 deleted it: one put back is not one.
      'src-tauri/src/bridge_0_5_0.rs',
      'src-tauri/src/bridge_0_5_0_tests.rs',
      'scripts/check-name.mjs.orig',
    ]) {
      expect(flagged(path, every), path).toBe(true);
    }

    // A shipped migration is never edited (AGENTS.md §1.6): its text, comments included, may keep
    // what it said. The rest of migrations.rs is living code and is renamed like any other.
    const text = [
      '/// Every migration Magpie ran.', // 1: outside
      'const MIGRATIONS: &[(u32, &str)] = &[(', // 2
      '    1,',
      '    r#"',
      '    -- The search index Magpie actually queries.', // 5: inside
      '    "#,',
      '), (',
      '    // 13 rewrites the old links in the five columns that can hold one.',
      '    13,',
      "    r#\"UPDATE notes SET body = replace(body, 'magpie://clip/', 'dibs://clip/');\"#,", // 10: inside
      ')];', // 11
      '',
      '/// A note Magpie writes.', // 13: outside
      'pub(super) const PRERELEASE_10: [(&str, &str); 1] = [', // 14
      '    ("da000c3", r#"CREATE TABLE magpie_sync (x);"#),', // 15: inside
      '];', // 16
      'const COPY_CHILD_DB: &str = "MAGPIE_COPY_CHILD_DB";', // 17: outside
    ].join('\n');
    expect(frozenSpans(text)).toEqual([
      [2, 11],
      [14, 16],
    ]);
    expect(offending(MIGRATIONS, text).map((h) => h.line)).toEqual([1, 13, 17]);
    // The spans are migrations.rs's alone: the same text anywhere else is refused throughout.
    expect(offending('src-tauri/src/store/notes.rs', text).map((h) => h.line)).toEqual([1, 5, 10, 13, 15, 17]);
    // The premise, on the real file: both spans are found, and migration 13's SQL is inside one.
    const real = frozenSpans(readFileSync(join(REPO, MIGRATIONS), 'utf8'));
    expect(real).toHaveLength(2);
  });

  // 0.5.1 let the installer's lines marked as the bridge's say the 0.5.0 name. With the bridge
  // deleted in 0.5.2 nothing honours a marker: a line that excused itself would keep an old name
  // for good, in the installer or anywhere else.
  it('lets no line excuse itself, in the installer or anywhere else', () => {
    const line = 'if [ "$id" = dev.magpie.app ]; then # bridge-0.5.0: a 0.5.0 Dibs.app carries the old bundle id';
    for (const path of ['scripts/install.sh', 'scripts/install.test.mjs', 'scripts/lib/fake-app.mjs', 'src/x.ts']) {
      expect(names(path, line), path).toEqual(['Magpie']);
    }
    const root = tree({ 'scripts/install.sh': `${line}\n`, 'src-tauri/src/bridge_0_5_0.rs': 'pub const OLD_BUNDLE_ID: &str = "dev.magpie.app";\n' });
    expect(scan(root).map((h) => `${h.path}:${h.line}`)).toEqual(['scripts/install.sh:1', 'src-tauri/src/bridge_0_5_0.rs:1']);
  });
});

describe('the built bundle', () => {
  it("reads a binary's printable runs as strings(1) does, tabs included, six bytes or more", () => {
    const bytes = Buffer.concat([Buffer.from('ab\0'), Buffer.from('abc\tdef'), Buffer.from([0x01, 0xe2]), Buffer.from('xyz12')]);
    expect(stringsOf(bytes)).toEqual(['abc\tdef']);
    expect(stringsOf(bytes, 2)).toEqual(['ab', 'abc\tdef', 'xyz12']);
  });

  // The web assets are embedded compressed, so the bundle's own strings show only what Rust and
  // Swift put there: a symbol, a literal, the signature's identifier. The migrations' literals and
  // the frozen constants have to ship, and the linker lays literals back to back, so one printable
  // run often holds several and is a substring of none (pre-flight F1, F2).
  it("finds a former name in a built bundle's file names, Info.plist and binary strings, except the migrations' own literals and the frozen constants", () => {
    const tag = 'magpie: a fixture image tag';
    const sql = "UPDATE notes SET body = replace(body, 'magpie://clip/', 'dibs://clip/');";
    const root = tree({
      [MIGRATIONS]: [
        'const MIGRATIONS: &[(u32, &str)] = &[(',
        '    // A "magpie-in-a-comment" is not a literal.',
        '    12,',
        // A char literal that is a quote, then a string: a lexer that took the quote for a
        // string's start would be inside out from here on.
        "    if '\"' == QUOTE { \"no former name here\" } else { \"\" },",
        '), (',
        '    13,',
        '    r#"',
        `    ${sql}`,
        '    "#,',
        ')];',
        'pub(super) const PRERELEASE_10: [(&str, &str); 0] = [',
        '];',
      ].join('\n'),
      ...FROZEN_FIXTURES,
    });
    // The premise: the literals and the exceptions are read from the tree, not from a list.
    const literals = allowedLiterals(root);
    expect(literals).toEqual(expect.arrayContaining(['no former name here', sql]));
    expect(literals.some((l) => l.includes('magpie-in-a-comment'))).toBe(false);
    expect(bundleExceptions(root)).toEqual([
      { text: tag, why: "the frozen image identity tag, the spec's own decision" },
      { text: 'magpie fixture meaning 1', why: expect.stringMatching(/meaning/) },
      { text: 'magpie fixture rendering 2', why: expect.stringMatching(/rendering/) },
      { text: 'magpie fixture link/', why: expect.stringMatching(/provider gate/) },
      { text: 'magpie fixture: private', why: expect.stringMatching(/vault/) },
    ]);

    const app = makeApp(join(scratch, 'apps'), { archs: [], sign: 'none', identifier: 'dev.magpie.app' });
    const exe = join(app, 'Contents', 'MacOS', 'Dibs');
    const binary = (...runs) => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), ...runs.map((r) => Buffer.from(`\0${r}\0`, 'latin1'))]);
    writeFileSync(
      exe,
      binary('_magpie_eventkit_access', `${sql}magpie fixture link/`, `x7${tag}`, 'magpie fixture meaning 1magpie fixture rendering 2magpie fixture: private'),
    );
    put(app, 'Contents/Resources/magpie.icns', 'icon');
    // A framework's Info.plist in binary form: plutil reads it on a Mac, its strings are read elsewhere.
    put(app, 'Contents/Frameworks/Native.framework/Resources/Info.plist', Buffer.from('bplist00\x5eMagpieNative\x08\x0b', 'latin1'));

    const found = scanBundle(app, root);
    expect(found).toContainEqual({
      path: 'Dibs.app/Contents/Info.plist',
      text: '<key>CFBundleIdentifier</key><string>dev.magpie.app</string>',
      name: 'Magpie',
    });
    expect(found).toContainEqual({ path: 'Dibs.app/Contents/Resources/magpie.icns', text: 'Dibs.app/Contents/Resources/magpie.icns', name: 'Magpie' });
    expect(found.filter((h) => h.path.endsWith('Native.framework/Resources/Info.plist')).map((h) => h.name)).toEqual(['Magpie']);
    // The stray symbol is reported; the back-to-back literals and constants are not.
    const inExe = () => scanBundle(app, root).filter((h) => h.path === 'Dibs.app/Contents/MacOS/Dibs');
    expect(inExe()).toEqual([{ path: 'Dibs.app/Contents/MacOS/Dibs', text: '_magpie_eventkit_access', name: 'Magpie' }]);

    // The same run with a stray `magpie` left between the constants once they are cut; and a stray
    // prefix right after one, which a cut that joined its two sides would hide behind the `7`.
    writeFileSync(exe, binary('magpie fixture link/magpiemagpie fixture: private', 'id7magpie fixture link/mp-row'));
    expect(inExe()).toEqual([
      { path: 'Dibs.app/Contents/MacOS/Dibs', text: 'magpie', name: 'Magpie' },
      { path: 'Dibs.app/Contents/MacOS/Dibs', text: 'mp-row', name: 'the mp- prefix' },
    ]);

    // And what the bridge from 0.5.0 held is no one's since 0.5.2 deleted it: its bundle id and
    // history file, back to back as 0.5.1's binary laid them, are a stray like any other.
    writeFileSync(exe, binary('dev.magpie.appmagpie.db'));
    expect(inExe()).toEqual([{ path: 'Dibs.app/Contents/MacOS/Dibs', text: 'dev.magpie.appmagpie.db', name: 'Magpie' }]);
  });

  // The signed 0.5.1 build at 9ba19df8 passed every identity and signature check and then failed
  // this scan on four runs of its x86_64 slice, and nowhere in its arm64 one. These are the bytes
  // around each, copied from that slice's disassembly at the address given. x86_64 code builds a
  // short literal in place: `movabs rax, imm64` holds eight of its bytes in the instruction, and the
  // run goes on into the next instruction's REX.W prefix ('H', 'I') as far as its opcode, 0x89.
  // Without the rule for that shape the release cannot pass; with a loose one, a stray name in the
  // same shape would ship.
  const hex = (...parts) => Buffer.from(parts.join('').replace(/\s/g, ''), 'hex');
  const ascii = (text) => Buffer.from(text, 'latin1').toString('hex');
  const BUILT = [
    // 0x1002c0dee: mov qword [rbp-0x48], 0; movabs rax, "magpie: "; mov [rbp-0x80], rax;
    // movabs rax, "a flavou"; mov [rbp-0x78], rax. The frozen image identity tag's first sixteen bytes.
    hex('48c745b800000000 48b8 6d61677069653a20 48894580 48b8 6120666c61766f75 48894588'),
    // 0x10031e0ae: the same, for "magpie t" "iff mean" "aning 1\0": rebuild.rs's meaning domain,
    // its tail stored overlapping at [rbp-0x72], so the third window starts at byte 14, not 16.
    hex('48c745b800000000 48b8 6d61677069652074 48894580 48b8 696666206d65616e 48894588 48b8 616e696e67203100 4889458e'),
    // 0x10031ed2e: "magpie t" "iff rend" "ering 2\0", the rendering domain, stored at [rbp-0x90].
    hex('48c745a800000000 48b8 6d61677069652074 48898570ffffff 48b8 6966662072656e64 48898578ffffff 48b8 6572696e67203200 48894580'),
    // 0x10091b4fe: mov r12, rax; movabs rax, "magpie.d"; mov [r12], rax; mov byte [r12+8], 'b'.
    // The bridge's `magpie.db`, nine bytes into a fresh allocation; the REX.W here is 0x49, 'I'.
    // 0.5.2 deleted the bridge, so these bytes are no allowed literal's any more.
    hex('4989c4 48b8 6d61677069652e64 49890424 41c644240862'),
  ];
  /** A bundle whose executable is `parts`, laid end to end as the linker would lay code. */
  const bundleOf = (...parts) => {
    const root = tree({ 'Dibs.app/Contents/MacOS/Dibs': Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), ...parts]) });
    return join(root, 'Dibs.app');
  };
  const exeHits = (app, root = REPO) => scanBundle(app, root).filter((h) => h.path === 'Dibs.app/Contents/MacOS/Dibs');

  it("allows a frozen constant's eight bytes where x86_64 code carries them as a movabs immediate, as the 0.5.1 build at 9ba19df8 does three times, and refuses the deleted bridge's fourth", () => {
    const app = bundleOf(...BUILT);
    // The premise: these bytes hold exactly the four runs the gate stopped on, in its order.
    const named = stringsOf(readFileSync(join(app, 'Contents/MacOS/Dibs'))).filter((run) => REFUSED.some((r) => r.re.test(run)));
    expect(named).toEqual(['magpie: H', 'magpie tH', 'magpie tH', 'magpie.dI']);
    // The first three are eight bytes of the real tree's frozen constants: the image tag and the two
    // domains. The fourth was the bridge's history file, which no build from 0.5.2 on carries, so a
    // binary that still did would be refused.
    expect(exeHits(app)).toEqual([{ path: 'Dibs.app/Contents/MacOS/Dibs', text: 'magpie.dI', name: 'Magpie' }]);
    expect(exeHits(bundleOf(...BUILT.slice(0, 3)))).toEqual([]);
  });

  const EXE = 'Dibs.app/Contents/MacOS/Dibs';
  const hit = (text) => ({ path: EXE, text, name: 'Magpie' });
  /** `movabs rax, <window>`, then `after` (hex) as the next instruction's first bytes. */
  const movabs = (window, ...after) => hex('48b8', ascii(window), ...after);
  /** A tree whose frozen constants are FROZEN_FIXTURES, with the meaning domain spelling `meaning`. */
  const treeWith = (meaning) =>
    tree({
      ...FROZEN_FIXTURES,
      'src-tauri/src/capture/rebuild.rs': byteConstant('MEANING_DOMAIN', meaning) + byteConstant('RENDERING_DOMAIN', 'magpie fixture rendering 2\0'),
    });

  // The rule must be the encoding and nothing looser. A stray name eight bytes long in the very
  // same instruction is not a window of an allowed literal, and a window in the data rather than
  // after a movabs is not an immediate.
  it('refuses a stray name in the shape of an immediate, and a window laid in the data', () => {
    for (const [bytes, text, name] of [
      [movabs('magpie x', '48894580'), 'magpie xH', 'Magpie'],
      [movabs('magpad: ', '48894580'), 'magpad: H', 'Magpad'],
      [hex('48b8', ascii('MGPNEST2'), '49890424'), 'MGPNEST2I', 'MGPNEST'],
      [movabs('mp-row: ', '48894580'), 'mp-row: H', 'the mp- prefix'],
      // The image tag's first eight bytes, then 'H', but laid in the data: no movabs before it.
      [hex('00', ascii('magpie: H'), '00'), 'magpie: H', 'Magpie'],
    ]) {
      expect(exeHits(bundleOf(bytes)), text).toEqual([{ path: EXE, text, name }]);
    }
  });

  // The clause before the window, one byte at a time. `movabs r64, imm64` is a REX.W prefix
  // (0x48–0x4F) and then 0xB8 plus the register; the same eight bytes after any other two bytes are
  // not that instruction's operand.
  it('allows the immediate only after a REX.W prefix', () => {
    expect(exeHits(bundleOf(movabs('magpie: ', '48894580'))), 'the control: the frozen tag, after 48 b8').toEqual([]);
    expect(exeHits(bundleOf(hex('4fbf', ascii('magpie: '), '48894580'))), 'the other end of both ranges').toEqual([]);
    // REX without W (0x40, '@'), a nop, nothing.
    for (const before of ['40', '90', '00']) {
      expect(exeHits(bundleOf(hex(before, 'b8', ascii('magpie: '), '48894580'))), before).toEqual([hit('magpie: H')]);
    }
  });

  it('allows the immediate only after a movabs opcode', () => {
    // A store from a register, a store of an imm32, and the opcodes either side of 0xB8–0xBF: the
    // eight-bit `mov r8, imm8` (0xB0–0xB7) and 0xC0.
    for (const opcode of ['89', 'c7', 'b7', 'c0']) {
      expect(exeHits(bundleOf(hex('48', opcode, ascii('magpie: '), '48894580'))), opcode).toEqual([hit('magpie: H')]);
    }
  });

  // The clause after it. The eight bytes are followed by the next instruction, which uses the
  // register the movabs loaded and so begins with a REX.W prefix; after that its own bytes — an
  // opcode, a ModRM byte — may be printable and say nothing. A compare against the immediate is
  // `xor r64, [mem]`, 'H3': the shape 0.5.2's check of a vault note's old private line can take,
  // which a rule allowing only the prefix would refuse.
  it('allows the immediate alone, or followed by a REX.W prefix and any bytes that name nothing more', () => {
    const run = (...after) => exeHits(bundleOf(movabs('magpie: ', ...after)));
    expect(run('00'), 'the window alone').toEqual([]);
    expect(run('48', '89'), 'a store').toEqual([]);
    expect(run('48', '33', '08'), 'a compare: H3').toEqual([]);
    expect(run('48', '63', 'c0'), 'a movsxd: Hc').toEqual([]);
    expect(run('49', ascii('3;9'), '00'), 'any printable tail after the prefix').toEqual([]);
    // Not a REX.W after the window: another printable byte, a REX without W among them.
    for (const next of ['63', '40', '50']) {
      expect(run(next, '00'), next).toEqual([hit(`magpie: ${String.fromCharCode(parseInt(next, 16))}`)]);
    }
  });

  // The tail is allowed as nothing, never as cover. Counted name by name, so a second `magpie`
  // after the prefix is reported although the window already holds one.
  it('refuses a tail that names a former name the window does not, a second one of its own included', () => {
    const run = (tail) => exeHits(bundleOf(movabs('magpie: ', '48', ascii(tail), '00')));
    expect(run('magpie')).toEqual([hit('magpie: Hmagpie')]);
    expect(run('magpad')).toEqual([hit('magpie: Hmagpad')]);
    expect(run(' mp-row')).toEqual([hit('magpie: H mp-row')]);
    expect(run(' MAG-066')).toEqual([hit('magpie: H MAG-066')]);
  });

  // x86_64 builds a literal in place eight bytes at a time from its start, and an odd tail as one
  // more store overlapping the last: the built meaning domain's third store is at 14 of its 22
  // bytes. So a window is taken at offsets 0, 8, 16 … and at len − 8, and nowhere else: eight bytes
  // of an allowed literal at any other offset are how no build carries it.
  it('takes a window only at an offset ≡ 0 mod 8 or at len − 8 of its literal', () => {
    const shape = (window) => movabs(window, '48894580');
    const aligned = treeWith('01234567magpie=aligned at eight\0');
    expect(exeHits(bundleOf(shape('magpie=a')), aligned), 'at 8').toEqual([]);
    expect(exeHits(bundleOf(shape('7magpie=')), aligned), 'at 7').toEqual([hit('7magpie=H')]);
    // The name in the last eight bytes alone: a window at len − 8, which no multiple of 8 reaches.
    expect(exeHits(bundleOf(shape('abmagpie')), treeWith('0123456789abmagpie')), 'at len − 8').toEqual([]);
    expect(exeHits(bundleOf(shape('abmagpie')), treeWith('0123456789abmagpie and more')), 'at 10 of 27').toEqual([hit('abmagpieH')]);
  });

  // LLVM lowers a memcpy of a constant on x86_64 to at most eight stores (MaxStoresPerMemcpy), of
  // eight bytes at most from an immediate, and copies a longer one from the data, where it stands
  // whole and is cut as such. So a literal of more than sixty-four bytes gives no window: not the
  // shipped migrations' SQL, hundreds of bytes long; the frozen constants, 14 to 42, do.
  it('takes a window only from a literal short enough to be built in place, sixty-four bytes or fewer', () => {
    const shape = (window) => movabs(window, '48894580');
    expect(exeHits(bundleOf(shape('magpie=6')), treeWith(`magpie=64${'.'.repeat(55)}`)), '64 bytes').toEqual([]);
    expect(exeHits(bundleOf(shape('magpie=6')), treeWith(`magpie=65${'.'.repeat(56)}`)), '65 bytes').toEqual([hit('magpie=6H')]);
    // Eight bytes of migration 13's real SQL, `'magpie://clip/'` inside it: allowed whole, in the
    // data, and never as an immediate.
    expect(exeHits(bundleOf(shape("'magpie:")))).toEqual([hit("'magpie:H")]);
  });

  // The constants are read from their own bytes, so a later edit to one cannot leave the check
  // allowing the old text (pre-flight F1; the controller's ruling on rebuild.rs's domains). And the
  // literals are the migrations' alone: the bridge's names went with it in 0.5.2.
  it('reads the five frozen constants and migration 13 from the real tree, and nothing of the bridge', () => {
    expect(bundleExceptions(REPO).map((e) => e.text.length)).toEqual([41, 21, 23, 14, 15]);
    for (const { text } of bundleExceptions(REPO)) {
      expect(REFUSED.some((r) => r.re.test(text)), 'the premise: each holds the earlier name').toBe(true);
    }
    const literals = allowedLiterals(REPO);
    expect(literals.filter((l) => l.includes('dev.magpie.app') || l.includes('magpie.db'))).toEqual([]);
    expect(literals).toContain("WHERE content LIKE '%magpie://%';");
  });
});

describe('the tree and the web assets', () => {
  it('walks a tree with no git — the archive the gates run in — skipping build output, and reading an image by its name only', () => {
    const root = tree({
      'src/a.ts': 'ok\nconst x = "magpie";\n',
      'node_modules/dep/magpie.js': 'Magpie\n',
      'src-tauri/target/debug/x.txt': 'Magpie\n',
      'dist/assets/index.js': 'Magpie\n',
      'src-tauri/icons/icon.png': 'Magpie\n',
      'src-tauri/icons/magpie.png': 'png',
    });
    expect(scan(root)).toEqual([
      { path: 'src-tauri/icons/magpie.png', line: 0, text: 'src-tauri/icons/magpie.png', name: 'Magpie' },
      { path: 'src/a.ts', line: 2, text: 'const x = "magpie";', name: 'Magpie' },
    ]);
  });

  // The 0.5.1 final review's F4. A file holding a NUL was read by its name alone, so four fuzz
  // seeds carrying `magpie-chaos`, a test folder's name inside the bytes the fuzzer kept, passed the
  // check and were published. Read now by its printable runs, down to the shortest refused name,
  // as the bundle check reads a binary; and in a `--dir` folder the same way.
  it('reads a file that holds a NUL by its printable runs, as the bundle check reads a binary', () => {
    const seed = Buffer.concat([Buffer.from([0x00, 0x78, 0x00]), Buffer.from('.5magpie-chaos', 'latin1'), Buffer.from([0x8c, 0x8c, 0x00])]);
    const files = {
      'src-tauri/fuzz/seeds/file_segments/composed-1': seed,
      // The shortest refused names, four bytes each, between NULs.
      'src-tauri/fuzz/seeds/structure/short': Buffer.from('\0mpc-\0mp-x\0', 'latin1'),
      // A NUL and nothing refused: no hit.
      'src-tauri/fuzz/seeds/thumbnail/clean': Buffer.from('\0dibs-chaos\0', 'latin1'),
    };
    const expected = [
      { path: 'src-tauri/fuzz/seeds/file_segments/composed-1', text: '.5magpie-chaos', name: 'Magpie' },
      { path: 'src-tauri/fuzz/seeds/structure/short', text: 'mpc-', name: 'the mpc- prefix' },
      { path: 'src-tauri/fuzz/seeds/structure/short', text: 'mp-x', name: 'the mp- prefix' },
    ];
    expect(scan(tree(files))).toEqual(expected);
    expect(scan(tree(files), { dir: true })).toEqual(expected);
  });

  // dist/ is build output, so the tree walk leaves it out; `--dir` is how release.sh reads it. A
  // dist/ inside a checkout is ignored by git, and asking git for its files lists none — a check
  // that passed every time.
  it('reads a dist folder as it reads a tree', () => {
    const root = tree({
      '.gitignore': 'dist\n',
      'dist/index.html': '<title>Dibs</title>\n',
      'dist/assets/index-abc.js': 'const a="Dibs";var b="var(--mp-accent)";\n',
      'dist/assets/magpie-logo.svg': '<svg/>\n',
    });
    expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
    expect(existsSync(join(root, '.git'))).toBe(true);
    const run = cli('--dir', join(root, 'dist'));
    expect(run.status).toBe(1);
    expect(run.stdout.trim().split('\n').sort()).toEqual([
      `${join(root, 'dist')}/assets/index-abc.js:1 [the mp- prefix]: const a="Dibs";var b="var(--mp-accent)";`,
      `${join(root, 'dist')}/assets/magpie-logo.svg:0 [Magpie]: ${join(root, 'dist')}/assets/magpie-logo.svg`,
    ]);
    const clean = tree({ 'dist/index.html': '<title>Dibs</title>\n' });
    const ok = cli('--dir', join(clean, 'dist'));
    expect([ok.status, ok.stdout.trim()]).toEqual([0, 'check-name: no stray former names.']);
  });

  // Step 3 of the plan's Task 11 reads the count as the last line of stdout and stderr in one pipe
  // (pre-flight F27). Into a pipe, stdout is written asynchronously: the count could overtake the
  // list, and exiting at once once cut the list short (3,485 lines found, about 2,960 printed).
  it('prints each hit as path:line [name]: text, then the count, last, into one pipe', () => {
    const root = tree({ 'src/many.ts': Array.from({ length: 4000 }, (_, i) => `const n${i} = "magpie";`).join('\n') });
    const piped = spawnSync('sh', ['-c', `"${process.execPath}" "${CHECK}" "${root}" 2>&1 | cat`], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const lines = piped.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe('src/many.ts:1 [Magpie]: const n0 = "magpie";');
    expect(lines.filter((l) => l.startsWith('src/many.ts:'))).toHaveLength(4000);
    expect(lines.at(-1)).toMatch(/^check-name: 4000 lines still use a former product name\. /);
    expect(cli(root).status).toBe(1);
  });
});
