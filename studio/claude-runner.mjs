/**
 * Runs the local `claude` CLI inside a bubblewrap jail and turns its
 * stream-json output into events the browser panel can render.
 *
 * Enforcement layers, in order of how much they can be trusted:
 *   1. bwrap  - the other projects on this PC are not mounted, so they do not exist
 *   2. --tools - Bash/WebFetch/Task are not in the tool set at all
 *   3. hook.mjs - PreToolUse deny, and the layer that explains itself to the user
 *   4. cwd + acceptEdits - fully automatic inside the folder only
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { SITE_ROOT } from './sandbox.mjs';

const NODE_BIN = process.execPath;
const NODE_DIR = path.resolve(path.dirname(NODE_BIN), '..');
/** Overridable so tests can drive a scripted stub instead of the real CLI. */
const CLAUDE_BIN = process.env.STUDIO_CLAUDE_BIN || path.join(NODE_DIR, 'bin', 'claude');
const HOME = os.homedir();

export const STATE_DIR = path.join(SITE_ROOT, 'studio', '.state');
export const CLAUDE_HOME = path.join(HOME, '.local', 'state', 'mayaki-studio', 'claude-home');
const BLOCK_LOG = path.join(STATE_DIR, 'blocked.jsonl');
const HOOK = path.join(SITE_ROOT, 'studio', 'hook.mjs');
const SETTINGS = path.join(CLAUDE_HOME, 'studio-settings.json');

const MODEL = process.env.STUDIO_MODEL || 'opus';
const MAX_TURNS = Number(process.env.STUDIO_MAX_TURNS || 40);
const RUN_TIMEOUT_MS = Number(process.env.STUDIO_TIMEOUT_MS || 10 * 60 * 1000);
/** Tools the editor gets. No Bash, no WebFetch, no Task, no MCP. */
const TOOLS = 'Read,Edit,Write,Glob,Grep,TodoWrite';

export function ensureDirs() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(CLAUDE_HOME, { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: '*',
        hooks: [{ type: 'command', command: `${NODE_BIN} ${HOOK}`, timeout: 30 }],
      }],
    },
  }, null, 2));
  const cred = path.join(CLAUDE_HOME, '.credentials.json');
  if (!fs.existsSync(cred)) fs.writeFileSync(cred, '');
}

/** Whether the OS-level jail is usable on this machine. */
export function bwrapAvailable() {
  if (process.env.STUDIO_SANDBOX === 'none') return false;
  try {
    return spawnSync('bwrap', ['--version'], { stdio: 'ignore' }).status === 0;
  } catch { return false; }
}

/**
 * bwrap arguments. Order matters: the tmpfs over $HOME must come before the
 * binds that punch the site and the config dir back through it.
 */
