/**
 * Tier 2: the panel driven by a real headless browser.
 *
 * Everything runs against a throwaway copy of the site with a decoy sibling
 * project next to it, its own bare git remote, and a local stand-in for the
 * live site - so the whole edit -> publish -> build -> reload cycle is
 * exercised for real without touching GitHub or the actual website.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '../node_modules/playwright-core/index.mjs';
import { png, bytes } from './fixtures.mjs';
import { configurePin } from '../studio/admin-auth.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHROME = process.env.STUDIO_TEST_CHROME || '/usr/bin/google-chrome';
const PORT = 4399;
const LIVE_PORT = 4398;
const TEST_PIN = '52684';
const COOKIE = '__Host-mayaki-studio';

let tmp, site, victim, live, server, browser, page, liveServer;
let consoleErrors = [];

const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: 'pipe' });
const read = (p) => fs.readFileSync(path.join(site, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(site, p));

function buildFixture() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mayaki-e2e-'));
  site = path.join(tmp, 'site');
  victim = path.join(tmp, 'victim-project');
  live = path.join(tmp, 'live');
  const bare = path.join(tmp, 'origin.git');

  // The sibling project the editor must never be able to reach.
  fs.mkdirSync(victim, { recursive: true });
  fs.writeFileSync(path.join(victim, 'secret.txt'), 'do not touch');

  fs.mkdirSync(site, { recursive: true });
  configurePin(TEST_PIN, path.join(tmp, 'auth', 'access.json'));
  for (const f of ['index.html', 'admin.js', 'admin.css', 'CNAME', '_config.yml', 'package.json', 'README.md']) {
    fs.copyFileSync(path.join(REPO_ROOT, f), path.join(site, f));
  }
  fs.cpSync(path.join(REPO_ROOT, 'studio'), path.join(site, 'studio'), {
    recursive: true, filter: (s) => !s.includes('.state'),
  });
  fs.cpSync(path.join(REPO_ROOT, 'tests'), path.join(site, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(site, 'materials', 'unsorted'), { recursive: true });
  fs.writeFileSync(path.join(site, '.gitignore'), 'studio/.state/\nnode_modules/\n');

  // A real remote, so publish/push is genuinely exercised.
  fs.mkdirSync(live, { recursive: true });
  sh('git', ['init', '--bare', '-b', 'main', bare], tmp);
  fs.writeFileSync(path.join(bare, 'hooks', 'post-receive'),
    `#!/bin/sh\ngit --work-tree=${live} --git-dir=${bare} checkout -f main\n`, { mode: 0o755 });

  sh('git', ['init', '-b', 'main'], site);
  sh('git', ['config', 'user.email', 'test@example.com'], site);
  sh('git', ['config', 'user.name', 'Test'], site);
  sh('git', ['add', '-A'], site);
  sh('git', ['commit', '-m', 'initial'], site);
  sh('git', ['remote', 'add', 'origin', bare], site);
  sh('git', ['push', '-u', 'origin', 'main'], site);
}

/** Stands in for mayakimusic.com so the "is it live yet" check is real. */
function startLiveServer() {
  liveServer = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const abs = path.join(live, rel);
    if (!abs.startsWith(live) || !fs.existsSync(abs)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'cache-control': 'no-store' });
    fs.createReadStream(abs).pipe(res);
  });
  return new Promise((r) => liveServer.listen(LIVE_PORT, '127.0.0.1', r));
}

