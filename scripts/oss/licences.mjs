#!/usr/bin/env node
/**
 * licences.mjs: every dependency's licence, and whether it can ship inside a GPL-3.0-or-later
 * program. The gates run `--check` on every tree (scripts/container/gates.sh), and so does
 * scripts/prepush-check.sh before anything is pushed to this public repository.
 *
 *   node scripts/oss/licences.mjs --write <inventory.json>
 *     (on the EC2 builder, which has cargo; from the tree's root) runs `cargo metadata --locked
 *     --filter-platform <triple>` for each of RELEASE_TRIPLES, reads package-lock.json, and writes
 *     every row, the triples and the SHA-256 of src-tauri/Cargo.lock and package-lock.json. After
 *     any lock change, regenerate the inventory and the notices drawn from it, check, and pull both
 *     (licences.test.mjs holds the notices to the inventory, so pulling one leaves the gates red):
 *       scripts/ec2/builder.sh --pool <name> run --head 'node scripts/oss/licences.mjs --write
 *         scripts/oss/licence-inventory.json && node scripts/oss/licences.mjs --notices
 *         THIRD_PARTY_NOTICES.md && node scripts/oss/licences.mjs --check .'
 *       scripts/ec2/builder.sh --pool <name> pull scripts/oss/licence-inventory.json THIRD_PARTY_NOTICES.md
 *   node scripts/oss/licences.mjs --notices THIRD_PARTY_NOTICES.md
 *     rewrites that file's generated block (counts by licence, every decision) from the inventory.
 *   node scripts/oss/licences.mjs --check <dir>
 *     (anywhere, no cargo) reads <dir>/scripts/oss/licence-inventory.json and licence-decisions.json.
 *     Exit 1 when the lock files' hashes are not the inventory's (it is stale: regenerate it), when it
 *     was taken for fewer targets than a release builds, or when a shipped dependency's licence is
 *     neither plainly compatible nor accepted by a recorded decision.
 *
 * The verdict is deliberately narrow. `ok` means every term an AND needs, or some branch of an OR, is
 * on GPL3_COMPATIBLE; anything else — a licence not on the list, an empty field, an expression that
 * does not parse — is `review`, for a person. It is not a lawyer, and it never guesses `ok`.
 *
 * Targets: a release is one universal binary, the Apple silicon and the Intel builds joined
 * (release.sh), so a crate either one reaches ships in every copy. The inventory is the union of
 * both graphs, each crate at the strongest scope either gives it. It was once arm64's alone, which
 * would have passed an Intel-only crate whatever its licence (review I-2, 2026-11-04).
 *
 * Scope: a crate is `shipped` when the app reaches it through normal dependencies (proc-macros
 * included, since their output is compiled in), `build` when only a build script does, `dev` when
 * only tests do. An npm package is `dev` when the lock file says `dev: true`. Only shipped rows can
 * fail the check: a build tool's or test helper's licence does not travel with the app. Dev and build
 * rows are still listed. This repository's own packages (the root crate, npm's `link: true` and
 * workspace entries) are skipped.
 *
 * A decision (licence-decisions.json) is `{ name, license, decision: "accept" | "reject", reason,
 * decidedBy }`, matched on name AND licence, so a dependency that changes its licence is asked about
 * again.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The targets release.sh builds and joins into the universal app (licences.test.mjs reads its loop). */
export const RELEASE_TRIPLES = ['aarch64-apple-darwin', 'x86_64-apple-darwin'];

export const GPL3_COMPATIBLE = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'BSD-1-Clause',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'Zlib',
  '0BSD',
  'CC0-1.0',
  'Unlicense',
  'BSL-1.0',
  'MPL-2.0',
  'Unicode-3.0',
  'Unicode-DFS-2016',
  'LGPL-2.1-or-later',
  'LGPL-3.0-or-later',
  'GPL-3.0-or-later',
  'GPL-3.0-only',
]);

