// @vitest-environment node
/**
 * The README is the first thing a stranger reads, so a stale claim there is the most expensive kind
 * (AGENTS.md, "Documents"). Each fact the Transparency section states is pinned here to the code that
 * enforces it — the signing certificate to release.sh and install.sh, the update key to
 * tauri.conf.json, the data folder to data_dir.rs and tauri.conf.json's bundle id — so changing one
 * without the other fails. And the network list has one home, docs/privacy.md, generated from
 * src-tauri/src/privacy/: the README links it and names no host, so the two cannot disagree.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const README = read('README.md');

const section = (text, name) => {
  const at = text.indexOf(`\n## ${name}\n`);
  if (at === -1) return '';
  const rest = text.slice(at + name.length + 5);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
};

/**
 * docs/privacy.md is S-PRIV's, generated from src-tauri/src/privacy/. Until that module exists the
 * page cannot, so the checks that read it wait for it; once the module is in the tree they are
 * strict.
 */
const PRIVACY_MODULE = existsSync(join(ROOT, 'src-tauri', 'src', 'privacy'));

/** The app's own icons, as tauri.conf.json bundles them: paths relative to src-tauri/. */
const BUNDLE_ICONS = JSON.parse(read('src-tauri/tauri.conf.json')).bundle.icon;

describe('the README', () => {
  // The heading's mark is the app's own icon, the D tile, read from the file the bundle ships,
  // so the README and Finder show one mark. It was a bird emoji until 2026-12-18: the earlier
  // product's mark, which the app itself had already dropped for the D tile on 2026-12-07.
  it('opens with the strapline and the hero of spec §2', () => {
    expect(README.startsWith(
      [
        '# <img src="src-tauri/icons/128x128.png" width="40" alt=""> Dibs',
        '> Call dibs on everything you copy.',
        '',
        '**Everything you copy, kept.** Double-tap ⌘ to find it, and to reach everything else on your Mac.',
        '',
        'Dibs keeps everything you copy, and launches everything else, a double-tap of ⌘ away. Free. No account',
        'required. Your history is kept up to 2 GiB by default; Settings › Storage changes that.',
        '',
      ].join('\n'),
    )).toBe(true);
  });

  it("draws its heading's mark from an icon the app bundle ships, and no bird", () => {
    const src = /^# <img src="([^"]+)"/.exec(README)?.[1];
    expect(src).toBeTruthy();
    expect(existsSync(join(ROOT, src)), src).toBe(true);
    expect(BUNDLE_ICONS.map((icon) => `src-tauri/${icon}`)).toContain(src);
    // The bird, in any of the code points the old heading used, anywhere a stranger reads first.
    for (const doc of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md']) {
      expect(read(doc), doc).not.toMatch(/\u{1F426}|\u{1F426}\u{200D}\u{2B1B}/u);
    }
  });

  it('states the default history cap the schema holds', () => {
    const schema = read('src-tauri/src/settings/schema.rs');
    const at = schema.indexOf('"clipboard.maxTotalBytes"');
    const bytes = Number(/default: json!\((\d[\d_]*)i64\)/.exec(schema.slice(at))[1].replaceAll('_', ''));
    expect(README).toContain(`up to ${bytes / 2 ** 30} GiB by default`);
  });

  it('the Transparency section links the privacy page and names no host it lists', () => {
    const transparency = section(README, 'Transparency');
    expect(transparency).toContain('[docs/privacy.md](docs/privacy.md)');
    // No domain at all but the trust page's: a host named here is a second list of network calls.
    // The data folder, named for the bundle id, looks like a domain and is not a host.
    const bundleId = JSON.parse(read('src-tauri/tauri.conf.json')).identifier;
    const domains = transparency.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|ai|co|cloud)\b/gi) ?? [];
    expect(domains.filter((d) => d !== 'ataiva.com' && d !== bundleId)).toEqual([]);
    if (PRIVACY_MODULE) {
      const page = read('docs/privacy.md');
      const block = /<!-- generated:network -->([\s\S]*?)<!-- \/generated:network -->/.exec(page)?.[1];
      expect(block, 'docs/privacy.md has a generated network block').toBeTruthy();
      const hosts = [...block.matchAll(/`([^`\s]+\.[a-z]{2,}[^`\s]*)`/gi)].map((m) => m[1]);
      expect(hosts.length).toBeGreaterThan(0);
      for (const host of hosts) expect(transparency, host).not.toContain(host);
    }
  });

  it('the certificate the README names is the one release.sh and install.sh pin', () => {
    const named = /SHA-1\s+`([0-9A-Fa-f]{40})`/.exec(section(README, 'Transparency'))?.[1];
    const release = /^SIGNER_SHA1="([0-9A-Fa-f]{40})"/m.exec(read('scripts/release.sh'))[1];
    const install = /^DIBS_SIGNER_LEAF="([0-9A-Fa-f]{40})"/m.exec(read('scripts/install.sh'))[1];
    expect(named?.toLowerCase()).toBe(release.toLowerCase());
    expect(named?.toLowerCase()).toBe(install.toLowerCase());
  });

  it("the update key id the README names is tauri.conf.json's", () => {
    const pubkey = JSON.parse(read('src-tauri/tauri.conf.json')).plugins.updater.pubkey;
    const decoded = Buffer.from(pubkey, 'base64').toString('utf8');
    const id = /minisign public key: ([0-9A-F]{16})/.exec(decoded)[1];
    // The id is also the key's own bytes 2..10, little-endian: the comment is not taken on trust.
    const keyBytes = Buffer.from(decoded.trim().split('\n')[1], 'base64');
    expect(Buffer.from(keyBytes.subarray(2, 10)).reverse().toString('hex').toUpperCase()).toBe(id);
    expect(section(README, 'Transparency')).toContain(`\`${id}\``);
  });

  it("the data folder the README names is the bundle id's, and the only one", () => {
    // data_dir.rs opens Tauri's folder for the bundle id, tauri.conf.json's identifier, and no
    // other. No launch moves a history out of any other folder, so the README names none: a second
    // would send a reader looking for their history where Dibs never reads it.
    expect(read('src-tauri/src/data_dir.rs')).toContain('app.path().app_config_dir()');
    const bundleId = JSON.parse(read('src-tauri/tauri.conf.json')).identifier;
    const transparency = section(README, 'Transparency');
    expect(transparency.match(/~\/Library\/Application Support\/[^`\s]*/g)).toEqual([`~/Library/Application Support/${bundleId}`]);
  });

  // Every file in this repository is published: it is the public development repository, so a
  // link resolves if the file is here. The private docs (../dibs-spec/app-docs/) are not, and a
  // link to one is broken for every reader but the maintainer.
  it('every relative link in README, CONTRIBUTING and SECURITY resolves to a published file', () => {
    const broken = [];
    for (const doc of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md']) {
      for (const [, target] of read(doc).matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        const path = normalize(join(dirname(doc), target.split('#')[0])).replaceAll('\\', '/');
        if (path === 'docs/privacy.md' && !PRIVACY_MODULE) continue;
        if (path.startsWith('../') || !existsSync(join(ROOT, path))) broken.push(`${doc} → ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  // The product is "Dibs", never "HQ": another vendor ships a Mac app called HQ, and the old
  // cask token could otherwise survive a rename that changed only prose.
  it('the README never says native, free forever or always free, nor calls the app HQ', () => {
    expect(README).not.toMatch(/\bnative\b/i);
    expect(README).not.toMatch(/free forever|always free/i);
    expect(README).not.toMatch(/\bHQ\b/);
  });
});
