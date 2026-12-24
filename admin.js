/* Mayaki Studio - the site editor panel.
 *
 * Lives at the bottom of the published page. Talks to the studio server
 * running on the PC, reached through a Cloudflare tunnel whose current address
 * is published in studio-endpoint.json.
 *
 * Nothing here ever fails silently: every error path ends in a visible line.
 */
(() => {
  'use strict';

  const SUGGESTIONS = [
    'make it brighter',
    'add a tour dates section',
    'make the logo bigger',
    'add a mailing list signup',
    'change the tagline',
  ];
  const TRANSCRIPT_KEY = 'mayaki-studio-transcript';
  const DRAFT_KEY = 'mayaki-studio-draft';
  const OPEN_KEY = 'mayaki-studio-open';
  const COOKIE = '__Host-mayaki-studio';

  let api = null;
  let busy = false;
  let freshNext = false;
  let token = document.cookie.split('; ').find((entry) => entry.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  let unlocked = false;
  let remoteBusy = false;
  let undoInfo = null;
  let pendingUndo = null;
  const UNDO_KEY = 'mayaki-studio-pending-undo';
  try { pendingUndo = JSON.parse(sessionStorage.getItem(UNDO_KEY)); } catch { /* private mode */ }

  /* ------------------------------------------------------------- helpers */

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  const fmtBytes = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

  /** Find the studio server. Same origin when served from the PC itself. */
  async function discoverApi() {
    if (window.STUDIO_API) return window.STUDIO_API.replace(/\/$/, '');
    if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return location.origin;
    try {
      const res = await fetch(`studio-endpoint.json?cb=${Date.now()}`, {
        cache: 'no-store', signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const address = new URL(data.api);
      return address.protocol === 'https:' && address.href === address.origin + '/' ? address.origin : null;
    } catch { return null; }
  }

  /* ---------------------------------------------------------------- view */

  const root = el('section', null);
  root.id = 'studio';
  root.innerHTML = `
    <div class="s-wrap">
      <button class="s-btn s-admin" id="s-admin" type="button" aria-expanded="false" aria-controls="s-admin-body">Admin</button>
      <div id="s-admin-body" hidden>
      <form class="s-login" id="s-login">
        <label for="s-pin">Admin PIN</label>
        <div class="s-login-row">
          <input class="s-input" id="s-pin" type="password" inputmode="numeric"
            autocomplete="current-password" pattern="[0-9]{5}" minlength="5" maxlength="5" required>
          <button class="s-btn primary" id="s-unlock" type="submit">Unlock</button>
        </div>
        <p class="s-login-status" id="s-login-status" role="status"></p>
      </form>
      <div id="s-editor" hidden>
      <div class="s-head">
        <span class="s-title">Site editor</span>
        <span class="s-status"><span class="s-dot" id="s-dot"></span><span id="s-state">connecting…</span></span>
        <button class="s-btn" id="s-sign-out" type="button">Sign out</button>
      </div>

      <form class="s-form" id="s-form">
        <textarea class="s-input" id="s-input" rows="1"
          placeholder="Tell me what to change…" autocomplete="off"></textarea>
        <button class="s-send" id="s-send" type="submit" title="Send" aria-label="Send">→</button>
      </form>
      <div class="s-chips" id="s-chips"></div>

      <div class="s-out" id="s-out" aria-live="polite"></div>

      <div class="s-prog" id="s-prog" hidden>
        <div class="s-bar"><span id="s-bar"></span></div>
        <div class="s-prog-label"><span id="s-prog-text"></span><span id="s-prog-time"></span></div>
      </div>

      <div class="s-actions">
        <button class="s-btn" id="s-stop" type="button" disabled>Stop</button>
        <button class="s-btn" id="s-undo" type="button">Undo last change</button>
        <button class="s-btn" id="s-fresh" type="button">Start fresh</button>
        <button class="s-btn" id="s-history" type="button">History</button>
      </div>

      <div class="s-section s-drop" id="s-drop">
        <div class="s-label">Add materials</div>
        <div class="s-actions">
          <button class="s-btn" id="s-up-photo" type="button">📷 Upload photos</button>
          <button class="s-btn" id="s-up-video" type="button">🎬 Upload videos</button>
          <button class="s-btn" id="s-up-audio" type="button">🎵 Upload audio</button>
          <button class="s-btn" id="s-ig" type="button">📸 Import from Instagram</button>
          <button class="s-btn" id="s-yt" type="button">▶ Import from YouTube</button>
        </div>
        <div class="s-note" id="s-connect" hidden></div>
        <div class="s-upbar" id="s-upbar" hidden><span></span></div>
      </div>

      <div class="s-section">
        <div class="s-label" id="s-mat-label">Unsorted materials</div>
        <div class="s-tray" id="s-tray"></div>
        <div class="s-empty" id="s-empty">Nothing uploaded yet. Add photos, video or audio above,
          then tell me to use them by name.</div>
      </div>
      </div>
      </div>
    </div>`;

  const $ = (id) => root.querySelector('#' + id);
  const out = () => $('s-out');

  /* -------------------------------------------------------- output lines */

  function line(kind, icon, text) {
    const n = el('div', 's-line ' + kind);
    n.append(el('span', 's-ico', icon), el('span', null, text));
    out().append(n);
    out().scrollTop = out().scrollHeight;
    saveTranscript();
    return n;
  }

  function errorBox(title, hint, detail) {
    const box = el('div', 's-error');
    box.append(el('strong', null, title));
    if (hint) box.append(el('div', 's-hint', hint));
    if (detail) {
      const btn = el('button', null, 'Copy details');
      btn.type = 'button';
      btn.onclick = async () => {
        try { await navigator.clipboard.writeText(detail); btn.textContent = 'Copied'; }
        catch { btn.textContent = detail.slice(0, 200); }
      };
      box.append(btn);
    }
    out().append(box);
    out().scrollTop = out().scrollHeight;
    saveTranscript();
  }

  /** Survive the auto-reload so she does not lose what she just read. */
  function saveTranscript() {
    try { sessionStorage.setItem(TRANSCRIPT_KEY, out().innerHTML); } catch { /* private mode */ }
  }
  function restoreTranscript() {
    try {
      const html = sessionStorage.getItem(TRANSCRIPT_KEY);
      if (html) out().innerHTML = html;
    } catch { /* ignore */ }
  }

  function saveDraft(text) {
    try {
      if (text) sessionStorage.setItem(DRAFT_KEY, text);
      else sessionStorage.removeItem(DRAFT_KEY);
    } catch { /* private mode */ }
  }

  /**
   * Drop "Editor offline" boxes left over from an earlier load.
   *
   * The transcript is replayed from sessionStorage on every load, so a failure recorded
   * once - most often while the PC was restarting and the tunnel URL was being reissued -
   * keeps reappearing in that tab long after the editor is reachable again, with the status
   * chip cheerfully reading "connected" right above it. Called only once we have a good
   * health response, so anything cleared here is by definition stale.
   */
  function clearStaleErrors() {
    try {
      const stale = [...out().querySelectorAll('.s-error')]
        .filter((box) => box.querySelector('strong')?.textContent === 'Editor offline');
      if (!stale.length) return;
      stale.forEach((n) => n.remove());
      saveTranscript();
    } catch { /* never let cleanup break boot */ }
  }

  /* ------------------------------------------------------------ progress */

  function progress(percent, text, time) {
    $('s-prog').hidden = false;
    $('s-bar').style.width = Math.max(0, Math.min(100, percent)) + '%';
    $('s-prog-text').textContent = text || '';
    $('s-prog-time').textContent = time || '';
  }
  const hideProgress = () => { $('s-prog').hidden = true; };

  function setState(kind, text) {
    $('s-dot').className = 's-dot ' + kind;
    $('s-state').textContent = text;
  }

  function setBusy(v) {
    busy = v;
    const working = v || remoteBusy;
    $('s-input').disabled = working;
    $('s-send').disabled = working;
    $('s-stop').disabled = !working;
    $('s-undo').disabled = working || (!pendingUndo && undoInfo?.available === false);
    $('s-fresh').disabled = working;
    $('s-sign-out').disabled = v;
    for (const id of ['s-up-photo', 's-up-video', 's-up-audio', 's-ig', 's-yt']) $(id).disabled = working;
    for (const button of root.querySelectorAll('.s-del')) button.disabled = working;
  }

  /* ----------------------------------------------------------- api calls */

  async function request(path, options = {}) {
    api ||= await discoverApi();
    if (!api) throw new Error('Editor offline');
    const sentToken = token;
    const headers = new Headers(options.headers);
    if (sentToken) headers.set('authorization', 'Bearer ' + sentToken);
    const res = await fetch(api + path, { ...options, headers, credentials: 'omit', redirect: 'error' });
    if (res.status === 401 && path !== '/api/login' && sentToken && sentToken === token) {
      rememberSession('', 0);
      showLogin('Enter your PIN to unlock the editor again.');
    }
    return res;
  }

  async function call(path, opts = {}) {
    const res = await request(path, {
      ...opts,
      headers: opts.body ? { 'content-type': 'application/json', ...opts.headers } : opts.headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ...data, ok: false, error: data.error || data.reason || data.message || `The server could not complete the request (${res.status}).` };
    return data;
  }

  function renderStatus(s) {
    renderMaterials(s.materials || []);
    remoteBusy = Boolean(s.busy);
    undoInfo = s.undo || null;
    setBusy(busy);
    if (!busy) {
      if (s.lastError?.code === 'LOGGED_OUT') setState('bad', 'editor needs sign-in');
      else if (remoteBusy) setState('busy', 'saving a change…');
      else setState('ok', s.jail ? 'connected' : 'connected (no OS jail)');
    }
    if (s.instagram) renderInstagram(s.instagram);
  }

  async function refreshStatus() {
    if (busy || !unlocked || $('s-admin-body').hidden) return;
    try {
      const s = await call('/api/status', { signal: AbortSignal.timeout(5000) });
      if (!s.ok) throw new Error(s.error || 'Editor unavailable');
      if (unlocked) renderStatus(s);
    } catch {
      if (!busy) {
        api = null;
        setState('bad', 'editor offline');
      }
    }
  }

  /* ----------------------------------------------------------- Admin PIN */

  function rememberSession(value, maxAge) {
    token = value;
    // This cookie belongs to the site, even when the API tunnel changes address.
    document.cookie = `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Strict`;
  }

  function showLogin(message = '') {
    unlocked = false;
    $('s-editor').hidden = true;
    $('s-login').hidden = false;
    $('s-login-status').textContent = message;
  }

  function showEditor(status) {
    unlocked = true;
    $('s-login').hidden = true;
    $('s-editor').hidden = false;
    $('s-pin').value = '';
    clearStaleErrors();
    renderStatus(status);
  }

  async function restoreSession() {
    if (!token) return;
    try {
      const status = await call('/api/status', { signal: AbortSignal.timeout(5000) });
      if (status.ok && token) showEditor(status);
      else if (token) showLogin(status.error || 'Could not open the editor.');
    } catch {
      api = null;
      showLogin('The editor is offline. Try opening Admin again when it reconnects.');
    }
  }

  async function openAdmin(focus = false) {
    if (!window.isSecureContext) {
      location.assign('https://mayakimusic.com/#studio');
      return;
    }
    $('s-admin-body').hidden = false;
    $('s-admin').setAttribute('aria-expanded', 'true');
    try { sessionStorage.setItem(OPEN_KEY, '1'); } catch { /* private mode */ }
    if (unlocked) return refreshStatus();
    showLogin(token ? 'Checking your sign-in…' : '');
    await restoreSession();
    if (focus && !unlocked) $('s-pin').focus();
  }

  async function unlock() {
    if (!window.isSecureContext || $('s-admin-body').hidden || $('s-unlock').disabled) return;
    const field = $('s-pin');
    $('s-unlock').disabled = true;
    $('s-login-status').textContent = '';
    try {
      const result = await call('/api/login', {
        method: 'POST',
        body: JSON.stringify({ pin: field.value }),
        signal: AbortSignal.timeout(10000),
      });
      if (!result.ok) {
        $('s-login-status').textContent = result.error;
        field.select();
        return;
      }
      field.value = '';
      rememberSession(result.token, result.maxAge);
      await restoreSession();
      if (unlocked) $('s-input').focus();
    } catch {
      api = null;
      showLogin('The editor is offline. Try again in a moment.');
    } finally {
      $('s-unlock').disabled = false;
    }
  }

  async function signOut() {
    $('s-sign-out').disabled = true;
    try { await call('/api/logout', { method: 'POST', signal: AbortSignal.timeout(5000) }); }
    catch { /* Clear this browser's cookie even if the editor is unreachable. */ }
    rememberSession('', 0);
    out().textContent = '';
    $('s-input').value = '';
    $('s-tray').textContent = '';
    $('s-connect').textContent = '';
    $('s-connect').hidden = true;
    freshNext = true;
    pendingUndo = null;
    try { sessionStorage.removeItem(UNDO_KEY); } catch { /* private mode */ }
    saveTranscript();
    saveDraft('');
    showLogin('Signed out of this browser.');
    $('s-sign-out').disabled = false;
    $('s-pin').focus();
  }

  /* ------------------------------------------------------------ the run */

  async function send(prompt, { fresh = false } = {}) {
    if (busy || !unlocked) return;
    setBusy(true);
    api ||= await discoverApi();
    if (!api) {
      setBusy(false);
      setState('bad', 'editor offline');
      errorBox('Editor offline', 'Your message is still in the box. Try again when the editor reconnects.');
      return;
    }

    const input = $('s-input');
    saveDraft(prompt);
    input.value = '';
    input.style.height = 'auto';
    setState('busy', 'working…');
    line('say', '›', prompt);
    const thinking = line('tool', '⋯', 'thinking…');
    progress(6, 'Thinking…');

    const controller = new AbortController();
    let idleTimer;
    const resetTimer = (wait) => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), wait);
    };
    const decoder = new TextDecoder();
    let buf = '';
    let sawText = false;
    let sawResult = false;
    let completed = false;

    const handle = (ev) => {
      switch (ev.type) {
        case 'text':
          if (!sawText) { thinking.remove(); sawText = true; }
          line('say', '', ev.text.trim());
          break;
        case 'tool':
          progress(Math.min(60, 12 + Math.random() * 8 + 20), 'Editing…');
          line('tool', '✎', ev.path ? `${ev.name} ${ev.path}` : ev.name);
          break;
        case 'blocked':
          line('blocked', '🛡', ev.reason || 'Blocked');
          break;
        case 'nochange':
          line('tool', '·', ev.message);
          break;
        case 'error':
          thinking.remove();
          errorBox(ev.message || 'Something went wrong', ev.hint, ev.detail);
          break;
        case 'publish':
          if (ev.phase === 'publishing') progress(70, 'Publishing…');
          else if (ev.phase === 'repaired') line('blocked', '🛡', ev.note);
          else if (ev.phase === 'building') {
            progress(70 + (ev.percent || 0) * 0.28, 'Publishing to the web…',
              ev.etaSec ? `about ${ev.etaSec}s left` : `${ev.elapsedSec}s`);
          } else if (ev.phase === 'live') {
            progress(100, 'Live — reloading…');
          }
          break;
        case 'finished':
          sawResult = true;
          completed = ev.ok === true;
          if (ev.ok && ev.reload) {
            progress(100, 'Live — reloading…');
            line('ok', '✓', 'Published. Reloading the page…');
            setTimeout(() => location.reload(), 1200);
          } else if (ev.ok && ev.published) {
            hideProgress();
            line('ok', '✓', 'Published, but the site is taking a while to update. Reload in a minute.');
            setState('ok', 'connected');
          } else if (ev.ok) {
            hideProgress();
            line('ok', '✓', 'Done.');
            setState('ok', 'connected');
          } else {
            hideProgress();
            setState('ok', 'connected');
          }
          break;
        default: break;
      }
    };

    try {
      resetTimer(20000);
      const res = await request('/api/agent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, fresh }),
        signal: controller.signal,
      });
      if (!res.ok || !res.headers.get('content-type')?.startsWith('text/event-stream') || !res.body) {
        const data = await res.json().catch(() => ({}));
        if (!data.error) api = null;
        errorBox(data.error || 'The editor did not accept the request.', data.hint);
        return;
      }

      const reader = res.body.getReader();
      for (;;) {
        resetTimer(60000);
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          for (const l of chunk.split('\n')) {
            if (!l.startsWith('data: ')) continue;
            try { handle(JSON.parse(l.slice(6))); } catch { /* ignore partial */ }
          }
        }
      }
      if (!sawResult) throw new Error('Editor response ended before completion');
    } catch {
      if (!sawResult) {
        api = null;
        errorBox('The connection to the editor was interrupted',
          'Your message is still in the box. Check the page for changes before sending it again.');
      }
    } finally {
      clearTimeout(idleTimer);
      if (completed) {
        freshNext = false;
        saveDraft(input.value);
      }
      else if (!input.value) {
        input.value = prompt;
        input.dispatchEvent(new Event('input'));
      }
      hideProgress();
      setBusy(false);
      thinking.remove();
      refreshStatus();
    }
  }

  async function undo() {
    if (busy || remoteBusy || !unlocked) return;
    setBusy(true);
    pendingUndo ||= { requestId: crypto.randomUUID(), target: undoInfo?.target || null };
    try { sessionStorage.setItem(UNDO_KEY, JSON.stringify(pendingUndo)); } catch { /* private mode */ }
    line('tool', '⋯', 'Undoing…');
    progress(5, 'Restoring the previous edit…');
    const clearPending = () => {
      pendingUndo = null;
      try { sessionStorage.removeItem(UNDO_KEY); } catch { /* private mode */ }
    };
    let finished = false;
    try {
      const response = await request('/api/undo', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...pendingUndo, stream: true }), signal: AbortSignal.timeout(420000),
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        const result = await response.json().catch(() => ({}));
        if (!result.undoApplied) clearPending();
        if (result.ok) line('tool', '·', result.message || 'There are no more edits to undo.');
        else errorBox('Could not undo that edit', result.error || result.reason || 'The editor could not complete Undo. Try again.');
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const record = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          for (const row of record.split('\n')) {
            if (!row.startsWith('data: ')) continue;
            const event = JSON.parse(row.slice(6));
            if (event.type === 'publish') progress(10 + (event.percent || 0) * 0.9, 'Publishing the restored page…');
            if (event.type !== 'finished') continue;
            finished = true;
            if (!event.ok) {
              errorBox('Undo was saved; publishing needs another try', event.error, event.detail);
              continue;
            }
            clearPending();
            freshNext = true;
            line('ok', '✓', event.live ? `Undid: ${event.undone}. Reloading…` : `Undid: ${event.undone}. Saved; the public site may still be updating.`);
            if (event.live) setTimeout(() => location.reload(), 1200);
          }
        }
      }
      if (!finished) throw new Error('Undo response ended before completion');
    } catch (err) {
      errorBox('The Undo connection was interrupted', 'Press Undo again to check the same request safely. It will not undo an extra edit.', String(err));
    } finally {
      hideProgress(); setBusy(false); refreshStatus();
    }
  }

  /* ---------------------------------------------------------- materials */

  function renderMaterials(items) {
    const tray = $('s-tray');
    tray.textContent = '';
    $('s-empty').hidden = items.length > 0;
    const total = items.reduce((a, b) => a + b.bytes, 0);
    $('s-mat-label').textContent = items.length
      ? `Unsorted materials — ${items.length} file${items.length === 1 ? '' : 's'} · ${fmtBytes(total)}`
      : 'Unsorted materials';

    for (const m of items) {
      const item = el('div', 's-item');
      const thumb = el('div', 's-thumb');
      if (m.kind === 'image') {
        const img = el('img');
        img.src = `${m.path}?cb=${encodeURIComponent(m.modified)}`;
        img.alt = m.name;
        img.loading = 'lazy';
        thumb.append(img);
      } else {
        thumb.textContent = m.kind === 'video' ? '🎬' : '🎵';
      }

      const del = el('button', 's-del', '×');
      del.type = 'button';
      del.title = `Delete ${m.name}`;
      del.onclick = async () => {
        if (!confirm(`Delete ${m.name}?`)) return;
        try {
          const r = await call('/api/materials/' + encodeURIComponent(m.name), { method: 'DELETE' });
          renderMaterials(r.materials || []);
        } catch (err) { errorBox('Could not delete that file', String(err)); }
      };
      thumb.append(del);

      // The filename under the thumbnail is how she refers to it in a prompt.
      const name = el('button', 's-name', m.name);
      name.type = 'button';
      name.title = 'Click to copy the filename';
      name.onclick = async () => {
        try {
          await navigator.clipboard.writeText(m.name);
          const old = name.textContent;
          name.textContent = 'copied!';
          setTimeout(() => { name.textContent = old; }, 900);
        } catch {
          $('s-input').value = ($('s-input').value + ' ' + m.name).trim();
          $('s-input').focus();
        }
      };

      item.append(thumb, name, el('div', 's-size', fmtBytes(m.bytes)));
      tray.append(item);
    }
  }

  async function upload(files) {
    const list = [...files];
    if (!list.length || !unlocked || busy || remoteBusy) return;

    const fd = new FormData();
    for (const f of list) fd.append('files', f, f.name);

    $('s-upbar').hidden = false;
    $('s-upbar').firstElementChild.style.width = '15%';

    try {
      const res = await request('/api/materials', { method: 'POST', body: fd });
      $('s-upbar').firstElementChild.style.width = '100%';
      const data = await res.json().catch(() => ({}));

      for (const s of data.saved || []) line('ok', '↑', `Uploaded ${s.name}`);
      for (const r of data.rejected || []) errorBox(`Couldn't add ${r.name}`, r.reason);
      if (data.materials) renderMaterials(data.materials);
      if (!data.saved?.length && !data.rejected?.length) {
        errorBox('Nothing was uploaded', data.error || 'The files did not come through.');
      }
    } catch (err) {
      errorBox('Upload failed', 'The editor could not be reached, or the file was too big to send.', String(err));
    } finally {
      setTimeout(() => { $('s-upbar').hidden = true; $('s-upbar').firstElementChild.style.width = '0%'; }, 600);
    }
  }

  function picker(accept) {
    const input = el('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = accept;
    input.onchange = () => upload(input.files);
    input.click();
  }

  /* -------------------------------------------------------- connectors */

  function renderInstagram(s) {
    if (!s?.connected) return;
    if (s.expired) errorBox('Instagram token expired', 'Generate a new one in the Meta dashboard and paste it in again.');
    else if (s.expiringSoon) line('blocked', '⚠', `Instagram token expires in ${s.daysLeft} days.`);
  }

  function showConnectPanel(html) {
    const p = $('s-connect');
    p.hidden = false;
    p.innerHTML = html;
    p.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function instagramFlow() {
    let s;
    try { s = (await call('/api/status')).instagram; }
    catch { errorBox('Editor offline', 'Cannot reach the PC to check Instagram.'); return; }

    if (s?.connected && !s.expired) {
      line('tool', '⋯', 'Importing from Instagram…');
      const r = await call('/api/instagram/import', { method: 'POST' });
      if (!r.ok) { errorBox('Instagram import failed', r.error); return; }
      for (const f of r.saved || []) line('ok', '↑', `Imported ${f.name}`);
      if (!r.saved?.length) line('tool', '·', 'No new media found.');
      for (const k of r.skipped || []) line('blocked', '⚠', k.reason);
      refreshStatus();
      return;
    }

    const setup = s?.setup;
    showConnectPanel(`
      <strong>Connect Instagram</strong>
      <div>${setup?.heading || ''}</div>
      <div style="margin-top:.5rem"><b>1. Switch the account to Creator</b><ol>${
        (setup?.account || []).map((x) => `<li>${x}</li>`).join('')}</ol></div>
      <div style="margin-top:.5rem"><b>2. Create the free Meta app</b><ol>${
        (setup?.app || []).map((x) => `<li>${x}</li>`).join('')}</ol></div>
      <div style="margin-top:.5rem;color:var(--s-warn)">${setup?.warning || ''}</div>
      <input class="s-token" id="s-token" placeholder="Paste the access token here" autocomplete="off">
      <button class="s-btn primary" id="s-token-save" type="button" style="margin-top:.5rem">Connect</button>`);

    $('s-token-save').onclick = async () => {
      const r = await call('/api/instagram/token', {
        method: 'POST', body: JSON.stringify({ token: $('s-token').value }),
      });
      if (r.ok) {
        $('s-connect').hidden = true;
        line('ok', '✓', `Instagram connected as @${r.username}. Press Import again to pull your media.`);
      } else {
        errorBox(r.error, r.hint);
      }
    };
  }

  async function youtubeFlow() {
    line('tool', '⋯', 'Importing from YouTube…');
    let r;
    try { r = await call('/api/youtube', { method: 'POST', body: JSON.stringify({ handle: '@mayakimusic' }) }); }
    catch (err) { errorBox('Editor offline', String(err)); return; }

    if (!r.ok) { errorBox('YouTube import failed', r.error); return; }
    line('ok', '✓', `Found ${r.count} video${r.count === 1 ? '' : 's'}; thumbnails saved to materials.`);
    line('blocked', 'ℹ', r.note);
    refreshStatus();
  }

  /* ------------------------------------------------------------- wiring */

  function wire() {
    $('s-admin').onclick = () => {
      if ($('s-admin-body').hidden) openAdmin(true);
      else {
        $('s-admin-body').hidden = true;
        $('s-admin').setAttribute('aria-expanded', 'false');
        try { sessionStorage.removeItem(OPEN_KEY); } catch { /* private mode */ }
      }
    };
    $('s-login').onsubmit = (event) => { event.preventDefault(); unlock(); };
    $('s-sign-out').onclick = signOut;

    for (const s of SUGGESTIONS) {
      const chip = el('button', 's-chip', s);
      chip.type = 'button';
      chip.onclick = () => { $('s-input').value = s; $('s-input').focus(); };
      $('s-chips').append(chip);
    }

    $('s-form').onsubmit = (e) => {
      e.preventDefault();
      const v = $('s-input').value.trim();
      if (!v) return;
      send(v, { fresh: freshNext });
    };

    // Enter sends, shift+enter makes a new line. Textarea grows with content.
    $('s-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('s-form').requestSubmit(); }
    });
    $('s-input').addEventListener('input', function () {
      saveDraft(this.value);
      this.style.height = 'auto';
      this.style.height = Math.min(200, this.scrollHeight) + 'px';
    });

    $('s-stop').onclick = () => call('/api/stop', { method: 'POST', signal: AbortSignal.timeout(5000) })
      .catch(() => errorBox('Could not reach the editor to stop the command.'));
    $('s-fresh').onclick = () => {
      out().textContent = '';
      saveTranscript();
      line('tool', '·', 'Started a fresh conversation.');
      freshNext = true;
    };
    $('s-undo').onclick = undo;
    $('s-history').onclick = async () => {
      try {
        const r = await call('/api/history');
        line('tool', '·', 'Recent changes:');
        for (const h of (r.history || []).slice(0, 10)) {
          line('tool', h.studio ? '✎' : '·', `${new Date(h.date).toLocaleString()} — ${h.message}`);
        }
      } catch (err) { errorBox('Could not load history', String(err)); }
    };

    $('s-up-photo').onclick = () => picker('image/*');
    $('s-up-video').onclick = () => picker('video/*');
    $('s-up-audio').onclick = () => picker('audio/*');
    $('s-ig').onclick = () => instagramFlow();
    $('s-yt').onclick = () => youtubeFlow();

    const drop = $('s-drop');
    for (const ev of ['dragenter', 'dragover']) {
      drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
    }
    for (const ev of ['dragleave', 'drop']) {
      drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
    }
    drop.addEventListener('drop', (e) => upload(e.dataTransfer.files));
    window.addEventListener('paste', (e) => {
      if (!unlocked || $('s-admin-body').hidden) return;
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) upload(files);
    });

    // A broken panel must say so rather than just sitting there.
    window.addEventListener('error', (e) => {
      if (root.contains(e.target) || String(e.filename || '').includes('admin.js')) {
        errorBox('The editor panel hit an error', e.message, `${e.filename}:${e.lineno}`);
      }
    });
  }

  /* --------------------------------------------------------------- boot */

  function boot() {
    document.body.append(root);
    restoreTranscript();
    wire();
    try {
      const draft = sessionStorage.getItem(DRAFT_KEY);
      if (draft) {
        $('s-input').value = draft;
        $('s-input').dispatchEvent(new Event('input'));
      }
      if (window.isSecureContext && (sessionStorage.getItem(OPEN_KEY) === '1' || location.hash === '#studio')) {
        openAdmin();
      }
    } catch { /* private mode */ }

    setInterval(refreshStatus, 20000);
    window.addEventListener('online', refreshStatus);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
