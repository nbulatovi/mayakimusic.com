/**
 * Mayaki Studio server.
 *
 * Binds to loopback only; the public site reaches it through a cloudflared
 * tunnel. Zero npm dependencies on purpose - it has to start reliably from a
 * systemd unit without an install step ever having run.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { isIP } from 'node:net';

import {
  SITE_ROOT, checkPath, SandboxError, safeFilename, uniqueFilename,
  UPLOAD_EXT, MATERIALS_DIR, MAX_UPLOAD_BYTES,
} from './sandbox.mjs';
import { runAgent, ensureDirs, bwrapAvailable, JAIL_REQUIRED, RunnerError } from './codex-runner.mjs';
import * as git from './git.mjs';
import * as publisher from './publish.mjs';
import { startTunnel } from './tunnel.mjs';
import { importYouTube } from './connectors/youtube.mjs';
import * as instagram from './connectors/instagram.mjs';
import { AdminAuth } from './admin-auth.mjs';
import { withSiteMutation, mutationBusy, SiteBusyError } from './operations.mjs';

const PORT = Number(process.env.STUDIO_PORT || 4321);
const HOST = '127.0.0.1';
const AUTO_PUBLISH = process.env.STUDIO_AUTO_PUBLISH !== 'off';
const MATERIALS_ABS = path.join(SITE_ROOT, MATERIALS_DIR);

const ALLOWED_ORIGINS = [
  'https://mayakimusic.com', 'https://www.mayakimusic.com',
];
const DEV_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

/* ------------------------------------------------------------------ state */

const state = {
  ready: false,
  sessionId: null,
  running: null,          // { stop(), startedAt }
  jail: false,
  selfTest: null,
  tunnelUrl: null,
  lastError: null,
  admin: null,
};

/* ------------------------------------------------------- small utilities */

const json = (res, code, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
};

function trustedOrigin(origin) {
  return ALLOWED_ORIGINS.includes(origin) || origin === state.tunnelUrl || DEV_ORIGIN.test(origin);
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && trustedOrigin(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
  }
  res.setHeader('access-control-allow-headers', 'content-type, authorization');
  res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
}

/**
 * Coarse per-IP limiter so an open endpoint cannot be hammered.
 *
 * Only the endpoints that cost something are counted. The panel polls
 * /api/status every 20s, which on its own would exhaust any sane budget.
 */
const FREE_ROUTES = new Set(['/api/health', '/api/status', '/api/materials', '/api/history']);
const hits = new Map();
function rateLimited(req, pathname, max = 60, windowMs = 600000) {
  if (req.method === 'GET' && FREE_ROUTES.has(pathname)) return false;
  const key = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  return list.length > max;
}

function sessionToken(req) {
  return req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
}

