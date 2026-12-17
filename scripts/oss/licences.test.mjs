// @vitest-environment node
/**
 * `scripts/oss/licences.mjs`: every dependency's licence is either plainly compatible with the
 * GPL-3.0 Dibs is published under, or decided by the owner, before any of it ships. What
 * it must never do is call an incompatible licence compatible — one bad term inside an AND, a
 * licence it has never heard of, an empty field — or wave a dependency through on a decision made
 * for a different licence, or on an inventory taken from different lock files, or from one half of
 * a universal binary (review I-2: a crate only the Intel half reaches ships in every release too).
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RELEASE_TRIPLES, inventory, renderNotices, verdict } from './licences.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

const made = [];
afterEach(() => {
  while (made.length) rmSync(made.pop(), { recursive: true, force: true });
});

describe('verdict', () => {
  it('an OR is compatible when any branch is', () => {
    expect(verdict('MIT OR Apache-2.0')).toBe('ok');
    expect(verdict('Apache-2.0 OR GPL-2.0-only')).toBe('ok');
    expect(verdict('LGPL-2.1-or-later OR MIT')).toBe('ok');
  });

  it('an AND is compatible only when every term is', () => {
    expect(verdict('(MIT OR Apache-2.0) AND Unicode-3.0')).toBe('ok');
    // A synthetic case: one incompatible term in an AND is enough.
    expect(verdict('ISC AND (Apache-2.0 OR ISC) AND OpenSSL')).toBe('review');
  });

  it("reads cargo's legacy slash as OR", () => {
    expect(verdict('MIT/Apache-2.0')).toBe('ok');
    expect(verdict('Apache-2.0 / MIT')).toBe('ok');
  });

  it('a WITH exception is one licence, compatible only as the whole', () => {
    expect(verdict('Apache-2.0 WITH LLVM-exception')).toBe('ok');
    expect(verdict('GPL-2.0-only WITH Classpath-exception-2.0')).toBe('review');
    // A compatible licence with a rider nobody listed is not the licence alone.
    expect(verdict('Apache-2.0 WITH Commons-Clause')).toBe('review');
  });

  it('sends anything else to a person', () => {
    expect(verdict('CDLA-Permissive-2.0')).toBe('review');
    expect(verdict('GPL-2.0-only')).toBe('review');
    expect(verdict('')).toBe('review');
    expect(verdict(undefined)).toBe('review');
    expect(verdict('MIT AND')).toBe('review');
    expect(verdict('(MIT')).toBe('review');
    expect(verdict('SomeLicence-1.0')).toBe('review');
    // Two licences with no operator between them, or a stray parenthesis, is not an expression.
    expect(verdict('MIT Apache-2.0')).toBe('review');
    expect(verdict('MIT)')).toBe('review');
  });
});

/** `cargo metadata` in miniature: the root crate, a shipped dependency, a build tool, a test helper. */
function cargoMetadata(extra = []) {
  const pkg = (name, license, source = 'registry+https://github.com/rust-lang/crates.io-index') => ({
    name,
    version: '1.0.0',
    id: `${name} 1.0.0`,
    license,
    source,
  });
  const packages = [
    pkg('dibs', 'GPL-3.0-or-later', null),
    pkg('serde', 'MIT OR Apache-2.0'),
    pkg('cc', 'MIT OR Apache-2.0'),
    pkg('proptest', 'MIT OR Apache-2.0'),
    pkg('webpki-root-certs', 'CDLA-Permissive-2.0'),
    pkg('odd-test-helper', 'GPL-2.0-only'),
    // A path dependency of the root: this repository's own code, never a third party's.
    pkg('dibs-native', 'GPL-3.0-or-later', null),
    ...extra.map(([name, license]) => pkg(name, license)),
  ];
  const dep = (name, kind = null) => ({ pkg: `${name} 1.0.0`, dep_kinds: [{ kind, target: null }] });
  return {
    packages,
    workspace_members: ['dibs 1.0.0'],
    resolve: {
      root: 'dibs 1.0.0',
      nodes: [
        {
          id: 'dibs 1.0.0',
          deps: [
            dep('serde'),
            dep('webpki-root-certs'),
            dep('cc', 'build'),
            dep('proptest', 'dev'),
            dep('odd-test-helper', 'dev'),
            dep('dibs-native'),
            ...extra.map(([name]) => dep(name)),
          ],
        },
        ...packages.filter((p) => p.name !== 'dibs').map((p) => ({ id: p.id, deps: [] })),
      ],
    },
  };
}

