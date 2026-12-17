// @vitest-environment node
/**
 * `scripts/release-gate.sh`'s plan, through its dry run (DIBS_GATE_DRY_RUN=1): whether a run resumes
 * an earlier one, which files of it it keeps, and the disk it checks once before step 1. The dry run
 * runs nothing and deletes nothing, so it runs anywhere; these tests run it on the Linux builder.
 *
 * Each case is a scratch git repository holding the files the plan reads — the script, its two
 * modules, the version's three homes, and a baseline whose commit is the repository's first — so the
 * plan is the real script's, against a commit the test controls.
 *
 * What it cannot show is a resumed run itself, which is hours of EC2 and Mac builds: `step` and the
 * fan-out carry exactly the steps the plan names, and keep exactly the files it lists.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'release-gate-plan-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const FILES = [
  'scripts/release-gate.sh',
  'scripts/lib/gate-plan.mjs',
  'scripts/lib/fuzz-touched.mjs',
  'scripts/lib/release-manifest.mjs',
  'src-tauri/Cargo.toml',
  'src-tauri/tauri.conf.json',
  'package.json',
  '.gitignore',
];
const VERSION = /^version = "([^"]+)"/m.exec(readFileSync(join(repo, 'src-tauri/Cargo.toml'), 'utf8'))[1];

let n = 0;
/** A scratch repository: commit 1 is the baseline's, commit 2 records it. */
function tree() {
  const root = join(scratch, `tree-${n++}`);
  for (const file of FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(repo, file), join(root, file));
  }
  writeFileSync(join(root, 'README'), 'a tracked file\n');
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'the baseline');
  const baseCommit = git('rev-parse', 'HEAD');
  mkdirSync(join(root, 'baselines', 'v0.0.1'), { recursive: true });
  writeFileSync(join(root, 'baselines', 'v0.0.1', 'meta.json'), JSON.stringify({ commit: baseCommit }));
  git('add', '-A');
  git('commit', '-q', '-m', 'the release');
  const gate = join(root, 'release', `v${VERSION}`, 'gate');
  /** This commit's key, as release-gate.sh writes it, with `over` replacing fields. */
  const key = (over = {}) => ({
    commit: git('rev-parse', 'HEAD'),
    version: VERSION,
    baseline: 'v0.0.1',
    baseline_commit: baseCommit,
    fuzz_seconds: '300',
    fuzz_all: '0',
    mac_min: '40',
    mac_js_min: '25',
    linux_builder: 'shared',
    ...over,
  });
  /** An earlier run's gate/progress: its key, and the steps it passed. */
  const earlier = (passed, over = {}) => {
    mkdirSync(gate, { recursive: true });
    const lines = [...Object.entries(key(over)).map(([k, v]) => `${k}=${v}`), ...passed.map((s) => `passed=${s}`)];
    writeFileSync(join(gate, 'progress'), `${lines.join('\n')}\n`);
  };
  const plan = (env = {}) => {
    const r = spawnSync('bash', [join(root, 'scripts', 'release-gate.sh')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, DIBS_BUILDER: '', DIBS_GATE_FANOUT: '', DIBS_GATE_RESUME: '', DIBS_GATE_FUZZ_ALL: '', ...env, DIBS_GATE_DRY_RUN: '1', HOME: root },
    });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  return { root, git, gate, key, earlier, plan };
}

const ALL = 'ec2-gates record compare sync-deep mac-clippy mac-tests mac-js';