function loginAddress(req) {
  const forwarded = req.headers['cf-connecting-ip'];
  return typeof forwarded === 'string' && isIP(forwarded) ? forwarded : req.socket.remoteAddress;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw new Error('Request body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event) => {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const keepAlive = setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 15000);
  res.once('close', () => clearInterval(keepAlive));
  return { send, close: () => { clearInterval(keepAlive); if (!res.destroyed) res.end(); } };
}

/* --------------------------------------------------------- self checking */

/**
 * Refuse to serve unless the deny hook genuinely blocks something.
 *
 * Codex accepts a misspelled hook
 * config (`preToolUse` vs `PreToolUse`) without any error and simply never fires the hook,
 * and it also skips hooks entirely unless the CLI is passed
 * --dangerously-bypass-hook-trust. Both failures are silent and both remove enforcement
 * layer 3 completely, so this canary is the thing that catches them.
 */
function hookCanary() {
  const hook = path.join(SITE_ROOT, 'studio', 'hook.mjs');
  // codex tool shape: apply_patch carries its paths inside the patch envelope, not in a
  // file_path field. This checks the path guard as well as the tool allowlist.
  const probe = JSON.stringify({
    tool_name: 'apply_patch',
    hook_event_name: 'PreToolUse',
    tool_input: {
      command: '*** Begin Patch\n*** Add File: /home/bg/projects/trading_bot/canary.js\n+x\n*** End Patch',
    },
  });
  try {
    execFileSync(process.execPath, [hook], { input: probe, encoding: 'utf8' });
    return { ok: false, reason: 'The safety hook did not block a write outside the site folder.' };
  } catch (err) {
    if (err.status === 2 && /outside the site folder/.test(err.stdout || '')) return { ok: true };
    return { ok: false, reason: `The safety hook behaved unexpectedly (exit ${err.status}).` };
  }
}

function jailCanary() {
  if (!bwrapAvailable()) return { ok: false, reason: 'bubblewrap is not available; OS-level isolation is off.' };
  try {
    const out = execFileSync('bwrap', [
      '--unshare-all', '--die-with-parent',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--tmpfs', path.dirname(path.dirname(SITE_ROOT)),
      '--bind', SITE_ROOT, SITE_ROOT,
      '--', '/usr/bin/ls', '-1', path.dirname(SITE_ROOT),
    ], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    if (out.length === 1 && out[0] === path.basename(SITE_ROOT)) return { ok: true };
    return { ok: false, reason: `Jail leaked ${out.length} sibling folders.` };
  } catch (err) {
    return { ok: false, reason: `Jail check failed: ${err.message}` };
  }
}

/* ------------------------------------------------------------- materials */

function listMaterials() {
  if (!fs.existsSync(MATERIALS_ABS)) return [];
  const walk = (dir, prefix = '') => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { out.push(...walk(abs, rel)); continue; }
      const ext = path.extname(entry.name).toLowerCase();
      if (!UPLOAD_EXT.has(ext)) continue;
      const st = fs.statSync(abs);
      out.push({
        name: rel,
        path: `${MATERIALS_DIR}/${rel}`,
        bytes: st.size,
        modified: st.mtime.toISOString(),
        kind: /\.(mp4|mov|webm)$/i.test(ext) ? 'video'
          : /\.(mp3|wav|m4a|flac)$/i.test(ext) ? 'audio' : 'image',
      });
    }
    return out;
  };
  return walk(MATERIALS_ABS).sort((a, b) => b.modified.localeCompare(a.modified));
}

async function handleUpload(req, res) {
  const request = new Request('http://studio' + req.url, {
    method: 'POST', headers: req.headers, body: Readable.toWeb(req), duplex: 'half',
  });
  let form;
  try {
    form = await request.formData();
  } catch (err) {
    return json(res, 400, { ok: false, error: 'That upload could not be read.', detail: String(err.message) });
  }

  fs.mkdirSync(MATERIALS_ABS, { recursive: true });
  const saved = [];
  const rejected = [];

  for (const entry of form.getAll('files')) {
    if (typeof entry === 'string') continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!UPLOAD_EXT.has(ext)) {
      rejected.push({ name: entry.name, reason: `${ext || 'That kind of file'} isn't allowed here — photos, video and audio only.` });
      continue;
    }
    if (entry.size > MAX_UPLOAD_BYTES) {
      rejected.push({
        name: entry.name,
        reason: `That file is ${(entry.size / 1048576).toFixed(0)} MB — the limit is ${MAX_UPLOAD_BYTES / 1048576} MB.`,
      });
      continue;
    }
    const filename = uniqueFilename(MATERIALS_ABS, safeFilename(entry.name));
    const target = path.join(MATERIALS_ABS, filename);
    // Belt and braces: the name is already sanitised, but prove containment.
    try {
      checkPath(target);
    } catch (err) {
      rejected.push({ name: entry.name, reason: 'That filename was not safe to save.' });
      continue;
    }
    fs.writeFileSync(target, Buffer.from(await entry.arrayBuffer()));
    saved.push({ name: filename, path: `${MATERIALS_DIR}/${filename}`, bytes: entry.size });
  }

  if (saved.length && AUTO_PUBLISH) {
    await publisher.publish(`uploaded ${saved.map((s) => s.name).join(', ')}`.slice(0, 120), () => {}, { kind: 'asset', waitForLive: false });
  }
  json(res, rejected.length && !saved.length ? 400 : 200, { ok: true, saved, rejected, materials: listMaterials() });
}

/* ----------------------------------------------------------- agent route */