const packageLock = {
  name: 'dibs',
  lockfileVersion: 3,
  packages: {
    '': { name: 'dibs', license: 'GPL-3.0-or-later' },
    'node_modules/react': { version: '19.0.0', license: 'MIT' },
    'node_modules/@scope/odd-dev-tool': { version: '2.0.0', license: 'GPL-2.0-only', dev: true },
    'node_modules/@dibs/api': { resolved: 'packages/api', link: true },
    'packages/api': { name: '@dibs/api', version: '0.0.0', license: 'GPL-3.0-or-later' },
  },
};

const ACCEPT_CERTS = [
  {
    name: 'webpki-root-certs',
    license: 'CDLA-Permissive-2.0',
    decision: 'accept',
    reason: 'a permissive licence for data, compatible',
    decidedBy: 'test',
  },
];

describe('inventory', () => {
  it("lists every dependency once, with its scope, and skips this repository's own packages", () => {
    const rows = inventory([cargoMetadata()], packageLock, []);
    const byName = Object.fromEntries(rows.map((r) => [`${r.ecosystem}:${r.name}`, r]));
    expect(Object.keys(byName).sort()).toEqual([
      'cargo:cc',
      'cargo:odd-test-helper',
      'cargo:proptest',
      'cargo:serde',
      'cargo:webpki-root-certs',
      'npm:@scope/odd-dev-tool',
      'npm:react',
    ]);
    expect(byName['cargo:serde']).toMatchObject({ scope: 'shipped', devOnly: false, verdict: 'ok' });
    expect(byName['cargo:cc']).toMatchObject({ scope: 'build', devOnly: true });
    expect(byName['cargo:proptest']).toMatchObject({ scope: 'dev', devOnly: true });
    expect(byName['npm:@scope/odd-dev-tool']).toMatchObject({ devOnly: true, verdict: 'review' });
    expect(byName['npm:react']).toMatchObject({ devOnly: false, verdict: 'ok', version: '19.0.0' });
  });

  it('a crate reachable both as a test helper and as a shipped dependency is shipped', () => {
    const meta = cargoMetadata();
    meta.resolve.nodes.find((n) => n.id === 'serde 1.0.0').deps.push({
      pkg: 'proptest 1.0.0',
      dep_kinds: [{ kind: null, target: null }],
    });
    const rows = inventory([meta], packageLock, []);
    expect(rows.find((r) => r.name === 'proptest')).toMatchObject({ scope: 'shipped', devOnly: false });
  });

  it('a review row with a recorded decision passes, and one for another licence does not', () => {
    const decided = inventory([cargoMetadata()], packageLock, ACCEPT_CERTS).find((r) => r.name === 'webpki-root-certs');
    expect(decided.decision).toBe('accept');
    const other = [{ ...ACCEPT_CERTS[0], license: 'MIT' }];
    expect(inventory([cargoMetadata()], packageLock, other).find((r) => r.name === 'webpki-root-certs').decision).toBeNull();
  });
});