describe('release-gate.sh plans', () => {
  it('every step from step 1 when no run came before, and writes nothing', () => {
    const t = tree();
    const r = t.plan();
    expect(r.err).toBe('');
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/starting at step 1: no earlier run/);
    expect(r.out).toContain(`to run:  ${ALL}\n`);
    expect(r.out).toMatch(/nothing was run or deleted/);
    expect(existsSync(join(t.root, 'release'))).toBe(false);
  });

  // The regression: 0.5.1's run 2 passed five steps in 2.5 hours, stopped at step 6 on the disk
  // guard, and the next run started at step 1.
  it('a resume of an earlier run of the same commit, at the step it did not pass, keeping its logs', () => {
    const t = tree();
    t.earlier(['ec2-gates', 'record']);
    const r = t.plan();
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/passed ec2-gates and record; resuming at compare/);
    expect(r.out).toContain('carried: ec2-gates record\n');
    expect(r.out).toContain('to run:  compare sync-deep mac-clippy mac-tests mac-js\n');
    // The record's output stays: compare and the Mac's test step read gate/run/.
    expect(r.out).toContain('keeps:   gate/progress gate/1-ec2-gates.log gate/2-record.log gate/run \n');
  });

  // How "the same commit" is decided: the key's commit is HEAD's id, so a new commit — even one that
  // changes nothing, like an amended message — starts over. The stamp names one commit.
  it('a fresh start at a different commit, naming both', () => {
    const t = tree();
    t.earlier(['ec2-gates', 'record']);
    const before = t.key().commit;
    t.git('commit', '-q', '--allow-empty', '-m', 'another commit');
    const r = t.plan();
    expect(r.status).toBe(0);
    expect(r.out).toContain(`commit was ${before.slice(0, 12)}, is ${t.key().commit.slice(0, 12)}`);
    expect(r.out).toContain(`to run:  ${ALL}\n`);
  });

  // A dirty tree is decided before any plan: refused, as the gate always has, dry run or not. The
  // earlier run's progress is left exactly as it was, so the commit resumes once the tree is clean.
  it('nothing on a dirty tree, and leaves the earlier progress for when it is clean again', () => {
    const t = tree();
    t.earlier(['ec2-gates']);
    const progress = readFileSync(join(t.gate, 'progress'), 'utf8');
    writeFileSync(join(t.root, 'README'), 'an edit not committed\n');
    const dirty = t.plan();
    expect(dirty.status).toBe(1);
    expect(dirty.err).toMatch(/uncommitted changes/);
    expect(readFileSync(join(t.gate, 'progress'), 'utf8')).toBe(progress);
    writeFileSync(join(t.root, 'untracked-file'), 'also dirty\n');
    t.git('checkout', '--', 'README');
    expect(t.plan().status).toBe(1);
    rmSync(join(t.root, 'untracked-file'));
    expect(t.plan().out).toMatch(/resuming at record/);
  });

  // The stamp says which builder ran the Linux steps; a run whose steps ran on two could not say.
  it('a fresh start when the Linux builder is another, or a setting that changes what a step proved', () => {
    const t = tree();
    t.earlier(['ec2-gates', 'record']);
    expect(t.plan({ DIBS_BUILDER: 'docker:dibs-gate' }).out).toContain('linux_builder was shared, is docker:dibs-gate');
    expect(t.plan({ DIBS_GATE_FUZZ_SECONDS: '60' }).out).toContain('fuzz_seconds was 300, is 60');
    expect(t.plan({ DIBS_GATE_MAC_MIN: '1' }).out).toContain('mac_min was 40, is 1');
    expect(t.plan({ DIBS_GATE_MAC_JS_MIN: '1' }).out).toContain('mac_js_min was 25, is 1');
    expect(t.plan({ DIBS_GATE_RESUME: '0' }).out).toMatch(/starting at step 1: DIBS_GATE_RESUME=0/);
  });

  it('the fuzz pass as a step of its own when a target is touched, numbered in the logs it keeps', () => {
    const t = tree();
    mkdirSync(join(t.root, 'src-tauri', 'src', 'actions'), { recursive: true });
    writeFileSync(join(t.root, 'src-tauri', 'src', 'actions', 'calc.rs'), '// touched\n');
    t.git('add', '-A');
    t.git('commit', '-q', '-m', 'touch calc');
    t.earlier(['ec2-gates', 'record', 'compare', 'fuzz']);
    const r = t.plan();
    expect(r.out).toContain('carried: ec2-gates record compare fuzz\n');
    expect(r.out).toContain('gate/4-fuzz.log gate/fuzz-targets.txt');
    expect(r.out).toContain('to run:  sync-deep mac-clippy mac-tests mac-js\n');
  });
});

// The 0.5.1 final review's F6: the script tests that skip off macOS ran nowhere, install.test.mjs
// among them, and install.sh shipped about 246 changed lines without its suite.
describe('release-gate.sh runs the macOS-only script tests', () => {
  it('as the last step, after the Mac library tests', () => {
    expect(tree().plan().out).toMatch(/to run: {2}.* mac-tests mac-js\n/);
  });

  // They run under this checkout's vitest: a run that would stop for want of it hours in says so first.
  it('and says before step 1 when this checkout has no vitest to run them with', () => {
    const t = tree();
    expect(t.plan().out).toMatch(/needs: +npm ci first: node_modules\/\.bin\/vitest is missing/);
    mkdirSync(join(t.root, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(t.root, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\n', { mode: 0o755 });
    expect(t.plan().out).not.toMatch(/needs:/);
  });
});

describe('release-gate.sh checks the disk once, for the steps left', () => {
  const disk = (out) => out.split('\n').filter((l) => /^ {2}(disk|then):/.test(l));

  it('this Mac and the builder, then every step at the floor', () => {
    const r = tree().plan();
    expect(disk(r.out)).toEqual([
      expect.stringMatching(/^ {2}disk: +this Mac, 30 GB free for the Mac steps \(\d+ GB now\)$/),
      expect.stringMatching(/^ {2}disk: +the builder, 20 GB free for the Linux steps/),
      '  then:    each step\'s own guard at 10 GB',
    ]);
  });

  // A run resumed after its Linux steps needs no builder at all.
  it('only this Mac when only the Mac steps are left', () => {
    const t = tree();
    t.earlier(['ec2-gates', 'record', 'compare', 'sync-deep']);
    const lines = disk(t.plan().out);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/this Mac, 30 GB/);
  });

  // They build nothing, so a run resumed at them is not held to a build's free space.
  it('nothing when only the macOS-only script tests are left', () => {
    const t = tree();
    t.earlier(['ec2-gates', 'record', 'compare', 'sync-deep', 'mac-clippy', 'mac-tests']);
    const r = t.plan();
    expect(r.out).toContain('to run:  mac-js\n');
    expect(disk(r.out)).toEqual(["  then:    each step's own guard at 10 GB"]);
  });

  // The fan-out's pool builders each run one step, so each one's own guard is its whole run's.
  it('only this Mac in the fan-out', () => {
    const lines = disk(tree().plan({ DIBS_GATE_FANOUT: '1' }).out);
    expect(lines[0]).toMatch(/this Mac, 30 GB/);
    expect(lines.filter((l) => /builder/.test(l))).toEqual([]);
  });
});