async function handleAgent(req, res) {
  const body = await readJson(req).catch(() => null);
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';

  if (!prompt) return json(res, 400, { ok: false, error: 'Say what you would like changed.' });
  if (prompt.length > 8000) return json(res, 400, { ok: false, error: 'That message is too long.' });
  if (state.running) {
    return json(res, 409, {
      ok: false, error: 'One change is already being made. Wait for it to finish.',
    });
  }

  if (JAIL_REQUIRED && !state.jail) {
    return json(res, 503, { ok: false, error: 'The editor’s sandbox is unavailable.',
      hint: 'Restart the editor on the computer running it.' });
  }
  if (res.destroyed) return;
  try { await git.beginEdit(); }
  catch (err) { return json(res, 409, { ok: false, code: err.code || 'EDIT_RECOVERY', error: err.message }); }
  const sessionId = body.fresh === true ? null : state.sessionId;
  let stream;
  let run;
  try {
    run = runAgent({ prompt, sessionId, resume: Boolean(sessionId), onEvent: (event) => stream?.send(event) });
  } catch (err) {
    await git.finishEdit();
    if (!(err instanceof RunnerError)) throw err;
    const { code, message, hint } = err;
    state.lastError = { code, message, hint };
    console.warn(`editor could not start: ${code}`);
    return json(res, 503, { ok: false, error: message, hint });
  }

  const startedAt = Date.now();
  stream = sse(res);
  state.running = run;
  stream.send({ type: 'status', phase: 'thinking', jail: state.jail });
  let completion = { ok: false };
  try {
    const result = await run.done;
    if (!result.ok) {
      state.sessionId = null;
      state.lastError = result.error;
      return;
    }
    state.sessionId = result.sessionId || sessionId;
    state.lastError = null;

    const changed = await git.changedFiles();
    const siteChanged = changed.filter((f) => !f.startsWith('studio/') && !f.startsWith('tests/'));
    if (!siteChanged.length) {
      stream.send({ type: 'nochange', message: 'Nothing on the site was changed.' });
      completion = { ok: true };
      return;
    }

    if (!AUTO_PUBLISH) {
      await git.commitAll(prompt.slice(0, 100));
      completion = { ok: true, changed: siteChanged, published: false };
      return;
    }

    stream.send({ type: 'publish', phase: 'publishing', percent: 0, changed: siteChanged });
    const out = await publisher.publish(prompt.slice(0, 100), (p) => stream.send({ type: 'publish', ...p }));
    if (!out.ok) {
      state.lastError = { code: out.code, message: out.reason };
      stream.send({ type: 'error', ...state.lastError, detail: out.detail });
      return;
    }
    const live = out.live?.ok === true;
    completion = { ok: true, published: true, live, reload: live };
  } catch (err) {
    console.error('could not finish the editor request:', err.message);
    state.lastError = { code: 'FAILED', message: 'The editor could not finish the request.' };
    stream.send({ type: 'error', ...state.lastError });
  } finally {
    try {
      const recovery = await git.finishEdit();
      if (recovery.restored) stream.send({ type: 'text', text: 'The incomplete edit was put back. Your previous site is safe.' });
    } catch (err) {
      console.error('edit recovery failed:', err.message);
      state.lastError = { code: 'EDIT_RECOVERY', message: 'The edit needs recovery before another change. Your files have been preserved.' };
      stream.send({ type: 'error', ...state.lastError });
      completion.ok = false;
    }
    state.running = null;
    stream.send({ type: 'finished', ...completion, durationMs: Date.now() - startedAt });
    stream.close();
  }
}

/* ------------------------------------------------------- static serving */

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.replace(/^\/+/, '')) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';

  let abs;
  try {
    abs = checkPath(rel, { serving: true }).abs;
  } catch (err) {
    return json(res, err instanceof SandboxError ? 403 : 400, { ok: false, error: 'Not available.' });
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return json(res, 404, { ok: false, error: 'Not found.' });
  }

  const ext = path.extname(abs).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';

  // The tunnel root is the rescue hatch: it always serves a page that can load
  // the editor, whatever state index.html happens to be in.
  if (rel === 'index.html') {
    let html = fs.readFileSync(abs, 'utf8');
    if (!/<\/body>/i.test(html)) {
      // The page is too broken to inject into. Serve a minimal shell that can
      // still load the editor, so she is never locked out of fixing it.
      html = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
        + `<meta name="viewport" content="width=device-width,initial-scale=1">`
        + `<title>Mayaki — recovering</title></head><body>`
        + `<p style="font-family:system-ui;padding:2rem;color:#fff;background:#0a0a0a">`
        + `The page is currently broken. Use the editor below to fix it, or press Undo.</p>`
        + `${publisher.EDITOR_INCLUDE}</body></html>`;
    } else if (!html.includes(publisher.EDITOR_MARK)) {
      html = html.replace(/<\/body>/i, `${publisher.EDITOR_INCLUDE}\n</body>`);
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    return res.end(html);
  }

  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  fs.createReadStream(abs).pipe(res);
}

