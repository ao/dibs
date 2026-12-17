#!/usr/bin/env node
/**
 * mac-js-tests.mjs — the release gate's check of the script tests only macOS can run.
 *
 *   node scripts/lib/mac-js-tests.mjs files                               the test files, one per line
 *   node scripts/lib/mac-js-tests.mjs check MAC_VITEST_JSON LINUX_VITEST_JSON MIN
 *
 * The 0.5.1 final review's F6: install.test.mjs, release-checks.test.mjs and release.test.mjs skip
 * off macOS, vitest ran only on Linux, and so install.sh changed about 246 lines and shipped
 * without its own suite having run once. The gate's Mac step now runs every such file
 * (MAC_JS_FILES), and this holds that run to what the Linux record could not run.
 *
 * Worked out the way mac-only-tests.mjs works out the Rust ones: a macOS-only test is one the Linux
 * record (`gate/run/vitest.json`, baseline-record.sh) has as skipped, in one of these files. Each
 * must have passed here. Only the blocks that need the release identity in this Mac's keychain
 * (IDENTITY_BLOCKS) may stay skipped, because the gate does not hand them one; they run when their
 * variables are set, and must then pass too. Any failure in these files fails the check, as does a
 * run of fewer than MIN macOS-only tests: a positive control, since a record that listed none
 * would otherwise pass by checking nothing.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseVitestJson } from '../baseline-compare.mjs';

/** Every script test file with tests that skip off macOS. mac-js-tests.test.mjs finds them in the tree. */
export const MAC_JS_FILES = [
  'scripts/install.test.mjs',
  'scripts/lib/release-checks.test.mjs',
  'scripts/lib/smoke-launch.test.mjs',
  'scripts/lib/weak-links.test.mjs',
  'scripts/release.test.mjs',
];

/** The blocks that need the release identity, with the variables that turn each on. */
export const IDENTITY_BLOCKS = [
  { file: 'scripts/install.test.mjs', block: 'the installer, with a correctly signed release', env: ['DIBS_INSTALL_TEST_IDENTITY'] },
  { file: 'scripts/lib/release-checks.test.mjs', block: 'the release gate, with the real identity', env: ['DIBS_RELEASE_CHECKS_IDENTITY', 'DIBS_RELEASE_CHECKS_SHA1'] },
];

const fileOf = (id) => id.split(' | ')[0];
const blockOf = (id) => id.slice(id.indexOf(' | ') + 3).split(' > ')[0];
const needsIdentity = (id) => IDENTITY_BLOCKS.some((b) => b.file === fileOf(id) && b.block === blockOf(id));

/**
 * mac, linux: `{ id: status }`, ids `file | block > title` as parseVitestJson writes them.
 * Returns { want, passed, allowed, problems }: the macOS-only ids, those that passed here, those
 * left skipped because they need the identity, and every reason the check fails.
 */
export function macJsVerdict({ mac, linux, min }) {
  const ours = (id) => MAC_JS_FILES.includes(fileOf(id));
  const want = Object.keys(linux).filter((id) => ours(id) && linux[id] === 'skipped').sort();
  const passed = [];
  const allowed = [];
  const problems = [];
  for (const id of want) {
    const s = mac[id];
    if (s === 'passed') passed.push(id);
    else if (s === 'skipped' && needsIdentity(id)) allowed.push(id);
    else if (s === undefined) problems.push(`did not run: ${id}`);
    else if (s === 'skipped') problems.push(`skipped on the Mac too: ${id}`);
    else problems.push(`FAILED: ${id}`);
  }
  for (const [id, s] of Object.entries(mac)) {
    if (ours(id) && s === 'failed' && !want.includes(id)) problems.push(`FAILED: ${id}`);
  }
  if (passed.length < min) problems.push(`${passed.length} macOS-only script tests passed, fewer than ${min}: the Mac's share is missing`);
  return { want, passed, allowed, problems };
}

function main([mode, ...rest]) {
  if (mode === 'files') {
    console.log(MAC_JS_FILES.join('\n'));
    return 0;
  }
  const [macFile, linuxFile, min] = rest;
  if (mode !== 'check' || !macFile || !linuxFile || !/^\d+$/.test(min ?? '')) {
    console.error('usage: mac-js-tests.mjs files | check MAC_VITEST_JSON LINUX_VITEST_JSON MIN');
    return 2;
  }
  const parsed = parseVitestJson(JSON.parse(readFileSync(macFile, 'utf8')), process.cwd());
  const linux = JSON.parse(readFileSync(linuxFile, 'utf8')).tests;
  const v = macJsVerdict({ mac: parsed.tests, linux, min: Number(min) });
  for (const p of parsed.problems) console.log(`parse: ${p}`);
  for (const p of v.problems) console.log(p);
  for (const id of v.allowed) console.log(`skipped, needs the release identity: ${id}`);
  console.log(`macOS-only script tests: ${v.passed.length} passed, ${v.allowed.length} need the identity, of ${v.want.length}`);
  return parsed.problems.length || v.problems.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
