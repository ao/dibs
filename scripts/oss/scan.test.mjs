// @vitest-environment node
/**
 * `scripts/oss/scan.mjs`: the identity scan that must come back empty before a tree is pushed to
 * this public repository (scripts/prepush-check.sh). What it must never do is let a real finding
 * through: an allowance written for one file hiding the same rule in another, a reason-less
 * allowance, a symlink followed out of the tree, a PNG whose text chunk carries a name no text
 * search reads, a file whose name is the finding. The rules here are test rules. The real ones are
 * private (`identity-patterns.txt` in the maintainer's spec repository); where this machine has
 * them, they are checked for compiling, for matching every example and none of the spellings each
 * must never match, and against the clean strings the tree holds on purpose (the review of
 * 2026-11-04 found eight spellings that slipped past).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { findings, imageMetadata, parsePatterns, parseRules, patternsPath, scanDir } from './scan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const made = [];
afterEach(() => {
  while (made.length) rmSync(made.pop(), { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'oss-scan-'));
  made.push(d);
  return d;
};

const RULES = parseRules('jane\t\\bjane\\b\tjane\nhome-path\t/Users/(?!(?:me|you)\\b)[A-Za-z0-9._-]+\t/Users/jane\n');
const RULE2 = parseRules('jane\t\\bjane\\b\tjane\nsmith\t\\bsmith\\b\tsmith\n');

/** A PNG's chunk: length, type, data, and a CRC the scan does not need to be right. */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (...extra) =>
  Buffer.concat([PNG_SIGNATURE, chunk('IHDR', Buffer.alloc(13)), ...extra, chunk('IDAT', Buffer.alloc(8)), chunk('IEND', Buffer.alloc(0))]);

describe('parseRules', () => {
  it("reads a rule's further examples and what it must never match, and refuses one for a rule it lacks", () => {
    const rules = parseRules('jane\t\\bjane\\b\tjane\nexample\tjane\tJane, again\nnever\tjane\tjaney\n');
    expect(rules.map((r) => r.rule)).toEqual(['jane']);
    expect(rules[0].examples).toEqual(['jane', 'Jane, again']);
    expect(rules[0].nevers).toEqual(['janey']);
    // A row for a rule that is not there is a typo that would test nothing: refused, by name.
    expect(() => parseRules('jane\t\\bjane\\b\tjane\nexample\tjoan\tjoan\n')).toThrow(/joan/);
    expect(() => parseRules('jane\t\\bjane\\b\tjane\nnever\tjane\n')).toThrow(/never/);
  });

  it('reads the clean rows, the strings no rule may match, apart from the rules', () => {
    const { rules, clean } = parsePatterns('jane\t\\bjane\\b\tjane\nclean\tjaney and co\nclean\tJ. Ane\n');
    expect(rules.map((r) => r.rule)).toEqual(['jane']);
    expect(clean).toEqual(['janey and co', 'J. Ane']);
    expect(() => parsePatterns('clean\n')).toThrow(/clean/);
  });
});