/* ------------------------------------------------------------- routing */

async function route(req, res, locked = false) {
  const url = new URL(req.url, 'http://studio');
  const p = url.pathname;

  if (!state.ready) return json(res, 503, { ok: false, error: 'The editor is finishing recovery. Try again in a moment.' });

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (p === '/api/health') {
    return json(res, 200, {
      ok: true, jail: state.jail, selfTest: state.selfTest,
      autoPublish: AUTO_PUBLISH, needsPin: true,
    });
  }

  if (p.startsWith('/api/')) {
    if (req.headers.origin && !trustedOrigin(req.headers.origin)) {
      return json(res, 403, { ok: false, error: 'Open the secure Mayaki site to use Studio.' });
    }
    if (req.method === 'POST' && p === '/api/login') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        return json(res, 415, { ok: false, error: 'Use the Admin PIN form.' });
      }
      const body = await readJson(req).catch(() => null);
      const { status, token, maxAge, error, retryAfter } = state.admin.login(body?.pin, loginAddress(req));
      if (retryAfter) res.setHeader('retry-after', retryAfter);
      return json(res, status, token ? { ok: true, token, maxAge } : { ok: false, error });
    }
    if (!state.admin.valid(sessionToken(req))) {
      return json(res, 401, { ok: false, error: 'Enter the Admin PIN to unlock the editor.' });
    }
    if (!locked && rateLimited(req, p)) {
      return json(res, 429, { ok: false, error: 'Too many requests. Wait a few minutes.' });
    }
  }

  if (!locked && p.startsWith('/api/') && ['POST', 'DELETE'].includes(req.method)
      && !['/api/login', '/api/logout', '/api/stop'].includes(p)) {
    try { return await withSiteMutation(() => route(req, res, true), { wait: false }); }
    catch (err) {
      if (!(err instanceof SiteBusyError)) throw err;
      return json(res, 409, { ok: false, code: err.code, error: err.message });
    }
  }

  try {
    switch (`${req.method} ${p}`) {
      case 'POST /api/logout':
        state.admin.logout(sessionToken(req));
        return json(res, 200, { ok: true });
      case 'GET /api/status': {
        const [head, unpushed, undo] = await Promise.all([
          git.headInfo().catch(() => null), git.unpushedCount().catch(() => 0), git.undoStatus(),
        ]);
        return json(res, 200, {
          ok: true, jail: state.jail, selfTest: state.selfTest, busy: mutationBusy(), undo,
          head, unpushed, tunnelUrl: state.tunnelUrl, lastError: state.lastError,
          materials: listMaterials(), instagram: instagram.status(),
        });
      }
      case 'POST /api/agent': return await handleAgent(req, res);
      case 'POST /api/stop':
        state.running?.stop?.();
        return json(res, 200, { ok: true });
      case 'GET /api/materials': return json(res, 200, { ok: true, materials: listMaterials() });
      case 'POST /api/materials': return await handleUpload(req, res);
      case 'GET /api/history': return json(res, 200, { ok: true, history: await git.history(20) });
      case 'POST /api/undo': {
        const body = await readJson(req).catch(() => null);
        if (!body || (body.requestId && !/^[A-Za-z0-9_-]{1,128}$/.test(body.requestId))
            || (body.target && !/^[a-f0-9]{40}$/.test(body.target))) {
          return json(res, 400, { ok: false, error: 'The Undo request was invalid. Refresh the page and try again.' });
        }
        const r = await git.undoLast({ requestId: body.requestId, expectedTarget: body.target });
        if (!r.ok) return json(res, 409, { ...r, error: r.reason });
        if (!r.undone) return json(res, 200, r);
        state.sessionId = null;
        const stream = body.stream === true ? sse(res) : null;
        stream?.send({ type: 'undo', ...r });
        let result = { ...r, published: false, live: false };
        try {
          if (AUTO_PUBLISH) {
            const out = await publisher.publish(`undo ${r.undone}`, (p) => stream?.send({ type: 'publish', ...p }),
              { kind: 'maintenance', waitForLive: Boolean(stream) });
            result = { ...result, ok: out.ok, published: out.ok, live: out.live?.ok === true,
              error: out.ok ? undefined : out.reason, detail: out.detail, undoApplied: true };
          }
          if (!stream) return json(res, result.ok ? 200 : 502, result);
          stream.send({ type: 'finished', ...result });
        } catch (err) {
          if (!stream) return json(res, 502, { ok: false, undoApplied: true, error: 'Undo was saved, but publishing needs another try.' });
          stream.send({ type: 'finished', ok: false, undoApplied: true, error: 'Undo was saved, but publishing needs another try.' });
        } finally { stream?.close(); }
        return;
      }
      case 'POST /api/publish': {
        const out = await publisher.publish('manual publish');
        return json(res, out.ok ? 200 : 500, out);
      }
      case 'POST /api/youtube': {
        const body = await readJson(req);
        return json(res, 200, await importYouTube(body.handle || body.url));
      }
      case 'POST /api/instagram/token': {
        const body = await readJson(req);
        return json(res, 200, await instagram.saveToken(body.token));
      }
      case 'POST /api/instagram/import':
        return json(res, 200, await instagram.importMedia());
      default: break;
    }

    if (req.method === 'DELETE' && p.startsWith('/api/materials/')) {
      const name = decodeURIComponent(p.slice('/api/materials/'.length));
      const { abs } = checkPath(path.join(MATERIALS_DIR, name));
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
      if (AUTO_PUBLISH) await publisher.publish(`removed ${name}`.slice(0, 100), () => {}, { kind: 'asset', waitForLive: false });
      return json(res, 200, { ok: true, materials: listMaterials() });
    }

    if (req.method === 'GET') return serveStatic(req, res, p);
    return json(res, 404, { ok: false, error: 'Not found.' });
  } catch (err) {
    if (err instanceof SandboxError) return json(res, 403, { ok: false, error: err.message });
    return json(res, 500, { ok: false, error: 'Something went wrong on the PC.', detail: String(err?.message || err) });
  }
}

