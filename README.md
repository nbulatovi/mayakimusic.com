# Mayaki Music Website

## Project Overview
Official website for Mayaki Music (DJ/producer/music artist). A single static page,
plus **Mayaki Studio** — an in-page AI editor that lets Mayaki rewrite the site herself,
in plain language, from her phone.

## Repository
- **GitHub**: https://github.com/nbulatovi/mayakimusic.com
- **Live site**: https://mayakimusic.com

## Hosting & Deployment
- **GitHub Pages** (legacy build from `main`, root `/`), custom domain via `CNAME`
- DNS on **Namecheap**: 4x A records (`@` → `185.199.108-111.153`), CNAME (`www` → `nbulatovi.github.io`)
- Any push to `main` rebuilds Pages (~40s)
- GitHub Pages supplies the TLS certificate for the apex and `www`. HTTPS enforcement
  is enabled and HTTP requests redirect to the secure site. Browser preload registration
  also needs GitHub to serve the HSTS header. Check eligibility at
  [hstspreload.org](https://hstspreload.org/?domain=mayakimusic.com).

## Mayaki Studio

The **Admin** button at the bottom opens the PIN form. A correct PIN unlocks the editor
and remembers the browser for 30 days. **Sign out** clears the cookie and revokes that
session. GitHub Pages serves the front end and the editor runs on the home PC.

```
browser (anywhere) → https://mayakimusic.com       static, GitHub Pages
   panel reads studio-endpoint.json  ──────────►   https://<random>.trycloudflare.com
                                                          │
                                                   127.0.0.1:4321  studio server (this PC)
                                                          │
                                            bubblewrap → native Codex CLI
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
npm test                                   # sandbox and headless browser tests
```

To set or rotate the Admin PIN on the PC, enter five digits when prompted:

```sh
read -rsp "Admin PIN: " mayaki_pin
printf '\n'
printf '%s\n' "$mayaki_pin" | node studio/admin-auth.mjs
unset mayaki_pin
systemctl --user restart mayaki-studio
```

Studio keeps the PIN hash and revocable sessions in its private local state. PIN
rotation clears all remembered sessions.

The Studio prefers its own native binary at `~/.local/lib/mayaki-studio-codex/bin/codex`
and otherwise uses `~/.local/lib/codex-current/bin/codex`. Set `STUDIO_CODEX_BIN` to use
another native installation. The default is GPT-6.3 Astra with high reasoning, tested
with Codex CLI 0.177.4. Use `STUDIO_MODEL` and `STUDIO_EFFORT` to override those settings.

The Studio's private sign-in and conversation state live under
`~/.local/state/mayaki-studio/codex-home`. To give a fresh installation its own sign-in,
run the native CLI with this state directory and complete the ChatGPT login:

```sh
env CODEX_HOME="$HOME/.local/state/mayaki-studio/codex-home" \
  "$HOME/.local/lib/codex-current/bin/codex" login
```

On this PC the `STUDIO_USE_LOCAL_LOGIN=1` service override lets existing Studio
installations read the current access credential for their previously configured local
Codex account. It checks the account and user at each launch and passes a read-only
credential into the sandbox for that run. Sign in again on the PC if that session expires.
For an independent Studio login, remove that override and use the command above.

The tunnel URL is a Cloudflare *quick* tunnel, so it changes on every restart. The server
writes the current one into `studio-endpoint.json` and pushes it, which is where the
published page looks. Each restart therefore produces one small commit.

**cloudflared must stay isolated.** This machine has a named tunnel configured in
`~/.cloudflared` (for `acer.gcchelp.com`). Without a private `HOME` and an empty
`--config`, cloudflared picks that up and registers as *that* tunnel instead of creating
a quick one — which breaks our URL and disturbs the other service. `studio/tunnel.mjs`
handles this; do not remove it.

### What the editor can and cannot touch
1. **Bubblewrap** hides the other projects and the host's Codex state. The Studio
   pauses commands if its isolation check fails.
2. **`studio/hook.mjs`** checks Codex tool calls. It allows file reads and edits within
   the site and protects the editor files, Git metadata and hidden files. The startup
   check verifies that the hook rejects a write outside the site folder.
3. **Codex workspace write mode** runs commands in the site folder with prompts for
   extra permissions disabled.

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
tests/                  sandbox and browser tests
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
  Tests drive system Chrome at `/usr/bin/google-chrome`. If npm fails, run
  `node tests/ensure-browser.mjs && node --test tests/*.test.mjs`.
