import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const moduleUrl = new URL('../studio/git.mjs', import.meta.url).href;
function fixture(action) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mayaki-undo-'));
  const sh = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (name, value) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), value); };
  const commit = (subject) => { sh(['add', '-A']); sh(['commit', '-m', subject]); return sh(['rev-parse', 'HEAD']); };
  const run = (body) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    `import * as git from ${JSON.stringify(moduleUrl)}; ${body}`], {
    cwd: root, env: { ...process.env, STUDIO_SITE_ROOT: root }, encoding: 'utf8', stdio: 'pipe',
  }));
  try {
    sh(['init', '-b', 'main']); sh(['config', 'user.name', 'Test']); sh(['config', 'user.email', 'test@example.com']);
    write('.gitignore', 'studio/.state/\n'); write('index.html', 'base\n'); commit('initial');
    return action({ root, sh, write, commit, run });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('multiple undos skip endpoint/upload commits and push-friendly revert history', () => fixture(({ root, write, commit, run, sh }) => {
  write('index.html', 'one\n'); const first = commit('studio: first edit');
  write('index.html', 'two\n'); const second = commit('studio: second edit');
  write('studio-endpoint.json', '{"api":"https://example.test"}\n'); commit('studio: editor endpoint');
  write('materials/unsorted/photo.png', Buffer.from([0, 1, 2])); commit('studio: uploaded photo.png');
  const result = run(`
    const a = await git.undoLast({requestId:'one'});
    const b = await git.undoLast({requestId:'two'});
    const empty = await git.undoLast({requestId:'three'});
    console.log(JSON.stringify({a,b,empty,status:await git.undoStatus()}));`);
  assert.equal(result.a.target, second); assert.equal(result.b.target, first);
  assert.equal(result.empty.code, 'NOTHING_TO_UNDO'); assert.equal(result.empty.ok, true);
  assert.equal(result.status.available, false);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'base\n');
  assert.ok(fs.existsSync(path.join(root, 'materials/unsorted/photo.png')));
  assert.ok(fs.existsSync(path.join(root, 'studio-endpoint.json')));
  assert.equal(sh(['status', '--porcelain']), '');
}));

test('legacy Git reverts count as undone rather than preventing a second undo', () => fixture(({ root, write, commit, run, sh }) => {
  write('index.html', 'one\n'); const first = commit('studio: first edit');
  write('index.html', 'two\n'); const second = commit('studio: second edit');
  sh(['revert', '--no-edit', second]);
  const result = run(`console.log(JSON.stringify(await git.undoLast()));`);
  assert.equal(result.target, first);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'base\n');
}));

test('concurrent clicks, a lost response and a restarted client undo an edit once', () => fixture(({ root, write, commit, run, sh }) => {
  write('index.html', 'one\n'); commit('studio: first edit');
  write('index.html', 'two\n'); const target = commit('studio: second edit');
  const results = run(`console.log(JSON.stringify(await Promise.all([
    git.undoLast({requestId:'click-a',expectedTarget:'${target}'}),
    git.undoLast({requestId:'click-b',expectedTarget:'${target}'})
  ])));`);
  assert.equal(results.filter((item) => item.alreadyUndone).length, 1);
  const head = sh(['rev-parse', 'HEAD']);
  const retry = run(`console.log(JSON.stringify(await git.undoLast({requestId:'click-a',expectedTarget:'${target}'})));`);
  assert.equal(retry.alreadyUndone, true); assert.equal(sh(['rev-parse', 'HEAD']), head);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'one\n');
}));

test('a stale tab cannot undo a different, newer edit', () => fixture(({ root, write, commit, run }) => {
  write('index.html', 'one\n'); const first = commit('studio: first edit');
  write('index.html', 'two\n'); commit('studio: second edit');
  const result = run(`console.log(JSON.stringify(await git.undoLast({expectedTarget:'${first}'})));`);
  assert.equal(result.code, 'STALE_HISTORY');
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'two\n');
}));

