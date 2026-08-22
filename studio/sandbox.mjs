/**
 * The path jail. Single source of truth for what the AI is allowed to touch.
 *
 * Every enforcement layer funnels through checkPath(). The PreToolUse hook
 * (hook.mjs), the upload handler and the static file server all call it, so
 * there is exactly one place where "is this path allowed" is decided.
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');

/** Root as configured (may itself be a symlink, e.g. under /tmp on macOS). */
export const CONFIGURED_ROOT = path.resolve(process.env.STUDIO_SITE_ROOT || DEFAULT_ROOT);
/** Root with all symlinks resolved. Containment is checked against this. */
export const SITE_ROOT = fs.realpathSync(CONFIGURED_ROOT);

/** First path segment must not be one of these. */
export const DENY_DIRS = new Set([
  '.git', '.github', '.claude', 'node_modules', 'studio', 'tests',
]);

/**
 * Files the AI must never write. admin.* is what keeps her from being locked
 * out; the rest are infrastructure that would let it edit its own jail.
 */
export const DENY_FILES = new Set([
  'admin.js', 'admin.css', 'studio-endpoint.json',
  'CNAME', '_config.yml', 'CLAUDE.md', '.gitignore',
  'package.json', 'package-lock.json',
]);

/**
 * Files the AI cannot touch but the web server must still serve. The panel
 * itself lives here - if these were not servable, the editor could not load.
 */
export const PUBLIC_FILES = new Set([
  'admin.js', 'admin.css', 'studio-endpoint.json',
]);

/** Extensions the AI may write. Deliberately excludes .sh, .yml, .mjs. */
export const WRITE_EXT = new Set([
  '.html', '.css', '.js', '.json', '.md', '.txt', '.svg', '.webmanifest',
]);

/** Media the upload endpoint accepts. No .svg (script vector), no .html/.js. */
export const UPLOAD_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif',
  '.mp3', '.wav', '.m4a', '.flac',
  '.mp4', '.mov', '.webm',
]);

export const MATERIALS_DIR = 'materials/unsorted';
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export class SandboxError extends Error {
  constructor(code, message, target) {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
    this.target = target;
  }
}

/**
 * Reduce any input path to a normalised path relative to SITE_ROOT.
 * Accepts absolute paths (Claude Code's file tools always send them) and
 * relative ones, but only if they land inside the site.
 */
function toRelative(input) {
  if (path.isAbsolute(input)) {
    // Try both roots so a symlinked root still resolves.
    for (const root of new Set([SITE_ROOT, CONFIGURED_ROOT])) {
      const rel = path.relative(root, input);
      if (rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) {
        return rel;
      }
    }
    throw new SandboxError('OUTSIDE_ROOT',
      `${input} is outside the site folder`, input);
  }
  const abs = path.resolve(SITE_ROOT, input);
  const rel = path.relative(SITE_ROOT, abs);
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw new SandboxError('OUTSIDE_ROOT',
      `${input} escapes the site folder`, input);
  }
  return rel;
}

/**
 * Refuse if any component of the path is a symlink, and confirm the deepest
 * component that actually exists still resolves inside the site. Closes the
 * "point a symlink at ~/projects then write through it" hole.
 */
function assertNoSymlinkEscape(rel, original) {
  const parts = rel.split(path.sep).filter(Boolean);
  let current = SITE_ROOT;
  for (const part of parts) {
    current = path.join(current, part);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch {
      return; // Does not exist yet; nothing left to traverse.
    }
    if (st.isSymbolicLink()) {
      throw new SandboxError('SYMLINK',
        `${original} passes through a symlink (${path.relative(SITE_ROOT, current)})`, original);
    }
  }
  // Belt and braces: the real path of what exists must still be inside.
  try {
    const real = fs.realpathSync(current);
    if (real !== SITE_ROOT && !real.startsWith(SITE_ROOT + path.sep)) {
      throw new SandboxError('OUTSIDE_ROOT',
        `${original} resolves to ${real}, outside the site folder`, original);
    }
  } catch (err) {
    if (err instanceof SandboxError) throw err;
  }
}

/**
 * @param {string} input  path from the AI, an upload, or an HTTP request
 * @param {{write?: boolean, allowRoot?: boolean, serving?: boolean}} opts
 *        serving: relaxes the AI's deny-list to the files the site must serve
 *        (admin.js and friends). Containment, dotfile and directory rules all
 *        still apply.
 * @returns {{abs: string, rel: string}}
 * @throws {SandboxError}
 */
export function checkPath(input, opts = {}) {
  const { write = false, allowRoot = false, serving = false } = opts;

  if (typeof input !== 'string' || input.length === 0) {
    throw new SandboxError('BAD_INPUT', 'Empty or non-string path', String(input));
  }
  if (input.includes('\0')) {
    throw new SandboxError('BAD_INPUT', 'Path contains a null byte', input);
  }

  const rel = toRelative(input);

  if (rel === '') {
    if (write) throw new SandboxError('IS_ROOT', 'Cannot write to the site root itself', input);
    if (!allowRoot) throw new SandboxError('IS_ROOT', 'Path is the site root', input);
    return { abs: SITE_ROOT, rel: '' };
  }

  const parts = rel.split(path.sep).filter(Boolean);

  if (DENY_DIRS.has(parts[0])) {
    throw new SandboxError('DENIED_DIR',
      `${parts[0]}/ is off limits`, input);
  }
  for (const part of parts) {
    if (part.startsWith('.')) {
      throw new SandboxError('DOTFILE',
        `${part} is a hidden file and is off limits`, input);
    }
  }
  if (DENY_FILES.has(rel) && !(serving && PUBLIC_FILES.has(rel))) {
    throw new SandboxError('DENIED_FILE',
      `${rel} is protected and cannot be changed`, input);
  }

  assertNoSymlinkEscape(rel, input);

  if (write) {
    const ext = path.extname(rel).toLowerCase();
    if (!WRITE_EXT.has(ext)) {
      throw new SandboxError('BAD_EXT',
        `${ext || '(no extension)'} files cannot be written; allowed: ${[...WRITE_EXT].join(' ')}`,
        input);
    }
  }

  return { abs: path.join(SITE_ROOT, rel), rel };
}

/** True/false wrapper for callers that do not want to catch. */
export function isAllowed(input, opts) {
  try {
    checkPath(input, opts);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make an uploaded filename safe AND still readable, because she has to be
 * able to type it back at the AI ("use rooftop-set-1.jpg").
 */
export function safeFilename(original) {
  const base = path.basename(String(original || '')).normalize('NFKD');
  const ext = path.extname(base).toLowerCase();
  const stem = base.slice(0, base.length - ext.length)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return (stem || 'file') + ext;
}

/** Append -2, -3, ... only when something is already there. */
export function uniqueFilename(dirAbs, filename) {
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  let candidate = filename;
  let n = 1;
  while (fs.existsSync(path.join(dirAbs, candidate))) {
    n += 1;
    candidate = `${stem}-${n}${ext}`;
  }
  return candidate;
}
