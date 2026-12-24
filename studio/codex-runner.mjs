/**
 * Run the native Codex CLI inside bubblewrap and translate its JSONL into Studio events.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { SITE_ROOT } from './sandbox.mjs';

const NODE_BIN = process.execPath;
const NODE_DIR = path.resolve(path.dirname(NODE_BIN), '..');
const USER_DIR = os.homedir();
const NATIVE_INSTALLS = path.join(USER_DIR, '.local', 'lib');
const STUDIO_CODEX_BIN = path.join(NATIVE_INSTALLS, 'mayaki-studio-codex', 'bin', 'codex');
// Prefer the Studio's own native CLI so it can be updated independently.
const CODEX_BIN = process.env.STUDIO_CODEX_BIN || (fs.existsSync(STUDIO_CODEX_BIN)
  ? STUDIO_CODEX_BIN
  : path.join(NATIVE_INSTALLS, 'codex-current', 'bin', 'codex'));
export const JAIL_REQUIRED = process.env.STUDIO_SANDBOX !== 'none';

export class RunnerError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

export function codexPaths(bin = CODEX_BIN, requireNative = JAIL_REQUIRED) {
  try {
    if (!path.isAbsolute(bin)) throw new Error('Expected an absolute path');
    const real = fs.realpathSync(bin);
    fs.accessSync(real, fs.constants.X_OK);
    if (!fs.statSync(real).isFile()) throw new Error('Expected an executable file');
    if (requireNative) {
      const fd = fs.openSync(real, 'r');
      const magic = Buffer.alloc(4);
      try { fs.readSync(fd, magic, 0, magic.length, 0); }
      finally { fs.closeSync(fd); }
      if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
        throw new Error('Expected a native Linux executable');
      }
    }

    // Bind only a recognized standalone package, or just the executable.
    const parent = path.dirname(real);
    const candidate = path.dirname(parent);
    const pkg = path.basename(parent) === 'bin' && fs.existsSync(path.join(candidate, 'codex-package.json'))
      ? candidate : real;
    return { real, pkg };
  } catch {
    throw new RunnerError('CLI_MISSING', 'The editor program could not be started.',
      'Check the native Codex installation on the computer running the editor.');
  }
}

export const STATE_DIR = path.join(SITE_ROOT, 'studio', '.state');
export const CODEX_HOME = process.env.STUDIO_CODEX_HOME ||
  path.join(USER_DIR, '.local', 'state', 'mayaki-studio', 'codex-home');
const BLOCK_LOG = path.join(STATE_DIR, 'blocked.jsonl');
const HOOK = path.join(SITE_ROOT, 'studio', 'hook.mjs');
const CODEX_CONFIG = path.join(CODEX_HOME, 'config.toml');

const MODEL = process.env.STUDIO_MODEL || 'gpt-6.3-astra';
const EFFORT = process.env.STUDIO_EFFORT || 'high';
const RUN_TIMEOUT_MS = Number(process.env.STUDIO_TIMEOUT_MS || 10 * 60 * 1000);
const USE_LOCAL_LOGIN = process.env.STUDIO_USE_LOCAL_LOGIN === '1';
const AUTH_HINT = USE_LOCAL_LOGIN
  ? 'Sign in again to the same Codex account on the computer running the editor.'
  : 'Sign in to Codex for Mayaki Studio on the computer running the editor.';

export function ensureDirs() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(CODEX_HOME, { recursive: true, mode: 0o700 });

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
    'approval_policy = "never"',
    'cli_auth_credentials_store = "file"',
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
}

/** Optional migration for this PC's existing Studio login. The host owns token refresh. */
function localLogin() {
  if (!USE_LOCAL_LOGIN) return null;
  try {
    const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'));
    const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
    const saved = read(CODEX_HOME);
    const current = read(path.join(USER_DIR, '.codex'));
    const { id_token, access_token, account_id } = current.tokens;
    const owner = claims(id_token).sub;
    if (saved.auth_mode === 'chatgpt' && current.auth_mode === 'chatgpt' &&
        account_id && account_id === saved.tokens.account_id &&
        owner && owner === claims(saved.tokens.id_token).sub &&
        claims(access_token).exp * 1000 > Date.now()) {
      // Mount for this process only. Neither the refresh token nor the user's
      // Codex directory is passed into the jail.
      return JSON.stringify({
        auth_mode: 'chatgptAuthTokens',
        tokens: { id_token, access_token, account_id, refresh_token: '' },
        last_refresh: current.last_refresh,
      });
    }
  } catch {
    // Missing or invalid credentials have the same recovery step.
  }
  throw new RunnerError('LOGGED_OUT', 'The editor is logged out on the PC.', AUTH_HINT);
}

/** Whether the OS-level jail is usable on this machine. */
export function bwrapAvailable() {
  if (!JAIL_REQUIRED) return false;
  try {
    return spawnSync('bwrap', ['--version'], { stdio: 'ignore' }).status === 0;
  } catch { return false; }
}

