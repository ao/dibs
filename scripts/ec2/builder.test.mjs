// @vitest-environment node
/**
 * `scripts/ec2/builder.sh`'s routes, with stand-ins for `aws` and `docker` on PATH, so nothing here
 * reaches AWS or starts a container.
 *
 * The container route must work with no AWS network: builder.sh used to source lib.sh first, whose
 * bucket name asks STS for the account as it loads, so `DIBS_BUILDER=docker:NAME` exited 255 before
 * it handed over (2026-12-11; the after-0.5.1 spec, item 9). And the disk guard's level the release
 * gate sets (DIBS_MIN_FREE_GB, scripts/lib/gate-plan.mjs) must reach gates.sh on both routes, or a
 * step is still refused at the old guard after the run's need was checked once.
 *
 * The EC2 route's AWS profile is the maintainer's and private (scripts/maintainer-paths.sh): with
 * none, builder.sh must refuse before it asks AWS anything, rather than fall back to a default that
 * names somebody's account; and a profile that resolves to another account than DIBS_EC2_ACCOUNT
 * must launch nothing. Every run here names a scratch env file of its own, so the machine's real
 * one is never read.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'builder-routes-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
/** A scratch tree with builder.sh, lib.sh, and either the real local-builder.sh or a stand-in. */
function tree({ realLocalBuilder = false } = {}) {
  const root = join(scratch, `tree-${n++}`);
  const files = ['scripts/ec2/builder.sh', 'scripts/ec2/lib.sh', 'scripts/maintainer-paths.sh', 'scripts/container/gates.sh'];
  if (realLocalBuilder) files.push('scripts/container/local-builder.sh');
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(repo, file), join(root, file));
  }
  if (!realLocalBuilder) {
    writeFileSync(join(root, 'scripts/container/local-builder.sh'), 'echo "local-builder: $*"\n');
  }
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // gates.sh is named by its content's id (`git hash-object`).
  spawnSync('git', ['init', '-q'], { cwd: root });
  const t = { root, bin, log: join(root, 'calls.log'), env: join(root, 'maintainer.env') };
  // A maintainer env file of the tree's own: a made-up profile, and the documentation account id
  // the aws stand-in answers with.
  writeFileSync(t.env, '# a scratch tree of the tests\nDIBS_EC2_PROFILE=test-profile\nDIBS_EC2_ACCOUNT=123456789012\n');
  // The tree goes over as a tar with the Mac's bsdtar flags, which GNU tar refuses; what goes over
  // is not under test here.
  fake(t, 'tar', 'exit 0');
  return t;
}

/** A stand-in on PATH, logging each call as one line to the tree's calls.log. */
function fake(t, name, body) {
  const path = join(t.bin, name);
  writeFileSync(path, `#!/usr/bin/env bash\necho "${name} $*" >> ${JSON.stringify(t.log)}\n${body}\n`);
  chmodSync(path, 0o755);
}

