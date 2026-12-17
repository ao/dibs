#!/usr/bin/env node
// Build the frontend only when its inputs or existing outputs changed.
//
// Tauri asks for a frontend build before every signed bundle. Plain `vite build` empties and
// rewrites dist/ even when every output byte is identical. build.rs correctly names dist/ as a
// binary input, so those new mtimes make Cargo recompile and relink Dibs for about 25 seconds.
// Keeping byte-identical outputs untouched lets Cargo report the binary Fresh. The stamp records
// every output hash as well as the input hash, so a missing, edited or extra dist file rebuilds
// rather than allowing a stale bundle.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const cacheDir = path.join(root, 'node_modules', '.cache', 'dibs');
const candidateDist = path.join(cacheDir, `frontend-${process.pid}`);
const stampPath = path.join(cacheDir, 'frontend-fast.json');
const inputDirs = ['src', 'packages', 'public'];
const inputFiles = [
  'index.html',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.node.json',
  'vite.config.ts',
  'scripts/build-frontend-fast.mjs',
];

function slash(relative) {
  return relative.split(path.sep).join('/');
}

async function filesUnder(absolute, relative = '') {
  const entries = await readdir(absolute, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const childRelative = relative ? path.join(relative, entry.name) : entry.name;
    const child = path.join(absolute, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(child, childRelative));
    else if (entry.isFile()) files.push(childRelative);
    // Vite's source tree has no reason to follow a symlink. Ignoring one is safer than letting a
    // development build hash or embed files outside this checkout.
  }
  return files;
}

async function digestFiles(base, relatives, extra = []) {
  const hash = createHash('sha256');
  for (const relative of [...relatives].sort()) {
    hash.update(slash(relative));
    hash.update('\0');
    hash.update(await readFile(path.join(base, relative)));
    hash.update('\0');
  }
  for (const [name, value] of extra.sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(name);
    hash.update('\0');
    hash.update(value);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function inputDigest() {
  const environmentFiles = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /^\.env(?:\.|$)/.test(entry.name))
    .map((entry) => entry.name);
  const relatives = [...inputFiles, ...environmentFiles];
  for (const dir of inputDirs) {
    for (const relative of await filesUnder(path.join(root, dir))) {
      relatives.push(path.join(dir, relative));
    }
  }
  const buildEnvironment = [
    ['NODE_VERSION', process.version],
    ['NODE_ENV', process.env.NODE_ENV ?? ''],
    ...Object.entries(process.env)
      .filter(([name]) => name.startsWith('VITE_') || name.startsWith('TAURI_ENV_'))
      .map(([name, value]) => [name, value ?? '']),
  ];
  return digestFiles(root, relatives, buildEnvironment);
}

async function outputRecord(directory = dist) {
  if (!existsSync(directory)) return null;
  const files = await filesUnder(directory);
  const hashes = {};
  for (const relative of files.sort()) {
    hashes[slash(relative)] = await digestFiles(directory, [relative]);
  }
  return hashes;
}

async function readStamp() {
  try {
    const parsed = JSON.parse(await readFile(stampPath, 'utf8'));
    if (parsed?.version !== 1 || typeof parsed.input !== 'string' || !parsed.outputs) return null;
    return parsed;
  } catch {
    return null;
  }
}

function sameOutputs(expected, actual) {
  if (!actual) return false;
  const expectedNames = Object.keys(expected).sort();
  const actualNames = Object.keys(actual).sort();
  return expectedNames.length === actualNames.length
    && expectedNames.every((name, index) => name === actualNames[index] && expected[name] === actual[name]);
}

async function writeStamp(record) {
  await mkdir(cacheDir, { recursive: true });
  const temporary = `${stampPath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`);
  await rename(temporary, stampPath);
}

async function main() {
  const input = await inputDigest();
  const previous = await readStamp();
  const outputs = previous ? await outputRecord() : null;
  if (previous?.input === input && sameOutputs(previous.outputs, outputs)) {
    console.log('frontend unchanged; keeping dist/ timestamps so Cargo can reuse the binary');
    return;
  }

  const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) {
    console.error('node_modules/vite is missing; run npm install');
    process.exitCode = 1;
    return;
  }
  await mkdir(cacheDir, { recursive: true });
  await rm(candidateDist, { recursive: true, force: true });
  const built = spawnSync(
    process.execPath,
    [vite, 'build', '--outDir', candidateDist],
    { cwd: root, env: process.env, stdio: 'inherit' },
  );
  if (built.error) throw built.error;
  if (built.status !== 0) {
    await rm(candidateDist, { recursive: true, force: true });
    process.exitCode = built.status ?? 1;
    return;
  }

  const candidateOutputs = await outputRecord(candidateDist);
  const currentOutputs = await outputRecord();
  if (sameOutputs(candidateOutputs, currentOutputs)) {
    await rm(candidateDist, { recursive: true, force: true });
    console.log('frontend inputs changed but output is byte-identical; keeping dist/ timestamps');
  } else {
    await rm(dist, { recursive: true, force: true });
    await rename(candidateDist, dist);
  }
  // The stamp stays outside dist: metadata about how an identical output was produced is not an
  // application input and must not make Cargo relink that application.
  await writeStamp({ version: 1, input, outputs: candidateOutputs });
}

await main();
