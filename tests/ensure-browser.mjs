#!/usr/bin/env node
/**
 * Fetches playwright-core if it is missing.
 *
 * npm is broken on this machine (the nvm copy is gone and the system one has
 * missing modules), and playwright-core has zero dependencies, so pulling the
 * tarball directly is both simpler and more reliable than fixing npm.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEST = path.join(ROOT, 'node_modules', 'playwright-core');

if (fs.existsSync(path.join(DEST, 'package.json'))) {
  console.log(`playwright-core ${JSON.parse(fs.readFileSync(path.join(DEST, 'package.json'))).version} present`);
  process.exit(0);
}

console.log('fetching playwright-core…');
const meta = JSON.parse(execFileSync('curl', ['-sL', '--max-time', '30',
  'https://registry.npmjs.org/playwright-core/latest'], { encoding: 'utf8' }));
const tgz = path.join(ROOT, 'node_modules', '.playwright-core.tgz');
fs.mkdirSync(DEST, { recursive: true });
execFileSync('curl', ['-sL', '--max-time', '180', meta.dist.tarball, '-o', tgz]);
execFileSync('tar', ['-xzf', tgz, '-C', DEST, '--strip-components=1']);
fs.rmSync(tgz, { force: true });
console.log(`playwright-core ${meta.version} installed`);

const chrome = process.env.STUDIO_TEST_CHROME || '/usr/bin/google-chrome';
if (!fs.existsSync(chrome)) {
  console.error(`\nNo browser at ${chrome}. Set STUDIO_TEST_CHROME to a Chrome/Chromium binary.`);
  process.exit(1);
}