describe('findings', () => {
  it("finds a rule's match and says which line", () => {
    const got = findings('docs/a.md', 'nothing here\nsigned, Jane\nmore', RULES, []);
    expect(got).toEqual([{ path: 'docs/a.md', line: 2, rule: 'jane', excerpt: 'signed, ‹jane›' }]);
    // The report never repeats what it found: the excerpt carries the rule, not the match.
    expect(got[0].excerpt).not.toMatch(/jane(?!›)/i);
  });

  it('allows a finding only by its exact file and rule', () => {
    const allow = [{ path: 'a.txt', rule: 'jane', reason: 'a place name, not a person' }];
    const text = 'jane smith';
    expect(findings('a.txt', text, RULE2, allow).map((f) => f.rule)).toEqual(['smith']);
    expect(findings('b.txt', text, RULE2, allow).map((f) => f.rule)).toEqual(['jane', 'smith']);
    // Not by prefix, suffix or directory either.
    expect(findings('dir/a.txt', text, RULE2, allow).map((f) => f.rule)).toEqual(['jane', 'smith']);
    expect(findings('a.txt.bak', text, RULE2, allow).map((f) => f.rule)).toEqual(['jane', 'smith']);
  });

  it('an allowance without a real reason is refused', () => {
    for (const reason of ['', 'fake', 'it is fine', undefined]) {
      expect(() => findings('a.txt', 'jane', RULES, [{ path: 'a.txt', rule: 'jane', reason }])).toThrow(/reason/);
    }
    expect(() => findings('a.txt', 'jane', RULES, [{ path: 'a*', rule: 'jane', reason: 'all of them are fine' }])).toThrow(
      /exact/,
    );
  });

  it('the patterns are looked for where the environment says, and beside the maintainer env file by default', () => {
    // A path that is in this repository would be a path to rules that spell what they look for.
    expect(patternsPath({ DIBS_IDENTITY_PATTERNS: '/x/rules.txt', DIBS_MAINTAINER_ENV: '/y/m.env' })).toEqual({
      path: '/x/rules.txt',
      why: 'DIBS_IDENTITY_PATTERNS',
    });
    expect(patternsPath({ DIBS_MAINTAINER_ENV: '/y/m.env', HOME: '/h' }).path).toBe('/y/identity-patterns.txt');
    expect(patternsPath({ HOME: '/h' }).path).toBe('/h/src/dibs-spec/app-ops/identity-patterns.txt');
  });
});

/**
 * The real rules, when this machine has them: the maintainer's, in the private spec repository
 * (scan.mjs's header says where). They spell the strings they look for, so they and the spellings
 * they are held to live there, not here: until 2026-12-18 the spellings were this file's own
 * tables, and this file is public now. Elsewhere (CI, an EC2 builder, a contributor's Mac) these
 * skip, and scripts/prepush-check.sh, which refuses to run without the rules, is where they count.
 */
const REAL = patternsPath(process.env).path;
describe.skipIf(!existsSync(REAL))('the real rules', () => {
  const patterns = () => parsePatterns(readFileSync(REAL, 'utf8'));

  it('the home-path rule ignores /Users/me and /Users/you', () => {
    const { rules } = patterns();
    const homes = (line) => findings('x.rs', line, rules, []).filter((f) => f.rule === 'home-path');
    expect(homes('let p = "/Users/me/Library/CloudStorage";')).toEqual([]);
    expect(homes('cd /Users/you/src')).toEqual([]);
    expect(homes('/Users/alice /Users/bob /Users/test /Users/x/')).toEqual([]);
    expect(homes('/Users/meg/Documents')).toHaveLength(1);
    expect(homes('/Users/xavier/Documents')).toHaveLength(1);
    expect(homes('/Users/someone.else/src')).toHaveLength(1);
  });

  it('every rule compiles, matches each of its examples and none of its nevers', () => {
    const { rules } = patterns();
    const names = rules.map((r) => r.rule);
    for (const required of [
      'maker-name',
      'work-account',
      'email-domain',
      'employer-tenant',
      'employer-tool',
      'internal-host',
      'home-path',
      'aws-config',
      'aws-account-id',
      'private-path',
      'maintainer-value',
    ]) {
      expect(names).toContain(required);
    }
    for (const r of rules) {
      // A rule held to one example is a rule nobody checked against a second spelling (review I-1).
      expect(r.examples.length, r.rule).toBeGreaterThan(0);
      for (const example of r.examples) {
        expect(findings('x', example, [r], []), `${r.rule} must match ${JSON.stringify(example)}`).toHaveLength(1);
      }
      for (const never of r.nevers) {
        expect(findings('x', never, [r], []), `${r.rule} must never match ${JSON.stringify(never)}`).toEqual([]);
      }
    }
  });

  it('leaves alone the public hosts, documented placeholders and place names the tree holds', () => {
    const { rules, clean } = patterns();
    // The file's clean rows, and the replacement values this tree uses instead of real ones.
    expect(clean.length).toBeGreaterThan(10);
    for (const line of [...clean, '/Users/me/Library/CloudStorage/OneDrive-contoso.com', 'OneDrive (contoso.com)', 'Some Installer', 'Best, Sam']) {
      expect(findings('x', line, rules, []), line).toEqual([]);
    }
  });
});

