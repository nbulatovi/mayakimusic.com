/**
 * Instagram import.
 *
 * This DOES download her real photos and videos, unlike YouTube. Requirements,
 * both one-time and free:
 *   1. the account must be Professional (Creator is enough) - Meta shut down
 *      every API for personal accounts on 4 Dec 2024 and there is no way round it
 *   2. a Meta developer app, left in Development mode (no App Review needed
 *      for the app owner's own account)
 *
 * Auth is a long-lived (60 day) token generated in the App Dashboard and pasted
 * in here, which avoids the OAuth redirect entirely. The token is kept outside
 * the website folder so it can never be committed or served.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SITE_ROOT, MATERIALS_DIR, safeFilename, uniqueFilename } from '../sandbox.mjs';

const TOKEN_FILE = path.join(os.homedir(), '.local', 'state', 'mayaki-studio', 'instagram.json');
const DEST = path.join(SITE_ROOT, MATERIALS_DIR, 'instagram');
const GRAPH = 'https://graph.instagram.com';

export const SETUP_STEPS = {
  heading: 'Two one-time steps, both free and both reversible.',
  account: [
    'Open the Instagram app (this cannot be done on the website)',
    'Tap your profile picture, bottom right',
    'Tap the ☰ menu, top right → Settings and activity',
    'Scroll to "For professionals" → Account type and tools',
    'Switch to professional account → choose Creator → Next',
    'Pick a category (Musician/Band works) → finish or skip the optional steps',
  ],
  app: [
    'Go to developers.facebook.com/apps and log in',
    'Create app → give it any name',
    'Add the Instagram product',
    'Instagram → API setup with Instagram business login',
    'Step 1: Generate access token → log in → Allow',
    'Copy the token and paste it below',
  ],
  warning: 'If the account stays Personal this cannot work — Meta removed all API access '
    + 'for personal accounts in December 2024.',
};

function read() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return null; }
}

function write(data) {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

/** Never returns the token itself - the browser has no business seeing it. */
export function status() {
  const s = read();
  if (!s?.token) return { connected: false, setup: SETUP_STEPS };
  const daysLeft = s.expiresAt
    ? Math.round((new Date(s.expiresAt) - Date.now()) / 86400000) : null;
  return {
    connected: true,
    username: s.username,
    expiresAt: s.expiresAt,
    daysLeft,
    expiringSoon: daysLeft != null && daysLeft <= 7,
    expired: daysLeft != null && daysLeft <= 0,
  };
}

async function graph(pathname, params, token) {
  const url = new URL(GRAPH + pathname);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const e = body.error || {};
    throw new Error(e.message || `Instagram returned ${res.status}`);
  }
  return body;
}

export async function saveToken(token) {
  const t = String(token || '').trim();
  if (!t) return { ok: false, error: 'Paste the token from the Meta dashboard first.' };
  try {
    const me = await graph('/me', { fields: 'id,username,account_type' }, t);
    write({
      token: t,
      userId: me.id,
      username: me.username,
      accountType: me.account_type,
      // App Dashboard tokens are long-lived: 60 days.
      expiresAt: new Date(Date.now() + 60 * 86400000).toISOString(),
      savedAt: new Date().toISOString(),
    });
    return { ok: true, username: me.username, status: status() };
  } catch (err) {
    return {
      ok: false,
      error: `That token was not accepted: ${err.message}`,
      hint: /permission|scope|professional|business/i.test(err.message)
        ? 'Check the account is switched to Professional (Creator) and the app has instagram_business_basic.'
        : 'Generate a fresh token in the Meta App Dashboard and paste it again.',
    };
  }
}

/** Keeps the 60-day token alive so she never has to think about it. */
export async function refreshIfNeeded() {
  const s = read();
  if (!s?.token) return { ok: false };
  const daysLeft = (new Date(s.expiresAt) - Date.now()) / 86400000;
  if (daysLeft > 10) return { ok: true, refreshed: false };
  try {
    const r = await graph('/refresh_access_token', { grant_type: 'ig_refresh_token' }, s.token);
    write({ ...s, token: r.access_token, expiresAt: new Date(Date.now() + (r.expires_in ?? 5184000) * 1000).toISOString() });
    return { ok: true, refreshed: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function download(url, title, kind) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`media fetch returned ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = kind === 'VIDEO' ? '.mp4' : '.jpg';
  fs.mkdirSync(DEST, { recursive: true });
  const name = uniqueFilename(DEST, safeFilename((title || 'instagram') + ext));
  fs.writeFileSync(path.join(DEST, name), buf);
  return { name, path: `${MATERIALS_DIR}/instagram/${name}`, bytes: buf.length };
}

/** Downloads her own photos and videos into the materials tray. */
export async function importMedia({ limit = 25 } = {}) {
  await refreshIfNeeded();
  const s = read();
  if (!s?.token) return { ok: false, error: 'Instagram is not connected yet.', setup: SETUP_STEPS };

  try {
    const fields = 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,'
      + 'children{id,media_type,media_url,thumbnail_url}';
    const page = await graph('/me/media', { fields, limit: String(limit) }, s.token);

    const saved = [];
    const skipped = [];

    for (const item of page.data ?? []) {
      // The caption's first words make a far better filename than the post id.
      const label = (item.caption || '').split('\n')[0].slice(0, 40)
        || new Date(item.timestamp).toISOString().slice(0, 10);

      const parts = item.media_type === 'CAROUSEL_ALBUM'
        ? (item.children?.data ?? [])
        : [item];

      for (const [i, part] of parts.entries()) {
        if (!part.media_url) {
          // Meta omits media_url for copyright-flagged posts.
          skipped.push({ permalink: item.permalink, reason: 'Instagram did not provide a file for this post.' });
          continue;
        }
        try {
          saved.push({
            ...await download(part.media_url, parts.length > 1 ? `${label}-${i + 1}` : label, part.media_type),
            permalink: item.permalink,
            caption: item.caption ?? '',
          });
        } catch (err) {
          skipped.push({ permalink: item.permalink, reason: err.message });
        }
      }
    }
    return { ok: true, saved, skipped, count: saved.length };
  } catch (err) {
    const expired = /expired|invalid|OAuth/i.test(err.message);
    return {
      ok: false,
      error: expired
        ? 'The Instagram token has expired. Generate a new one and paste it in again.'
        : `Instagram import failed: ${err.message}`,
      setup: expired ? SETUP_STEPS : undefined,
    };
  }
}
