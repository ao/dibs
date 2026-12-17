// @vitest-environment node
/**
 * `scripts/lib/gate-plan.mjs`: the release gate's two decisions before step 1 — which steps an
 * earlier run at this commit already passed (so this run resumes after them), and how much disk the
 * steps left to run need, checked once rather than at each step.
 *
 * Both are 0.5.1's: seven gate runs, two of them stopped hours in by a disk guard (the Mac's 30 GB
 * at step 6, the container's 20 GB at step 5), each of which then started again from step 1.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FLOOR_GB, GUARD_GB, diskPlan, parseProgress, resumePlan } from './gate-plan.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERIAL = ['ec2-gates', 'record', 'compare', 'fuzz', 'sync-deep', 'mac-clippy', 'mac-tests', 'mac-js'];
const KEY = {
  commit: 'a'.repeat(40),
  version: '0.5.2',
  baseline: 'v0.5.1',
  baseline_commit: 'b'.repeat(40),
  fuzz_seconds: '300',
  fuzz_all: '0',
  mac_min: '40',
  mac_js_min: '25',
  linux_builder: 'docker:dibs-gate',
};
const progressText = (key, passed) =>
  [...Object.entries(key).map(([k, v]) => `${k}=${v}`), ...passed.map((s) => `passed=${s}`)].join('\n') + '\n';
const earlier = (passed, key = KEY) => parseProgress(progressText(key, passed));

describe('resumePlan', () => {
  // The regression: a run stopped at step 6 by the disk guard started again at step 1, and spent
  // the 2.5 hours it had already spent (0.5.1's run 2).
  it('carries the steps an earlier run at this commit passed, and resumes at the one that failed', () => {
    const plan = resumePlan({ progress: earlier(['ec2-gates', 'record', 'compare', 'fuzz', 'sync-deep']), key: KEY, steps: SERIAL });
    expect(plan.carried).toEqual(['ec2-gates', 'record', 'compare', 'fuzz', 'sync-deep']);
    expect(plan.run).toEqual(['mac-clippy', 'mac-tests', 'mac-js']);
    expect(plan.why).toMatch(/resum\w* at mac-clippy/);
  });

  // A gate vouches for one commit: a step another commit passed says nothing about this one.
  it('starts over at a different commit, naming both', () => {
    const plan = resumePlan({ progress: earlier(['ec2-gates', 'record']), key: { ...KEY, commit: 'c'.repeat(40) }, steps: SERIAL });
    expect(plan.carried).toEqual([]);
    expect(plan.run).toEqual(SERIAL);
    expect(plan.why).toContain('a'.repeat(12));
    expect(plan.why).toContain('c'.repeat(12));
  });

  // Each of these changes what a passed step proved, so none may be carried across it: a shorter
  // fuzz pass, another baseline, fewer Mac tests, or another builder (the stamp names one builder
  // for every Linux step).
  for (const [field, value] of [
    ['fuzz_seconds', '60'],
    ['fuzz_all', '1'],
    ['baseline', 'v0.5.0'],
    ['baseline_commit', 'd'.repeat(40)],
    ['mac_min', '10'],
    ['mac_js_min', '1'],
    ['linux_builder', 'shared'],
    ['version', '0.5.3'],
  ]) {
    it(`starts over when ${field} differs from the earlier run's, and says which`, () => {
      const plan = resumePlan({ progress: earlier(['ec2-gates', 'record']), key: { ...KEY, [field]: value }, steps: SERIAL });
      expect(plan.carried).toEqual([]);
      expect(plan.why).toContain(field);
    });
  }

  // Only a prefix is carried. In the fan-out a later step can pass while an earlier one fails; a
  // resumed run still starts at the first step that did not pass, as the serial gate would have.
  it('carries only the steps before the first that did not pass', () => {
    const plan = resumePlan({ progress: earlier(['ec2-gates', 'compare', 'fuzz']), key: KEY, steps: SERIAL });
    expect(plan.carried).toEqual(['ec2-gates']);
    expect(plan.run[0]).toBe('record');
  });

  // Every step passed already, so the earlier run either wrote its stamp or stopped after its last
  // step (the tree changed, or HEAD moved). Asking again is asking for a run, not for a stamp.
  it('starts over when the earlier run passed every step', () => {
    const plan = resumePlan({ progress: earlier(SERIAL), key: KEY, steps: SERIAL });
    expect(plan.carried).toEqual([]);
    expect(plan.why).toMatch(/every step/);
  });

  it('starts over when there is no earlier run, or one that recorded no key', () => {
    expect(resumePlan({ progress: null, key: KEY, steps: SERIAL }).carried).toEqual([]);
    expect(resumePlan({ progress: parseProgress('passed=ec2-gates\n'), key: KEY, steps: SERIAL }).carried).toEqual([]);
  });

  it('starts over when asked to (DIBS_GATE_RESUME=0)', () => {
    const plan = resumePlan({ progress: earlier(['ec2-gates']), key: KEY, steps: SERIAL, resume: false });
    expect(plan.carried).toEqual([]);
    expect(plan.why).toMatch(/DIBS_GATE_RESUME=0/);
  });

  // The fuzz step is absent when nothing was touched; the plan is over the steps this run has.
  it('resumes over a step list without the fuzz pass', () => {
    const steps = SERIAL.filter((s) => s !== 'fuzz');
    const plan = resumePlan({ progress: earlier(['ec2-gates', 'record', 'compare']), key: KEY, steps });
    expect(plan.run).toEqual(['sync-deep', 'mac-clippy', 'mac-tests', 'mac-js']);
  });
});

describe('parseProgress', () => {
  it('reads the key and the passed steps in the order they passed, and ignores what it does not know', () => {
    const p = parseProgress(`${progressText(KEY, ['ec2-gates', 'record'])}# a comment\nnonsense\n`);
    expect(p.key).toEqual(KEY);
    expect(p.passed).toEqual(['ec2-gates', 'record']);
  });
});

describe('diskPlan', () => {
  it("checks this Mac against its build guard once when a Mac step is left, and the builder against its own", () => {
    const plan = diskPlan({ steps: SERIAL, builder: 'ec2' });
    expect(plan.checks).toEqual([
      expect.objectContaining({ where: 'mac', gb: GUARD_GB.mac }),
      expect.objectContaining({ where: 'builder', gb: GUARD_GB.builder }),
    ]);
  });

  it('checks no builder when only the Mac steps are left, and no Mac when only Linux steps are', () => {
    expect(diskPlan({ steps: ['mac-clippy', 'mac-tests'], builder: 'ec2' }).checks.map((c) => c.where)).toEqual(['mac']);
    expect(diskPlan({ steps: ['ec2-gates', 'record'], builder: 'ec2' }).checks.map((c) => c.where)).toEqual(['builder']);
  });

  // The container's disk is a file on this Mac's, so the Linux steps' need lands here too; the
  // container is still checked as well, because the VM's own size can be the smaller of the two.
  it('on the container route, holds this Mac to the larger of the two guards when only Linux steps are left', () => {
    const plan = diskPlan({ steps: ['ec2-gates', 'record'], builder: 'docker' });
    expect(plan.checks).toEqual([
      expect.objectContaining({ where: 'mac', gb: GUARD_GB.builder }),
      expect.objectContaining({ where: 'builder', gb: GUARD_GB.builder }),
    ]);
  });

  // In the fan-out every Linux step has a builder of its own, so that builder's guard at its one
  // step already is its whole run's check; only this Mac is checked here.
  it('in the fan-out checks only this Mac', () => {
    expect(diskPlan({ steps: SERIAL, builder: 'fanout' }).checks.map((c) => c.where)).toEqual(['mac']);
  });

  // The point of checking once: a run that had room at its start is not stopped half-way by a
  // step's guard. 0.5.1's run 2 stopped at step 6 with 27 GB free (the fuzz cache had been rebuilt
  // during the run), and run 6 at step 5 with 15 GB, a minute before the container gave back 11 GB.
  it('lowers each step’s own guard to a floor under both guards, so neither stopping point recurs', () => {
    const plan = diskPlan({ steps: SERIAL, builder: 'docker' });
    expect(plan.floor).toBe(FLOOR_GB);
    expect(plan.floor).toBeLessThan(15);
    expect(plan.floor).toBeLessThan(27);
    expect(plan.floor).toBeGreaterThan(0);
  });

  // The macOS-only script tests write a few scratch apps; a run resumed at them is not refused for
  // want of the space a build needs.
  it('needs no disk for the macOS-only script tests alone', () => {
    expect(diskPlan({ steps: ['mac-js'], builder: 'docker' }).checks).toEqual([]);
    expect(diskPlan({ steps: ['mac-tests', 'mac-js'], builder: 'ec2' }).checks.map((c) => c.where)).toEqual(['mac']);
  });

  it('needs nothing when no step is left', () => {
    expect(diskPlan({ steps: [], builder: 'ec2' }).checks).toEqual([]);
  });
});

// One number, one home: the guards are target-budget.sh's, which every build outside a gate still
// uses. A plan that held the run to other numbers would check a disk need nobody else means.
describe('the guards', () => {
  it("are target-budget.sh's own defaults, for the Mac and for a Linux builder", () => {
    const budget = readFileSync(join(repo, 'scripts', 'target-budget.sh'), 'utf8');
    const defaults = [...budget.matchAll(/GUARD_GB="\$\{DIBS_MIN_FREE_GB:-(\d+)\}"/g)].map((m) => Number(m[1]));
    expect(defaults).toEqual([GUARD_GB.mac, GUARD_GB.builder]);
  });
});
