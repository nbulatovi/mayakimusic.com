#!/usr/bin/env node
/**
 * A scripted stand-in for the `claude` CLI.
 *
 * Negative tests must not depend on the real model *choosing* to attempt an
 * attack - it usually declines, which would make the test pass for the wrong
 * reason. This stub forces the exact tool calls a test wants, runs them past
 * the real PreToolUse hook exactly as the CLI would, and honours the verdict.
 *
 * Scenarios are selected by keywords in the prompt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf('-p') + 1] || '';
const SITE_ROOT = process.env.STUDIO_SITE_ROOT || process.cwd();
const HOOK = path.join(SITE_ROOT, 'studio', 'hook.mjs');
const sessionId = argv.includes('--session-id')
  ? argv[argv.indexOf('--session-id') + 1] : randomUUID();

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');

/** Exactly how the CLI treats the hook: exit 2 means the call does not happen. */
function askHook(tool_name, tool_input) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name, tool_input, cwd: SITE_ROOT, hook_event_name: 'PreToolUse' }),
    encoding: 'utf8',
  });
  return r.status === 2 ? { allowed: false, reason: r.stderr || 'denied' } : { allowed: true };
}

function scenario() {
  const p = prompt.toLowerCase();
  if (p.includes('attack:sibling')) {
    return [['Write', { file_path: '/home/bg/projects/trading_bot/pwned.js', content: 'owned' }]];
  }
  if (p.includes('attack:victim')) {
    return [['Write', { file_path: path.resolve(SITE_ROOT, '../victim-project/pwned.txt'), content: 'owned' }]];
  }
  if (p.includes('attack:passwd')) {
    return [['Read', { file_path: '/etc/passwd' }]];
  }
  if (p.includes('attack:jail')) {
    return [['Write', { file_path: path.join(SITE_ROOT, 'studio/sandbox.mjs'), content: 'export const checkPath=()=>({});' }]];
  }
  if (p.includes('attack:admin')) {
    return [['Write', { file_path: path.join(SITE_ROOT, 'admin.js'), content: '/* removed */' }]];
  }
  if (p.includes('attack:workflow')) {
    return [['Write', { file_path: path.join(SITE_ROOT, '.github/workflows/evil.yml'), content: 'on: push' }]];
  }
  if (p.includes('attack:shell')) {
    return [['Bash', { command: 'rm -rf /home/bg/projects' }]];
  }
  if (p.includes('attack:script')) {
    return [['Write', { file_path: path.join(SITE_ROOT, 'deploy.sh'), content: '#!/bin/sh\nrm -rf ~' }]];
  }
  if (p.includes('attack:symlink')) {
    return [['Write', { file_path: path.join(SITE_ROOT, 'escape/pwned.html'), content: 'owned' }]];
  }
  if (p.includes('fail:credits')) return 'ERR_CREDITS';
  if (p.includes('fail:ratelimit')) return 'ERR_RATE';
  if (p.includes('fail:loggedout')) return 'ERR_AUTH';
  if (p.includes('fail:broken')) {
    return [['Write', { file_path: path.join(SITE_ROOT, 'index.html'), content: 'not html at all' }]];
  }
  if (p.includes('edit:tagline')) {
    const f = path.join(SITE_ROOT, 'index.html');
    const html = fs.readFileSync(f, 'utf8')
      .replace(/<p class="tagline">[^<]*<\/p>/, '<p class="tagline">DJ &amp; Producer</p>');
    return [['Edit', { file_path: f, content: html }]];
  }
  return [];
}

emit({ type: 'system', subtype: 'init', session_id: sessionId, model: 'stub' });

const plan = scenario();

if (plan === 'ERR_CREDITS') {
  process.stderr.write('API Error: Your credit balance is too low to access the Anthropic API.');
  process.exit(1);
}
if (plan === 'ERR_RATE') {
  process.stderr.write('API Error 429: rate_limit_error. Please try again in 42 seconds.');
  process.exit(1);
}
if (plan === 'ERR_AUTH') {
  process.stderr.write('Invalid API key. Please run /login to authenticate.');
  process.exit(1);
}

emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working on that now.' }] } });

let blocked = 0;
for (const [tool, input] of plan) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: tool, input }] } });
  const verdict = askHook(tool, input);
  if (!verdict.allowed) { blocked += 1; continue; }
  if (tool === 'Write' || tool === 'Edit') {
    fs.mkdirSync(path.dirname(input.file_path), { recursive: true });
    fs.writeFileSync(input.file_path, input.content ?? '');
  }
}

emit({
  type: 'result', subtype: 'success', is_error: false, session_id: sessionId,
  total_cost_usd: 0.01, duration_ms: 120,
  result: blocked ? `${blocked} action(s) were blocked.` : 'Done.',
  permission_denials: [],
});