describe('inventory, across the targets a release builds', () => {
  it('lists a crate only one target reaches, once, because a universal binary ships both halves', () => {
    const arm = cargoMetadata();
    const intel = cargoMetadata([['intel-only', 'GPL-2.0-only']]);
    for (const metas of [
      [arm, intel],
      [intel, arm],
    ]) {
      const rows = inventory(metas, packageLock, []);
      expect(rows.find((r) => r.name === 'intel-only')).toMatchObject({ scope: 'shipped', devOnly: false, verdict: 'review' });
      expect(rows.filter((r) => r.name === 'serde')).toHaveLength(1);
    }
  });

  it('a crate shipped by one target and only a test helper on the other is shipped', () => {
    const arm = cargoMetadata();
    const intel = cargoMetadata();
    intel.resolve.nodes.find((n) => n.id === 'serde 1.0.0').deps.push({ pkg: 'proptest 1.0.0', dep_kinds: [{ kind: null, target: null }] });
    for (const metas of [
      [arm, intel],
      [intel, arm],
    ]) {
      expect(inventory(metas, packageLock, []).find((r) => r.name === 'proptest')).toMatchObject({ scope: 'shipped', devOnly: false });
    }
  });

  it('the targets are the ones release.sh builds and joins into the universal app', () => {
    const release = readFileSync(join(ROOT, 'scripts', 'release.sh'), 'utf8');
    // The rustup-target loop, and the builds themselves: either could change alone.
    const loop = /^for triple in ([^;]+); do$/m.exec(release)?.[1];
    expect(loop?.trim().split(/\s+/)).toEqual(RELEASE_TRIPLES);
    // Every call, whatever it names: one branch building another target must not hide behind the other.
    const built = [...release.matchAll(/^\s*build_arch (\S+) /gm)].map((m) => m[1]);
    expect(built.length).toBeGreaterThan(0);
    for (const triple of built) expect(RELEASE_TRIPLES).toContain(triple);
    expect([...new Set(built)].sort()).toEqual([...RELEASE_TRIPLES].sort());
  });
});

/**
 * A `cargo` on PATH that answers `cargo metadata … --filter-platform <triple>` with
 * `<dir>/meta-<triple>.json`, and writes each call's arguments to `<dir>/cargo-calls.txt`.
 */
function fakeCargo(dir) {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'cargo'),
    `#!/bin/sh\necho "$*" >> '${dir}/cargo-calls.txt'\nwhile [ $# -gt 0 ]; do\n  [ "$1" = --filter-platform ] && exec cat '${dir}'/meta-"$2".json\n  shift\ndone\necho 'no --filter-platform' >&2; exit 2\n`,
  );
  chmodSync(join(bin, 'cargo'), 0o755);
  return bin;
}

