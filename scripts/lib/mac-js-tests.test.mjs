// @vitest-environment node
/**
 * `scripts/lib/mac-js-tests.mjs`: the release gate's check of the script tests only macOS can run.
 *
 * The regression is the 0.5.1 final review's F6: install.test.mjs, release-checks.test.mjs and
 * release.test.mjs skip off macOS, vitest ran only on Linux, and install.sh shipped about 246
 * changed lines without its own suite having run. The first tests keep the list of such files in
 * step with the tree, so a new macOS-only test file is in the gate the day it is written.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { IDENTITY_BLOCKS, MAC_JS_FILES, macJsVerdict } from './mac-js-tests.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function testFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...testFiles(path));
    else if (name.endsWith('.test.mjs')) out.push(relative(repo, path));
  }
  return out;
}

describe('the list of macOS-only script test files', () => {
  // A file is macOS-only in part when it asks whether it is on macOS and skips a block on it: the
  // two shapes this tree uses are `onMac` and an SDK found through `xcrun`.
  it('is every script test file that skips a block off macOS', () => {
    const found = testFiles(join(repo, 'scripts'))
      .filter((f) => {
        const text = readFileSync(join(repo, f), 'utf8');
        return /process\.platform === 'darwin'/.test(text) && /\.skipIf\(/.test(text);
      })
      .sort();
    expect(found.length).toBeGreaterThanOrEqual(3);
    expect([...MAC_JS_FILES].sort()).toEqual(found);
  });

  it('names identity blocks that exist, each skipped unless its variables are set', () => {
    for (const { file, block, env } of IDENTITY_BLOCKS) {
      const text = readFileSync(join(repo, file), 'utf8');
      expect(text, file).toContain(`'${block}'`);
      for (const name of env) expect(text, `${file}: ${name}`).toContain(`process.env.${name}`);
    }
  });
});

const I = 'scripts/install.test.mjs';
const R = 'scripts/release.test.mjs';
const IDENT = `${I} | the installer, with a correctly signed release > installs it`;
const linux = {
  [`${I} | the installer verifies before it touches anything > refuses a bad sum`]: 'skipped',
  [`${I} | the installer replaces only Dibs > keeps another app`]: 'skipped',
  [`${R} | release.sh refuses before it reads a key > without a stamp`]: 'skipped',
  [IDENT]: 'skipped',
  [`${I} | the installer downloads both files from one release > from one tag`]: 'passed',
  'scripts/lib/gate-plan.test.mjs | resumePlan > carries': 'passed',
  'src/a.test.ts | something skipped everywhere': 'skipped',
};
const allPassedHere = () => {
  const mac = {};
  for (const [id, s] of Object.entries(linux)) mac[id] = s === 'skipped' && id !== IDENT ? 'passed' : s;
  return mac;
};

describe('macJsVerdict', () => {
  it('passes when every test Linux skipped in these files passed on the Mac, the identity block aside', () => {
    const v = macJsVerdict({ mac: allPassedHere(), linux, min: 3 });
    expect(v.problems).toEqual([]);
    expect(v.passed).toHaveLength(3);
    expect(v.allowed).toEqual([IDENT]);
  });

  // Only the five files: a test skipped everywhere else in the tree is not the Mac's to run.
  it('asks nothing of a skipped test in another file', () => {
    expect(macJsVerdict({ mac: allPassedHere(), linux, min: 3 }).want.some((id) => id.startsWith('src/'))).toBe(false);
  });

  it('fails a macOS-only test that failed, did not run, or skipped on the Mac as well', () => {
    const mac = allPassedHere();
    const [a, b, c] = Object.keys(linux).filter((id) => linux[id] === 'skipped' && id !== IDENT && !id.startsWith('src/'));
    mac[a] = 'failed';
    delete mac[b];
    mac[c] = 'skipped';
    const { problems } = macJsVerdict({ mac, linux, min: 0 });
    expect(problems).toEqual(expect.arrayContaining([`FAILED: ${a}`, `did not run: ${b}`, `skipped on the Mac too: ${c}`]));
  });

  // The identity block may be skipped because the gate hands it no identity; once the owner sets the
  // variables, it runs, and then it has to pass like any other.
  it('fails the identity block when it ran and failed', () => {
    const mac = { ...allPassedHere(), [IDENT]: 'failed' };
    expect(macJsVerdict({ mac, linux, min: 0 }).problems).toEqual([`FAILED: ${IDENT}`]);
  });

  it('fails a test of these files that ran on both and failed here', () => {
    const id = `${I} | the installer downloads both files from one release > from one tag`;
    expect(macJsVerdict({ mac: { ...allPassedHere(), [id]: 'failed' }, linux, min: 0 }).problems).toEqual([`FAILED: ${id}`]);
  });

  // The positive control: a record that listed none of these files, or a Mac run of the wrong files,
  // must not pass by checking nothing.
  it('fails when fewer than the minimum passed, so an empty record cannot pass', () => {
    expect(macJsVerdict({ mac: {}, linux: {}, min: 1 }).problems).toEqual([expect.stringMatching(/0 macOS-only script tests passed, fewer than 1/)]);
    expect(macJsVerdict({ mac: allPassedHere(), linux, min: 4 }).problems).toHaveLength(1);
  });
});

// As release-gate.sh's mac_js calls it: vitest's own JSON report, whose paths are absolute, read
// against the record from the repository root.
describe('mac-js-tests.mjs check', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'mac-js-tests-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const report = (status) => ({
    testResults: [
      {
        name: join(repo, 'scripts/release.test.mjs'),
        status: status === 'failed' ? 'failed' : 'passed',
        assertionResults: [{ ancestorTitles: ['release.sh refuses before it reads a key'], title: 'without a stamp', status }],
      },
    ],
  });
  const check = (status, min = '1') => {
    writeFileSync(join(scratch, 'mac.json'), JSON.stringify(report(status)));
    writeFileSync(join(scratch, 'linux.json'), JSON.stringify({ tests: { [`${R} | release.sh refuses before it reads a key > without a stamp`]: 'skipped' } }));
    return spawnSync('node', [join(repo, 'scripts/lib/mac-js-tests.mjs'), 'check', join(scratch, 'mac.json'), join(scratch, 'linux.json'), min], {
      cwd: repo,
      encoding: 'utf8',
    });
  };

  it('passes a Mac run in which the Linux-skipped test passed, and says how many', () => {
    const r = check('passed');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/macOS-only script tests: 1 passed, 0 need the identity, of 1/);
  });

  it('fails one in which it was skipped here too, naming it', () => {
    const r = check('pending');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`skipped on the Mac too: ${R} | release.sh refuses before it reads a key > without a stamp`);
  });
});
