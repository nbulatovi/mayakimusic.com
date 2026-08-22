# Mayaki Music Website

## Project Overview
Official website for Mayaki Music (DJ/producer/music artist). A single static page,
plus **Mayaki Studio** — an in-page AI editor that lets Mayaki rewrite the site herself,
in plain language, from her phone.

## Repository
- **GitHub**: https://github.com/nbulatovi/mayakimusic.com
- **Live site**: http://mayakimusic.com

## Hosting & Deployment
- **GitHub Pages** (legacy build from `main`, root `/`), custom domain via `CNAME`
- DNS on **Namecheap**: 4x A records (`@` → `185.199.108-111.153`), CNAME (`www` → `nbulatovi.github.io`)
- Any push to `main` rebuilds Pages (~40s)
- **HTTP only.** GitHub has never issued the Let's Encrypt certificate for the custom
  domain — `https://` serves the generic `*.github.io` cert and fails hostname validation.
  Provisioning was re-triggered on 2026-08-22. `https_enforced` stays **false** until a
  real cert appears; everything is built to work over plain HTTP either way.

## Mayaki Studio

The editor panel at the bottom of the page. GitHub Pages is static, so the panel is only
the front end — the work happens on the home PC.

```
browser (anywhere) → http://mayakimusic.com        static, GitHub Pages
   panel reads studio-endpoint.json  ──────────►   https://<random>.trycloudflare.com
                                                          │
                                                   127.0.0.1:4321  studio server (this PC)
                                                          │
                                            bwrap ⟨ claude -p ⟩  cwd = this repo
```

Every successful edit commits and pushes automatically, then the panel tracks the real
Pages build and reloads itself when the change is genuinely live.

### Running it
Installed as a **systemd user service** (`mayaki-studio.service`, `Restart=always`,
`Linger=yes` so it survives reboot with nobody logged in). Nothing to start by hand.

```
systemctl --user status mayaki-studio      # state
tail -f studio/.state/studio.log           # logs
node studio/install-service.mjs            # reinstall / re-enable
npm test                                   # 83 tests (jail + headless browser)
```

The tunnel URL is a Cloudflare *quick* tunnel, so it changes on every restart. The server
writes the current one into `studio-endpoint.json` and pushes it, which is where the
published page looks. Each restart therefore produces one small commit.

**cloudflared must stay isolated.** This machine has a named tunnel configured in
`~/.cloudflared` (for `acer.gcchelp.com`). Without a private `HOME` and an empty
`--config`, cloudflared picks that up and registers as *that* tunnel instead of creating
a quick one — which breaks our URL and disturbs the other service. `studio/tunnel.mjs`
handles this; do not remove it.

### What the editor can and cannot touch
Four independent layers, because a prompt is not a security boundary:

1. **bubblewrap** — the other projects under `~/projects` are not mounted, so from inside
   the jail they do not exist. `~/.claude` (all other projects' transcripts) is invisible too.
2. **`--tools Read,Edit,Write,Glob,Grep`** — no Bash, no WebFetch, no Task, no MCP.
3. **`studio/hook.mjs`** — a PreToolUse hook denying any path outside the repo, plus
   `admin.*`, `studio/`, `tests/`, `.git/`, `.github/`, `CNAME`, `_config.yml`,
   `package.json` and every dotfile. A **startup canary** re-verifies it on every boot;
   the server refuses to start if it does not block. This matters because `claude -p`
   silently ignores settings files that fail to parse.
4. **`cwd` + `acceptEdits`** — unattended, but only in one folder.

`studio/sandbox.mjs` is the single source of truth for all path decisions. Note the
`serving` option: `admin.js`/`admin.css` must be *served* while remaining unwritable, or
the editor could delete the only way back into itself.

Publishing is guarded: HTML that has lost its `<body>` or its editor include is never
pushed, the bad edit is rolled back to the last commit, and the tunnel root always serves
a page that can load the panel.

Undo uses `git revert`, never `reset --hard` — the commit is already on the remote, so
rewriting history would make every later publish a rejected non-fast-forward push.

## File Structure
```
index.html              the site. The AI edits this freely.
admin.js / admin.css    the editor panel. AI-protected, but publicly served.
studio-endpoint.json    current tunnel URL, rewritten and pushed on restart
materials/unsorted/     uploads and imports; filenames stay human-readable on purpose,
                        because she refers to them by name in prompts
studio/                 the server (zero npm dependencies — it must start from systemd
                        whether or not an install ever ran)
tests/                  83 tests: sandbox.test.mjs (deterministic jail),
                        e2e.test.mjs (headless browser, positive + forced attacks)
```

## Connectors
- **Instagram** — really does download her photos and videos. Needs a **Professional
  (Creator)** account plus a free Meta app; a personal account has had no API since
  Meta shut down Basic Display on 4 Dec 2024. Auth is a pasted 60-day token, refreshed
  automatically, stored in `~/.local/state/mayaki-studio/` — never in the repo.
- **YouTube** — metadata and thumbnails only, via the public channel RSS feed (no account,
  no API key). **Video files cannot be downloaded through any official API**, including
  for the channel owner; the panel says so rather than failing quietly.

## Gotchas
- `npm` is broken on this machine (nvm's copy is missing; the Debian one lacks modules).
  `tests/ensure-browser.mjs` fetches `playwright-core` straight from the registry instead.
  Tests drive system Chrome at `/usr/bin/google-chrome`.
- No password: anyone who finds `studio-endpoint.json` can edit the site while the server
  runs. Deliberate, for now. `STUDIO_PASSWORD=…` turns auth on with no code change.
