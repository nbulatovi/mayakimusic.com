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

// Codex tool names. `shell` / `unified_exec` are deliberately absent: that is what
// replaces the old `--tools Read,Edit,Write,Glob,Grep` allowlist. Codex edits happily
// through apply_patch with the shell denied (verified), so denying it costs nothing.
// This is an ALLOWlist, so any tool a future Codex version adds is denied by default.
const ALLOWED_TOOLS = new Set(['apply_patch', 'read_file', 'view_image', 'update_plan']);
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