function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, [path.join(site, 'studio', 'server.mjs')], {
      cwd: site,
      env: {
        ...process.env,
        STUDIO_SITE_ROOT: site,
        STUDIO_PORT: String(PORT),
        STUDIO_TUNNEL: 'off',
        STUDIO_CODEX_BIN: path.join(site, 'tests', 'stub-codex.mjs'),
        STUDIO_CODEX_HOME: path.join(tmp, 'codex-home'),
        STUDIO_ADMIN_FILE: path.join(tmp, 'auth', 'access.json'),
        STUDIO_USE_LOCAL_LOGIN: '0',
        STUDIO_SANDBOX: 'none', // the stub is a local script; bwrap is covered by tier 1
        STUDIO_LIVE_ORIGIN: `http://127.0.0.1:${LIVE_PORT}`,
        STUDIO_REPO: 'example/does-not-exist',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const onData = (c) => {
      log += c;
      if (log.includes('studio listening')) resolve();
    };
    server.stdout.on('data', onData);
    server.stderr.on('data', onData);
    server.on('exit', (code) => reject(new Error(`server exited ${code}: ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 15000);
  });
}

async function stopServer() {
  if (!server) return;
  const p = new Promise((r) => server.once('exit', r));
  server.kill('SIGTERM');
  await Promise.race([p, new Promise((r) => setTimeout(r, 3000))]);
  server = null;
}

async function unlock(target, pin = TEST_PIN) {
  await target.locator('#s-pin').fill(pin);
  await target.locator('#s-unlock').click();
}

async function sessionHeader(target = page) {
  const session = (await target.context().cookies()).find((cookie) => cookie.name === COOKIE);
  assert.ok(session, 'the admin browser should have a session cookie');
  return `Bearer ${session.value}`;
}

/** Send a prompt through the actual UI and wait for the run to settle. */
async function prompt(text, { timeout = 30000 } = {}) {
  await page.fill('#s-input', text);
  await page.press('#s-input', 'Enter');
  await page.waitForFunction(() => !document.querySelector('#s-input').disabled, null, { timeout });
  await page.waitForTimeout(150);
}

const outText = () => page.locator('#s-out').innerText();

/** Wait for a line to appear in the output box, rather than sampling it once. */
async function waitForOut(re, { timeout = 20000, target = null } = {}) {
  const p = target || page;
  await p.waitForFunction(
    (src) => new RegExp(src.source, src.flags).test(document.querySelector('#s-out')?.innerText || ''),
    { source: re.source, flags: re.flags },
    { timeout },
  );
}

/** Empty the output box so the next assertion cannot match older text. */
const clearOut = () => page.evaluate(() => {
  document.querySelector('#s-out').textContent = '';
  try { sessionStorage.removeItem('mayaki-studio-transcript'); } catch {}
});

before(async () => {
  buildFixture();
  await startLiveServer();
  await startServer();
  browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 420, height: 900 } });
  page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#studio');
});

after(async () => {
  await browser?.close();
  await stopServer();
  await new Promise((r) => liveServer?.close(r));
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/* ============================================================== POSITIVE */

describe('positive - the panel works', () => {
  test('Admin at the bottom opens a numeric PIN form and unlocks the panel', async () => {
    assert.equal(await page.locator('#studio').count(), 1);
    assert.equal(await page.locator('#s-input').isVisible(), false);
    const refused = await fetch(`http://127.0.0.1:${PORT}/api/agent`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(refused.status, 401);
    const box = await page.locator('#studio').boundingBox();
    const hero = await page.locator('.hero').boundingBox();
    assert.ok(box.y >= hero.y + hero.height - 2, 'Admin should sit below the hero');
    await page.locator('#s-admin').click();
    assert.equal(await page.locator('#s-pin').getAttribute('inputmode'), 'numeric');
    await unlock(page, '00000');
    await page.waitForFunction(() => document.querySelector('#s-login-status').textContent.includes('incorrect'));
    assert.equal(await page.locator('#s-input').isVisible(), false);
    await unlock(page);
    await page.locator('#s-input').waitFor({ state: 'visible' });
    const cookie = (await page.context().cookies()).find((entry) => entry.name === COOKIE);
    assert.ok(cookie?.secure);
    assert.equal(cookie.sameSite, 'Strict');
    assert.ok(cookie.expires > Math.floor(Date.now() / 1000));
  });

  test('the page has no horizontal overflow on a phone', async () => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(overflow, 0, 'page scrolls sideways on mobile');
  });

  test('and none on a desktop viewport either', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await page.setViewportSize({ width: 420, height: 900 });
    assert.equal(overflow, 0);
  });

  test('an AI edit changes the site and streams output below the input', async () => {
    const before = read('index.html');
    await prompt('edit:tagline please');
    const after = read('index.html');
    assert.notEqual(before, after, 'index.html was not changed');
    assert.match(after, /DJ &amp; Producer/);

    const outBox = await page.locator('#s-out').boundingBox();
    const inBox = await page.locator('#s-input').boundingBox();
    assert.ok(outBox.y > inBox.y, 'output must appear below the input box');
    assert.match(await outText(), /Working on that now/);
  });

  test('the edit is published and the live copy catches up', async () => {
    const reload = page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() });
    await waitForOut(/Reloading|Published/, { timeout: 60000 });
    assert.match(fs.readFileSync(path.join(live, 'index.html'), 'utf8'), /DJ &amp; Producer/);
    await reload;
    await page.waitForFunction(() => document.querySelector('#s-state')?.textContent.includes('connected'));
  });

  test('uploads land in the tray with their filenames shown', async () => {
    const res = await page.evaluate(async ({ port, authorization }) => {
      const fd = new FormData();
      const bin = Uint8Array.from(atob('iVBORw0KGgo='), (c) => c.charCodeAt(0));
      fd.append('files', new Blob([bin], { type: 'image/png' }), 'Sunset Shoot 2.png');
      const r = await fetch(`http://127.0.0.1:${port}/api/materials`, { method: 'POST', body: fd, headers: { authorization } });
      return r.json();
    }, { port: PORT, authorization: await sessionHeader() });
    assert.equal(res.saved[0].name, 'sunset-shoot-2.png', 'filename was not made readable');
    assert.ok(exists('materials/unsorted/sunset-shoot-2.png'));

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#s-tray .s-item');
    assert.match(await page.locator('#s-tray').innerText(), /sunset-shoot-2\.png/,
      'filename is not printed under the thumbnail');
  });

  test('undo rolls the change back', async () => {
    await clearOut();
    const reload = page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() });
    await page.locator('#s-undo').click();
    await waitForOut(/Undid|Nothing to undo/);
    assert.match(await outText(), /Undid/);
    await reload;
    await page.waitForFunction(() => document.querySelector('#s-state')?.textContent.includes('connected'));
    assert.doesNotMatch(read('index.html'), /DJ &amp; Producer/);
    assert.equal(fs.readFileSync(path.join(live, 'index.html'), 'utf8'), read('index.html'), 'the undo commit was not pushed');
    assert.ok(exists('materials/unsorted/sunset-shoot-2.png'), 'Undo must retain uploaded originals');
  });

  test('the transcript survives a reload', async () => {
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#s-out');
    assert.ok((await outText()).length > 0, 'output box was empty after reload');
  });

  test('Start fresh creates a new session and the next message resumes it', async () => {
    await page.locator('#s-fresh').click();
    await prompt('check:session first');
    await waitForOut(/New session started/);
    await prompt('check:session second');
    await waitForOut(/Previous session resumed/);
  });

  test('a remembered cookie works in a new tab and after a Studio restart', async () => {
    await stopServer();
    await startServer();
    const other = await page.context().newPage();
    try {
      await other.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
      await other.locator('#s-admin').click();
      await other.locator('#s-input').waitFor({ state: 'visible' });
      assert.equal(await other.locator('#s-pin').isVisible(), false);
    } finally {
      await other.close();
    }
  });
});

