#!/usr/bin/env node
/**
 * scan.mjs: the identity half of the pre-push scan (gitleaks is the secrets half; `scan.sh` runs
 * both, and scripts/prepush-check.sh runs scan.sh over every tree pushed to this public
 * repository). It looks for the maker: their name, their work account and mail domains, their
 * employer's cloud tenant, tools and internal hosts, a real home folder, the AWS config folder, the
 * maintainer's AWS values. Every rule is matched against each file's relative path as well as its text: a
 * fixture named after a person says who they are without a word inside it.
 *
 * The rules spell the exact strings they look for, so they are not in this repository. They are
 * `identity-patterns.txt` in the maintainer's private spec repository: $DIBS_IDENTITY_PATTERNS when
 * set, else beside the maintainer env file ($DIBS_MAINTAINER_ENV, by default
 * ~/src/dibs-spec/app-ops/maintainer.env; scripts/maintainer-paths.sh). Without them the scan
 * refuses (exit 2): an identity scan with no rules would pass everything.
 *
 *   node scripts/oss/scan.mjs [--except RULE]... <dir> [<report.json>]
 *     exit 0 when nothing is found, 1 on any finding, 2 on a usage or rule-file error. The report is
 *     always written: every finding, and every file that is not text (`binaries`), images first
 *     among them, for a person to look at, because a screenshot's pixels are a place no text
 *     search reads. `--except RULE` leaves that rule out: prepush-check.sh scans commit messages
 *     without `private-path`, since a message naming an ignored folder points a reader at nothing.
 *
 * What it refuses to do:
 *   - repeat what it found. A finding's excerpt has every match replaced by ‹rule›, so the report
 *     is safe to paste;
 *   - follow a symlink (lstat only): a symlink in a tree to be published is itself a finding;
 *   - let an allowance hide more than it says. An allowance (`allow.json`) names one exact path and
 *     one rule, with a reason of more than three words; a glob, or a reason like "fake", is refused.
 *
 * Binary files are read too, as Latin-1, so a home folder compiled into a blob is still found; and a
 * PNG's text chunks (tEXt, zTXt, iTXt, eXIf) and a JPEG's APP1 (Exif, XMP) are findings of their
 * own (`image-metadata`): an editor's name, a camera owner or a screenshot's source path lives there.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The largest file read; scripts/prepush-check.sh refuses a tracked file over it as well. */
export const MAX_BYTES = 10_000_000;

/**
 * Where the private rules are, from an environment like `process.env`: `{ path, why }`, where `why`
 * says which setting chose the path, for the message when it is not there.
 */
export function patternsPath(env) {
  if (env.DIBS_IDENTITY_PATTERNS) return { path: env.DIBS_IDENTITY_PATTERNS, why: 'DIBS_IDENTITY_PATTERNS' };
  const file = env.DIBS_MAINTAINER_ENV || join(env.HOME || homedir(), 'src', 'dibs-spec', 'app-ops', 'maintainer.env');
  return {
    path: join(dirname(file), 'identity-patterns.txt'),
    why: env.DIBS_MAINTAINER_ENV ? 'beside DIBS_MAINTAINER_ENV' : 'beside the default maintainer env file',
  };
}

/**
 * `<rule>\t<regex>\t<example>` per line, case-insensitive, then any number of
 * `example\t<rule>\t<text>` and `never\t<rule>\t<text>` rows: further spellings the rule must match,
 * and strings it must not; and `clean\t<text>` rows, strings no rule may match (scan.test.mjs holds
 * the file to all three). `#` comments and blank lines skipped.
 * → `{ rules: [{ rule, re, examples, nevers }], clean: [text] }`.
 */
export function parsePatterns(text) {
  const rules = [];
  const rows = [];
  const clean = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const fields = line.split('\t');
    if (fields[0] === 'clean') {
      if (!fields[1] || fields.length !== 2) throw new Error('identity-patterns: a clean row is clean\\t<text>');
      clean.push(fields[1]);
      continue;
    }
    if (fields[0] === 'example' || fields[0] === 'never') {
      const [kind, rule, sample, extra] = fields;
      if (!rule || !sample || extra !== undefined) {
        throw new Error(`identity-patterns: a ${kind} row is ${kind}\\t<rule>\\t<text>, got one for ${JSON.stringify(rule)}`);
      }
      rows.push({ kind, rule, sample });
      continue;
    }
    const [rule, source, example, extra] = fields;
    if (!rule || !source || !example || extra !== undefined) {
      throw new Error(`identity-patterns: a line is <rule>\\t<regex>\\t<example>, got ${JSON.stringify(rule)}`);
    }
    rules.push({ rule, re: new RegExp(source, 'gi'), examples: [example], nevers: [] });
  }
  // A row for a rule that is not there is a typo that would quietly test nothing.
  for (const { kind, rule, sample } of rows) {
    const r = rules.find((x) => x.rule === rule);
    if (!r) throw new Error(`identity-patterns: a ${kind} row names ${JSON.stringify(rule)}, which is not a rule`);
    (kind === 'example' ? r.examples : r.nevers).push(sample);
  }
  return { rules, clean };
}

