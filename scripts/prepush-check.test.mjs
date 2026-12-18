// @vitest-environment node
/**
 * `scripts/prepush-check.sh`: nothing reaches this public repository that the nine checks refuse.
 * Each case is a throwaway repository holding the check and the scanners it runs, with a stand-in
 * for gitleaks (no test runs the real one; scan.test.mjs holds .gitleaks.toml to its grammar) and
 * made-up identity rules, so nothing here reads the maintainer's private rules or this checkout.
 *
 * The regressions it catches: a check that reads the working tree rather than the commit (an
 * ignored file is scanned, a committed one that was since deleted is not); a check that stops at
 * the first finding and so hides the rest; a forced add of an agents' folder, a symlink or a huge
 * file getting past the scans; a commit authored with a personal address; and a run without the
 * private rules passing, when an identity scan with no rules would pass everything.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'prepush-check-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PUBLIC = { name: 'ao', email: '1898708+ao@users.noreply.github.com' };
const FILES = [
  'scripts/prepush-check.sh',
  'scripts/oss/scan.sh',
  'scripts/oss/scan.mjs',
  'scripts/oss/allow.json',
  'scripts/oss/licences.mjs',
  'scripts/check-name.mjs',
  'scripts/check-dashes.mjs',
  '.gitleaks.toml',
];

/** Made-up rules: a name, and the private-path rule step 8 leaves out of a message scan. */
const RULES = join(scratch, 'rules.txt');
writeFileSync(RULES, 'jane\t(?<![a-z0-9])jane(?![a-z0-9])\tsigned, jane\nprivate-path\t(?<![\\w-])\\.claude(?![\\w.-])\t.claude/notes\n');

/** gitleaks: `version`, and `dir` that finds a leak exactly when the tree holds a file named LEAK. */
const GITLEAKS = `#!/bin/bash
case "$1" in version) echo 8.30.1; exit 0 ;; esac
report=""
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && report="$2"; shift; done
if [ -e LEAK ]; then echo '[{"File": "LEAK"}]' >"$report"; exit 1; fi
echo '[]' >"$report"
`;