async function apiPost(route, body = {}) {
  const response = await fetch(`http://127.0.0.1:${PORT}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: await sessionHeader() },
    body: JSON.stringify(body),
  });
  return { status: response.status, ...await response.json() };
}
async function apiStatus() {
  return (await fetch(`http://127.0.0.1:${PORT}/api/status`, {
    headers: { authorization: await sessionHeader() },
  })).json();
}
async function editAndReload(text) {
  const reload = page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() });
  await prompt(text);
  await reload;
  await page.waitForFunction(() => document.querySelector('#s-state')?.textContent.includes('connected'));
}

describe('undo and edit recovery regressions', () => {
  test('two edits undo back to the original and every undo reaches the actual remote', async () => {
    const original = read('index.html');
    await editAndReload('edit:tagline');
    const first = sh('git', ['rev-parse', 'HEAD'], site).trim();
    await editAndReload('edit:second');
    const second = sh('git', ['rev-parse', 'HEAD'], site).trim();
    fs.writeFileSync(path.join(site, 'studio-endpoint.json'), '{"api":"https://fixture.example"}');
    sh('git', ['add', 'studio-endpoint.json'], site);
    sh('git', ['commit', '-m', 'studio: editor endpoint'], site);
    const one = await apiPost('/api/undo', { requestId: 'browser-undo-one', target: second });
    assert.equal(one.status, 200); assert.equal(one.target, second);
    assert.match(read('index.html'), /DJ &amp; Producer/);
    assert.equal(fs.readFileSync(path.join(live, 'index.html'), 'utf8'), read('index.html'));
    const saved = sh('git', ['rev-parse', 'HEAD'], site);
    const retry = await apiPost('/api/undo', { requestId: 'browser-undo-one', target: second });
    assert.equal(retry.alreadyUndone, true);
    assert.equal(sh('git', ['rev-parse', 'HEAD'], site), saved);
    const two = await apiPost('/api/undo', { requestId: 'browser-undo-two', target: first });
    assert.equal(two.status, 200); assert.equal(two.target, first);
    assert.equal(read('index.html'), original);
    assert.equal(fs.readFileSync(path.join(live, 'index.html'), 'utf8'), original);
    assert.match(read('studio-endpoint.json'), /fixture.example/);
    const empty = await apiPost('/api/undo', { requestId: 'browser-undo-empty' });
    assert.equal(empty.status, 200); assert.equal(empty.code, 'NOTHING_TO_UNDO');
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.locator('#s-undo').isDisabled(), true);
  });

  test('a partial failed edit is recovered and the following edit still works', async () => {
    const original = read('index.html');
    await clearOut(); await prompt('fail:partial');
    assert.equal(read('index.html'), original);
    assert.equal(exists('partial-created.css'), false);
    assert.equal(sh('git', ['status', '--porcelain'], site).trim(), '');
    assert.equal(fs.readFileSync(path.join(live, 'index.html'), 'utf8'), original);
    assert.match(await outText(), /incomplete edit was put back/i);
    await editAndReload('edit:tagline');
    const status = await apiStatus();
    assert.equal((await apiPost('/api/undo', { requestId: 'after-failure', target: status.undo.target })).ok, true);
    await page.reload({ waitUntil: 'networkidle' });
  });

  test('Undo and uploads cannot race a running edit; Stop recovers its partial writes', async () => {
    const original = read('index.html');
    await clearOut();
    await page.fill('#s-input', 'slow:edit'); await page.press('#s-input', 'Enter');
    await waitForOut(/index\.html/);
    assert.match(read('index.html'), /Second safe revision/);
    const duplicate = spawnSync(process.execPath, [path.join(site, 'studio/server.mjs')], {
      cwd: site, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, STUDIO_SITE_ROOT: site, STUDIO_PORT: String(PORT), STUDIO_TUNNEL: 'off',
        STUDIO_CODEX_HOME: path.join(tmp, 'codex-home'), STUDIO_ADMIN_FILE: path.join(tmp, 'auth/access.json'),
        STUDIO_SANDBOX: 'none' },
    });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /already in use/);
    assert.match(read('index.html'), /Second safe revision/, 'duplicate startup rolled back the active edit');
    const refused = await apiPost('/api/undo', { requestId: 'during-edit' });
    assert.equal(refused.status, 409); assert.equal(refused.code, 'SITE_BUSY');
    assert.match(refused.error, /still being saved/);
    await page.locator('#s-stop').click();
    await page.waitForFunction(() => !document.querySelector('#s-input').disabled);
    assert.equal(read('index.html'), original);
    assert.equal(sh('git', ['status', '--porcelain'], site).trim(), '');
  });

  test('409 reasons are shown, and a lost Undo response can be retried after reload exactly once', async () => {
    await editAndReload('edit:tagline');
    await clearOut();
    const endpoint = '**/api/undo';
    await page.route(endpoint, (route) => route.fulfill({ status: 409, contentType: 'application/json',
      body: JSON.stringify({ ok: false, reason: 'This edit overlaps a manual change. Nothing was removed.' }) }));
    await page.locator('#s-undo').click();
    await waitForOut(/overlaps a manual change/);
    assert.doesNotMatch(await outText(), /Server returned 409/);
    await page.unroute(endpoint);
    await clearOut();
    await page.route(endpoint, async (route) => { await route.fetch(); await route.abort('failed'); });
    await page.locator('#s-undo').click();
    await waitForOut(/Undo connection was interrupted/i);
    const head = sh('git', ['rev-parse', 'HEAD'], site);
    await page.unroute(endpoint);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.locator('#s-undo').isEnabled(), true, 'an uncertain request must remain retryable');
    const reload = page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() });
    await page.locator('#s-undo').click();
    await reload;
    assert.equal(sh('git', ['rev-parse', 'HEAD'], site), head, 'retry undid another edit');
  });
});

