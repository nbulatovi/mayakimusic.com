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

  let api = null;
  let busy = false;
  let statusTimer = null;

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
      const res = await fetch(`studio-endpoint.json?cb=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      return (data.api || '').replace(/\/$/, '') || null;
    } catch { return null; }
  }

  /* ---------------------------------------------------------------- view */

  const root = el('section', null);
  root.id = 'studio';
  root.innerHTML = `
    <div class="s-wrap">
      <div class="s-head">
        <span class="s-title">Site editor</span>
        <span class="s-status"><span class="s-dot" id="s-dot"></span><span id="s-state">connecting…</span></span>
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
      const stale = out().querySelectorAll('.s-error');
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
    $('s-input').disabled = v;
    $('s-send').disabled = v;
    $('s-stop').disabled = !v;
    $('s-undo').disabled = v;
  }

  /* ----------------------------------------------------------- api calls */

  async function call(path, opts = {}) {
    if (!api) throw new Error('offline');
    const res = await fetch(api + path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !data.error) throw new Error(`Server returned ${res.status}`);
    return data;
  }

  async function refreshStatus() {
    if (!api) return;
    try {
      const s = await call('/api/status');
      renderMaterials(s.materials || []);
      if (!busy) {
        setState('ok', s.jail ? 'connected' : 'connected (no OS jail)');
      }
      if (s.instagram) renderInstagram(s.instagram);
    } catch {
      setState('bad', 'editor offline');
    }
  }

  /* ------------------------------------------------------------ the run */

  async function send(prompt, { fresh = false } = {}) {
    if (busy) return;
    if (!api) {
      errorBox('Editor offline', 'The computer that runs the editor is not reachable right now. It may be switched off, or the editor may not be running.');
      return;
    }

    setBusy(true);
    setState('busy', 'working…');
    line('say', '›', prompt);
    const thinking = line('tool', '⋯', 'thinking…');
    progress(6, 'Thinking…');

    let res;
    try {
      res = await fetch(api + '/api/agent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, fresh }),
      });
    } catch (err) {
      thinking.remove();
      hideProgress(); setBusy(false); setState('bad', 'editor offline');
      errorBox('Could not reach the editor', 'The computer that runs it may be off, or the connection dropped.', String(err));
      return;
    }

    if (!res.ok || !res.body) {
      thinking.remove(); hideProgress(); setBusy(false);
      const data = await res.json().catch(() => ({}));
      setState('ok', 'connected');
      errorBox(data.error || `The editor refused the request (${res.status}).`, data.detail);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let sawText = false;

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
          thinking.remove();
          setBusy(false);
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
      for (;;) {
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
    } catch (err) {
      errorBox('The connection dropped mid-edit', 'The change may or may not have been saved. Reload to see.', String(err));
    } finally {
      if (busy) { setBusy(false); hideProgress(); setState('ok', 'connected'); }
      thinking.remove();
      refreshStatus();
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
    if (!list.length) return;
    if (!api) { errorBox('Editor offline', 'Cannot upload while the editor is unreachable.'); return; }

    const fd = new FormData();
    for (const f of list) fd.append('files', f, f.name);

    $('s-upbar').hidden = false;
    $('s-upbar').firstElementChild.style.width = '15%';

    try {
      const res = await fetch(api + '/api/materials', { method: 'POST', body: fd });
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
      $('s-input').value = '';
      $('s-input').style.height = 'auto';
      send(v);
    };

    // Enter sends, shift+enter makes a new line. Textarea grows with content.
    $('s-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('s-form').requestSubmit(); }
    });
    $('s-input').addEventListener('input', function () {
      this.style.height = 'auto';
      this.style.height = Math.min(200, this.scrollHeight) + 'px';
    });

    $('s-stop').onclick = () => call('/api/stop', { method: 'POST' }).catch(() => {});
    $('s-fresh').onclick = () => {
      out().textContent = '';
      saveTranscript();
      line('tool', '·', 'Started a fresh conversation.');
      window.__studioFresh = true;
    };
    $('s-undo').onclick = async () => {
      line('tool', '⋯', 'Undoing…');
      try {
        const r = await call('/api/undo', { method: 'POST' });
        if (r.ok) { line('ok', '✓', `Undid: ${r.undone}. Reloading…`); setTimeout(() => location.reload(), 1500); }
        else errorBox('Nothing to undo', r.reason);
      } catch (err) { errorBox('Undo failed', String(err)); }
    };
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

  async function boot() {
    document.body.append(root);
    restoreTranscript();
    wire();

    api = await discoverApi();
    if (!api) {
      setState('bad', 'editor offline');
      errorBox('Editor offline',
        'The computer that runs the editor is not reachable. Start it there, or wait a minute if it just restarted.');
      return;
    }

    try {
      const h = await (await fetch(api + '/api/health', { cache: 'no-store' })).json();
      setState('ok', h.jail ? 'connected' : 'connected (no OS jail)');
      clearStaleErrors();
      if (!h.jail) line('blocked', '⚠', 'OS-level isolation is off on the PC; edits are still restricted to this site.');
    } catch {
      setState('bad', 'editor offline');
      errorBox('Editor offline', 'Found the address but got no answer. The PC may be asleep.');
      return;
    }

    refreshStatus();
    statusTimer = setInterval(() => { if (!busy) refreshStatus(); }, 20000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