/** SPDX tokens: parentheses, AND/OR/WITH, identifiers; cargo's legacy `/` is OR. */
function tokens(spdx) {
  return spdx
    .replace(/\s*\/\s*/g, ' OR ')
    .replace(/([()])/g, ' $1 ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * 'ok' | 'review'. OR: any branch ok; AND: all; `A WITH B` is one licence, ok only if listed whole.
 * Precedence as SPDX: WITH binds tightest, then AND, then OR.
 */
export function verdict(spdx) {
  if (typeof spdx !== 'string' || spdx.trim() === '') return 'review';
  const t = tokens(spdx);
  let i = 0;
  const peek = () => t[i];
  const op = (name) => typeof peek() === 'string' && peek().toUpperCase() === name;
  const fail = () => {
    throw new Error('unparsable');
  };
  const primary = () => {
    if (peek() === '(') {
      i++;
      const v = orExpr();
      if (peek() !== ')') fail();
      i++;
      return v;
    }
    const id = t[i++];
    if (id === undefined || id === ')' || ['AND', 'OR', 'WITH'].includes(id.toUpperCase())) fail();
    if (op('WITH')) {
      i++;
      const exception = t[i++];
      if (exception === undefined || exception === '(' || exception === ')') fail();
      return GPL3_COMPATIBLE.has(`${id} WITH ${exception}`);
    }
    return GPL3_COMPATIBLE.has(id);
  };
  const andExpr = () => {
    let v = primary();
    while (op('AND')) {
      i++;
      v = primary() && v;
    }
    return v;
  };
  const orExpr = () => {
    let v = andExpr();
    while (op('OR')) {
      i++;
      v = andExpr() || v;
    }
    return v;
  };
  try {
    const v = orExpr();
    if (i !== t.length) return 'review';
    return v ? 'ok' : 'review';
  } catch {
    return 'review';
  }
}

const decisionFor = (decisions, name, license) =>
  (decisions ?? []).find((d) => d.name === name && d.license === (license ?? ''))?.decision ?? null;

const RANK = { shipped: 3, build: 2, dev: 1 };

/** Each crate's scope, by walking the resolve graph from the root: shipped, build or dev. */
function cargoScopes(meta) {
  const nodes = new Map((meta.resolve?.nodes ?? []).map((n) => [n.id, n]));
  const roots = meta.resolve?.root ? [meta.resolve.root] : meta.workspace_members ?? [];
  const scope = new Map();
  // Breadth-first, re-visiting a node only when it is reached with a stronger scope.
  const queue = roots.map((id) => [id, 'shipped']);
  const own = new Set(meta.workspace_members ?? []);
  while (queue.length) {
    const [id, s] = queue.shift();
    const node = nodes.get(id);
    if (!node) continue;
    for (const dep of node.deps ?? []) {
      const kinds = (dep.dep_kinds ?? [{ kind: null }]).map((k) => k.kind ?? null);
      // From a root crate, a dev edge is a test helper; from anything else dev edges never apply.
      let edge;
      if (kinds.includes(null)) edge = s;
      else if (kinds.includes('build')) edge = s === 'dev' ? 'dev' : 'build';
      else if (own.has(id)) edge = 'dev';
      else continue;
      const best = scope.get(dep.pkg);
      if (!best || RANK[edge] > RANK[best]) {
        scope.set(dep.pkg, edge);
        queue.push([dep.pkg, edge]);
      }
    }
  }
  return scope;
}

/**
 * → [{ ecosystem, name, version, license, verdict, scope, devOnly, decision }], sorted. `cargoMetadatas`
 * is one `cargo metadata` per target; a crate is one row, at the strongest scope any target gives it.
 */
export function inventory(cargoMetadatas, packageLock, decisions) {
  const rows = [];
  const crates = new Map();
  for (const meta of cargoMetadatas) {
    const scopes = cargoScopes(meta);
    const own = new Set(meta.workspace_members ?? []);
    for (const p of meta.packages ?? []) {
      if (own.has(p.id) || p.source == null) continue;
      const scope = scopes.get(p.id);
      if (!scope) continue; // not reached on this target
      const seen = crates.get(p.id);
      if (!seen || RANK[scope] > RANK[seen.scope]) crates.set(p.id, { p, scope });
    }
  }
  for (const { p, scope } of crates.values()) {
    rows.push({
      ecosystem: 'cargo',
      name: p.name,
      version: p.version,
      license: p.license ?? '',
      verdict: verdict(p.license),
      scope,
      devOnly: scope !== 'shipped',
      decision: decisionFor(decisions, p.name, p.license),
    });
  }
  for (const [key, p] of Object.entries(packageLock.packages ?? {})) {
    if (key === '' || p.link || !key.includes('node_modules/')) continue;
    const name = p.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const scope = p.dev ? 'dev' : 'shipped';
    rows.push({
      ecosystem: 'npm',
      name,
      version: p.version ?? '',
      license: p.license ?? '',
      verdict: verdict(p.license),
      scope,
      devOnly: scope !== 'shipped',
      decision: decisionFor(decisions, name, p.license),
    });
  }
  return rows.sort(
    (a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

/**
 * THIRD_PARTY_NOTICES.md's generated block: the counts by licence and every decision, from the
 * inventory, so the notices cannot disagree with it. `--notices <file>` rewrites the block in place.
 */
export function renderNotices(rows, decisions) {
  const resolved = rows.map((r) => ({ ...r, verdict: verdict(r.license), decision: decisionFor(decisions, r.name, r.license) }));
  const shipped = resolved.filter((r) => !r.devOnly);
  const counts = new Map();
  for (const r of resolved) {
    const c = counts.get(r.license || '(none)') ?? { shipped: 0, other: 0 };
    if (r.devOnly) c.other++;
    else c.shipped++;
    counts.set(r.license || '(none)', c);
  }
  const by = (eco) => shipped.filter((r) => r.ecosystem === eco).length;
  const lines = [
    `Shipped with the app: ${by('cargo')} Rust crates and ${by('npm')} npm packages. Used only to build or test it: ${
      resolved.length - shipped.length
    }.`,
    '',
    '| Licence | Shipped | Build or test only |',
    '|---|---:|---:|',
    ...[...counts.entries()]
      .sort((a, b) => b[1].shipped - a[1].shipped || b[1].other - a[1].other || a[0].localeCompare(b[0]))
      .map(([licence, c]) => `| ${licence.replaceAll('|', '\\|')} | ${c.shipped} | ${c.other} |`),
    '',
  ];
  const decided = shipped.filter((r) => r.verdict === 'review' || r.decision);
  lines.push('Shipped dependencies whose licence a person decided:', '');
  if (decided.length === 0) lines.push('None.', '');
  else {
    lines.push('| Dependency | Licence | Decision | Why | Decided by |', '|---|---|---|---|---|');
    for (const r of decided) {
      const d = (decisions ?? []).find((x) => x.name === r.name && x.license === r.license);
      lines.push(`| ${r.name} ${r.version} | ${r.license || '(none)'} | ${d?.decision ?? '**undecided**'} | ${d?.reason ?? ''} | ${d?.decidedBy ?? ''} |`);
    }
    lines.push('');
  }
  const elsewhere = (decisions ?? []).filter((d) => !rows.some((r) => r.name === d.name));
  if (elsewhere.length) {
    lines.push('Decided, but not in the macOS build today:', '');
    for (const d of elsewhere) lines.push(`- ${d.name}: ${d.license || '(none)'}, ${d.decision}. ${d.reason}`);
    lines.push('');
  }
  const unshipped = resolved.filter((r) => r.devOnly && r.verdict === 'review');
  if (unshipped.length) {
    lines.push('Not shipped (build or test only), so not decided:', '');
    for (const r of unshipped) lines.push(`- ${r.name} ${r.version}: ${r.license || '(none)'} (${r.scope})`);
    lines.push('');
  }
  return lines.join('\n');
}

const LOCKFILES = ['src-tauri/Cargo.lock', 'package-lock.json'];
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** The rows a publication waits on: shipped, and neither compatible nor accepted. */
export function blocking(rows) {
  return rows.filter((r) => !r.devOnly && (r.decision === 'reject' || (r.verdict === 'review' && r.decision !== 'accept')));
}

function check(dir) {
  const inv = JSON.parse(readFileSync(join(dir, 'scripts/oss/licence-inventory.json'), 'utf8'));
  const decisions = JSON.parse(readFileSync(join(dir, 'scripts/oss/licence-decisions.json'), 'utf8'));
  let bad = 0;
  const missing = RELEASE_TRIPLES.filter((t) => !(inv.platforms ?? []).includes(t));
  if (missing.length) {
    console.error(
      `licences: the inventory was not taken for ${missing.join(' or ')}, which every universal release ships. Regenerate it (see the header).`,
    );
    bad++;
  }
  for (const lock of LOCKFILES) {
    const now = sha256(join(dir, lock));
    if (inv.lockfiles?.[lock] !== now) {
      console.error(`licences: the inventory is stale: ${lock} has changed since it was taken. Regenerate it (see the header).`);
      bad++;
    }
  }
  const rows = inv.rows.map((r) => ({
    ...r,
    verdict: verdict(r.license),
    decision: decisionFor(decisions, r.name, r.license),
  }));
  for (const r of blocking(rows)) {
    console.error(
      `licences: ${r.ecosystem} ${r.name} ${r.version} (${r.license || 'no licence field'}) ${
        r.decision === 'reject' ? 'is rejected' : 'needs a decision in scripts/oss/licence-decisions.json'
      }`,
    );
    bad++;
  }
  const counts = {};
  for (const r of rows) counts[r.license || '(none)'] = (counts[r.license || '(none)'] ?? 0) + 1;
  console.log(
    `licences: ${rows.length} dependencies (${rows.filter((r) => !r.devOnly).length} shipped); ${
      rows.filter((r) => r.verdict === 'review').length
    } needed a person, ${rows.filter((r) => r.decision).length} decided${bad ? `; ${bad} problem(s)` : '; all clear'}`,
  );
  return bad ? 1 : 0;
}

/** One `cargo metadata` per release target, from the tree in the current directory. `--locked`: never rewrite the lock it hashes. */
const cargoMetadata = (triple) =>
  JSON.parse(
    execFileSync(
      'cargo',
      ['metadata', '--format-version', '1', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--filter-platform', triple],
      { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] },
    ),
  );

function write(out) {
  const metas = RELEASE_TRIPLES.map(cargoMetadata);
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const rows = inventory(metas, lock, []).map(({ decision, ...r }) => r);
  const lockfiles = Object.fromEntries(LOCKFILES.map((l) => [l, sha256(l)]));
  const doc = {
    about: `Every dependency of Dibs and its licence, from \`cargo metadata --filter-platform\` for each of ${RELEASE_TRIPLES.join(
      ' and ',
    )} (a release is both, joined) and package-lock.json. Written by scripts/oss/licences.mjs; decisions are in licence-decisions.json.`,
    platforms: RELEASE_TRIPLES,
    lockfiles,
    rows,
  };
  writeFileSync(out, `${JSON.stringify(doc, null, 1)}\n`);
  console.log(`licences: ${rows.length} rows written to ${out}`);
  return 0;
}

function notices(file) {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const inv = JSON.parse(readFileSync(join(here, 'licence-inventory.json'), 'utf8'));
  const decisions = JSON.parse(readFileSync(join(here, 'licence-decisions.json'), 'utf8'));
  const text = readFileSync(file, 'utf8');
  const re = /(<!-- generated:licences -->\n)[\s\S]*?(<!-- \/generated:licences -->)/;
  if (!re.test(text)) {
    console.error(`licences: ${file} has no <!-- generated:licences --> block`);
    return 1;
  }
  writeFileSync(file, text.replace(re, (_, open, close) => `${open}${renderNotices(inv.rows, decisions)}${close}`));
  console.log(`licences: ${file} rewritten from the inventory`);
  return 0;
}

function main(argv) {
  if (argv[0] === '--check' && argv.length === 2) return check(argv[1]);
  if (argv[0] === '--notices' && argv.length === 2) return notices(argv[1]);
  if (argv[0] === '--write' && argv.length === 2) return write(argv[1]);
  console.error('usage: licences.mjs --write <out> | --check <dir> | --notices <file>');
  return 2;
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isMain()) process.exit(main(process.argv.slice(2)));
