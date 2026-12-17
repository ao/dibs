#!/usr/bin/env node
/**
 * gate-plan.mjs — scripts/release-gate.sh's decisions before step 1.
 *
 *   node scripts/lib/gate-plan.mjs resume PROGRESS KEY STEP...      carried=… / run=… / why=…
 *   node scripts/lib/gate-plan.mjs disk ec2|docker|fanout STEP...   check=WHERE GB WHY… / floor=GB
 *
 * **Resume.** A run writes its key, then a `passed=<step>` line as each step passes, to
 * release/v<version>/gate/progress. The next run carries the steps an earlier run passed, up to the
 * first that did not, when the earlier run's key is this run's in every field (below). Anything else
 * starts over: another commit, another setting, an earlier run that passed every step (the stamp
 * is its result; asking again is asking for a run), or DIBS_GATE_RESUME=0.
 *
 * The key is what a passed step proved: the commit, and every setting that changes what a step
 * checks. A dirty tree never reaches this — release-gate.sh refuses one before it plans, as it
 * always has, and leaves the earlier progress as it was — so a resumed run's tree is its commit's.
 *
 * **Disk.** Checked once, before step 1, for the steps left to run: this Mac against its build
 * guard when a Mac step is left, and the Linux builder against its own when a Linux step is.
 * Then each step's own guard is lowered to FLOOR_GB for the rest of the run. 0.5.1's runs 2 and 6
 * had room at their start and were stopped hours in by a step's guard; FLOOR_GB is what no step
 * may build into, not what a run needs to start.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The free space a build needs to start: scripts/target-budget.sh's defaults (the Mac, then a
 * Linux builder or container), which every build outside a gate still uses. gate-plan.test.mjs
 * reads them from there, so the two cannot drift.
 */
export const GUARD_GB = { mac: 30, builder: 20 };

/**
 * What no step of a gate may build into, once the run has been checked against GUARD_GB. The largest
 * single thing a step writes is the fuzz build's cache, about 11 GB, which fuzz-gate.sh frees when its
 * pass ends; the run's start, checked against the guards, leaves room for it. 10 GB keeps a Mac
 * usable (swap, other apps) when an estimate is wrong, and is under where 0.5.1's runs stopped: 27
 * GB on the Mac at step 6, 15 GB in the container at step 5.
 */
export const FLOOR_GB = 10;

/** The key's fields, in the order the progress file writes them. */
export const KEY_FIELDS = ['commit', 'version', 'baseline', 'baseline_commit', 'fuzz_seconds', 'fuzz_all', 'mac_min', 'mac_js_min', 'linux_builder'];

/** The steps that build on this Mac. `mac-js` runs scripts' tests here and builds nothing. */
const MAC_STEPS = new Set(['mac-clippy', 'mac-tests']);
const NO_DISK = new Set(['mac-js']);

/** A progress file: `field=value` lines (the key) and `passed=<step>` lines, in the order they passed. */
export function parseProgress(text) {
  const key = {};
  const passed = [];
  for (const line of text.split('\n')) {
    const m = /^([a-z_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'passed') passed.push(m[2]);
    else if (KEY_FIELDS.includes(m[1])) key[m[1]] = m[2];
  }
  return { key, passed };
}

const short = (v) => (/^[0-9a-f]{40}$/.test(v) ? v.slice(0, 12) : v);
const list = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/**
 * progress: parseProgress's result, or null when there is no earlier run. key: this run's fields.
 * steps: this run's steps in the serial order. Returns { carried, run, why }.
 */
export function resumePlan({ progress, key, steps, resume = true }) {
  const over = (why) => ({ carried: [], run: [...steps], why: `starting at step 1: ${why}` });
  if (!resume) return over('DIBS_GATE_RESUME=0');
  if (!progress) return over('no earlier run of this version’s gate');
  if (Object.keys(progress.key).length === 0) return over('the earlier run recorded no key');
  const differ = KEY_FIELDS.filter((f) => (progress.key[f] ?? '') !== (key[f] ?? ''));
  if (differ.length > 0) {
    const what = differ.map((f) => `${f} was ${short(progress.key[f] ?? '(none)')}, is ${short(key[f] ?? '(none)')}`);
    return over(`the earlier run differs (${what.join('; ')})`);
  }
  const passed = new Set(progress.passed);
  let at = 0;
  while (at < steps.length && passed.has(steps[at])) at++;
  if (at === steps.length) return over('the earlier run at this commit passed every step');
  if (at === 0) return over(`the earlier run at this commit passed no step before ${steps[0]}`);
  const carried = steps.slice(0, at);
  return {
    carried,
    run: steps.slice(at),
    why: `the earlier run at this commit passed ${list(carried)}; resuming at ${steps[at]}`,
  };
}

/**
 * steps: the steps left to run. builder: `ec2` (the shared builder or one pool builder, serial),
 * `docker` (a container on this Mac, serial) or `fanout` (a pool builder per step).
 * Returns { checks: [{ where: 'mac' | 'builder', gb, why }], floor }.
 */
export function diskPlan({ steps, builder }) {
  const mac = steps.some((s) => MAC_STEPS.has(s));
  const linux = steps.some((s) => !MAC_STEPS.has(s) && !NO_DISK.has(s));
  const checks = [];
  if (builder === 'docker' && linux) {
    // The container's disk is a file on this one, so what the Linux steps build lands here too.
    const gb = Math.max(mac ? GUARD_GB.mac : 0, GUARD_GB.builder);
    checks.push({ where: 'mac', gb, why: mac ? 'the Mac steps, and the container whose disk is this one' : 'the container, whose disk is this one' });
  } else if (mac) {
    checks.push({ where: 'mac', gb: GUARD_GB.mac, why: 'the Mac steps' });
  }
  // The fan-out's builders are one per step, so each one's own guard, when its step starts, is
  // already the whole run's check for that builder.
  if (linux && builder !== 'fanout') checks.push({ where: 'builder', gb: GUARD_GB.builder, why: 'the Linux steps' });
  return { checks, floor: FLOOR_GB };
}

function main([mode, ...rest]) {
  if (mode === 'resume') {
    const [progressFile, keyFile, ...steps] = rest;
    if (!progressFile || !keyFile) {
      console.error('usage: gate-plan.mjs resume PROGRESS KEY STEP...');
      return 2;
    }
    let progress = null;
    try {
      progress = parseProgress(readFileSync(progressFile, 'utf8'));
    } catch {
      progress = null;
    }
    const key = parseProgress(readFileSync(keyFile, 'utf8')).key;
    const plan = resumePlan({ progress, key, steps, resume: process.env.DIBS_GATE_RESUME !== '0' });
    console.log(`carried=${plan.carried.join(' ')}`);
    console.log(`run=${plan.run.join(' ')}`);
    console.log(`why=${plan.why}`);
    return 0;
  }
  if (mode === 'disk') {
    const [builder, ...steps] = rest;
    if (!['ec2', 'docker', 'fanout'].includes(builder)) {
      console.error('usage: gate-plan.mjs disk ec2|docker|fanout STEP...');
      return 2;
    }
    const plan = diskPlan({ steps, builder });
    for (const c of plan.checks) console.log(`check=${c.where} ${c.gb} ${c.why}`);
    console.log(`floor=${plan.floor}`);
    return 0;
  }
  console.error('usage: gate-plan.mjs resume|disk ...');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
