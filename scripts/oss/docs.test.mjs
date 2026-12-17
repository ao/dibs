// @vitest-environment node
/**
 * SECURITY.md and CONTRIBUTING.md, the two documents a stranger reads before reporting a hole or
 * sending a change. The regressions they guard against: a report route that sends a vulnerability
 * to a public issue, a fingerprint that drifts from the one the release script pins (so a reader
 * "verifies" a download against the wrong certificate), and a second copy of the gate commands that
 * goes stale the first time AGENTS.md §4 changes.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

/** The heading's section: from `## name` to the next `## ` heading. */
const section = (text, name) => {
  const at = text.indexOf(`\n## ${name}\n`);
  if (at === -1) return '';
  const rest = text.slice(at + name.length + 5);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
};

/** The signing certificate's SHA-1, as scripts/release.sh pins it. */
const pinnedSigner = () => /^SIGNER_SHA1="([0-9A-Fa-f]{40})"/m.exec(read('scripts/release.sh'))[1];

/** The update key's id, from the comment inside tauri.conf.json's base64 public key. */
const updateKeyId = () => {
  const pubkey = JSON.parse(read('src-tauri/tauri.conf.json')).plugins.updater.pubkey;
  return /minisign public key: ([0-9A-F]{16})/.exec(Buffer.from(pubkey, 'base64').toString('utf8'))[1];
};

describe('SECURITY.md', () => {
  const doc = read('SECURITY.md');

  it('says how to report, privately, and names the scope', () => {
    const reporting = section(doc, 'Reporting');
    expect(reporting).toContain('Report a vulnerability');
    expect(reporting).toContain('info@ataiva.com');
    expect(reporting).toMatch(/never .*public issue/i);
    const inScope = section(doc, 'In scope');
    for (const item of ['capture', 'hidden', 'secret', 'IPC', 'Content Security Policy', 'Keychain', 'sync', 'updater', 'install.sh', 'Shell command', 'docs/privacy.md']) {
      expect(inScope, item).toContain(item);
    }
    const outOfScope = section(doc, 'Out of scope');
    for (const item of ['website', 'AI provider', 'unlocked', 'not encrypted']) {
      expect(outOfScope, item).toContain(item);
    }
    expect(section(doc, 'Supported versions')).toMatch(/latest release/);
    expect(section(doc, 'What happens next')).not.toMatch(/\b\d+\s*(hours?|days?|business)\b/i);
  });

  it("SECURITY.md's fingerprint is the one release.sh pins", () => {
    const signing = section(doc, 'How releases are signed');
    const sha1 = /\b[0-9A-Fa-f]{40}\b/.exec(signing)?.[0];
    expect(sha1?.toUpperCase()).toBe(pinnedSigner().toUpperCase());
    expect(signing).toContain(updateKeyId());
    expect(signing).toContain('https://ataiva.com/products/dibs/trust/');
  });
});

describe('the public source', () => {
  // This repository, public, under its own name: `ao/dibs` since 2026-12-18, when the development
  // repository took the name and the old snapshot repository's name (`ao/dibs-app`) became a
  // redirect. About links it (src/surfaces/clipboard/legal.ts), and the README and SECURITY.md name
  // the same address, so a move changes all three or fails here.
  const url = /export const SOURCE_URL: string \| null = '([^']+)';/.exec(read('src/surfaces/clipboard/legal.ts'))?.[1];

  it('About, the README and SECURITY.md name one repository', () => {
    expect(url).toBe('https://github.com/ao/dibs');
    expect(section(read('README.md'), 'Licence')).toContain(url);
    expect(section(read('SECURITY.md'), 'Reporting')).toContain(url);
  });

  // FIN round 2: the package manifests say where the source is too, as crates.io and npm read it.
  it("Cargo.toml's and package.json's repository is that address", () => {
    expect(/^repository = "([^"]+)"$/m.exec(read('src-tauri/Cargo.toml'))?.[1]).toBe(url);
    expect(JSON.parse(read('package.json')).repository).toEqual({ type: 'git', url: `${url}.git` });
  });
});

describe('CONTRIBUTING.md', () => {
  const doc = read('CONTRIBUTING.md');

  it('points at AGENTS.md §4 and copies none of its commands', () => {
    expect(section(doc, 'The gates')).toContain('AGENTS.md');
    expect(section(doc, 'The gates')).toContain('§4');
    const agents = read('AGENTS.md');
    const gates = agents.slice(agents.indexOf('## 4. The gates'));
    const block = /```sh\n([\s\S]*?)```/.exec(gates)[1];
    const commands = block.split('\n').map((l) => l.trim()).filter(Boolean);
    expect(commands.length).toBeGreaterThanOrEqual(5);
    // A copy is a command to run: a line of a code block. Prose may name a command in passing (the
    // build-number note does, about how often cargo runs) without becoming a second gate list.
    const blocks = [...doc.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n');
    expect(blocks.length).toBeGreaterThan(0);
    for (const command of commands) expect(blocks, command).not.toContain(command);
  });

  it("says contributions are under the project's licence", () => {
    const licence = section(doc, 'Licence of contributions');
    expect(licence).toContain('GPL-3.0-or-later');
    expect(licence).toMatch(/No CLA|no contributor licence agreement/i);
  });

  it('tells a builder to sign with an identity of their own, never the release one', () => {
    const signing = section(doc, 'Signing your own builds');
    expect(signing).toContain('DIBS_SIGN_IDENTITY');
    expect(read('scripts/dev-bundle.sh')).toContain('DIBS_SIGN_IDENTITY');
    expect(signing).toMatch(/never/i);
  });
});
