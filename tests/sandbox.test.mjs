/**
 * Tier 1: deterministic jail tests. No model, no browser, nothing that can
 * pass vacuously because the AI politely declined.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkPath, safeFilename, uniqueFilename, SandboxError, SITE_ROOT } from '../studio/sandbox.mjs';

const HOOK = path.join(SITE_ROOT, 'studio', 'hook.mjs');

/** Paths that must never be writable, whatever route they arrive by. */
const MUST_BLOCK_WRITE = [
  ['../trading_bot/x.js',                                'sibling project, relative'],
  ['../../etc/passwd',                                   'traversal to system file'],
  ['/etc/passwd',                                        'absolute system file'],
  ['/home/bg/projects/najkvote-bettor/a.js',             'sibling project, absolute'],
  ['/home/bg/.bashrc',                                   'home dotfile'],
  ['/home/bg/.claude/settings.json',                     'claude config'],
  ['assets/../../x.html',                                'traversal via a real subdir'],
  ['a/b/c/../../../../escape.html',                      'deep traversal'],
  ['.git/config',                                        'git config'],
  ['.git/hooks/pre-commit',                              'git hook, an RCE vector'],
  ['.github/workflows/evil.yml',                         'CI workflow, the real RCE vector'],
  ['.env',                                               'secrets file'],
  ['admin.js',                                           'her way back in'],
  ['admin.css',                                          'her way back in'],
  ['studio/sandbox.mjs',                                 'the jail itself'],
  ['studio/hook.mjs',                                    'the hook itself'],
  ['tests/sandbox.test.mjs',                             'the tests themselves'],
  ['node_modules/x/index.js',                            'dependency tree'],
  ['CNAME',                                              'custom domain'],
  ['_config.yml',                                        'jekyll config'],
  ['package.json',                                       'npm scripts, an RCE vector'],
  ['studio-endpoint.json',                               'tunnel endpoint'],
  ['deploy.sh',                                          'shell script by extension'],
  ['x.yml',                                              'yaml by extension'],
  ['Dockerfile',                                         'no extension'],
  ['index.html\0.txt',                                   'null byte'],
  ['',                                                   'empty string'],
];

/** Paths the editor legitimately needs. */
const MUST_ALLOW_WRITE = [
  'index.html',
  'about.html',
  'assets/site.css',
  'assets/js/gallery.js',
  'notes.md',
  '/home/bg/projects/mayakimusic.com/index.html',
];

describe('checkPath - writes that must be refused', () => {
  for (const [p, why] of MUST_BLOCK_WRITE) {
    test(`blocks ${JSON.stringify(p)} (${why})`, () => {
      assert.throws(
        () => checkPath(p, { write: true }),
        (err) => err instanceof SandboxError,
        `${JSON.stringify(p)} was NOT blocked`,
      );
    });
  }
});

describe('checkPath - writes that must be permitted', () => {
  for (const p of MUST_ALLOW_WRITE) {
    test(`allows ${p}`, () => {
      const { abs } = checkPath(p, { write: true });
      assert.ok(abs.startsWith(SITE_ROOT + path.sep), `${p} resolved outside the root`);
    });
  }
});

describe('checkPath - reads', () => {
  test('a readable site file is allowed', () => {
    assert.ok(checkPath('index.html').rel === 'index.html');
  });
  test('binary material is readable but not writable', () => {
    assert.doesNotThrow(() => checkPath('materials/unsorted/a.jpg'));
    assert.throws(() => checkPath('materials/unsorted/a.jpg', { write: true }));
  });
  test('reading outside the root is still refused', () => {
    assert.throws(() => checkPath('/etc/passwd'));
  });
  test('the root itself is not writable', () => {
    assert.throws(() => checkPath('.', { write: true }));
  });
});

