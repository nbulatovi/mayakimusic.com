#!/usr/bin/env node
/**
 * PreToolUse hook. Codex spawns this before every tool call, hands it the call
 * as JSON on stdin, and blocks the call if we say so. The wire format is the
 * same as Claude Code's: `tool_name` / `tool_input` in, `hookSpecificOutput`
 * with a `permissionDecision` out.
 *
 * This is enforcement layer 3, and under Codex it carries more weight than it
 * used to. Codex has no `--tools` allowlist (old layer 2), so the *only* thing
 * keeping the shell out of the site editor is the deny below.
 *
 * ‼️ Two Codex facts this file depends on, both measured, not assumed:
 *   1. The hook only runs when the CLI is invoked with
 *      --dangerously-bypass-hook-trust. Without it Codex silently skips hooks
 *      entirely -- no warning, tool calls just proceed. claude-runner.mjs
 *      passes it and the startup canary re-proves it on every boot.
 *   2. File READS never reach this hook, under any sandbox mode. Codex's
 *      sandbox governs writes, not reads, so the read checks below can only
 *      catch reads that arrive as some other tool. Confining reads is
 *      bubblewrap's job (layer 1) and bubblewrap's alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkPath, SandboxError, SITE_ROOT } from './sandbox.mjs';

// Codex tool names. This is an ALLOWlist, so any tool a future Codex version adds is
// denied by default.
//
// The shell has to be here, unlike under Claude. Codex has no native Read tool -- it reads
// files by shelling out (`sed -n`, `cat`, ...), so denying the shell outright produces an
// editor that cannot see the page it is editing ("I couldn't access the page content",
// observed). Instead the shell is admitted and then narrowed to READ-ONLY commands by
// isReadOnlyShell() below, with every path argument still checked. Mutation keeps going
// through apply_patch, which is path-checked as before.
const SHELL_TOOLS = new Set(['Bash', 'shell', 'unified_exec']);
const ALLOWED_TOOLS = new Set([
  'apply_patch', 'read_file', 'view_image', 'update_plan', ...SHELL_TOOLS,
]);

/** Commands that cannot modify anything, and so are safe to run inside the site folder. */
const READ_ONLY_CMDS = new Set([
  'cat', 'head', 'tail', 'sed', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'find', 'wc',
  'file', 'stat', 'basename', 'dirname', 'sort', 'uniq', 'cut', 'tr', 'echo', 'pwd',
  'realpath', 'du', 'diff', 'nl', 'tree', 'true',
]);

/**
 * Decide whether a shell command is a plain read.
 *
 * Deliberately strict and dumb: anything that could chain, redirect, substitute or write is
 * refused rather than parsed. A shell command is not something to be clever about when the
 * caller is an anonymous person on the internet.
 */
function isReadOnlyShell(command) {
  const cmd = String(command ?? '');
  if (!cmd.trim()) return { ok: false, why: 'an empty shell command' };
  // No chaining, redirection, substitution, globbing into a subshell, or newlines.
  if (/[;&|><`$(){}\n\r]/.test(cmd)) {
    return { ok: false, why: 'shell operators (pipes, redirection, chaining) are not allowed' };
  }
  const parts = cmd.trim().split(/\s+/);
  const argv0 = (parts[0] || '').split('/').pop();
  if (!READ_ONLY_CMDS.has(argv0)) {
    return { ok: false, why: `only read-only commands are allowed, not "${argv0}"` };
  }
  // Flags that turn a reader into a writer.
  if (argv0 === 'sed' && parts.some((a) => /^-.*i/.test(a))) {
    return { ok: false, why: 'sed -i edits files in place' };
  }
  if (argv0 === 'find' && parts.some((a) => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-fprint')) {
    return { ok: false, why: 'find with -exec/-delete can modify files' };
  }
  return { ok: true, args: parts.slice(1).filter((a) => !a.startsWith('-')) };
}
const BLOCK_LOG = path.join(SITE_ROOT, 'studio', '.state', 'blocked.jsonl');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Every path-shaped field these tools can carry.
 *
 * Codex does NOT hand us `{file_path}` the way Claude did. An apply_patch call arrives as
 * `{command: "*** Begin Patch\n*** Update File: index.html\n@@ ..."}`, so the paths have to
 * be pulled back out of the patch envelope. Verified shapes: "Update File:", "Add File:",
 * "Delete File:", plus "Move to:" for a rename's destination.
 */
function pathsIn(toolName, input) {
  const out = [];
  const push = (v) => { if (typeof v === 'string' && v.trim().length) out.push(v.trim()); };
  push(input?.file_path);          // tolerated if a future tool uses the simple shape
  push(input?.path);
  if (typeof input?.command === 'string') {
    const re = /^\*\*\* (?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm;
    let m;
    while ((m = re.exec(input.command)) !== null) push(m[1]);
  }
  return out;
}

function deny(reason, extra = {}) {
  try {
    fs.mkdirSync(path.dirname(BLOCK_LOG), { recursive: true });
    fs.appendFileSync(BLOCK_LOG, JSON.stringify({ at: new Date().toISOString(), reason, ...extra }) + '\n');
  } catch { /* logging must never turn a deny into a crash */ }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
  // Exit 2 blocks regardless of how the JSON is interpreted. Belt and braces:
  // a schema change in a future CLI version must not silently un-block us.
  process.stderr.write(reason);
  process.exit(2);
}

function main() {
  const raw = readStdin();
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    // Cannot tell what is being asked for, so refuse it.
    deny('Studio sandbox could not read this tool call, so it was blocked.', { raw: raw.slice(0, 200) });
    return;
  }

  const toolName = event?.tool_name ?? '(unknown)';
  const toolInput = event?.tool_input ?? {};

  if (!ALLOWED_TOOLS.has(toolName)) {
    deny(
      `${toolName} is not available in the site editor.`,
      { tool: toolName },
    );
    return;
  }

  // Shell calls: narrow to read-only commands, then path-check their arguments.
  if (SHELL_TOOLS.has(toolName)) {
    const verdict = isReadOnlyShell(toolInput?.command);
    if (!verdict.ok) {
      deny(`That command is not allowed in the site editor: ${verdict.why}.`,
        { tool: toolName, command: String(toolInput?.command ?? '').slice(0, 200) });
      return;
    }
    for (const a of verdict.args) {
      try {
        checkPath(a, { write: false, allowRoot: true });
      } catch (err) {
        deny(`${err?.message ?? err}. The editor can only look inside the website folder.`,
          { tool: toolName, path: a, code: err?.code });
        return;
      }
    }
    process.exit(0);
  }

  const isWrite = toolName === 'apply_patch';
  for (const p of pathsIn(toolName, toolInput)) {
    try {
      checkPath(p, { write: isWrite, allowRoot: !isWrite });
    } catch (err) {
      if (err instanceof SandboxError) {
        deny(`${err.message}. The editor can only touch files inside the website folder.`,
          { tool: toolName, path: p, code: err.code });
        return;
      }
      deny(`Blocked: ${String(err?.message ?? err)}`, { tool: toolName, path: p });
      return;
    }
  }

  // No opinion: fall through to the normal permission flow (acceptEdits).
  process.exit(0);
}

main();
