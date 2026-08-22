#!/usr/bin/env node
/**
 * PreToolUse hook. Claude Code spawns this before every tool call, hands it
 * the call as JSON on stdin, and blocks the call if we say so.
 *
 * This is enforcement layer 3. Layers 1 (bwrap) and 2 (--tools) already make
 * most of this unreachable; this layer exists because it is the one that can
 * explain *why* something was blocked, which is what the panel shows her and
 * what the tests assert on.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkPath, SandboxError, SITE_ROOT } from './sandbox.mjs';

const ALLOWED_TOOLS = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite']);
const BLOCK_LOG = path.join(SITE_ROOT, 'studio', '.state', 'blocked.jsonl');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** Every path-shaped field these tools can carry. */
function pathsIn(toolName, input) {
  const out = [];
  const push = (v) => { if (typeof v === 'string' && v.length) out.push(v); };
  push(input?.file_path);
  push(input?.notebook_path);
  if (toolName === 'Glob' || toolName === 'Grep') push(input?.path);
  for (const p of input?.edits ?? []) push(p?.file_path);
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
      `${toolName} is not available in the site editor. Only Read, Edit, Write, Glob and Grep are.`,
      { tool: toolName },
    );
    return;
  }

  const isWrite = toolName === 'Write' || toolName === 'Edit';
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