/** The rules alone: `parsePatterns(text).rules`. */
export const parseRules = (text) => parsePatterns(text).rules;

/** The allowances, checked: one exact path, one rule, a reason of more than three words. */
function allowances(allow) {
  const keys = new Set();
  for (const a of allow ?? []) {
    const reason = typeof a?.reason === 'string' ? a.reason.trim() : '';
    if (reason.split(/\s+/).filter(Boolean).length <= 3) {
      throw new Error(`allow.json: the allowance for ${a?.path} (${a?.rule}) needs a reason of more than three words`);
    }
    if (typeof a.path !== 'string' || a.path === '' || /[*?[\]{}]|^\/|\/$|^\.\.?\//.test(a.path)) {
      throw new Error(`allow.json: ${a.path} must be one exact relative file path, not a pattern or a directory`);
    }
    if (typeof a.rule !== 'string' || a.rule === '') throw new Error(`allow.json: the allowance for ${a.path} names no rule`);
    keys.add(`${a.path}\0${a.rule}`);
  }
  return keys;
}

const EXCERPT_CHARS = 200;

/** Every line of `text` a rule matches, less what `allow` allows for exactly this path and rule. */
export function findings(path, text, rules, allow) {
  const allowed = allowances(allow);
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const r of rules) {
      if (line.search(r.re) === -1) continue;
      if (allowed.has(`${path}\0${r.rule}`)) continue;
      const excerpt = rules.reduce((l, other) => l.replace(other.re, `‹${other.rule}›`), line).trim();
      out.push({ path, line: i + 1, rule: r.rule, excerpt: excerpt.slice(0, EXCERPT_CHARS) });
    }
  });
  return out;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TEXT = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);

/** A short, printable view of a metadata chunk, for the person deciding about it. */
const preview = (bytes) =>
  bytes
    .toString('latin1')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim()
    .slice(0, 120);

/** PNG text chunks and JPEG APP1 (Exif, XMP) segments: `[{ path, rule: 'image-metadata', chunk, preview }]`. */
export function imageMetadata(path, bytes) {
  const out = [];
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG)) {
    let at = 8;
    while (at + 8 <= bytes.length) {
      const len = bytes.readUInt32BE(at);
      const type = bytes.toString('latin1', at + 4, at + 8);
      const data = bytes.subarray(at + 8, Math.min(at + 8 + len, bytes.length));
      if (PNG_TEXT.has(type)) out.push({ path, rule: 'image-metadata', chunk: type, preview: preview(data) });
      if (type === 'IEND') break;
      at += 12 + len;
    }
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 4 <= bytes.length && bytes[at] === 0xff) {
      const marker = bytes[at + 1];
      if (marker === 0xda || marker === 0xd9) break; // start of scan, end of image
      const len = bytes.readUInt16BE(at + 2);
      const data = bytes.subarray(at + 4, Math.min(at + 2 + len, bytes.length));
      if (marker === 0xe1) {
        const head = data.toString('latin1', 0, 32);
        const kind = head.startsWith('Exif') ? 'APP1 Exif' : head.startsWith('http://ns.adobe.com/xap') ? 'APP1 XMP' : 'APP1';
        out.push({ path, rule: 'image-metadata', chunk: kind, preview: preview(data) });
      }
      at += 2 + len;
    }
  }
  return out;
}