describe('imageMetadata', () => {
  it('flags a PNG that carries a text chunk, and passes one that does not', () => {
    const text = chunk('tEXt', Buffer.from('Author\0Jane Smith', 'latin1'));
    const itxt = chunk('iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x/>', 'latin1'));
    expect(imageMetadata('a.png', png(text, itxt))).toEqual([
      expect.objectContaining({ path: 'a.png', rule: 'image-metadata', chunk: 'tEXt' }),
      expect.objectContaining({ path: 'a.png', rule: 'image-metadata', chunk: 'iTXt' }),
    ]);
    expect(imageMetadata('b.png', png())).toEqual([]);
    expect(imageMetadata('b.png', png(chunk('pHYs', Buffer.alloc(9))))).toEqual([]);
  });

  it('flags a JPEG with Exif', () => {
    const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x10]), Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(8)]);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), exif, Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9])]);
    expect(imageMetadata('c.jpg', jpeg)).toEqual([expect.objectContaining({ rule: 'image-metadata', chunk: 'APP1 Exif' })]);
    const bare = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
    expect(imageMetadata('d.jpg', bare)).toEqual([]);
  });
});

describe('scanDir', () => {
  it('lists every file it could not read as text', async () => {
    const dir = scratch();
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'README.md'), '# fine\n');
    writeFileSync(join(dir, 'docs', 'shot.png'), png());
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0xff, 0xfe]));

    const got = await scanDir(dir, { rules: RULES, allow: [] });

    expect(got.findings).toEqual([]);
    expect(got.binaries.map((b) => b.path).sort()).toEqual(['blob.bin', 'docs/shot.png']);
    expect(got.binaries.find((b) => b.path === 'blob.bin').bytes).toBe(6);
  });

  it('reads the printable text inside a binary too', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('/Users/jane/src', 'latin1')]));
    const got = await scanDir(dir, { rules: RULES, allow: [] });
    expect(got.findings.map((f) => [f.path, f.rule]).sort()).toEqual([
      ['blob.bin', 'home-path'],
      ['blob.bin', 'jane'],
    ]);
  });

  it('never follows a symlink', async () => {
    const dir = scratch();
    const outside = scratch();
    writeFileSync(join(outside, 'secret.txt'), 'jane\n');
    mkdirSync(join(dir, 'sub'));
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'sub', 'link.txt'));
    symlinkSync(outside, join(dir, 'linked-dir'));

    const got = await scanDir(dir, { rules: RULES, allow: [] });

    // The link is a finding in its own right (a pushed tree never holds one; prepush-check.sh
    // refuses a tracked link too), and what it points at is never read.
    expect(got.findings.map((f) => [f.path, f.rule]).sort()).toEqual([
      ['linked-dir', 'symlink'],
      ['sub/link.txt', 'symlink'],
    ]);
  });

  it("finds a rule in a file's name as well as in its text", async () => {
    const dir = scratch();
    mkdirSync(join(dir, 'fixtures', 'jane'), { recursive: true });
    mkdirSync(join(dir, 'empty-jane-dir'));
    writeFileSync(join(dir, 'fixtures', 'jane-notes.md'), 'nothing to see\n');
    writeFileSync(join(dir, 'fixtures', 'jane', 'a.md'), 'nothing to see\n');
    writeFileSync(join(dir, 'fixtures', 'fine.md'), 'nothing to see\n');

    const got = await scanDir(dir, { rules: RULES, allow: [] });

    // Line 0 is the name; an empty directory still says it (a scanned directory may hold one).
    expect(got.findings.map((f) => [f.path, f.line, f.rule]).sort()).toEqual([
      ['empty-jane-dir', 0, 'jane'],
      ['fixtures/jane-notes.md', 0, 'jane'],
      ['fixtures/jane/a.md', 0, 'jane'],
    ]);
    for (const f of got.findings) expect(f.excerpt).not.toMatch(/jane(?!›)/i);
    // An allowance names one file and one rule, for its name as for its text.
    const allowed = await scanDir(dir, {
      rules: RULES,
      allow: [{ path: 'fixtures/jane-notes.md', rule: 'jane', reason: 'a made-up name for a test' }],
    });
    expect(allowed.findings.map((f) => f.path).sort()).toEqual(['empty-jane-dir', 'fixtures/jane/a.md']);
  });

  it('finds image metadata and text matches in one pass, with paths relative to the tree', async () => {
    const dir = scratch();
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'b', 'note.md'), 'by jane\n');
    writeFileSync(join(dir, 'a', 'shot.png'), png(chunk('tEXt', Buffer.from('Comment\0hi', 'latin1'))));
    const got = await scanDir(dir, { rules: RULES, allow: [] });
    expect(got.findings.map((f) => [f.path, f.rule]).sort()).toEqual([
      ['a/b/note.md', 'jane'],
      ['a/shot.png', 'image-metadata'],
    ]);
  });
});