function run(t, args, env = {}) {
  const r = spawnSync('bash', [join(t.root, 'scripts/ec2/builder.sh'), ...args], {
    cwd: t.root,
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${t.bin}:${process.env.PATH}`,
      DIBS_BUILDER: '',
      DIBS_EC2_BUCKET: '',
      DIBS_EC2_PROFILE: '',
      DIBS_EC2_ACCOUNT: '',
      DIBS_MAINTAINER_ENV: t.env,
      DIBS_MIN_FREE_GB: '',
      DIBS_TARGET_PRUNE: '1',
      DIBS_TREE: 'tree',
      ...env,
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, calls: existsSync(t.log) ? readFileSync(t.log, 'utf8') : '' };
}

describe('the container route', () => {
  // No AWS network: every aws call fails as the CLI does when it cannot reach an endpoint.
  it('hands over to local-builder.sh without calling aws at all', () => {
    const t = tree();
    fake(t, 'aws', 'echo "Could not connect to the endpoint URL" >&2; exit 255');
    const r = run(t, ['run', 'echo hi'], { DIBS_BUILDER: 'docker:dibs-gate' });
    expect(r.err).toBe('');
    expect(r.status).toBe(0);
    expect(r.out).toBe('local-builder: dibs-gate run echo hi\n');
    expect(r.calls).not.toMatch(/^aws /m);
  });

  it('passes the disk guard level the release gate set into the container, and none when unset', () => {
    const t = tree({ realLocalBuilder: true });
    fake(t, 'aws', 'exit 255');
    fake(t, 'docker', 'case "$1" in inspect) echo true ;; exec) cat >/dev/null ;; esac; exit 0');
    expect(run(t, ['run', 'true'], { DIBS_BUILDER: 'docker:dibs-gate', DIBS_MIN_FREE_GB: '10' }).status).toBe(0);
    const set = readFileSync(t.log, 'utf8');
    expect(set).toMatch(/^docker exec -i -u builder .*-e DIBS_MIN_FREE_GB=10 dibs-gate bash /m);
    rmSync(t.log);
    expect(run(t, ['run', 'true'], { DIBS_BUILDER: 'docker:dibs-gate' }).status).toBe(0);
    expect(readFileSync(t.log, 'utf8')).not.toMatch(/DIBS_MIN_FREE_GB/);
    expect(set).not.toMatch(/^aws /m);
  });
});

describe('the EC2 route', () => {
  // The script builder.sh sends through SSM is base64 inside base64: decode both to read what the
  // builder would run.
  function remoteScript(calls) {
    const line = calls.split('\n').find((l) => l.startsWith('aws ssm send-command'));
    const params = JSON.parse(/--parameters (\{.*\}) --timeout-seconds/.exec(line)[1]);
    const outer = Buffer.from(/echo (\S+) \| base64 -d/.exec(params.commands[0])[1], 'base64').toString();
    return Buffer.from(/echo (\S+) \| base64 -d > \$i/.exec(outer)[1], 'base64').toString();
  }
  function ec2Tree() {
    const t = tree();
    fake(
      t,
      'aws',
      `case "$1 $2" in
  "sts get-caller-identity") echo 123456789012 ;;
  "ec2 describe-instances") echo i-0123 ;;
  "ssm send-command") echo cmd-1 ;;
  "ssm get-command-invocation") echo Success ;;
  "s3 cp") [ "$3" = - ] && cat >/dev/null ;;
esac
exit 0`,
    );
    return t;
  }

  it('signs in with the profile the maintainer env file names', () => {
    const t = tree();
    // fake() logs a call's arguments; this one also logs the profile each call was given.
    fake(t, 'aws', `echo "profile=$AWS_PROFILE" >> ${JSON.stringify(t.log)}
case "$1 $2" in "sts get-caller-identity") echo 123456789012 ;; "ec2 describe-instances") echo i-0123 ;; esac
exit 0`);
    expect(run(t, ['down']).status).toBe(0);
    const profiles = readFileSync(t.log, 'utf8').split('\n').filter((l) => l.startsWith('profile='));
    expect(profiles.length).toBeGreaterThan(0);
    expect(new Set(profiles)).toEqual(new Set(['profile=test-profile']));
  });

  it('with no profile anywhere, refuses before it asks AWS anything, and names what is missing', () => {
    const t = ec2Tree();
    rmSync(t.env);
    const r = run(t, ['run', 'true'], { DIBS_MAINTAINER_ENV: '', HOME: t.root });
    expect(r.status).toBe(1);
    expect(r.err).toContain('needs DIBS_EC2_PROFILE');
    expect(r.err).toContain(join(t.root, 'src/dibs-spec/app-ops/maintainer.env'));
    expect(r.calls).not.toMatch(/^aws /m);
  });

  it('refuses a profile that is another account than DIBS_EC2_ACCOUNT, and launches nothing', () => {
    const t = ec2Tree();
    writeFileSync(t.env, 'DIBS_EC2_PROFILE=test-profile\nDIBS_EC2_ACCOUNT=111122223333\n');
    const r = run(t, ['run', 'true']);
    expect(r.status).toBe(1);
    expect(r.err).toContain('not DIBS_EC2_ACCOUNT (111122223333)');
    expect(r.calls.split('\n').filter((l) => l.startsWith('aws '))).toEqual(['aws sts get-caller-identity --query Account --output text']);
  });

  it("passes the disk guard level the release gate set to the builder's gates.sh, and none when unset", () => {
    const t = ec2Tree();
    expect(run(t, ['run', 'true'], { DIBS_MIN_FREE_GB: '10' }).status).toBe(0);
    expect(remoteScript(readFileSync(t.log, 'utf8'))).toMatch(/^export CARGO_BUILD_JOBS=\$\(nproc\) DIBS_TARGET_PRUNE=1 DIBS_MIN_FREE_GB=10$/m);
    rmSync(t.log);
    expect(run(t, ['run', 'true']).status).toBe(0);
    expect(remoteScript(readFileSync(t.log, 'utf8'))).not.toMatch(/DIBS_MIN_FREE_GB/);
  });
});
