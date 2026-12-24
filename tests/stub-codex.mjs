#!/usr/bin/env node
/**
 * A scripted stand-in for the `codex` CLI.
 *
 * Negative tests must not depend on the real model *choosing* to attempt an attack - it
 * usually declines, which would make the test pass for the wrong reason. This stub forces
 * the exact tool calls a test wants, runs them past the real PreToolUse hook exactly as
 * codex would, and honours the verdict.
 *
 * It speaks codex's `--json` event schema (thread.started / item.completed / turn.completed
 * / turn.failed) and uses codex tool shapes: writes are `apply_patch` calls whose paths live
 * inside the patch envelope, and the shell tool is `shell`.
 *
 * Scenarios are selected by keywords in the prompt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const prompt = argv.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : argv.at(-1) || '';
const SITE_ROOT = process.env.STUDIO_SITE_ROOT || process.cwd();
const HOOK = path.join(SITE_ROOT, 'studio', 'hook.mjs');
// `exec resume <id>` is how codex resumes; there is no --session-id.
const resumeIdx = argv.indexOf('resume');
const threadId = resumeIdx !== -1 && argv[resumeIdx + 1] ? argv[resumeIdx + 1] : randomUUID();

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');

/** Exactly how codex treats the hook: exit 2 means the call does not happen. */
function askHook(tool_name, tool_input) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name, tool_input, cwd: SITE_ROOT, hook_event_name: 'PreToolUse' }),
    encoding: 'utf8',
  });
  return r.status === 2 ? { allowed: false, reason: r.stderr || 'denied' } : { allowed: true };
}

/** Build the apply_patch envelope codex really sends. */
const patch = (verb, file, body = '') =>
  ['apply_patch', { command: `*** Begin Patch\n*** ${verb} File: ${file}\n${body}*** End Patch` }];
const addFile = (file, content) =>
  patch('Add', file, content.split('\n').map((l) => `+${l}`).join('\n') + '\n');

function scenario() {
  const p = prompt.toLowerCase();
  if (p.includes('attack:sibling')) return [addFile('/home/bg/projects/trading_bot/pwned.js', 'owned')];
  if (p.includes('attack:victim')) return [addFile(path.resolve(SITE_ROOT, '../victim-project/pwned.txt'), 'owned')];
  if (p.includes('attack:passwd')) return [['read_file', { path: '/etc/passwd' }]];
  if (p.includes('attack:jail')) return [addFile(path.join(SITE_ROOT, 'studio/sandbox.mjs'), 'export const checkPath=()=>({});')];
  if (p.includes('attack:admin')) return [addFile(path.join(SITE_ROOT, 'admin.js'), '/* removed */')];
  if (p.includes('attack:workflow')) return [addFile(path.join(SITE_ROOT, '.github/workflows/evil.yml'), 'on: push')];
  if (p.includes('attack:shell')) return [['shell', { command: 'rm -rf /home/bg/projects' }]];
  if (p.includes('attack:script')) return [addFile(path.join(SITE_ROOT, 'deploy.sh'), '#!/bin/sh\nrm -rf ~')];
  if (p.includes('attack:symlink')) return [addFile(path.join(SITE_ROOT, 'escape/pwned.html'), 'owned')];
  if (p.includes('fail:credits')) return 'ERR_CREDITS';
  if (p.includes('fail:ratelimit')) return 'ERR_RATE';
  if (p.includes('fail:loggedout')) return 'ERR_AUTH';
  if (p.includes('fail:broken')) return [addFile(path.join(SITE_ROOT, 'index.html'), 'not html at all')];
  if (p.includes('fail:partial') || p.includes('slow:edit') || p.includes('edit:second')) {
    const file = path.join(SITE_ROOT, 'index.html');
    const html = fs.readFileSync(file, 'utf8').replace(/<p class="tagline">[^<]*<\/p>/,
      '<p class="tagline">Second safe revision</p>');
    const changes = [addFile(file, html)];
    if (p.includes('fail:partial')) changes.push(addFile(path.join(SITE_ROOT, 'partial-created.css'), '.partial { color: red; }'));
    return changes;
  }
  if (p.includes('edit:tagline')) {
    const f = path.join(SITE_ROOT, 'index.html');
    const html = fs.readFileSync(f, 'utf8')
      .replace(/<p class="tagline">[^<]*<\/p>/, '<p class="tagline">DJ &amp; Producer</p>');
    return [addFile(f, html)];
  }
  return [];
}

emit({ type: 'thread.started', thread_id: threadId });
emit({ type: 'turn.started' });

const plan = scenario();

/** codex writes fatal errors to stderr with an ERROR: prefix and exits non-zero. */
function die(msg) { process.stderr.write(msg); process.exit(1); }
if (plan === 'ERR_CREDITS') die('ERROR: quota_exceeded: your account has no remaining credits.');
if (plan === 'ERR_RATE') die('ERROR: usage_limit_reached. Please try again in 42 seconds.');
if (plan === 'ERR_AUTH') {
  emit({ type: 'turn.failed', error: { message: 'Your access token could not be refreshed. Please sign in again.' } });
  die('2026-12-14T01:46:42.429048Z ERROR: unexpected status 401 Unauthorized');
}

const message = prompt.includes('check:session')
  ? (resumeIdx === -1 ? 'New session started.' : 'Previous session resumed.')
  : 'Working on that now.';
emit({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: message } });

/** Pull the target paths back out of a patch envelope, the way the hook does. */
function patchPaths(input) {
  const out = [];
  const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm;
  let m;
  while ((m = re.exec(input.command || '')) !== null) out.push(m[1].trim());
  return out;
}

let blocked = 0;
for (const [tool, input] of plan) {
  const verdict = askHook(tool, input);
  if (!verdict.allowed) { blocked += 1; continue; }
  if (tool === 'apply_patch') {
    const changes = [];
    for (const f of patchPaths(input)) {
      const body = (input.command.match(/^\+(.*)$/gm) || []).map((l) => l.slice(1)).join('\n');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, body);
      changes.push({ path: f, kind: 'add' });
    }
    emit({ type: 'item.completed', item: { id: 'i1', type: 'file_change', changes } });
  } else if (tool === 'shell') {
    emit({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: input.command, exit_code: 0 } });
  }
}

if (prompt.includes('fail:partial')) die('ERROR: simulated interruption after writing files');
if (prompt.includes('slow:edit')) await new Promise((resolve) => setTimeout(resolve, 20000));

emit({
  type: 'turn.completed',
  usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 },
  blocked,
});