/**
 * Codex launches its Linux sandbox through an argv[0] alias. Its temporary
 * alias directory can disappear inside the nested sandbox. Provide a stable,
 * read-only alias to the exact vetted native binary instead.
 */
export function sandboxRuntime({ real } = codexPaths()) {
  const version = createHash('sha256').update(real).digest('hex').slice(0, 16);
  const directory = path.join(USER_DIR, '.local', 'state', 'mayaki-studio', 'runtime', version, 'bin');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const helper = path.join(directory, 'codex-linux-sandbox');
  try {
    if (!fs.lstatSync(helper).isSymbolicLink() || fs.realpathSync(helper) !== real) throw new Error('Invalid runtime alias');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new RunnerError('SANDBOX_UNAVAILABLE', 'The editor runtime needs repair on the PC.');
    try { fs.symlinkSync(real, helper); }
    catch (created) { if (created.code !== 'EEXIST' || fs.realpathSync(helper) !== real) throw created; }
  }
  return directory;
}

/**
 * bwrap arguments. Order matters: the tmpfs over $HOME must come before the
 * binds that punch the site and the config dir back through it.
 */
export function jailArgs(paths = codexPaths(), useLocalLogin = false) {
  const { pkg } = paths;
  const runtime = sandboxRuntime(paths);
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
    '--tmpfs', USER_DIR,
    // ...then punch back exactly what is needed, and nothing else.
    '--ro-bind', NODE_DIR, NODE_DIR,
    '--bind', SITE_ROOT, SITE_ROOT,
    // Read-write: codex keeps auth.json plus its sqlite state here, and needs to write
    // session files for `exec resume` to work at all.
    '--bind', CODEX_HOME, CODEX_HOME,
    '--ro-bind', pkg, pkg,
    '--ro-bind', runtime, runtime,
  );
  if (useLocalLogin) args.push('--ro-bind-data', '3', path.join(CODEX_HOME, 'auth.json'));
  args.push(
    '--setenv', 'HOME', USER_DIR,
    '--setenv', 'CODEX_HOME', CODEX_HOME,
    '--setenv', 'PATH', `${runtime}:${path.join(NODE_DIR, 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    '--chdir', SITE_ROOT,
  );
  return args;
}

function codexArgs({ sessionId, resume }) {
  // `resume` is a SUBCOMMAND in codex, not a flag, so the argv shape differs between the
  // two paths. codex also assigns the session id itself -- there is no --session-id -- so a
  // fresh run learns its id from the thread.started event (see handleEvent).
  // ‼️ `exec resume` accepts a SMALLER flag set than `exec`: it rejects -C, --color and
  // --sandbox. Passing those on the resume path fails every follow-up message in a
  // conversation, so they appear only on the fresh path and the sandbox lives in
  // config.toml. Working directory still comes from the child's cwd (and --chdir in the jail).
  const shared = [
    '--json',
    // Run the Studio's vetted hook in this non-interactive process.
    '--dangerously-bypass-hook-trust',
    // NO --ephemeral (unlike the cron jobs): resume needs the session left on disk.
    '-', // Pass the prompt on stdin instead of exposing it in the process list.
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
export function classifyError(text) {
  const t = String(text || '');
  const has = (re) => re.test(t);

  // codex reports structured error codes on turn.failed (usage_limit_reached,
  // quota_exceeded, server_overloaded, ...), which is more reliable than matching prose.
  // The prose patterns stay as a fallback for failures that only reach us via stderr.
  if (has(/Missing bearer or basic authentication|(?:status|HTTP(?: error)?)\s*:?\s*401\b|\bunauthorized\b|(?:failed to refresh|could not be refreshed)|refresh_token_(?:failed|expired|reused|invalidated)|not logged in|codex login/i)) {
    return { code: 'LOGGED_OUT', message: 'The editor is logged out on the PC.', hint: AUTH_HINT };
  }
  if (has(/no (?:saved )?session found|session_not_found|thread_not_found/i)) {
    return { code: 'MISSING_SESSION', message: 'The previous conversation could not be reopened.',
      hint: 'Send your message again to start a new conversation.' };
  }
  if (has(/model_not_found|model.*(?:not supported|not available|does not exist)/i)) {
    return { code: 'MODEL_UNAVAILABLE', message: 'The editor’s AI model is unavailable.',
      hint: 'Check the model setting on the computer running the editor.' };
  }
  if (has(/quota_exceeded|usage_not_included|insufficient_quota|\bbilling\b|\b(?:no remaining|out of) credits\b/i)) {
    return { code: 'OUT_OF_CREDITS', message: 'Out of credits.',
      hint: 'Top up the OpenAI account, then try again.' };
  }
  if (has(/usage_limit_reached|session_budget_exceeded|usage limit|rate.?limit|(?:status|HTTP(?: error)?)\s*:?\s*429\b|too many requests/i)) {
    const m = t.match(/(?:retry|try again) in (\d+) seconds?/i);
    return { code: 'RATE_LIMITED', message: 'The editor is rate limited right now.',
      hint: m ? `Try again in about ${m[1]} seconds.` : 'Wait a minute and try again.' };
  }
  if (has(/server_overloaded|internal_server_error|overloaded|(?:status|HTTP(?: error)?)\s*:?\s*(?:529|503)\b/i)) {
    return { code: 'OVERLOADED', message: 'OpenAI is overloaded.', hint: 'Try again in a moment.' };
  }
  if (has(/context_window_exceeded/i)) {
    return { code: 'TOO_LONG', message: 'That conversation got too long.',
      hint: 'Start a fresh conversation and ask again.' };
  }
  if (has(/connection_failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|network|getaddrinfo/i)) {
    return { code: 'NETWORK', message: "Can't reach OpenAI.", hint: 'Check the internet connection on the PC.' };
  }
  if (has(/ENOENT|No such file or directory|error while loading shared libraries/i)) {
    return { code: 'CLI_MISSING', message: 'The editor program could not be started.',
      hint: 'Check the native Codex installation on the computer running the editor.' };
  }
  if (has(/refusal|misalignment_policy_violation|cyber_policy/i)) {
    return { code: 'REFUSED', message: 'The editor declined this request.', hint: 'Try asking a different way.' };
  }
  return { code: 'FAILED', message: 'The edit did not finish.',
    hint: 'Try again. If it keeps happening, check the editor service on the PC.' };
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
  const paths = codexPaths();
  const useJail = bwrapAvailable();
  const login = localLogin();
  if (!useJail && (JAIL_REQUIRED || login)) {
    throw new RunnerError('SANDBOX_UNAVAILABLE', 'The editor’s sandbox is unavailable.',
      'Restart the editor on the computer running it.');
  }
  ensureDirs();
  const startedAt = new Date().toISOString();
  const cliArgs = codexArgs({ sessionId, resume });
  const cmd = useJail ? 'bwrap' : paths.real;
  const args = useJail ? [...jailArgs(paths, Boolean(login)), '--', paths.real, ...cliArgs] : cliArgs;

  const env = { ...process.env, CODEX_HOME };
  delete env.STUDIO_PASSWORD;
  const stdio = ['pipe', 'pipe', 'pipe'];
  if (login) {
    // Explicit environment credentials take precedence over the selected login.
    delete env.CODEX_ACCESS_TOKEN;
    delete env.CODEX_API_KEY;
    delete env.OPENAI_API_KEY;
    stdio.push('pipe');
  }
  const input = prependSystemPrompt(prompt);
  const child = spawn(cmd, args, { cwd: SITE_ROOT, env, stdio });
  child.stdin.on('error', () => {}); // The real error is reported when the child closes.
  child.stdin.end(input);
  if (login) {
    child.stdio[3].on('error', () => {});
    child.stdio[3].end(login);
  }

  let stderr = '';
  let buffer = '';
  let result = null;
  let cliError = '';
  let startError;
  let stopReason;
  let killTimer;
  let lastText = '';
  const startedMs = Date.now();
  let newSessionId;
  const touched = new Set();

  const stop = (reason = 'STOPPED') => {
    if (stopReason || child.exitCode !== null || child.signalCode !== null) return;
    stopReason = reason;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
  };
  const timer = setTimeout(() => stop('TIMEOUT'), RUN_TIMEOUT_MS);

  function handleLine(line) {
    try { handleEvent(JSON.parse(line)); } catch { /* Ignore non-JSON CLI output. */ }
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim()) handleLine(line);
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-16000); });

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
      if (item.type === 'error') {
        cliError = item.message || cliError;
      } else if (item.type === 'agent_message' && item.text?.trim()) {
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
        onEvent({ type: 'tool', name: 'read files' });
      } else if (item.type === 'web_search') {
        onEvent({ type: 'tool', name: 'search', path: undefined });
      }
      return;
    }
    if (ev.type === 'error') cliError = ev.message || cliError;
    if (ev.type === 'turn.completed') { result = { ok: true, usage: ev.usage }; return; }
    if (ev.type === 'turn.failed') { result = { ok: false, error: ev.error }; }
  }

  const done = new Promise((resolve) => {
    child.on('error', (err) => { startError = err.message; });

    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (buffer.trim()) handleLine(buffer);
      for (const b of drainBlockLog(startedAt)) {
        onEvent({ type: 'blocked', reason: b.reason, path: b.path, tool: b.tool });
      }
      // codex has no permission_denials in its result; blocked.jsonl, written by
      // studio/hook.mjs above, is the single source of truth for what was refused.

      if (stopReason || code !== 0 || !result?.ok) {
        const raw = [result?.error?.code, result?.error?.message, cliError, startError].filter(Boolean).join('\n');
        let e = classifyError(raw);
        if (e.code === 'FAILED') e = classifyError(stderr);
        if (stopReason) e = {
          code: stopReason,
          message: stopReason === 'TIMEOUT' ? 'The edit took too long and was stopped.' : 'The edit was stopped.',
        };
        console.warn(`editor run ended with ${e.code} (exit ${code})`);
        onEvent({ type: 'error', ...e });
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

  return { child, done, stop, usedJail: useJail };
}