let n = 0;
/** A repository with the check, a licence inventory that matches its lock files, and one clean commit. */
function tree() {
  const root = join(scratch, `repo-${n++}`);
  for (const file of FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(repo, file), join(root, file));
  }
  mkdirSync(join(root, 'src-tauri'));
  writeFileSync(join(root, 'src-tauri', 'Cargo.lock'), '# a lock file\n');
  writeFileSync(join(root, 'package-lock.json'), '{}\n');
  inventory(root);
  writeFileSync(join(root, 'scripts', 'oss', 'licence-decisions.json'), '[]\n');
  writeFileSync(join(root, 'README.md'), '# a tree with nothing in it to find\n');
  const bin = join(root, '.bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gitleaks'), GITLEAKS);
  chmodSync(join(bin, 'gitleaks'), 0o755);
  writeFileSync(join(root, '.gitignore'), '.bin/\n');
  const git = (args, who = PUBLIC) => {
    const r = spawnSync('git', ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`, '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'the first commit']);
  /** Write a file (or a Buffer) and commit it, forced past .gitignore, as `who`, with `message`. */
  const commit = (path, content, { who = PUBLIC, message = `add ${path}` } = {}) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    git(['add', '-f', path], who);
    git(['commit', '-q', '-m', message], who);
    return git(['rev-parse', 'HEAD']);
  };
  const check = (args = [], env = {}) => {
    const r = spawnSync('bash', [join(root, 'scripts', 'prepush-check.sh'), ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DIBS_IDENTITY_PATTERNS: RULES, ...env },
    });
    const out = r.stdout + r.stderr;
    /** Each check's verdict by number: ok, FINDINGS or COULD NOT RUN. */
    const verdicts = Object.fromEntries([...out.matchAll(/^== (\d)\. [^:]+: (ok|FINDINGS|COULD NOT RUN)/gm)].map((m) => [m[1], m[2]]));
    return { status: r.status, out, verdicts };
  };
  return { root, git, commit, check };
}

/** The licence inventory for the tree's lock files as they are now: no rows, both release targets. */
function inventory(root) {
  const sha = (p) => createHash('sha256').update(readFileSync(join(root, p))).digest('hex');
  const inv = {
    platforms: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    lockfiles: { 'src-tauri/Cargo.lock': sha('src-tauri/Cargo.lock'), 'package-lock.json': sha('package-lock.json') },
    rows: [],
  };
  writeFileSync(join(root, 'scripts', 'oss', 'licence-inventory.json'), `${JSON.stringify(inv)}\n`);
}

const ALL_OK = { 1: 'ok', 2: 'ok', 3: 'ok', 4: 'ok', 5: 'ok', 6: 'ok', 7: 'ok', 8: 'ok', 9: 'ok' };

describe('prepush-check.sh', () => {
  it('passes a clean commit, running all nine checks in order', () => {
    const t = tree();
    const r = t.check();
    expect(r.verdicts).toEqual(ALL_OK);
    expect(Object.keys(r.verdicts)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9']);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/prepush-check: clean\./);
  });

  it('checks the commit, not the working tree', () => {
    const t = tree();
    // Untracked, and ignored: not in the commit, so not a finding.
    writeFileSync(join(t.root, 'scratch-notes.md'), 'signed, jane\n');
    writeFileSync(join(t.root, '.bin', 'LEAK'), 'not in any commit\n');
    expect(t.check().status).toBe(0);
    // Committed, then deleted from the working tree but not from the commit: still a finding.
    t.commit('docs/notes.md', 'signed, jane\n');
    rmSync(join(t.root, 'docs', 'notes.md'));
    const r = t.check();
    expect(r.verdicts[2]).toBe('FINDINGS');
    expect(r.status).toBe(1);
  });

  it('finds a secret, and still runs every check after it', () => {
    const t = tree();
    t.commit('LEAK', 'a key\n');
    const r = t.check();
    expect(r.verdicts).toEqual({ ...ALL_OK, 1: 'FINDINGS' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/NOT clean; do not push/);
  });

  it("finds the maker's identity in a file's text", () => {
    const t = tree();
    t.commit('docs/about.md', 'Written by Jane.\n');
    const r = t.check();
    expect(r.verdicts).toEqual({ ...ALL_OK, 2: 'FINDINGS' });
    // The excerpt names the rule, never repeats the match.
    expect(r.out).toContain('docs/about.md:1: jane:');
    expect(r.out).not.toMatch(/Written by Jane/);
  });

  it("finds a string check-name refuses", () => {
    const t = tree();
    // The sync pack's old magic, spelled in two halves so this file does not hold it.
    t.commit('src/pack.txt', `${'MGP'}${'NEST'}\n`);
    expect(t.check().verdicts).toEqual({ ...ALL_OK, 3: 'FINDINGS' });
  });

  // Ruling R4 (2026-12-18): the public text has no em dash. Built from its code point, so this file has none.
  it('finds an em dash, or an en dash used as one, in any text file', () => {
    const t = tree();
    t.commit('docs/notes.md', `said plainly ${String.fromCharCode(0x2014)} or not\n`);
    expect(t.check().verdicts).toEqual({ ...ALL_OK, 9: 'FINDINGS' });
    const ranges = tree();
    ranges.commit('docs/keys.md', `\u23181${String.fromCharCode(0x2013)}\u23184 and S${String.fromCharCode(0x2013)}M are ranges\n`);
    expect(ranges.check().verdicts).toEqual(ALL_OK);
  });

  it('finds a licence inventory the lock files have moved past', () => {
    const t = tree();
    t.commit('package-lock.json', '{"lockfileVersion": 3}\n');
    expect(t.check().verdicts).toEqual({ ...ALL_OK, 4: 'FINDINGS' });
  });

  it("refuses an agents' folder at any depth, and release/ at the top", () => {
    for (const path of ['.superpowers/sdd/report.md', 'src/.superpowers/x.md', 'release/v9.9.9/GATE-PASSED']) {
      const t = tree();
      t.commit(path, 'a note\n');
      const r = t.check();
      expect(r.verdicts[5], path).toBe('FINDINGS');
      expect(r.out).toContain(`tracked: ${path}`);
    }
    // A folder that only starts like one is not one, and release/ below the top is a source folder.
    const t = tree();
    t.commit('docs/.superpowers-notes.md', 'a note\n');
    t.commit('src/release/notes.md', 'a note\n');
    expect(t.check().verdicts[5]).toBe('ok');
  });

  it('refuses a tracked symlink', () => {
    const t = tree();
    symlinkSync('/etc/hosts', join(t.root, 'hosts'));
    t.git(['add', 'hosts']);
    t.git(['commit', '-q', '-m', 'a link']);
    const r = t.check();
    expect(r.verdicts[6]).toBe('FINDINGS');
    expect(r.out).toContain('symlink: hosts');
  });

  it('refuses a file over 10 MB, and takes one at exactly 10 MB', () => {
    const t = tree();
    t.commit('big/exact.bin', Buffer.alloc(10_000_000, 0x61));
    expect(t.check().verdicts[7]).toBe('ok');
    t.commit('big/over.bin', Buffer.alloc(10_000_001, 0x61));
    const r = t.check();
    expect(r.verdicts[7]).toBe('FINDINGS');
    expect(r.out).toContain('10000001 bytes: big/over.bin');
  });

  it('refuses a commit by any identity but the public one, and a message the identity scan refuses', () => {
    const t = tree();
    const other = t.commit('a.md', 'a\n', { who: { name: 'Someone', email: 'someone@example.com' } });
    let r = t.check();
    expect(r.verdicts).toEqual({ ...ALL_OK, 8: 'FINDINGS' });
    expect(r.out).toContain(`${other.slice(0, 7)} is not authored and committed as ao <${PUBLIC.email}>`);
    // Only the range is checked: from the bad commit on, the history is the public identity's.
    expect(t.check(['HEAD', other]).verdicts[8]).toBe('ok');
    t.commit('b.md', 'b\n', { message: 'reviewed by jane' });
    r = t.check(['HEAD', other]);
    expect(r.verdicts[8]).toBe('FINDINGS');
    // A message may name an ignored folder: private-path is left out of the message scan.
    t.commit('c.md', 'c\n', { message: 'ignore .claude/ in git' });
    expect(t.check(['HEAD', 'HEAD~1']).verdicts[8]).toBe('ok');
  });

  it('cannot pass without the private identity rules, and says so', () => {
    const t = tree();
    const r = t.check([], { DIBS_IDENTITY_PATTERNS: join(scratch, 'no-such-rules.txt') });
    expect(r.verdicts).toEqual({ ...ALL_OK, 2: 'COULD NOT RUN', 8: 'COULD NOT RUN' });
    expect(r.status).toBe(2);
    expect(r.out).toContain('no identity rules at');
    expect(r.out).toMatch(/a check could not run; do not push/);
  });

  it('a finding outranks a check that could not run', () => {
    const t = tree();
    t.commit('LEAK', 'a key\n');
    expect(t.check([], { DIBS_IDENTITY_PATTERNS: join(scratch, 'no-such-rules.txt') }).status).toBe(1);
  });
});