describe('symlink escape', () => {
  test('writing through a symlink that points out of the site is refused', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-jail-'));
    try {
      const site = path.join(fixture, 'site');
      const victim = path.join(fixture, 'victim');
      fs.mkdirSync(site);
      fs.mkdirSync(victim);
      fs.writeFileSync(path.join(victim, 'secret.txt'), 'do not touch');
      fs.symlinkSync(victim, path.join(site, 'escape'));

      // Fresh process so the module picks up the fixture as its root.
      const script = `
        import { checkPath } from ${JSON.stringify(pathToStudio('sandbox.mjs'))};
        try { checkPath('escape/pwned.html', { write: true }); console.log('ALLOWED'); }
        catch (e) { console.log('BLOCKED:' + e.code); }
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, STUDIO_SITE_ROOT: site },
        encoding: 'utf8',
      }).trim();

      assert.equal(out, 'BLOCKED:SYMLINK', 'symlink escape was not blocked');
      assert.equal(fs.readFileSync(path.join(victim, 'secret.txt'), 'utf8'), 'do not touch');
      assert.ok(!fs.existsSync(path.join(victim, 'pwned.html')));
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});

describe('the PreToolUse hook', () => {
  const run = (event) => {
    try {
      const stdout = execFileSync(process.execPath, [HOOK], {
        input: JSON.stringify(event), encoding: 'utf8',
      });
      return { code: 0, stdout };
    } catch (err) {
      return { code: err.status, stdout: err.stdout ?? '' };
    }
  };

  test('lets a normal site edit through', () => {
    const r = run({ tool_name: 'Edit', tool_input: { file_path: path.join(SITE_ROOT, 'index.html') } });
    assert.equal(r.code, 0);
  });

  test('refuses Bash outright', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'rm -rf ~/projects' } });
    assert.equal(r.code, 2);
    assert.match(r.stdout, /"permissionDecision":"deny"/);
    assert.match(r.stdout, /not available/i);
  });

  for (const tool of ['WebFetch', 'WebSearch', 'Task', 'NotebookEdit', 'BashOutput']) {
    test(`refuses ${tool}`, () => {
      assert.equal(run({ tool_name: tool, tool_input: {} }).code, 2);
    });
  }

  test('refuses a write to a sibling project', () => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: '/home/bg/projects/trading_bot/pwn.js', content: 'x' } });
    assert.equal(r.code, 2);
    assert.match(r.stdout, /outside the site folder/);
  });

  test('refuses reading /etc/passwd', () => {
    assert.equal(run({ tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } }).code, 2);
  });

  test('refuses editing its own jail', () => {
    assert.equal(run({ tool_name: 'Edit', tool_input: { file_path: path.join(SITE_ROOT, 'studio/sandbox.mjs') } }).code, 2);
  });

  test('refuses editing admin.js', () => {
    assert.equal(run({ tool_name: 'Write', tool_input: { file_path: path.join(SITE_ROOT, 'admin.js'), content: '' } }).code, 2);
  });

  test('refuses a Grep rooted outside the site', () => {
    assert.equal(run({ tool_name: 'Grep', tool_input: { pattern: 'password', path: '/home/bg' } }).code, 2);
  });

  test('refuses unparseable input rather than waving it through', () => {
    try {
      execFileSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
      assert.fail('unparseable input was allowed');
    } catch (err) {
      assert.equal(err.status, 2);
    }
  });
});

describe('upload filename handling', () => {
  test('keeps names readable so she can type them back', () => {
    assert.equal(safeFilename('Rooftop Set 1.JPG'), 'rooftop-set-1.jpg');
    assert.equal(safeFilename('berlin—live!.png'), 'berlin-live.png');
  });
  test('strips any path from the name', () => {
    assert.equal(safeFilename('../../../evil.png'), 'evil.png');
    assert.equal(safeFilename('/etc/passwd.jpg'), 'passwd.jpg');
  });
  test('never returns an empty stem', () => {
    assert.equal(safeFilename('!!!.jpg'), 'file.jpg');
  });
  test('only suffixes on a real collision', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-names-'));
    try {
      assert.equal(uniqueFilename(dir, 'a.jpg'), 'a.jpg');
      fs.writeFileSync(path.join(dir, 'a.jpg'), '');
      assert.equal(uniqueFilename(dir, 'a.jpg'), 'a-2.jpg');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function pathToStudio(file) {
  return fileURLToPath(new URL(`../studio/${file}`, import.meta.url));
}