/** Text is valid UTF-8 with no NUL; anything else is listed as a binary. */
function asText(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * A rule in a path, as a finding of its own on line 0, redacted like any other. An allowance names
 * one path and one rule, for its name as for its text.
 */
const named = (path, rules, allow) =>
  findings(path, path, rules, allow).map((f) => ({ ...f, line: 0, excerpt: `the path: ${f.excerpt}` }));

/**
 * Every file under `dir`, by lstat: `{ findings, binaries: [{ path, bytes }] }`, paths relative and
 * `/`-separated. Every path is matched as well as every text: each file's (which carries its
 * directories'), and an empty directory's, which has no file to carry it. A symlink is a finding
 * and is never followed; a file over MAX_BYTES is a finding and is never read.
 */
export async function scanDir(dir, { rules, allow }) {
  allowances(allow); // refuse a bad allowance before reading anything
  const found = [];
  const binaries = [];
  const walk = (rel) => {
    const names = readdirSync(join(dir, rel)).sort();
    if (rel && names.length === 0) found.push(...named(rel, rules, allow));
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, path));
      if (!st.isDirectory()) found.push(...named(path, rules, allow));
      if (st.isSymbolicLink()) {
        found.push({ path, line: 0, rule: 'symlink', excerpt: 'a symlink, never followed' });
      } else if (st.isDirectory()) {
        walk(path);
      } else if (!st.isFile()) {
        found.push({ path, line: 0, rule: 'not-a-file', excerpt: 'not a regular file' });
      } else if (st.size > MAX_BYTES) {
        found.push({ path, line: 0, rule: 'too-large', excerpt: `${st.size} bytes, not read` });
      } else {
        const bytes = readFileSync(join(dir, path));
        const text = asText(bytes);
        if (text === null) {
          binaries.push({ path, bytes: bytes.length });
          found.push(...imageMetadata(path, bytes).filter((f) => !allowances(allow).has(`${path}\0${f.rule}`)));
          found.push(...findings(path, bytes.toString('latin1'), rules, allow));
        } else {
          found.push(...findings(path, text, rules, allow));
        }
      }
    }
  };
  walk('');
  return { findings: found, binaries };
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp|icns|ico)$/i;

async function main(argv) {
  const except = new Set();
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--except' && argv[i + 1]) except.add(argv[++i]);
    else rest.push(argv[i]);
  }
  const [dir, report, extra] = rest;
  if (!dir || extra !== undefined) {
    console.error('usage: node scripts/oss/scan.mjs [--except RULE]... <dir> [<report.json>]');
    return 2;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const patterns = patternsPath(process.env);
  if (!existsSync(patterns.path)) {
    console.error(
      `scan.mjs: no identity rules at ${patterns.path} (${patterns.why}). They are the maintainer's ` +
        'and private (app-ops/identity-patterns.txt in the spec repository); set DIBS_IDENTITY_PATTERNS ' +
        'or DIBS_MAINTAINER_ENV. Nothing was scanned.',
    );
    return 2;
  }
  let rules, allow;
  try {
    rules = parseRules(readFileSync(patterns.path, 'utf8'));
    allow = JSON.parse(readFileSync(join(here, 'allow.json'), 'utf8'));
  } catch (e) {
    console.error(`scan.mjs: ${e.message}`);
    return 2;
  }
  for (const name of except) {
    if (!rules.some((r) => r.rule === name)) {
      console.error(`scan.mjs: --except ${name} names no rule`);
      return 2;
    }
  }
  rules = rules.filter((r) => !except.has(r.rule));
  let result;
  try {
    result = await scanDir(dir, { rules, allow });
  } catch (e) {
    console.error(`scan.mjs: ${e.message}`);
    return 2;
  }
  const { findings: found, binaries } = result;
  // Images first: they are the ones to open and look at.
  binaries.sort((a, b) => Number(IMAGE.test(b.path)) - Number(IMAGE.test(a.path)) || a.path.localeCompare(b.path));
  const counts = {};
  for (const f of found) counts[f.rule] = (counts[f.rule] ?? 0) + 1;
  if (report) writeFileSync(report, `${JSON.stringify({ counts, findings: found, binaries }, null, 2)}\n`);
  for (const f of found) console.log(`${f.path}:${f.line}: ${f.rule}: ${f.excerpt ?? `${f.chunk} ${f.preview ?? ''}`}`);
  console.log(
    found.length === 0
      ? `scan.mjs: no identity findings; ${binaries.length} binary files to look at${report ? ` (${report})` : ''}`
      : `scan.mjs: ${found.length} findings (${Object.entries(counts)
          .map(([r, n]) => `${r} ${n}`)
          .join(', ')})`,
  );
  return found.length === 0 ? 0 : 1;
}

/** Run as a script, by real path: a path with a space or a symlink is still this file (minisign-verify.mjs). */
const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isMain()) process.exit(await main(process.argv.slice(2)));
