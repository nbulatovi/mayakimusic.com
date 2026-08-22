/**
 * Git operations. Every command is a fixed argv array - no shell, and nothing
 * the model can influence ends up as an argument.
 *
 * Push auth borrows the `gh` login that is already on this machine, passed
 * per-command so nothing is written to the user's git config.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SITE_ROOT } from './sandbox.mjs';

const exec = promisify(execFile);

const CRED = ['-c', 'credential.helper=!gh auth git-credential'];
const IDENT = [
  '-c', 'user.name=Mayaki Studio',
  '-c', 'user.email=studio@mayakimusic.com',
];

export const COMMIT_PREFIX = 'studio:';

async function git(args, opts = {}) {
  const { stdout, stderr } = await exec('git', args, {
    cwd: SITE_ROOT, maxBuffer: 16 * 1024 * 1024, timeout: opts.timeout ?? 120000,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Files changed in the working tree, as repo-relative paths. Ground truth. */
export async function changedFiles() {
  const { stdout } = await git(['status', '--porcelain', '--untracked-files=all']);
  if (!stdout) return [];
  return stdout.split('\n').map((line) => {
    const p = line.slice(3);
    // Renames read as "old -> new"; we want the destination.
    const arrow = p.indexOf(' -> ');
    return arrow === -1 ? p : p.slice(arrow + 4);
  }).map((p) => p.replace(/^"|"$/g, ''));
}

export async function isClean() {
  return (await changedFiles()).length === 0;
}

export async function headInfo() {
  const { stdout } = await git(['log', '-1', '--pretty=%H%x00%s%x00%cI']);
  const [sha, subject, date] = stdout.split('\0');
  return { sha, subject, date };
}

/** Commits everything currently in the tree. Returns null if nothing to do. */
export async function commitAll(message) {
  if (await isClean()) return null;
  await git(['add', '-A']);
  await git([...IDENT, 'commit', '-m', `${COMMIT_PREFIX} ${message}`.slice(0, 200)]);
  return (await headInfo()).sha;
}

export async function push() {
  await git([...CRED, 'push', 'origin', 'HEAD:main'], { timeout: 180000 });
}

/** How many commits are sitting locally that the live site has not seen. */
export async function unpushedCount() {
  try {
    const { stdout } = await git(['rev-list', '--count', 'origin/main..HEAD']);
    return Number(stdout) || 0;
  } catch { return 0; }
}

/**
 * Undo the most recent studio commit.
 *
 * Reverts rather than resetting: the commit is already on the remote, so
 * rewriting history here would make every later publish a rejected
 * non-fast-forward push. A revert is a normal commit that pushes cleanly and
 * leaves the history intact.
 *
 * Refuses unless HEAD is actually one of ours and the tree is clean, so it can
 * never eat unrelated work.
 */
export async function undoLast() {
  const head = await headInfo();
  if (!head.subject?.startsWith(COMMIT_PREFIX)) {
    return { ok: false, reason: 'The last change was not made by the editor, so it was left alone.' };
  }
  if (!(await isClean())) {
    return { ok: false, reason: 'There are unsaved changes in the folder; undo was not safe to run.' };
  }
  const what = head.subject.slice(COMMIT_PREFIX.length).trim();
  try {
    await git([...IDENT, 'revert', '--no-edit', head.sha]);
  } catch (err) {
    await git(['revert', '--abort']).catch(() => {});
    return { ok: false, reason: 'That change could not be undone cleanly.' };
  }
  return { ok: true, undone: what };
}

/** Recent studio commits, newest first. */
export async function history(limit = 20) {
  const { stdout } = await git(['log', `-${limit}`, '--pretty=%H%x00%s%x00%cI']);
  if (!stdout) return [];
  return stdout.split('\n').map((line) => {
    const [sha, subject, date] = line.split('\0');
    return {
      sha,
      date,
      studio: subject.startsWith(COMMIT_PREFIX),
      message: subject.startsWith(COMMIT_PREFIX) ? subject.slice(COMMIT_PREFIX.length).trim() : subject,
    };
  });
}

/** Throw away working-tree changes to one file, back to the last commit. */
export async function restoreFromHead(relPath) {
  await git(['checkout', 'HEAD', '--', relPath]);
}

export async function fileAtHead(relPath) {
  try {
    const { stdout } = await git(['show', `HEAD:${relPath}`]);
    return stdout;
  } catch { return null; }
}
