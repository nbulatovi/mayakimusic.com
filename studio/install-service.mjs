#!/usr/bin/env node
/**
 * Installs the studio as a systemd user service so it starts at boot and
 * restarts on crash. Nobody should ever have to type `npm run studio`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SITE_ROOT } from './sandbox.mjs';

const NAME = 'mayaki-studio.service';
const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
const nodeBin = process.execPath;

const template = fs.readFileSync(path.join(SITE_ROOT, 'studio', NAME), 'utf8');
const unit = template
  .replaceAll('__SITE_ROOT__', SITE_ROOT)
  .replaceAll('__NODE_BIN_DIR__', path.dirname(nodeBin))
  .replaceAll('__NODE__', nodeBin)
  .replaceAll('__HOME__', os.homedir());

fs.mkdirSync(unitDir, { recursive: true });
fs.mkdirSync(path.join(SITE_ROOT, 'studio', '.state'), { recursive: true });
fs.writeFileSync(path.join(unitDir, NAME), unit);

const sc = (...args) => execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit' });
sc('daemon-reload');
sc('enable', NAME);
sc('restart', NAME);

console.log(`\ninstalled and started ${NAME}`);
console.log(`  status: systemctl --user status ${NAME}`);
console.log(`  logs:   tail -f ${SITE_ROOT}/studio/.state/studio.log`);
