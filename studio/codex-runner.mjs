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
const CODEX_BIN = process.env.STUDIO_CODEX_BIN || '/home/bg/.local/bin/codex';
const HOME = os.homedir();

/**
 * The jail blanks $HOME with a tmpfs, and codex lives under $HOME
 * (~/.local/bin/codex -> ~/.local/lib/codex-<version>/bin/codex), so the binary has to be
 * bound back in explicitly or it simply does not exist inside the jail. Resolve the symlink
 * at run time and bind the whole package dir: doing it per-run keeps working across codex
 * upgrades, which change the versioned directory name.
 */
export function codexPaths() {
  let real = CODEX_BIN;
  try { real = fs.realpathSync(CODEX_BIN); } catch { /* stub in tests; bind what we were given */ }
  // .../codex-<ver>/bin/codex -> .../codex-<ver>
  const pkg = path.dirname(path.dirname(real));
  return { real, pkg };
}

export const STATE_DIR = path.join(SITE_ROOT, 'studio', '.state');
export const CODEX_HOME = path.join(HOME, '.local', 'state', 'mayaki-studio', 'codex-home');
const BLOCK_LOG = path.join(STATE_DIR, 'blocked.jsonl');
const HOOK = path.join(SITE_ROOT, 'studio', 'hook.mjs');
const CODEX_CONFIG = path.join(CODEX_HOME, 'config.toml');

const MODEL = process.env.STUDIO_MODEL || 'gpt-5.6-terra';
/** Editors get driven from a phone; max effort is too slow to feel responsive. */
const EFFORT = process.env.STUDIO_EFFORT || 'medium';
const RUN_TIMEOUT_MS = Number(process.env.STUDIO_TIMEOUT_MS || 10 * 60 * 1000);
// There is no --tools equivalent in codex; the tool allowlist now lives in studio/hook.mjs.

