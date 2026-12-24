/**
 * cloudflared quick tunnel. Gives the PC a public HTTPS address without
 * touching DNS, without an account, and without a subdomain.
 *
 * The URL changes on every restart, so once it settles we write it into
 * studio-endpoint.json and push - the published page reads that file to find
 * out where to talk. Only pushes when the URL actually changed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SITE_ROOT } from './sandbox.mjs';
import * as git from './git.mjs';
import { withSiteMutation } from './operations.mjs';

/**
 * cloudflared reads $HOME/.cloudflared automatically. This machine already has
 * a named tunnel configured there, and picking it up made cloudflared register
 * as *that* tunnel instead of creating a quick one - which both broke our URL
 * and risked disturbing the existing service. Give it a private HOME and an
 * empty config so it can only ever be a quick tunnel.
 */
const ISOLATED_HOME = path.join(os.homedir(), '.local', 'state', 'mayaki-studio', 'cloudflared-home');
const EMPTY_CONFIG = path.join(ISOLATED_HOME, '.cloudflared', 'empty-config.yml');

function prepareIsolation() {
  fs.mkdirSync(path.dirname(EMPTY_CONFIG), { recursive: true });
  if (!fs.existsSync(EMPTY_CONFIG)) fs.writeFileSync(EMPTY_CONFIG, '');
}

const ENDPOINT_FILE = path.join(SITE_ROOT, 'studio-endpoint.json');
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

export function readEndpoint() {
  try { return JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8')); } catch { return null; }
}

async function publishEndpoint(url) {
  return withSiteMutation(async () => {
    const current = readEndpoint();
    if (current?.api === url) return { changed: false };

    fs.writeFileSync(ENDPOINT_FILE, JSON.stringify({
      api: url,
      updated: new Date().toISOString(),
      note: 'Where the site editor is reachable. Rewritten automatically when the tunnel restarts.',
    }, null, 2) + '\n');

    try {
      await git.commitPaths('editor endpoint', ['studio-endpoint.json']);
      await git.push();
      return { changed: true, pushed: true };
    } catch (err) {
      console.error('tunnel: could not push the new endpoint:', err.message);
      return { changed: true, pushed: false };
    }
  });
}

/**
 * Starts cloudflared and keeps it alive. onUrl fires whenever the public URL
 * is (re)established.
 */
export function startTunnel(port, onUrl = () => {}) {
  return new Promise((resolve) => {
    let resolved = false;
    let child = null;
    let restarts = 0;

    prepareIsolation();

    const launch = () => {
      child = spawn('cloudflared', [
        'tunnel', '--no-autoupdate',
        '--config', EMPTY_CONFIG,
        '--url', `http://127.0.0.1:${port}`,
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: ISOLATED_HOME },
      });

      const scan = async (chunk) => {
        const urls = String(chunk).match(new RegExp(URL_RE.source, 'gi')) || [];
        const url = urls.find((value) => new URL(value).hostname !== 'api.trycloudflare.com');
        if (!url) return;
        console.log(`tunnel up: ${url}`);
        onUrl(url);
        const r = await publishEndpoint(url);
        if (r.changed) console.log(`tunnel: endpoint published (pushed: ${r.pushed})`);
        if (!resolved) { resolved = true; resolve(url); }
      };

      child.stdout.on('data', scan);
      child.stderr.on('data', scan);

      child.on('exit', (code) => {
        console.error(`tunnel: cloudflared exited (${code}); restarting`);
        restarts += 1;
        setTimeout(launch, Math.min(60000, 2000 * restarts));
      });
      child.on('error', (err) => {
        console.error('tunnel: could not start cloudflared:', err.message);
        if (!resolved) { resolved = true; resolve(null); }
      });
    };

    launch();
    process.on('exit', () => child?.kill());
  });
}
