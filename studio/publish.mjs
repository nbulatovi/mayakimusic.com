/**
 * Guard -> commit -> push -> watch the GitHub Pages build -> tell the panel to
 * reload. The guard is what stops a bad edit from locking her out of her own
 * editor, so it runs before every single publish.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SITE_ROOT } from './sandbox.mjs';
import * as git from './git.mjs';

const exec = promisify(execFile);

export const REPO = process.env.STUDIO_REPO || 'nbulatovi/mayakimusic.com';
export const LIVE_ORIGIN = process.env.STUDIO_LIVE_ORIGIN || 'https://mayakimusic.com';
const INDEX = path.join(SITE_ROOT, 'index.html');

/** One line, so detecting and restoring it is unambiguous. */
export const EDITOR_MARK = '<!-- mayaki-studio:editor -->';
export const EDITOR_INCLUDE =
  `${EDITOR_MARK}<link rel="stylesheet" href="admin.css"><script src="admin.js?v=20261224-undo" defer></script>`;

export function hashOf(text) {
  return crypto.createHash('md5').update(text).digest('hex');
}

/**
 * Make sure index.html is still a working page that can still load the editor.
 * Returns {ok, repaired, reason}.
 */
export function guardIndex() {
  if (!fs.existsSync(INDEX)) {
    return { ok: false, reason: 'index.html is missing entirely.' };
  }
  let html = fs.readFileSync(INDEX, 'utf8');

  if (html.trim().length < 200) {
    return { ok: false, reason: 'index.html came out almost empty.' };
  }
  if (!/<body[\s>]/i.test(html) || !/<\/body>/i.test(html)) {
    return { ok: false, reason: 'index.html has no <body>, so the page would not render.' };
  }
  if (!/<\/html>/i.test(html)) {
    return { ok: false, reason: 'index.html is missing its closing </html> tag.' };
  }

  let repaired = false;
  if (!html.includes(EDITOR_MARK)) {
    html = html.replace(/<\/body>/i, `    ${EDITOR_INCLUDE}\n</body>`);
    fs.writeFileSync(INDEX, html);
    repaired = true;
  }
  return { ok: true, repaired };
}

/** Ask GitHub how the Pages build is going. Never throws. */
async function latestBuild() {
  try {
    const { stdout } = await exec('gh', ['api', `repos/${REPO}/pages/builds/latest`], { timeout: 20000 });
    return JSON.parse(stdout);
  } catch { return null; }
}

async function liveHash() {
  try {
    const res = await fetch(`${LIVE_ORIGIN}/index.html?cb=${crypto.randomUUID()}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return hashOf(await res.text());
  } catch { return null; }
}

/**
 * Poll until the pushed content is actually the content being served, then
 * resolve. The bar is driven by elapsed time; the *reload* is driven by this
 * check, so she is never told "live" before it is.
 */
export async function watchLive(expectedHash, onProgress, { timeoutMs = 180000 } = {}) {
  const started = Date.now();
  const etaMs = 60000;
  let lastStatus = null;

  while (Date.now() - started < timeoutMs) {
    const elapsed = Date.now() - started;

    if (await liveHash() === expectedHash) {
      onProgress({ phase: 'live', percent: 100, elapsedSec: Math.round(elapsed / 1000) });
      return { ok: true, elapsedMs: elapsed };
    }

    const build = await latestBuild();
    if (build?.status && build.status !== lastStatus) lastStatus = build.status;

    // Ease toward 95% so the bar always moves but never claims to be finished.
    const percent = Math.min(95, Math.round((1 - Math.exp(-elapsed / etaMs)) * 100));
    onProgress({
      phase: 'building',
      percent,
      elapsedSec: Math.round(elapsed / 1000),
      etaSec: Math.max(0, Math.round((etaMs - elapsed) / 1000)),
      buildStatus: lastStatus,
    });

    if (build?.status === 'errored') {
      return { ok: false, reason: 'GitHub could not build the site.' };
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  return { ok: false, reason: 'The site is taking longer than usual to go live.' };
}

/**
 * Full publish. onProgress receives {phase, ...} events all the way through to
 * the page being genuinely live.
 */
export async function publish(message, onProgress = () => {}, { kind = 'edit', waitForLive = true } = {}) {
  const guard = guardIndex();
  if (!guard.ok) {
    // Refusing to publish protects the live site, but leaving a broken
    // index.html on disk would break the editor's own preview and the next
    // edit's starting point. Throw the bad edit away and go back to the last
    // version that worked.
    let restored = false;
    try {
      await git.restoreFromHead('index.html');
      restored = guardIndex().ok;
    } catch { /* reported below */ }
    return {
      ok: false,
      code: 'BROKEN_HTML',
      reason: `That edit broke the page, so it was not published. ${guard.reason}`,
      restored,
      detail: restored ? 'The page was put back the way it was.' : undefined,
    };
  }
  if (guard.repaired) {
    onProgress({ phase: 'repaired', note: 'The editor panel had been removed from the page; it was put back.' });
  }

  const changed = await git.changedFiles();
  if (changed.length === 0 && await git.unpushedCount() === 0) {
    const live = waitForLive ? await watchLive(hashOf(fs.readFileSync(INDEX, 'utf8')), onProgress) : null;
    return { ok: true, code: 'NOTHING_TO_DO', changed: [], live };
  }

  onProgress({ phase: 'publishing', percent: 0, changed });

  let sha;
  try {
    sha = await git.commitAll(message, { kind }) || (await git.headInfo()).sha;
    await git.push();
  } catch (err) {
    return {
      ok: false,
      code: 'PUSH_FAILED',
      reason: "Couldn't publish to GitHub.",
      detail: String(err?.stderr || err?.message || err).slice(0, 2000),
    };
  }

  const expected = hashOf(fs.readFileSync(INDEX, 'utf8'));
  const live = waitForLive ? await watchLive(expected, onProgress) : { ok: false, pending: true };

  return { ok: true, sha, changed, live };
}