export function ensureDirs() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(CODEX_HOME, { recursive: true });

  // codex reads config.toml from $CODEX_HOME, so this private dir replaces the old
  // --settings file. ‼️ The event key MUST be PascalCase: `[[hooks.preToolUse]]` parses
  // without error and never fires -- and --strict-config does not validate inside `hooks`,
  // so the wrong spelling fails silently. Measured against codex 0.149.1.
  fs.writeFileSync(CODEX_CONFIG, [
    `model = ${JSON.stringify(MODEL)}`,
    `model_reasoning_effort = ${JSON.stringify(EFFORT)}`,
    // Set here, not on argv: `codex exec resume` rejects --sandbox (as well as -C
    // and --color), so a flag would break every follow-up message. Confines writes
    // to the workspace; it does NOT confine reads -- bubblewrap does that.
    'sandbox_mode = "workspace-write"',
    '',
    '[[hooks.PreToolUse]]',
    'matcher = "*"',
    '',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = ${JSON.stringify(`${NODE_BIN} ${HOOK}`)}`,
    'timeoutSec = 30',
    '',
  ].join('\n'));

  // codex rewrites auth.json atomically when it refreshes the token, and rename() over a
  // bind-mounted FILE fails -- so we seed a copy into this private dir (which is bind-mounted
  // as a directory) instead of binding the host's auth.json through. Refreshes then persist
  // here, across runs, without touching the host credential.
  const hostAuth = path.join(HOME, '.codex', 'auth.json');
  const jailAuth = path.join(CODEX_HOME, 'auth.json');
  if (!fs.existsSync(jailAuth) && fs.existsSync(hostAuth)) {
    fs.copyFileSync(hostAuth, jailAuth);
    try { fs.chmodSync(jailAuth, 0o600); } catch { /* best effort */ }
  }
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
export function jailArgs() {
  const { pkg } = codexPaths();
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
    // Read-write: codex keeps auth.json plus its sqlite state here, and needs to write
    // session files for `exec resume` to work at all.
    '--bind', CODEX_HOME, CODEX_HOME,
  );
  // ‼️ codex itself lives under $HOME, which the --tmpfs above just blanked. Without this
  // bind the child dies with ENOENT before it ever starts. (The claude CLI never needed it
  // because it sat under NODE_DIR, which was already bound.)
  if (fs.existsSync(pkg)) args.push('--ro-bind', pkg, pkg);
  args.push(
    '--setenv', 'HOME', HOME,
    '--setenv', 'CODEX_HOME', CODEX_HOME,
    '--setenv', 'PATH', `${path.join(NODE_DIR, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    '--chdir', SITE_ROOT,
  );
  return args;
}

function codexArgs({ prompt, sessionId, resume }) {
  // `resume` is a SUBCOMMAND in codex, not a flag, so the argv shape differs between the
  // two paths. codex also assigns the session id itself -- there is no --session-id -- so a
  // fresh run learns its id from the thread.started event (see handleEvent).
  // ‼️ `exec resume` accepts a SMALLER flag set than `exec`: it rejects -C, --color and
  // --sandbox. Passing those on the resume path fails every follow-up message in a
  // conversation, so they appear only on the fresh path and the sandbox lives in
  // config.toml. Working directory still comes from the child's cwd (and --chdir in the jail).
  const shared = [
    '--json',
    // Without this, codex silently skips hooks entirely: studio/hook.mjs never runs and
    // every tool call sails through. Measured. The startup canary re-proves it each boot.
    '--dangerously-bypass-hook-trust',
    // NO --ephemeral (unlike the cron jobs): resume needs the session left on disk.
    // System prompt is prepended, since codex has no --append-system-prompt.
    prependSystemPrompt(prompt),
  ];
  return (resume && sessionId)
    ? ['exec', 'resume', sessionId, ...shared]
    : ['exec', '-C', SITE_ROOT, '--color', 'never', ...shared];
}

/** codex has no --append-system-prompt, so the studio's standing instructions ride along. */
function prependSystemPrompt(prompt) {
  const sys = systemPrompt();
  return sys ? `${sys}\n\n---\n\n${prompt}` : prompt;
}

export function systemPrompt() {
  const p = path.join(SITE_ROOT, 'studio', 'prompts', 'system.md');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

/** Classify a failure into something worth showing a non-technical person. */
export function classifyError(text, exitCode) {
  const t = String(text || '');
  const has = (re) => re.test(t);

  // codex reports structured error codes on turn.failed (usage_limit_reached,
  // quota_exceeded, server_overloaded, ...), which is more reliable than matching prose.
  // The prose patterns stay as a fallback for failures that only reach us via stderr.
  if (has(/quota_exceeded|usage_not_included|insufficient|billing|credit/i)) {
    return { code: 'OUT_OF_CREDITS', message: 'Out of credits.',
      hint: 'Top up the OpenAI account, then try again.' };
  }
  if (has(/usage_limit_reached|session_budget_exceeded|usage limit|rate.?limit|429|too many requests/i)) {
    const m = t.match(/(?:retry|try again|resets?)[^\d]{0,20}(\d+)/i);
    return { code: 'RATE_LIMITED', message: 'The editor is rate limited right now.',
      hint: m ? `Try again in about ${m[1]} seconds.` : 'Wait a minute and try again.' };
  }
  // A logged-out codex retries then exits with a 401 "Missing bearer" line. Measured.
  if (has(/Missing bearer or basic authentication|unexpected status 401|unauthorized|refresh_token_failed|not logged in|codex login/i)) {
    return { code: 'LOGGED_OUT', message: 'The editor is logged out on the PC.',
      hint: 'Someone needs to run `codex login` on that machine.' };
  }
  if (has(/server_overloaded|internal_server_error|overloaded|529|503/i)) {
    return { code: 'OVERLOADED', message: 'OpenAI is overloaded.', hint: 'Try again in a moment.' };
  }
  if (has(/context_window_exceeded/i)) {
    return { code: 'TOO_LONG', message: 'That conversation got too long.',
      hint: 'Start a fresh conversation and ask again.' };
  }
  if (has(/connection_failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|network|getaddrinfo/i)) {
    return { code: 'NETWORK', message: "Can't reach OpenAI.", hint: 'Check the internet connection on the PC.' };
  }
  if (has(/ENOENT/i)) {
    return { code: 'CLI_MISSING', message: 'The editor program could not be started.',
      hint: 'codex is missing, or not bound into the sandbox.' };
  }
  if (has(/refusal|misalignment_policy_violation|cyber_policy/i)) {
    return { code: 'REFUSED', message: 'The editor declined this request.', hint: 'Try asking a different way.' };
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

  // Inside the jail only the resolved package dir is bound, so invoke the real binary
  // rather than the ~/.local/bin symlink, whose chain does not exist in there.
  const { real: codexReal } = codexPaths();
  const bin = useJail ? codexReal : CODEX_BIN;
  const cmd = useJail ? 'bwrap' : bin;
  const args = useJail
    ? [...jailArgs(), '--', bin, ...codexArgs({ prompt, sessionId, resume })]
    : codexArgs({ prompt, sessionId, resume });

  const env = { ...process.env, CODEX_HOME };
  const child = spawn(cmd, args, { cwd: SITE_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let buffer = '';
  let result = null;
  let lastText = '';
  const startedMs = Date.now();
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

  /**
   * codex --json event schema (0.149.1). The outward `onEvent` contract is unchanged, so
   * admin.js needs no edits:
   *   thread.started  -> session id + "thinking"
   *   item.completed  -> agent_message | command_execution | file_change | reasoning | ...
   *   turn.completed  -> success, with token usage (there is no cost in USD)
   *   turn.failed     -> failure, with a structured error
   */
  function handleEvent(ev) {
    if (ev.type === 'thread.started') {
      if (ev.thread_id) newSessionId = ev.thread_id;
      onEvent({ type: 'status', phase: 'thinking' });
      return;
    }
    if (ev.type === 'item.completed') {
      const item = ev.item || {};
      if (item.type === 'agent_message' && item.text?.trim()) {
        lastText = item.text;
        onEvent({ type: 'text', text: item.text });
      } else if (item.type === 'file_change') {
        // changes: [{path, kind: add|delete|update}]
        for (const ch of item.changes ?? []) {
          const rel = ch?.path ? path.relative(SITE_ROOT, path.resolve(SITE_ROOT, ch.path)) : undefined;
          if (rel && !rel.startsWith('..')) touched.add(rel);
          onEvent({ type: 'tool', name: ch?.kind ? `${ch.kind} file` : 'edit', path: rel });
        }
      } else if (item.type === 'command_execution') {
        // Should be unreachable: hook.mjs denies shell. Surfaced rather than hidden so a
        // regression in the deny shows up in the activity log instead of passing silently.
        onEvent({ type: 'tool', name: 'shell', path: undefined });
      } else if (item.type === 'web_search') {
        onEvent({ type: 'tool', name: 'search', path: undefined });
      }
      return;
    }
    if (ev.type === 'turn.completed') { result = { ok: true, usage: ev.usage }; return; }
    if (ev.type === 'turn.failed') { result = { ok: false, error: ev.error }; }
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
      // codex has no permission_denials in its result; blocked.jsonl, written by
      // studio/hook.mjs above, is the single source of truth for what was refused.

      const failed = code !== 0 || !result?.ok;
      if (failed) {
        const raw = [stderr, result?.error?.message, result?.error?.code].filter(Boolean).join('\n');
        const e = classifyError(raw, code);
        onEvent({ type: 'error', ...e, detail: raw.slice(0, 4000) });
        resolve({ ok: false, error: e, sessionId: newSessionId, changed: [...touched] });
        return;
      }

      onEvent({
        type: 'done',
        // codex reports token usage, not dollars; the panel tolerates 0.
        costUsd: 0,
        tokens: result?.usage?.output_tokens ?? 0,
        durationMs: Date.now() - startedMs,
        changed: [...touched],
        summary: lastText,
      });
      resolve({ ok: true, sessionId: newSessionId, changed: [...touched], result });
    });
  });

  return { child, done, stop: () => child.kill('SIGTERM'), usedJail: useJail };
}