test('unsaved external work is preserved with an actionable explanation', () => fixture(({ root, write, commit, run }) => {
  write('index.html', 'one\n'); commit('studio: first edit');
  write('index.html', 'manual unsaved work\n');
  const result = run(`console.log(JSON.stringify(await git.undoLast()));`);
  assert.equal(result.code, 'UNSAVED_CHANGES'); assert.match(result.reason, /kept safe/);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'manual unsaved work\n');
}));

test('failed and crashed edits restore previous files, retain a recovery copy and allow the next edit', () => fixture(({ root, write, run, sh }) => {
  run(`await git.beginEdit(); console.log('{}');`);
  write('index.html', 'incomplete\n'); write('new style ü.css', 'partial');
  const result = run(`console.log(JSON.stringify(await git.recoverEdit()));`);
  assert.equal(result.restored, true);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'base\n');
  assert.equal(fs.existsSync(path.join(root, 'new style ü.css')), false);
  const recovery = path.join(root, 'studio/.state/recovery');
  const id = fs.readdirSync(recovery)[0];
  assert.equal(fs.readFileSync(path.join(recovery, id, 'files/index.html'), 'utf8'), 'incomplete\n');
  assert.equal(sh(['status', '--porcelain']), '');
  assert.equal(run(`await git.beginEdit(); console.log(JSON.stringify(await git.finishEdit()));`).restored, false);
}));

test('Git filenames retain initial spaces and unicode instead of being truncated', () => fixture(({ write, run }) => {
  write('index.html', 'changed\n'); write('name ü with space.txt', 'new');
  const files = run(`console.log(JSON.stringify(await git.changedFiles()));`);
  assert.deepEqual(files.sort(), ['index.html', 'name ü with space.txt'].sort());
}));

test('a committed edit stays saved after restart even if publishing failed', () => fixture(({ root, write, run }) => {
  run(`await git.beginEdit(); console.log('{}');`);
  write('index.html', 'saved locally\n');
  run(`await git.commitAll('saved edit'); console.log('{}');`);
  const result = run(`console.log(JSON.stringify(await git.recoverEdit()));`);
  assert.equal(result.committed, true);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'saved locally\n');
  assert.equal(run(`console.log(JSON.stringify(await git.undoStatus()));`).available, true);
}));

test('recovery preserves an interrupted edit when unrelated history changed', () => fixture(({ root, write, commit, run }) => {
  run(`await git.beginEdit(); console.log('{}');`);
  write('index.html', 'unreviewed work\n');
  write('notes.txt', 'external'); commit('external update');
  const result = run(`try {await git.recoverEdit(); console.log('{}');} catch(error) {console.log(JSON.stringify({error:error.message}));}`);
  assert.match(result.error, /history changed/);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'unreviewed work\n');
  assert.ok(fs.existsSync(path.join(root, 'studio/.state/pending-edit.json')));
}));

test('legacy studio commits cannot undo protected editor files', () => fixture(({ root, write, commit, run }) => {
  write('admin.js', 'protected'); commit('studio: old infrastructure update');
  assert.equal(run(`console.log(JSON.stringify(await git.undoStatus()));`).available, false);
  assert.equal(fs.readFileSync(path.join(root, 'admin.js'), 'utf8'), 'protected');
}));

test('a genuine overlap keeps the later manual version and leaves Git usable', () => fixture(({ root, write, commit, run, sh }) => {
  write('index.html', 'editor version\n'); commit('studio: requested change');
  write('index.html', 'later manual version\n'); commit('manual update');
  const result = run(`console.log(JSON.stringify(await git.undoLast()));`);
  assert.equal(result.code, 'UNDO_CONFLICT');
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'later manual version\n');
  assert.equal(sh(['status', '--porcelain']), '');
  assert.equal(fs.existsSync(path.join(root, '.git/REVERT_HEAD')), false);
}));

test('a later infrastructure repair does not prevent undoing the last content edit', () => fixture(({ root, write, commit, run }) => {
  write('index.html', 'editor version\n'); const target = commit('studio: requested change');
  write('studio/server.mjs', '// repaired editor\n'); commit('Repair the editor');
  const result = run(`console.log(JSON.stringify(await git.undoLast()));`);
  assert.equal(result.target, target);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'base\n');
  assert.equal(fs.readFileSync(path.join(root, 'studio/server.mjs'), 'utf8'), '// repaired editor\n');
}));
