/** Fixed-argv Git operations and durable edit/undo history. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SITE_ROOT, checkPath } from './sandbox.mjs';
import { withSiteMutation } from './operations.mjs';

const exec = promisify(execFile);
const CRED = ['-c', 'credential.helper=!gh auth git-credential'];
const IDENT = ['-c', 'user.name=Mayaki Studio', '-c', 'user.email=studio@mayakimusic.com'];
export const COMMIT_PREFIX = 'studio:';
const PENDING = path.join(SITE_ROOT, 'studio', '.state', 'pending-edit.json');

async function git(args, opts = {}) {
  const { stdout, stderr } = await exec('git', args, {
    cwd: SITE_ROOT, maxBuffer: 32 * 1024 * 1024, timeout: opts.timeout ?? 120000,
  });
  return { stdout, stderr };
}

export async function changedFiles() {
  const { stdout } = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = stdout.split('\0');
  const paths = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && entries[i + 1]) paths.push(entries[++i]);
  }
  return [...new Set(paths)];
}
export async function isClean() { return (await changedFiles()).length === 0; }
export async function headInfo() {
  const { stdout } = await git(['log', '-1', '--pretty=%H%x00%s%x00%cI']);
  const [sha, subject, date] = stdout.trimEnd().split('\0');
  return { sha, subject, date };
}
function message(text, kind, extra = '') {
  const subject = `${COMMIT_PREFIX} ${String(text).replace(/\s+/g, ' ').trim()}`.slice(0, 200);
  return `${subject}\n\nStudio-Action: ${kind}\n${extra}`.trimEnd();
}
export async function commitAll(text, { kind = 'edit' } = {}) {
  if (await isClean()) return null;
  const editId = kind === 'edit' && fs.existsSync(PENDING)
    ? JSON.parse(fs.readFileSync(PENDING, 'utf8')).id : null;
  await git(['add', '-A']);
  await git([...IDENT, 'commit', '-m', message(text, kind, editId ? `Studio-Edit-ID: ${editId}` : '')]);
  return (await headInfo()).sha;
}
export async function commitPaths(text, files, { kind = 'maintenance' } = {}) {
  const { stdout } = await git(['status', '--porcelain=v1', '-z', '--', ...files]);
  if (!stdout) return null;
  await git(['add', '--', ...files]);
  await git([...IDENT, 'commit', '--only', '-m', message(text, kind), '--', ...files]);
  return (await headInfo()).sha;
}
export async function push() {
  await git([...CRED, 'push', 'origin', 'HEAD:main'], { timeout: 180000 });
}
export async function unpushedCount() {
  try { return Number((await git(['rev-list', '--count', 'origin/main..HEAD'])).stdout.trim()) || 0; }
  catch { return 0; }
}

async function records(limit = 2000) {
  const { stdout } = await git(['log', '--first-parent', `-${limit}`, '-z', '--format=%H%x00%s%x00%B']);
  const fields = stdout.split('\0');
  const rows = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [sha, subject, body] = fields.slice(i, i + 3);
    if (/^[a-f0-9]{40}$/.test(sha)) rows.push({ sha, subject, body });
  }
  return rows;
}
function trailer(body, key) {
  return body.match(new RegExp(`^${key}: ([^\\r\\n]+)$`, 'm'))?.[1];
}
function undoTarget(row) {
  const target = trailer(row.body, 'Studio-Undo-Target');
  if (trailer(row.body, 'Studio-Action') === 'undo' && /^[a-f0-9]{40}$/.test(target || '')) return target;
  if (row.subject.startsWith('Revert ')) return row.body.match(/^This reverts commit ([a-f0-9]{40})\./m)?.[1];
  return null;
}
function editable(row) {
  const action = trailer(row.body, 'Studio-Action');
  if (action) return action === 'edit';
  return row.subject.startsWith(COMMIT_PREFIX) &&
    !/^studio:\s*(?:editor endpoint|uploaded\b|removed\b|undo\b)/i.test(row.subject);
}
function describe(row) { return row.subject.slice(COMMIT_PREFIX.length).trim(); }
async function undoState() {
  const rows = await records();
  const undone = new Map();
  for (const row of rows) {
    const target = undoTarget(row);
    if (target && !undone.has(target)) undone.set(target, row);
  }
  let next;
  for (const row of rows) {
    if (!editable(row) || undone.has(row.sha)) continue;
    const files = (await git(['diff-tree', '--root', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', row.sha])).stdout.split('\0').filter(Boolean);
    try { for (const file of files) checkPath(file, { write: true }); }
    catch { continue; } // Never revert the editor, credentials or deployment code.
    if (files.length) { next = { ...row, files }; break; }
  }
  return { rows, undone, next };
}
export async function undoStatus() {
  const { next } = await undoState();
  return { available: Boolean(next), target: next?.sha || null, message: next ? describe(next) : null };
}

export async function undoLast({ requestId = randomUUID(), expectedTarget = null } = {}) {
  return withSiteMutation(async () => {
    const { rows, undone, next } = await undoState();
    const repeated = rows.find((row) => trailer(row.body, 'Studio-Operation-ID') === requestId && undoTarget(row));
    const already = repeated || (expectedTarget && undone.get(expectedTarget));
    if (already) {
      const target = undoTarget(already);
      const original = rows.find((row) => row.sha === target);
      return { ok: true, code: 'ALREADY_UNDONE', alreadyUndone: true,
        target, sha: already.sha, undone: original ? describe(original) : 'the requested change' };
    }
    if (!next) return { ok: true, code: 'NOTHING_TO_UNDO', undone: null, message: 'There are no more edits to undo.' };
    if (expectedTarget && expectedTarget !== next.sha) return { ok: false, code: 'STALE_HISTORY',
      reason: 'The site changed in another window. The Undo button has been refreshed; try again.' };
    if (!(await isClean())) return { ok: false, code: 'UNSAVED_CHANGES',
      reason: 'There are changes still being saved or made outside the editor. They were kept safe; try again after they finish.' };
    const operation = [
      `Studio-Undo-Target: ${next.sha}`, `Studio-Operation-ID: ${requestId}`,
    ].join('\n');
    try {
      await git([...IDENT, 'revert', '--no-commit', next.sha]);
      await git([...IDENT, 'commit', '-m', message(`undo ${describe(next)}`, 'undo', operation)]);
    } catch (err) {
      await git(['revert', '--abort']).catch(() => {});
      // A failed commit can leave a successfully applied inverse staged, with no
      // revert sequencer. Entry was clean, so restore only that uncommitted inverse.
      await git(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...next.files]).catch(() => {});
      return { ok: false, code: 'UNDO_CONFLICT', reason: 'A later change overlaps this edit. Nothing was removed; the saved versions are still in History.' };
    }
    return { ok: true, target: next.sha, sha: (await headInfo()).sha, undone: describe(next) };
  });
}

export async function beginEdit() {
  if (fs.existsSync(PENDING)) throw Object.assign(new Error('An interrupted edit needs recovery before another change. Your files have been preserved.'), { code: 'EDIT_RECOVERY' });
  if (!(await isClean())) throw Object.assign(new Error('There are unsaved changes outside this edit. They were left safe; finish saving them before starting another edit.'), { code: 'UNSAVED_CHANGES' });
  const journal = { base: (await headInfo()).sha, id: randomUUID() };
  fs.mkdirSync(path.dirname(PENDING), { recursive: true, mode: 0o700 });
  fs.writeFileSync(PENDING, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
  return journal;
}

/** Recover failed/interrupted writes, keeping a private recovery copy first. */
export async function recoverEdit() {
  if (!fs.existsSync(PENDING)) return { restored: false };
  const journal = JSON.parse(fs.readFileSync(PENDING, 'utf8'));
  if (!/^[a-f0-9]{40}$/.test(journal.base) || !/^[a-f0-9-]{36}$/.test(journal.id)) throw new Error('The edit recovery record is invalid.');
  if ((await headInfo()).sha !== journal.base) {
    if (!(await records()).some((row) => trailer(row.body, 'Studio-Edit-ID') === journal.id)) {
      throw new Error('The site history changed during an interrupted edit. Its recovery copy was preserved.');
    }
    fs.unlinkSync(PENDING); // The edit was committed; publishing can be retried.
    return { restored: false, committed: true };
  }
  const files = await changedFiles();
  if (files.length) {
    for (const file of files) checkPath(file);
    const backup = path.join(path.dirname(PENDING), 'recovery', journal.id);
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(backup, 'changes.patch'), (await git(['diff', '--binary', 'HEAD'])).stdout, { mode: 0o600 });
    for (const file of files) {
      const source = path.join(SITE_ROOT, file);
      if (fs.existsSync(source)) {
        const target = path.join(backup, 'files', file);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.copyFileSync(source, target); fs.chmodSync(target, 0o600);
      }
    }
    const tracked = (await git(['ls-tree', '-r', '--name-only', '-z', journal.base, '--', ...files])).stdout.split('\0').filter(Boolean);
    if (tracked.length) await git(['restore', `--source=${journal.base}`, '--staged', '--worktree', '--', ...tracked]);
    for (const file of files) if (!tracked.includes(file)) fs.rmSync(path.join(SITE_ROOT, file), { force: true });
  }
  fs.unlinkSync(PENDING);
  return { restored: files.length > 0 };
}
export async function finishEdit() { return recoverEdit(); }

export async function history(limit = 20) {
  const { stdout } = await git(['log', `-${limit}`, '--pretty=%H%x00%s%x00%cI']);
  return stdout.trimEnd().split('\n').filter(Boolean).map((line) => {
    const [sha, subject, date] = line.split('\0');
    return { sha, date, studio: subject.startsWith(COMMIT_PREFIX),
      message: subject.startsWith(COMMIT_PREFIX) ? subject.slice(COMMIT_PREFIX.length).trim() : subject };
  });
}
export async function restoreFromHead(relPath) { await git(['restore', '--source=HEAD', '--', relPath]); }
export async function fileAtHead(relPath) {
  try { return (await git(['show', `HEAD:${relPath}`])).stdout; } catch { return null; }
}