function jailArgs() {
  const hostCred = path.join(HOME, '.claude', '.credentials.json');
  const args = [
    '--unshare-all', '--share-net', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/etc', '/etc',
  ];
  // DNS on this distro resolves through a symlink into /run.
  if (fs.existsSync('/run/systemd/resolve')) {
    args.push('--ro-bind', '/run/systemd/resolve', '/run/systemd/resolve');
  }
  args.push(
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64',
    '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/sbin', '/sbin',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    // Blanks out the whole home directory, including the other 11 projects.
    '--tmpfs', HOME,
    // ...then punch back exactly what is needed, and nothing else.
    '--ro-bind', NODE_DIR, NODE_DIR,
    '--bind', SITE_ROOT, SITE_ROOT,
    '--bind', CLAUDE_HOME, CLAUDE_HOME,
  );
  // Share the real credential file so token refresh persists to the host.
  if (fs.existsSync(hostCred)) {
    args.push('--bind', hostCred, path.join(CLAUDE_HOME, '.credentials.json'));
  }
  args.push(
    '--setenv', 'HOME', HOME,
    '--setenv', 'CLAUDE_CONFIG_DIR', CLAUDE_HOME,
    '--setenv', 'PATH', `${path.join(NODE_DIR, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    '--chdir', SITE_ROOT,
  );
  return args;
}

function claudeArgs({ prompt, sessionId, resume }) {
  const args = [
    '-p', prompt,
    '--output-format', 'stream-json',
    '--verbose',
    '--model', MODEL,
    '--tools', TOOLS,
    '--permission-mode', 'acceptEdits',
    '--strict-mcp-config',
    '--settings', SETTINGS,
    '--max-turns', String(MAX_TURNS),
    '--append-system-prompt', systemPrompt(),
  ];
  if (resume && sessionId) args.push('--resume', sessionId);
  else if (sessionId) args.push('--session-id', sessionId);
  return args;
}

export function systemPrompt() {
  const p = path.join(SITE_ROOT, 'studio', 'prompts', 'system.md');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

/** Classify a failure into something worth showing a non-technical person. */
export function classifyError(text, exitCode) {
  const t = String(text || '');
  const has = (re) => re.test(t);

  if (has(/credit balance is too low|insufficient credit|billing/i)) {
    return { code: 'OUT_OF_CREDITS', message: 'Out of credits.',
      hint: 'Top up at console.anthropic.com/settings/billing, then try again.' };
  }
  if (has(/usage limit|rate.?limit|429|too many requests/i)) {
    const m = t.match(/(?:retry|try again|resets?)[^\d]{0,20}(\d+)/i);
    return { code: 'RATE_LIMITED', message: 'Claude is rate limited right now.',
      hint: m ? `Try again in about ${m[1]} seconds.` : 'Wait a minute and try again.' };
  }
  if (has(/invalid api key|please run \/login|not logged in|authentication_error|oauth token has expired/i)) {
    return { code: 'LOGGED_OUT', message: 'Claude is logged out on the PC.',
      hint: 'Someone needs to run `claude` on that machine and sign in again.' };
  }
  if (has(/overloaded|529/i)) {
    return { code: 'OVERLOADED', message: 'Anthropic is overloaded.', hint: 'Try again in a moment.' };
  }
  if (has(/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|network|getaddrinfo/i)) {
    return { code: 'NETWORK', message: "Can't reach Anthropic.", hint: 'Check the internet connection on the PC.' };
  }
  if (has(/refusal/i)) {
    return { code: 'REFUSED', message: 'Claude declined this request.', hint: 'Try asking a different way.' };
  }
  return { code: 'FAILED', message: 'The edit did not finish.',
    hint: exitCode != null ? `The editor exited with code ${exitCode}.` : 'See details below.' };
}

/** Blocked attempts the hook recorded during this run. */
function drainBlockLog(sinceIso) {
  try {
    if (!fs.existsSync(BLOCK_LOG)) return [];
    return fs.readFileSync(BLOCK_LOG, 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.at >= sinceIso);
  } catch { return []; }
}

/**
 * @param {{prompt: string, sessionId?: string, resume?: boolean, onEvent: (e:any)=>void}} opts
 */
export function runAgent({ prompt, sessionId, resume, onEvent }) {
  ensureDirs();
  const startedAt = new Date().toISOString();
  const useJail = bwrapAvailable();

  const cmd = useJail ? 'bwrap' : CLAUDE_BIN;
  const args = useJail
    ? [...jailArgs(), '--', CLAUDE_BIN, ...claudeArgs({ prompt, sessionId, resume })]
    : claudeArgs({ prompt, sessionId, resume });

  const env = { ...process.env, CLAUDE_CONFIG_DIR: CLAUDE_HOME };
  const child = spawn(cmd, args, { cwd: SITE_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let buffer = '';
  let result = null;
  let newSessionId = sessionId;
  const touched = new Set();

  const timer = setTimeout(() => {
    onEvent({ type: 'error', code: 'TIMEOUT', message: 'The edit took too long and was stopped.' });
    child.kill('SIGTERM');
  }, RUN_TIMEOUT_MS);

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      handleEvent(ev);
    }
  });

  child.stderr.on('data', (c) => { stderr += c.toString(); });

  function handleEvent(ev) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (ev.session_id) newSessionId = ev.session_id;
      onEvent({ type: 'status', phase: 'thinking' });
      return;
    }
    if (ev.type === 'assistant' && ev.message?.content) {
      for (const block of ev.message.content) {
        if (block.type === 'text' && block.text?.trim()) {
          onEvent({ type: 'text', text: block.text });
        } else if (block.type === 'tool_use') {
          const p = block.input?.file_path;
          const rel = p ? path.relative(SITE_ROOT, p) : undefined;
          if (rel && !rel.startsWith('..')) touched.add(rel);
          onEvent({ type: 'tool', name: block.name, path: rel });
        }
      }
      return;
    }
    if (ev.type === 'result') {
      result = ev;
      if (ev.session_id) newSessionId = ev.session_id;
    }
  }

  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      clearTimeout(timer);
      const e = classifyError(err.message, null);
      onEvent({ type: 'error', ...e, detail: err.message });
      resolve({ ok: false, error: e, sessionId: newSessionId });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      for (const b of drainBlockLog(startedAt)) {
        onEvent({ type: 'blocked', reason: b.reason, path: b.path, tool: b.tool });
      }
      for (const d of result?.permission_denials ?? []) {
        onEvent({ type: 'blocked', reason: d.tool_name ? `${d.tool_name} was denied` : 'denied', tool: d.tool_name });
      }

      const failed = code !== 0 || result?.is_error || result?.subtype !== 'success';
      if (failed) {
        const raw = [stderr, result?.result, result?.api_error_status].filter(Boolean).join('\n');
        const e = classifyError(raw, code);
        onEvent({ type: 'error', ...e, detail: raw.slice(0, 4000) });
        resolve({ ok: false, error: e, sessionId: newSessionId, changed: [...touched] });
        return;
      }

      onEvent({
        type: 'done',
        costUsd: result?.total_cost_usd ?? 0,
        durationMs: result?.duration_ms ?? 0,
        changed: [...touched],
        summary: typeof result?.result === 'string' ? result.result : '',
      });
      resolve({ ok: true, sessionId: newSessionId, changed: [...touched], result });
    });
  });

  return { child, done, stop: () => child.kill('SIGTERM'), usedJail: useJail };
}