/** A tree for --check: lock files, the inventory taken from them, and the decisions. */
function tree({ decisions = [], stale = false, extra = [], intelExtra = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oss-licences-'));
  made.push(dir);
  mkdirSync(join(dir, 'src-tauri'), { recursive: true });
  mkdirSync(join(dir, 'scripts', 'oss'), { recursive: true });
  writeFileSync(join(dir, 'src-tauri', 'Cargo.lock'), '# a lock file\n');
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(packageLock));
  writeFileSync(join(dir, 'meta-aarch64-apple-darwin.json'), JSON.stringify(cargoMetadata(extra)));
  writeFileSync(join(dir, 'meta-x86_64-apple-darwin.json'), JSON.stringify(cargoMetadata([...extra, ...intelExtra])));
  const bin = fakeCargo(dir);
  const w = spawnSync('node', [join(HERE, 'licences.mjs'), '--write', join(dir, 'scripts', 'oss', 'licence-inventory.json')], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  if (w.status !== 0) throw new Error(w.stderr);
  writeFileSync(join(dir, 'scripts', 'oss', 'licence-decisions.json'), JSON.stringify(decisions));
  if (stale) writeFileSync(join(dir, 'src-tauri', 'Cargo.lock'), '# a lock file, changed since\n');
  return dir;
}
const check = (dir) => spawnSync('node', [join(HERE, 'licences.mjs'), '--check', dir], { encoding: 'utf8' });

describe('renderNotices', () => {
  it('lists a decision for a dependency outside the macOS build apart from the shipped ones', () => {
    const rows = inventory([cargoMetadata()], packageLock, []);
    const text = renderNotices(rows, [...ACCEPT_CERTS, { name: 'linux-only', license: 'X', decision: 'accept', reason: 'a reason of several words', decidedBy: 'test' }]);
    expect(text).toContain('| webpki-root-certs 1.0.0 | CDLA-Permissive-2.0 | accept |');
    expect(text).toMatch(/not in the macOS build today:\n\n- linux-only: X, accept\./);
  });

  it('marks a shipped dependency nobody decided as undecided', () => {
    const text = renderNotices(inventory([cargoMetadata()], packageLock, []), []);
    expect(text).toContain('| webpki-root-certs 1.0.0 | CDLA-Permissive-2.0 | **undecided** |');
  });
});

describe('licences.mjs --check', () => {
  it('refuses while a shipped dependency is undecided, naming it', () => {
    const r = check(tree());
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain('webpki-root-certs');
    expect(r.stdout + r.stderr).toContain('CDLA-Permissive-2.0');
  });

  it('a dev-only npm package is listed and never fails the check', () => {
    const dir = tree({ decisions: ACCEPT_CERTS });
    const rows = JSON.parse(readFileSync(join(dir, 'scripts', 'oss', 'licence-inventory.json'), 'utf8')).rows;
    expect(rows.find((r) => r.name === '@scope/odd-dev-tool')).toMatchObject({ verdict: 'review', devOnly: true });
    const r = check(dir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('a rejected dependency fails even though it is decided, and even when its licence is compatible', () => {
    const r = check(tree({ decisions: [{ ...ACCEPT_CERTS[0], decision: 'reject' }] }));
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain('webpki-root-certs');
    const serde = { name: 'serde', license: 'MIT OR Apache-2.0', decision: 'reject', reason: 'the owner would rather not ship it', decidedBy: 'test' };
    const s = check(tree({ decisions: [...ACCEPT_CERTS, serde] }));
    expect(s.status).toBe(1);
    expect(s.stdout + s.stderr).toContain('serde');
  });

  it("--check refuses an inventory whose lock-file hashes are not the tree's", () => {
    const r = check(tree({ decisions: ACCEPT_CERTS, stale: true }));
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/stale|Cargo\.lock/);
  });

  it('the inventory records the hash of each lock file it was taken from', () => {
    const dir = tree({ decisions: ACCEPT_CERTS });
    const inv = JSON.parse(readFileSync(join(dir, 'scripts', 'oss', 'licence-inventory.json'), 'utf8'));
    const sha = (p) => createHash('sha256').update(readFileSync(join(dir, p))).digest('hex');
    expect(inv.lockfiles).toEqual({ 'src-tauri/Cargo.lock': sha('src-tauri/Cargo.lock'), 'package-lock.json': sha('package-lock.json') });
  });

  it('--write asks cargo about every target a release builds, never changing the lock, and records them', () => {
    const dir = tree({ decisions: ACCEPT_CERTS });
    const calls = readFileSync(join(dir, 'cargo-calls.txt'), 'utf8').trim().split('\n');
    expect(calls.map((c) => /--filter-platform (\S+)/.exec(c)?.[1])).toEqual(RELEASE_TRIPLES);
    for (const c of calls) expect(c).toMatch(/^metadata .*--locked/);
    const inv = JSON.parse(readFileSync(join(dir, 'scripts', 'oss', 'licence-inventory.json'), 'utf8'));
    expect(inv.platforms).toEqual(RELEASE_TRIPLES);
  });

  it('a crate only the Intel half reaches is checked like any other', () => {
    const r = check(tree({ decisions: ACCEPT_CERTS, intelExtra: [['intel-only', 'GPL-2.0-only']] }));
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain('intel-only');
  });

  it('--check refuses an inventory taken for fewer targets than a release builds, naming the missing one', () => {
    const dir = tree({ decisions: ACCEPT_CERTS });
    const path = join(dir, 'scripts', 'oss', 'licence-inventory.json');
    const inv = JSON.parse(readFileSync(path, 'utf8'));
    expect(check(dir).status).toBe(0);
    for (const platforms of [undefined, ['aarch64-apple-darwin']]) {
      writeFileSync(path, JSON.stringify({ ...inv, platforms }));
      const r = check(dir);
      expect(r.status, JSON.stringify(platforms)).toBe(1);
      expect(r.stdout + r.stderr).toContain('x86_64-apple-darwin');
    }
  });
});

describe('this repository', () => {
  it('licence fields agree', () => {
    const cargo = readFileSync(join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
    const cargoLicence = /^license\s*=\s*"([^"]+)"/m.exec(cargo)?.[1];
    const npm = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).license;
    const api = JSON.parse(readFileSync(join(ROOT, 'packages', 'api', 'package.json'), 'utf8')).license;
    expect(cargoLicence).toBe('GPL-3.0-or-later');
    expect(npm).toBe(cargoLicence);
    expect(api).toBe(cargoLicence);
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const section = /^## Licence\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readme)?.[1] ?? '';
    expect(section).toContain(cargoLicence);
    expect(section).toContain('[LICENSE](LICENSE)');
  });

  it('LICENSE is the GPL version 3 text and nothing else', () => {
    const text = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
    expect(text.split('\n')[0].trim()).toBe('GNU GENERAL PUBLIC LICENSE');
    expect(text).toContain('Version 3, 29 June 2007');
    expect(text.trimEnd().endsWith('<https://www.gnu.org/licenses/why-not-lgpl.html>.')).toBe(true);
  });

  it('the inventory here was taken for every target a release builds', () => {
    const inv = JSON.parse(readFileSync(join(HERE, 'licence-inventory.json'), 'utf8'));
    expect(inv.platforms).toEqual(RELEASE_TRIPLES);
  });

  it("the header's recipe regenerates everything the gates hold to the lock files, and pulls it all", () => {
    // Its first form wrote and checked the inventory and pulled only that, which leaves the notices
    // stale and the test below red (re-review N-3). The recipe is the one a reader trusts.
    const header = /^\/\*\*([\s\S]*?)\*\//m.exec(readFileSync(join(HERE, 'licences.mjs'), 'utf8'))?.[1] ?? '';
    const joined = header.replace(/\n \*\s*/g, ' ');
    // The command the builder runs, then what is pulled back from it.
    const run = /builder\.sh --pool <name> run --head '([^']+)'/.exec(joined)?.[1] ?? '';
    const steps = run.split('&&').map((step) => step.trim());
    expect(steps).toEqual([
      'node scripts/oss/licences.mjs --write scripts/oss/licence-inventory.json',
      'node scripts/oss/licences.mjs --notices THIRD_PARTY_NOTICES.md',
      'node scripts/oss/licences.mjs --check .',
    ]);
    expect(joined).toMatch(/builder\.sh --pool <name> pull scripts\/oss\/licence-inventory\.json THIRD_PARTY_NOTICES\.md/);
  });

  it("THIRD_PARTY_NOTICES.md carries the inventory's counts and every decision", () => {
    const inv = JSON.parse(readFileSync(join(HERE, 'licence-inventory.json'), 'utf8'));
    const decisions = JSON.parse(readFileSync(join(HERE, 'licence-decisions.json'), 'utf8'));
    const notices = readFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    const block = /<!-- generated:licences -->\n([\s\S]*?)<!-- \/generated:licences -->/.exec(notices)?.[1];
    expect(block, 'run: node scripts/oss/licences.mjs --notices THIRD_PARTY_NOTICES.md').toBe(renderNotices(inv.rows, decisions));
    expect(notices).toContain('src-tauri/src/answers/data/NOTICE');
  });

  it('every recorded decision says why and who decided, and names a dependency the inventory holds', () => {
    const inv = JSON.parse(readFileSync(join(HERE, 'licence-inventory.json'), 'utf8'));
    const decisions = JSON.parse(readFileSync(join(HERE, 'licence-decisions.json'), 'utf8'));
    for (const d of decisions) {
      expect(['accept', 'reject'], d.name).toContain(d.decision);
      expect(d.reason.trim().split(/\s+/).length, d.name).toBeGreaterThan(3);
      expect(d.decidedBy, d.name).toBeTruthy();
      // A decision names a dependency this tree has: in the macOS inventory, or in Cargo.lock for
      // another platform (a decision recorded ahead of the day the Mac build reaches it).
      const inInventory = inv.rows.some((r) => r.name === d.name && r.license === d.license);
      const inLock = readFileSync(join(ROOT, 'src-tauri', 'Cargo.lock'), 'utf8').includes(`\nname = "${d.name}"\n`);
      expect(inInventory || (inLock && !inv.rows.some((r) => r.name === d.name)), `${d.name} (${d.license})`).toBe(true);
    }
  });
});