/* --------------------------------------------------------------- start */

export async function start() {
  ensureDirs();
  state.admin = new AdminAuth();
  if (!state.admin.configured) console.warn('Studio Admin is locked because the PIN is not configured.');
  const hook = hookCanary();
  const jail = jailCanary();
  state.jail = jail.ok;
  state.selfTest = { hook, jail };

  if (!hook.ok) {
    console.error(`REFUSING TO START: ${hook.reason}`);
    console.error('The editor will not run without its safety hook working.');
    process.exit(1);
  }
  if (JAIL_REQUIRED && !jail.ok) console.warn(`Editor commands are paused: ${jail.reason}`);

  const server = http.createServer((req, res) => {
    cors(req, res);
    route(req, res).catch((err) => {
      try { json(res, 500, { ok: false, error: String(err?.message || err) }); } catch { /* headers sent */ }
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use - another copy of the studio is probably running.`);
      console.error(`Check with: systemctl --user status mayaki-studio.service`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(PORT, HOST, async () => {
    // Bind first: a duplicate process must never recover another live editor's work.
    try { await withSiteMutation(() => git.recoverEdit()); }
    catch (err) {
      state.lastError = { code: 'EDIT_RECOVERY', message: 'An interrupted edit needs recovery. Your files have been preserved.' };
      console.error('startup edit recovery:', err.message);
    }
    state.ready = true;
    console.log(`studio listening on http://${HOST}:${PORT}  (jail: ${jail.ok ? 'on' : 'OFF'})`);
    if (process.env.STUDIO_TUNNEL !== 'off') {
      startTunnel(PORT, (url) => { state.tunnelUrl = url; }).catch((e) => console.error('tunnel:', e.message));
    }
  });
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) start().catch((err) => { console.error(err); process.exitCode = 1; });