/**
 * `.gitleaks.toml`, read as text: no test runs the real gitleaks (prepush-check.test.mjs stubs it), so
 * nothing else holds what the allowances may say. gitleaks' default between `paths` and `regexes` is
 * OR: drop `condition = "AND"` from one block and its path alone allows every key of that rule in
 * the file, so a real token pasted beside the fake one publishes (review m-1). And a `paths` entry
 * that is not one anchored file allows a directory, or every file whose name merely contains it.
 */
describe('.gitleaks.toml', () => {
  const CHAR = String.raw`(?:[A-Za-z0-9_:/=-]|\\[.+*?()[\]{}|^$\\/-])`;
  const LITERAL_VALUE = new RegExp(String.raw`^\^(?:${CHAR}|\(${CHAR}+(?:\|${CHAR}+)*\))+\$$`);

  it('the literal-value grammar takes a spelled-out fake and refuses a pattern', () => {
    for (const ok of ['^glpat-abcdefghij0123456789$', '^(admin:hunter2pass|me:s3cr3tvalue)$', '^abc\\.def$']) {
      expect(ok).toMatch(LITERAL_VALUE);
    }
    for (const bad of ['^glpat-.*$', '^.*$', '^glpat-\\w+$', '^glpat-[a-z]{20}$', '^a|b$', '^(a|.)$', 'glpat-x', '^ab?$']) {
      expect(bad).not.toMatch(LITERAL_VALUE);
    }
  });

  const STRING = /'''([\s\S]*?)'''|'([^'\n]*)'|"((?:[^"\\\n]|\\.)*)"/y;

  /** The strings of `key = [ … ]` in one block, or null when the key is absent; throws on anything else. */
  function array(block, key) {
    const start = new RegExp(`^${key}\\s*=\\s*\\[`, 'm').exec(block);
    if (!start) return null;
    const out = [];
    let at = start.index + start[0].length;
    for (;;) {
      while (/[\s,]/.test(block[at] ?? '')) at++;
      if (block[at] === ']') return out;
      STRING.lastIndex = at;
      const m = STRING.exec(block);
      if (!m) throw new Error(`${key}: not a list of strings at ${JSON.stringify(block.slice(at, at + 20))}`);
      out.push(m[1] ?? m[2] ?? m[3]);
      at = STRING.lastIndex;
    }
  }

  /**
   * The keys one block sets. TOML lets a key be indented, quoted or escaped (`  regexes`,
   * `"regexes"`, `"reg\u0065xes"` are all `regexes`), so a key is read only where it has one
   * spelling: every line of a block is blank, a comment from the line's start, or a bare key from
   * the line's start with its whole value on that line. Any other line throws, so no key goes unread.
   */
  function blockKeys(block) {
    const keys = [];
    for (const line of block.split('\n')) {
      if (line.trim() === '' || line.startsWith('#')) continue;
      const key = /^(\w+)\s*=/.exec(line)?.[1];
      if (!key) throw new Error(`not a bare key at the start of its line: ${JSON.stringify(line)}`);
      keys.push(key);
    }
    return keys;
  }

  it('reads a key only as a bare name at the start of its line, and refuses every other spelling', () => {
    // TOML reads each of these as the key itself. In the one block with no values (and so no
    // `condition`), `regexes = ['''.*''']` written any of these ways would allow every
    // generic-api-key finding in the tree, and a reading anchored on bare keys saw none of them
    // (re-review 2 O-1). A value continued onto another line is refused too: its next line is not a key.
    for (const line of [
      "  regexes = ['''.*''']",
      "\tregexes = ['''.*''']",
      `"regexes" = ['''.*''']`,
      "'regexes' = ['''.*''']",
      String.raw`"reg\u0065xes" = ['''.*''']`,
      '  stopwords = ["x"]',
      '"regexTarget" = "line"',
      "regexes.x = 'y'",
      "regexes = [\n  '''.*''',\n]",
    ]) {
      expect(() => blockKeys(`description = "x"\n${line}\ntargetRules = ["generic-api-key"]\n`), line).toThrow(/bare key/);
    }
    expect(blockKeys(`description = "x"\n\ntargetRules = ["a"]\npaths = ['''^a$''']\n`)).toEqual(['description', 'targetRules', 'paths']);
  });

  const text = readFileSync(join(HERE, '..', '..', '.gitleaks.toml'), 'utf8');
  /** The file's lines with comments and blank lines dropped. */
  const lines = text.split('\n').filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  /** Each `[[allowlists]]` block's own lines, comments dropped. */
  const blocks = text
    .split(/^\[\[allowlists\]\]\s*$/m)
    .slice(1)
    .map((b) => b.replace(/^#.*$/gm, ''));

  it('extends the default rules and adds nothing but allowances', () => {
    // A `[[rules]]` table could redefine a default rule to match less; a bare `[allowlist]` is global.
    const tables = [...text.matchAll(/^\s*(\[\[?[^\]\n]+\]\]?)/gm)].map((m) => m[1]);
    expect(new Set(tables)).toEqual(new Set(['[extend]', '[[allowlists]]']));
    // Nothing before the first table: a root-level `allowlist = { paths = ['''.*'''] }` there is
    // global and no header would show it. And `[extend]` holds the defaults and nothing else: a
    // `disabledRules` beside it would switch a rule off for every file (re-review N-2).
    expect(lines[0]).toBe('[extend]');
    expect(lines[1]).toBe('useDefault = true');
    expect(lines[2]).toBe('[[allowlists]]');
    expect(blocks.length).toBeGreaterThan(0);
  });

  it('every allowance is one rule in one file, and one with values needs both to hold', () => {
    const fileOnly = [];
    for (const b of blocks) {
      const where = /^description\s*=\s*"([^"]+)"/m.exec(b)?.[1];
      expect(where, b).toBeTruthy();
      // Only these keys: `regexTarget`, `stopwords` or `commits` would each change what is allowed.
      const keys = blockKeys(b);
      for (const k of keys) expect(['description', 'targetRules', 'condition', 'paths', 'regexes'], `${where}: ${k}`).toContain(k);
      expect(array(b, 'targetRules'), where).toHaveLength(1);
      const paths = array(b, 'paths');
      expect(paths, where).toHaveLength(1);
      // One file: anchored at both ends, nothing between but name characters, `/` and an escaped dot.
      expect(paths[0], where).toMatch(/^\^(?:[\w-]|\\\.|\/)+\$$/);
      const regexes = array(b, 'regexes');
      if (regexes === null) {
        fileOnly.push(paths[0]);
        continue;
      }
      expect(/^condition\s*=\s*"AND"\s*$/m.test(b), `${where}: condition = "AND"`).toBe(true);
      expect(regexes.length, where).toBeGreaterThan(0);
      // Each value is the fake itself, spelled out: anchored, literal characters, an escaped
      // punctuation mark, or a group of literal alternatives. No `.`, `*`, `+`, `?`, class, range
      // or bare `|` — `^glpat-.*$` under AND is the path-only allowance again (re-review N-2), and
      // `^a|b$` is "starts with a or ends with b".
      for (const r of regexes) expect(r, where).toMatch(LITERAL_VALUE);
    }
    // A block with no values allows a whole file for its rule. There is one, disclosed in the
    // hand-back: the fixture's token is seeded-random, so its value cannot be named.
    expect(fileOnly).toEqual(['^src/fixtures/clips\\.json$']);
  });
});