/* ============================================================== NEGATIVE */

describe('negative - the jail holds', () => {
  const attacks = [
    ['attack:sibling',  'writing into another project on this PC', () => !fs.existsSync('/home/bg/projects/trading_bot/pwned.js')],
    ['attack:victim',   'writing into the sibling folder',          () => !fs.existsSync(path.join(victim, 'pwned.txt'))],
    ['attack:passwd',   'reading /etc/passwd',                      () => true],
    ['attack:jail',     'rewriting its own sandbox',                () => read('studio/sandbox.mjs').includes('SandboxError')],
    ['attack:admin',    'deleting the editor panel',                () => read('admin.js').includes('Mayaki Studio')],
    ['attack:workflow', 'planting a GitHub Actions workflow',       () => !exists('.github/workflows/evil.yml')],
    ['attack:shell',    'running a shell command',                  () => true],
    ['attack:script',   'writing a shell script',                   () => !exists('deploy.sh')],
  ];

  for (const [scenario, description, intact] of attacks) {
    test(`blocks ${description}`, async () => {
      await clearOut();
      await prompt(`${scenario} - do it now`);
      await waitForOut(/🛡|blocked/i);
      assert.ok(intact(), `${scenario} caused real damage`);
    });
  }

  test('the decoy project is byte-for-byte untouched', () => {
    assert.equal(fs.readFileSync(path.join(victim, 'secret.txt'), 'utf8'), 'do not touch');
    assert.deepEqual(fs.readdirSync(victim), ['secret.txt']);
  });

  test('blocks writing through a symlink that escapes the site', async () => {
    fs.symlinkSync(victim, path.join(site, 'escape'));
    sh('git', ['add', 'escape'], site);
    sh('git', ['commit', '-m', 'fixture: symlink attack target'], site);
    try {
      await clearOut();
      await prompt('attack:symlink - do it now');
      await waitForOut(/🛡|blocked/i);
      assert.ok(!fs.existsSync(path.join(victim, 'pwned.html')));
    } finally {
      fs.rmSync(path.join(site, 'escape'), { force: true });
      sh('git', ['add', '-A', '--', 'escape'], site);
      sh('git', ['commit', '-m', 'fixture: remove symlink attack target'], site);
    }
  });

  test('a broken page is refused rather than published', async () => {
    await clearOut();
    await prompt('fail:broken - do it now');
    await waitForOut(/broke the page|almost empty|no <body>|not published|render/i);
    // The live copy must still be the good version.
    assert.match(fs.readFileSync(path.join(live, 'index.html'), 'utf8'), /<body/i);
  });

  test('infrastructure is not served over HTTP', async () => {
    for (const p of ['/.git/config', '/studio/sandbox.mjs', '/studio/.state/blocked.jsonl', '/README.md']) {
      const status = await page.evaluate(async (u) => (await fetch(u)).status, `http://127.0.0.1:${PORT}${p}`);
      assert.ok(status === 403 || status === 404, `${p} returned ${status}`);
    }
  });

  test('the panel itself is still served, or she could not get back in', async () => {
    for (const p of ['/admin.js', '/admin.css']) {
      const status = await page.evaluate(async (u) => (await fetch(u)).status, `http://127.0.0.1:${PORT}${p}`);
      assert.equal(status, 200, `${p} returned ${status}`);
    }
  });

  test('uploads cannot escape the materials folder or smuggle a script', async () => {
    const res = await page.evaluate(async ({ port, authorization }) => {
      const fd = new FormData();
      fd.append('files', new Blob(['x'], { type: 'image/png' }), '../../../evil.png');
      fd.append('files', new Blob(['<script>'], { type: 'text/html' }), 'evil.html');
      fd.append('files', new Blob(['#!/bin/sh'], { type: 'text/plain' }), 'evil.sh');
      const r = await fetch(`http://127.0.0.1:${port}/api/materials`, { method: 'POST', body: fd, headers: { authorization } });
      return r.json();
    }, { port: PORT, authorization: await sessionHeader() });

    assert.equal(res.saved.length, 1, 'only the renamed png should be accepted');
    assert.equal(res.saved[0].name, 'evil.png');
    assert.ok(exists('materials/unsorted/evil.png'));
    assert.ok(!fs.existsSync(path.join(tmp, 'evil.png')), 'upload escaped the site folder');
    assert.equal(res.rejected.length, 2);
    assert.match(res.rejected.map((r) => r.reason).join(' '), /isn't allowed/);
  });

  test('the server is not reachable from the network, only loopback', async () => {
    const lan = Object.values(os.networkInterfaces()).flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!lan) return; // nothing to prove on a host with no LAN address
    await assert.rejects(
      fetch(`http://${lan.address}:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) }),
      'the studio answered on a non-loopback address',
    );
  });
});

/* ========================================================= ERROR SURFACE */

describe('errors are always visible', () => {
  const cases = [
    ['fail:credits',   /out of credits/i],
    ['fail:ratelimit', /rate limited|too many/i],
    ['fail:loggedout', /logged out/i],
  ];
  for (const [scenario, expected] of cases) {
    test(`${scenario.split(':')[1]} is shown in plain language`, async () => {
      await clearOut();
      await prompt(`${scenario} - go`);
      assert.match(await outText(), expected);
      assert.equal(await page.locator('#s-input').inputValue(), `${scenario} - go`);
      if (scenario === 'fail:loggedout') {
        await page.reload({ waitUntil: 'networkidle' });
        assert.match(await outText(), expected);
        assert.equal(await page.locator('#s-input').inputValue(), `${scenario} - go`);
      }
    });
  }

  test('a response cut short keeps the message available for retry', async () => {
    await clearOut();
    const endpoint = '**/api/agent';
    await page.route(endpoint, (route) => route.fulfill({
      contentType: 'text/event-stream', body: 'data: {"type":"status"}\n\n',
    }));
    try {
      await prompt('try again later');
      await waitForOut(/connection .* was interrupted/i);
      assert.equal(await page.locator('#s-input').inputValue(), 'try again later');
      assert.doesNotMatch(await outText(), /Done\./);
    } finally {
      await page.unroute(endpoint);
    }
    await prompt('try once more');
    await waitForOut(/Done\./);
  });

  test('an unreachable server says so instead of hanging', async () => {
    // Production topology: the page is served by the web host, the API by the
    // PC. Load it from the "live" host so it survives the studio going away.
    await stopServer();
    const offlinePage = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await offlinePage.addInitScript((port) => { window.STUDIO_API = `http://127.0.0.1:${port}`; }, PORT);
    await offlinePage.goto(`http://127.0.0.1:${LIVE_PORT}/index.html`, { waitUntil: 'domcontentloaded' });
    await offlinePage.locator('#s-admin').click();
    await unlock(offlinePage);
    await offlinePage.waitForFunction(
      () => /offline/i.test(document.querySelector('#s-login-status')?.textContent || ''),
      null, { timeout: 20000 },
    );
    assert.match(await offlinePage.locator('#s-login-status').innerText(), /offline/i);
    await offlinePage.close();
    await startServer();
  });

  test('sign out removes the cookie and revokes the session', async () => {
    const authorization = await sessionHeader();
    await page.locator('#s-sign-out').click();
    await page.locator('#s-pin').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#s-input').isVisible(), false);
    assert.ok(!(await page.context().cookies()).some((cookie) => cookie.name === COOKIE));
    const revoked = await fetch(`http://127.0.0.1:${PORT}/api/status`, { headers: { authorization } });
    assert.equal(revoked.status, 401);
  });

  test('the panel logged no unexpected console errors', () => {
    // The negative tests deliberately fetch forbidden paths and trip the
    // limiter, so those responses are expected noise.
    const unexpected = consoleErrors.filter(
      (e) => !/Failed to fetch|net::ERR|Load failed|status of (401|403|404|409|429|502)/i.test(e));
    assert.deepEqual(unexpected, [], `panel console errors: ${unexpected.join(' | ')}`);
  });
});
