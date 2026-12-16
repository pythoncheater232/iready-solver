// i-Ready adapter: dashboard -> lesson player (iframe) -> question extraction -> generic actions.
const { connectPage, connectTarget, createTarget, flattenFrames, targets } = require('../engine/cdp');

const PLAYER_RE = /cdn\.i-ready\.com\/(digit|instruction)|universal-app/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs inside the lesson iframe (isolated world). Returns a layout-agnostic map.
const SCREEN_EXPR = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const txt = (el) => {
    let t = el.innerText || el.textContent || '';
    if (!t.trim() && el.labels && el.labels[0]) t = el.labels[0].innerText || el.labels[0].textContent || '';
    return t.replace(/\\s+/g, ' ').trim().slice(0, 160);
  };
  const rect = (el) => { const r = el.getBoundingClientRect(); return {
    x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };

  const SEL = [
    '[role=combobox]','[role=radio]','[role=checkbox]','[role=option]','[role=button]',
    '[role=textbox]','[role=slider]','[role=spinbutton]','[role=tab]','[role=dialog]',
    'input','textarea','select','button','a[href]','[draggable=true]','[contenteditable=true]','[data-dex-id]','[id*="dropzone"]','[class*="dropzone"]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  const dropzones = Array.from(document.querySelectorAll('[id*="dropzone"],[class*="dropzone"]'));
  const seen = new Set();
  const controls = [];
  for (const el of document.querySelectorAll(SEL)) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (!vis(el)) continue;
    // Never offer lesson-exit/idle controls to the model: one wrong click
    // leaves the lesson. The idle prompt is handled programmatically.
    // The lesson menu only opens the Settings modal, which covers the
    // question and blocks every click, so it is never a useful target.
    if (el.id === 'leave-lesson-button' || el.id === 'top-bar-close-button'
      || el.id === 'keep-working-button' || el.id === 'menu-btn') continue;
    const rr = el.getBoundingClientRect();
    if (rr.x < -60 || rr.y < -60 || rr.x > window.innerWidth + 400 || rr.y > window.innerHeight + 400) continue;
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const id = el.id || null;
    // Math boxes are containers: the real editable input is nested and is
    // disabled until the box is activated. Read the *live* input value, not
    // a stale aria-label, so the model never answers from an old value.
    const inner = (el.matches && el.matches('input,textarea'))
      ? el
      : (el.querySelector ? el.querySelector('input,textarea,[contenteditable="true"]') : null);
    // The editable input can be a *sibling* of the element carrying the id
    // (i-Ready's entry box wraps an input and a math-field overlay). Fall
    // back to the input at the same screen position.
    let live = inner;
    if (!live) {
      const q = el.getBoundingClientRect();
      const cx = q.x + q.width / 2, cy = q.y + q.height / 2;
      live = Array.from(document.querySelectorAll('input,textarea,[contenteditable="true"]')).find((i) => {
        const r = i.getBoundingClientRect();
        return Math.abs(r.x + r.width / 2 - cx) < 10 && Math.abs(r.y + r.height / 2 - cy) < 10;
      }) || null;
    }
    const liveValue = live && live.value !== undefined ? String(live.value).slice(0, 60)
      : (el.value !== undefined ? String(el.value).slice(0, 60) : undefined);
    const c = {
      id, role, tag: el.tagName.toLowerCase(), ...rect(el),
      text: txt(el).slice(0, 120) || undefined,
      aria: el.getAttribute('aria-label') || undefined,
      name: el.getAttribute('name') || undefined,
      type: el.getAttribute('type') || undefined,
      value: liveValue,
      empty: liveValue === '' || undefined,
      disabled: (el.disabled === true || (live && live.disabled === true)
        || el.getAttribute('aria-disabled') === 'true') || undefined,
      checked: el.getAttribute('aria-checked') || undefined,
      expanded: el.getAttribute('aria-expanded') || undefined,
      draggable: (el.draggable === true || el.getAttribute('draggable') === 'true'
        || /draggable-card|tilebank-card-container/.test(String(el.className || ''))) || undefined,
      inDropzone: dropzones.some((dz) => dz === el || dz.contains(el)) || undefined,
      // Tile-bank placement (sort tiles into titled bins): tray tiles still
      // need moving; tiles already inside a Bin are placed.
      inTray: (el.closest && el.closest('[aria-label="Draggable cards tray"]')) ? true : undefined,
      inBin: (el.closest && el.closest('[aria-label^="Bin "]')) ? true : undefined,
    };
    if (role === 'combobox' && id) {
      const lb = document.getElementById('listbox-' + id.split('combobox-')[1]);
      if (lb) c.options = Array.from(lb.querySelectorAll('[role=option]')).map((o) => txt(o)).filter(Boolean);
    }
    controls.push(c);
  }

  // Tile-bank bins (sort a tray tile into a titled bin): surface each bin
  // as a control so the model/planner can drag onto it. The group rect is
  // only the header strip, so extend the height into the bin body — the
  // rect center then lands inside the drop area.
  for (const g of document.querySelectorAll('[aria-label^="Bin "]')) {
    if (!vis(g)) continue;
    const r = g.getBoundingClientRect();
    const header = g.querySelector('[class*="bucketHeader"]');
    controls.push({
      id: null, role: 'group', tag: 'div',
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
      h: Math.round(Math.max(r.height, 150)),
      text: header ? txt(header).slice(0, 80) : undefined,
      aria: g.getAttribute('aria-label'),
      dropzone: true,
    });
  }

  const docText = ((document.body && document.body.innerText) || '')
    .split('\\n').map((s) => s.trim()).filter(Boolean).join('\\n');

  const math = Array.from(document.querySelectorAll('mjx-assistive-mml'))
    .map((m) => m.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 40);

  const fb = (sel) => Array.from(document.querySelectorAll(sel)).some(vis);
  const modalIds = ['settingsPanel-modal', 'ayst-modal'];
  const hasModal = modalIds.some((id) => { const m = document.getElementById(id); return Boolean(m && vis(m)); })
    || Array.from(document.querySelectorAll('.ReactModal__Overlay,[aria-modal="true"]'))
      .some((m) => vis(m) && !/lesson-start|resume/i.test(m.id || ''));

  return {
    url: location.href,
    text: docText.slice(0, 9000),
    math,
    controls: controls.slice(0, 220),
    hasModal,
    feedback: { correct: fb('.correct-feedback-icon'), incorrect: fb('.incorrect-feedback-icon') },
    hasCheck: Array.from(document.querySelectorAll('button,[role=button]'))
      .some((b) => /check answer|submit|check|done/i.test((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')) && vis(b)),
  };
})()`;

// Close a modal that covers the question (Settings panel, generic React
// modal). Only safe cancel/close controls are used: never GO/NEXT/leave.
const MODAL_EXPR = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
  const label = (b) => (((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim());
  const safe = (b) => /^(cancel|close|×|x)$/i.test(label(b)) || /cancel|close/i.test(b.getAttribute('aria-label') || '');
  const settings = document.getElementById('settingsPanel-modal');
  if (settings && vis(settings)) {
    const b = Array.from(settings.querySelectorAll('button,[role=button]')).find(safe);
    if (b) { b.click(); return { clicked: true, what: 'settings' }; }
    return { clicked: false, what: 'settings' };
  }
  for (const ov of document.querySelectorAll('.ReactModal__Overlay,[aria-modal="true"]')) {
    if (!vis(ov)) continue;
    const clue = (ov.id || '') + ' ' + String(ov.className || '') + ' ' + (ov.innerText || '');
    if (/lesson-start|resume|are you still there|lesson complete|section complete/i.test(clue)) continue;
    const b = Array.from(ov.querySelectorAll('button,[role=button]')).find(safe);
    if (b) { b.click(); return { clicked: true, what: 'modal' }; }
  }
  return { clicked: false };
})()`;

// Shared page-side helper: find the real editable input behind a control.
// i-Ready often renders the textbox and its <input> as siblings at the same
// rect, so querySelector alone misses it.
const FIND_INPUT_FN = `(node) => {
  if (!node) return null;
  if (node.matches && node.matches('input,textarea,[contenteditable="true"]')) return node;
  const own = node.querySelector && node.querySelector('input,textarea,[contenteditable="true"]');
  if (own) return own;
  const r = node.getBoundingClientRect();
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  const near = (i) => { const q = i.getBoundingClientRect();
    return Math.abs(q.x + q.width / 2 - cx) < 10 && Math.abs(q.y + q.height / 2 - cy) < 10; };
  return Array.from(document.querySelectorAll('input,textarea,[contenteditable="true"]')).find(near)
    || (node.parentElement ? node.parentElement.querySelector('input,textarea') : null);
}`;

// Cheap interactive-control count, used to pick the activity frame on
// generic sites (PowerUp/Lexia-style app iframes).
const COUNT_EXPR = `(() => {
  const els = document.querySelectorAll('button,input,select,textarea,a[href],[role=button],[role=radio],[role=option],[role=checkbox],[role=textbox],[role=combobox],[data-dex-id],[tabindex]:not([tabindex="-1"])');
  let n = 0;
  for (const el of els) {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05) n++;
  }
  return n;
})()`;

const OFFSET_EXPR = (needle) => `(() => {
  const f = Array.from(document.querySelectorAll('iframe')).find((x) => (x.src || '').includes(${JSON.stringify(needle)}));
  if (!f) return { x: 0, y: 0 };
  const r = f.getBoundingClientRect();
  const cs = getComputedStyle(f);
  return { x: r.x + (parseFloat(cs.borderLeftWidth) || 0), y: r.y + (parseFloat(cs.borderTopWidth) || 0) };
})()`;

/** Real reason from a CDP exception: "Uncaught" hides the actual message. */
/** Small edit-distance for matching miscopied element ids. */
function editDistance(a, b) {
  a = String(a); b = String(b);
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

function describeException(details) {
  const d = details && details.exception && details.exception.description;
  return (d ? String(d).split('\n')[0] : '') || (details && details.text) || 'page exception';
}

class IReady {
  constructor({ port = 9400 } = {}) {
    this.port = port;
    this.cdp = null;
    this.target = null;
    this.offset = { x: 0, y: 0 };
  }

  async connect(targetId, pageMatch) {
    let chosen = targetId;
    if (!chosen) {
      // Prefer a lesson tab over a stray login tab when several are open.
      try {
        const pages = (await targets(this.port)).filter((t) => t.type === 'page' && /i-ready/i.test(t.url));
        const lesson = pages.find((t) => /lesson/i.test(t.title || ''))
          || pages.find((t) => !/\/login\?/.test(t.url))
          || null;
        if (lesson) chosen = lesson.id;
      } catch (e) { /* fall back to first matching page */ }
    }
    if (chosen) {
      // A remembered Clever portal tab is stale once the tile click opened
      // i-Ready in its own tab: prefer that i-Ready tab over the portal.
      try {
        const all = await targets(this.port);
        const cur = all.find((t) => t.id === chosen);
        if (cur && /clever\.com/i.test(cur.url)) {
          const ir = all.filter((t) => t.type === 'page' && /i-ready\.com/i.test(t.url));
          const pick = ir.find((t) => /lesson/i.test(t.title || ''))
            || ir.find((t) => !/\/login\?/.test(t.url))
            || ir[0] || null;
          if (pick) chosen = pick.id;
        }
      } catch (e) { /* keep remembered tab */ }
    }
    if (chosen) {
      // A remembered tab may have been discarded or wedged since: probe it
      // and fall back to scanning for a live page instead of hanging.
      try {
        const got = await connectTarget(this.port, chosen);
        const r = await got.cdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true });
        if (r.result && r.result.value === 2) {
          this.cdp = got.cdp;
          this.target = got.target;
          return this;
        }
        got.cdp.close();
      } catch (e) { /* fall through to scan */ }
    }
    const match = pageMatch instanceof RegExp ? pageMatch : /i-ready|about:blank/;
    const { cdp, target } = await connectPage(this.port, match);
    this.cdp = cdp;
    this.target = target;
    return this;
  }

  /** Open a URL in a NEW tab and drive that tab. Navigating the i-Ready
   * lesson tab instead can wedge on its beforeunload guard. */
  async openNewTab(url) {
    const targetId = await createTarget(this.port, url);
    let lastErr = null;
    for (let i = 0; i < 15; i++) {
      try {
        const { cdp, target } = await connectTarget(this.port, targetId);
        if (this.cdp) this.cdp.close();
        this.cdp = cdp;
        this.target = target;
        break;
      } catch (e) {
        lastErr = e;
        await sleep(700);
      }
    }
    if (!this.cdp || !this.target || this.target.id !== targetId) {
      throw lastErr || new Error('new tab never became responsive');
    }
    // Wait (bounded) for the initial navigation to commit.
    for (let i = 0; i < 20; i++) {
      try {
        const href = await this.mainEval('location.href');
        if (href && href.startsWith(url)) break;
      } catch (e) { /* still loading */ }
      await sleep(500);
    }
    await sleep(800);
    return this;
  }

  async mainEval(expression) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
    return r.result.value;
  }

  async frames() {
    const tree = await this.cdp.send('Page.getFrameTree');
    return flattenFrames(tree.frameTree);
  }

  async playerFrame() {
    const frames = await this.frames();
    return frames.find((f) => PLAYER_RE.test(f.url)) || null;
  }

  async playerContext() {
    const frame = await this.playerFrame();
    if (!frame) return null;
    const world = await this.cdp.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'agent' });
    return { frameId: frame.id, contextId: world.executionContextId };
  }

  /** Execution context of the frame holding the activity: the i-Ready
   * player when present, else the child frame with the most interactive
   * controls (PowerUp/Lexia-style app iframes), else null (main frame).
   * The chosen generic frame is cached; a stale frame re-probes once. */
  async activityContext() {
    let player = null;
    try { player = await this.playerContext(); } catch (e) { /* fall through */ }
    if (player) { this._actFrame = null; return { ...player, kind: 'player' }; }
    if (this._actFrame) {
      try {
        const world = await this.cdp.send('Page.createIsolatedWorld', { frameId: this._actFrame.id, worldName: 'agent' });
        return { frameId: this._actFrame.id, contextId: world.executionContextId, kind: 'frame', url: this._actFrame.url };
      } catch (e) { this._actFrame = null; /* re-probe below */ }
    }
    if (!this._actFrame && this._actMissAt && Date.now() - this._actMissAt < 3000) return null;
    let frames = [];
    try { frames = await this.frames(); } catch (e) { return null; }
    let best = null;
    for (const f of frames.slice(1)) { // frames[0] is the root (main) frame
      if (!f.id || /^about:blank$|^chrome/.test(f.url || '')) continue;
      try {
        const world = await this.cdp.send('Page.createIsolatedWorld', { frameId: f.id, worldName: 'agent' });
        const ctx = { frameId: f.id, contextId: world.executionContextId, kind: 'frame', url: f.url };
        const n = await this.frameEval(ctx, COUNT_EXPR).catch(() => 0);
        if (n > 0 && (!best || n > best.n)) best = { ...ctx, n };
      } catch (e) { /* frame gone */ }
    }
    if (best) { this._actFrame = { id: best.frameId, url: best.url }; this._actMissAt = 0; }
    else this._actMissAt = Date.now();
    return best;
  }

  /** Point this.offset at the iframe the activity context lives in. */
  async syncOffsetFor(ctx) {
    if (!ctx || ctx.kind === 'player') {
      this.offset = (await this.mainEval(OFFSET_EXPR('cdn.i-ready.com')).catch(() => null)) || { x: 0, y: 0 };
      return this.offset;
    }
    let off = null;
    if (ctx.url) off = await this.mainEval(OFFSET_EXPR(ctx.url)).catch(() => null);
    if (!off || (!off.x && !off.y)) {
      try { off = await this.mainEval(OFFSET_EXPR(new URL(ctx.url).origin)).catch(() => null); } catch (e) { /* keep {0,0} */ }
    }
    this.offset = off || { x: 0, y: 0 };
    return this.offset;
  }

  async frameEval(ctx, expression) {
    const r = await this.cdp.send('Runtime.evaluate', {
      expression, contextId: ctx.contextId, returnByValue: true, awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
    return r.result.value;
  }

  /** Evaluate in the activity frame (player/app iframe) when one exists,
   * else the main page. */
  async runIn(expression) {
    let ctx = null;
    try { ctx = await this.activityContext(); } catch (e) { /* no player frame */ }
    return ctx ? this.frameEval(ctx, expression) : this.mainEval(expression);
  }

  /** Offset of the player iframe inside the page, for coordinate mapping. */
  async syncOffset() {
    const off = await this.mainEval(OFFSET_EXPR('cdn.i-ready.com'));
    this.offset = off || { x: 0, y: 0 };
    return this.offset;
  }

  async readScreen() {
    const ctx = await this.activityContext();
    if (!ctx) {
      // No i-Ready player frame: treat the main frame as the screen, so any
      // page with ARIA controls is readable (site-neutral).
      const data = await this.mainEval(SCREEN_EXPR);
      return { scope: 'main', ...data };
    }
    await this.syncOffsetFor(ctx);
    const data = await this.frameEval(ctx, SCREEN_EXPR);
    return { scope: ctx.kind === 'player' ? 'player' : 'frame', ...data, offset: this.offset };
  }

  /** Screenshot of the whole viewport as base64 PNG. */
  async screenshot() {
    const shot = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
    return shot.data;
  }

  async click(x, y, { steps = 1 } = {}) {
    const px = x + this.offset.x;
    const py = y + this.offset.y;
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
    for (let i = 0; i < steps; i++) {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', buttons: 1, clickCount: 1 });
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', buttons: 0, clickCount: 1 });
      if (steps > 1) await sleep(80);
    }
  }

  async drag(from, to, { duration = 700, steps = 18 } = {}) {
    // Clamp: a garbled/salvaged plan must never stall the loop for minutes.
    duration = Math.max(100, Math.min(Number(duration) || 700, 5000));
    steps = Math.max(2, Math.min(Number(steps) || 18, 40));
    const fx = from.x + this.offset.x;
    const fy = from.y + this.offset.y;
    const tx = to.x + this.offset.x;
    const ty = to.y + this.offset.y;
    const pause = Math.max(10, Math.round(duration / steps));
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fx, y: fy });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(120);
    for (let i = 1; i <= steps; i++) {
      const x = Math.round(fx + ((tx - fx) * i) / steps);
      const y = Math.round(fy + ((ty - fy) * i) / steps);
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await sleep(pause);
    }
    // Dwell on the target so dropzones can highlight/accept before release.
    await sleep(350);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(300);
  }

  /**
   * Place a bank tile into a tile-builder dropzone N times. The bank tile
   * respawns after each placement (often with a suffixed id), so re-find
   * it on every iteration. Click-to-place first (works on i-Ready tile
   * ordering widgets); fall back to a drag if the dropzone text did not grow.
   */
  async placeTiles(text, times = 1) {
    const normT = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const wanted = normT(text).toLowerCase();
    const isDz = (c) => /dropzone|building area/i.test((c.id || '') + ' ' + (c.aria || ''));
    let placed = 0;
    const max = Math.max(1, Math.min(Number(times) || 1, 12));
    for (let n = 0; n < max; n++) {
      const screen = await this.readScreen();
      const dz = (screen.controls || []).find(isDz);
      const tile = (screen.controls || []).find((c) => !c.inDropzone && c.id
        && (normT(c.text).toLowerCase() === wanted
          || normT(c.aria).toLowerCase().replace(/^tile\s+/, '') === wanted
          || normT(c.aria).toLowerCase().includes(wanted)));
      if (!tile) break;
      const before = dz ? String(dz.text || '') : '';
      await this.clickControl(tile.id);
      await sleep(700);
      const now = await this.readScreen();
      const dz2 = (now.controls || []).find(isDz);
      if (dz2 && String(dz2.text || '').length > before.length) { placed++; continue; }
      if (dz) {
        await this.drag(
          { x: tile.x + Math.round(tile.w / 2), y: tile.y + Math.round(tile.h / 2) },
          { x: dz.x + dz.w - 24, y: dz.y + Math.round(dz.h / 2) },
          { duration: 1300, steps: 22 });
        await sleep(800);
        placed++;
      }
    }
    return placed;
  }

  async typeText(text) {
    let t = String(text);
    // i-Ready rejects numeric answers with thousand-separator commas
    // (160,000 is marked wrong; 160000 is accepted).
    if (/^[+-]?[0-9][0-9,]*(\.[0-9]+)?$/.test(t.trim())) t = t.replace(/,/g, '');
    await this.cdp.send('Input.insertText', { text: t });
    await sleep(80);
  }

  async pressKey(key) {
    const map = {
      Enter: 13, Tab: 9, Backspace: 8, Escape: 27, Space: 32,
      ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Delete: 46,
    };
    const code = map[key] || 0;
    const text = key === 'Enter' ? '\r' : key === 'Tab' ? '\t' : key === 'Space' ? ' ' : undefined;
    const keyName = key === 'Space' ? ' ' : key;
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, text });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    await sleep(80);
  }

  /** Select the whole focused field (Ctrl+A / Cmd+A). Inserting text after
   * this replaces the old value instead of appending to it. */
  async selectAll() {
    const modifiers = process.platform === 'darwin' ? 4 : 2;
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers });
    await sleep(40);
  }

  /** Live state of a control's real editable element (math boxes wrap one). */
  async fieldState(controlId) {
    return this.runIn(`(() => {
      const findInput = ${FIND_INPUT_FN};
      const el = document.getElementById(${JSON.stringify(controlId)});
      if (!el) return { found: false };
      const inp = findInput(el);
      if (!inp) return { found: true, editable: false };
      return { found: true, editable: true, value: inp.value, disabled: inp.disabled === true,
        focused: document.activeElement === inp, tag: inp.tagName };
    })()`);
  }

  /** Make an answer box editable. i-Ready math boxes keep their inner input
   * disabled until the box is clicked; a plain Input.insertText is ignored
   * while that is true. */
  async activateField(controlId) {
    let st = await this.fieldState(controlId).catch(() => null);
    if (!st || !st.found) return st;
    if (st.editable && !st.disabled && st.focused) return st;
    try { await this.clickControl(controlId); } catch (e) { /* DOM fallback below */ }
    await sleep(200);
    st = await this.fieldState(controlId).catch(() => st);
    if (st && st.editable && !st.disabled) {
      await this.runIn(`(() => {
        const findInput = ${FIND_INPUT_FN};
        const el = document.getElementById(${JSON.stringify(controlId)});
        const inp = el && findInput(el);
        if (inp) { try { inp.focus(); } catch (e) { } }
        return true;
      })()`).catch(() => {});
      return this.fieldState(controlId).catch(() => st);
    }
    await this.runIn(`(() => {
      const findInput = ${FIND_INPUT_FN};
      const el = document.getElementById(${JSON.stringify(controlId)});
      if (!el) return false;
      const inp = findInput(el);
      const target = inp || el;
      const r = target.getBoundingClientRect();
      const down = { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0, buttons: 1 };
      const up = Object.assign({}, down, { buttons: 0 });
      const fire = (type, opts) => { try {
        target.dispatchEvent(/pointer/.test(type) ? new PointerEvent(type, opts) : new MouseEvent(type, opts));
      } catch (e) { } };
      fire('pointerdown', down); fire('mousedown', down);
      fire('pointerup', up); fire('mouseup', up); fire('click', up);
      if (inp) { try { inp.focus(); } catch (e) { } }
      return true;
    })()`).catch(() => {});
    await sleep(250);
    return this.fieldState(controlId).catch(() => st);
  }

  /** Replace the focused field's value (select-all, delete, then insert). */
  async replaceText(text) {
    const wanted = text === undefined || text === null ? '' : String(text);
    await this.selectAll();
    await this.pressKey('Backspace');
    if (wanted) await this.typeText(wanted);
    await sleep(120);
    return wanted;
  }

  /** Widget fallback: drive the value through React's own input tracker. */
  async setFieldNative(controlId, value) {
    return this.runIn(`(() => {
      const findInput = ${FIND_INPUT_FN};
      const el = document.getElementById(${JSON.stringify(controlId)});
      if (!el) return false;
      const inp = findInput(el);
      if (!inp) return false;
      const proto = inp.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      try { desc && desc.set ? desc.set.call(inp, ${JSON.stringify(String(value))}) : (inp.value = ${JSON.stringify(String(value))}); }
      catch (e) { return false; }
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return inp.value;
    })()`);
  }

  /** Dismiss the idle prompt and any modal covering the question. Returns
   * true when something was closed. */
  async dismissModals() {
    let acted = false;
    try { if (await this.dismissIdle()) acted = true; } catch (e) { /* no prompt */ }
    const runModal = async (scope) => {
      try {
        if (scope === 'player') {
          const ctx = await this.activityContext();
          if (!ctx) return false;
          const res = await this.frameEval(ctx, MODAL_EXPR);
          if (res && res.clicked) { await sleep(700); return true; }
        } else {
          const res = await this.mainEval(MODAL_EXPR);
          if (res && res.clicked) { await sleep(700); return true; }
        }
      } catch (e) { /* try next scope */ }
      return false;
    };
    if (await runModal('player')) acted = true;
    else if (await runModal('main')) acted = true;
    return acted;
  }

  async scroll(dy, dx = 0) {
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: Math.round(600 + this.offset.x), y: Math.round(400 + this.offset.y), deltaX: dx, deltaY: dy,
    });
    await sleep(250);
  }

  /** Click an element by its control id (DOM id) using its current rect. */
  async clickControl(id) {
    if (['leave-lesson-button', 'top-bar-close-button', 'keep-working-button'].includes(id)) {
      throw new Error(`refusing to click ${id}`);
    }
    // Models sometimes pass a rectangle ("358,7,41,46") where a control id
    // belongs. That is still a usable click target: click its center.
    const asRect = String(id).match(/^\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*$/);
    if (asRect) {
      const x = Number(asRect[1]) + Math.round(Number(asRect[3]) / 2);
      const y = Number(asRect[2]) + Math.round(Number(asRect[4]) / 2);
      await this.click(x, y);
      await sleep(250);
      return { x, y, w: Number(asRect[3]), h: Number(asRect[4]) };
    }
    let ctx = null;
    try { ctx = await this.activityContext(); } catch (e) { /* no player frame */ }
    const run = ctx ? (e) => this.frameEval(ctx, e) : (e) => this.mainEval(e);
    let rect = await run(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), vw: window.innerWidth, vh: window.innerHeight };
    })()`);
    if (!rect) {
      // Models invent ids like "button-done" for controls that have no DOM
      // id (only an aria label). Fall back to clicking by that label.
      let label = String(id).trim();
      const quoted = label.match(/'([^']+)'|"([^"]+)"/);
      if (quoted) label = quoted[1] || quoted[2];
      else label = label.replace(/^(button|btn)\b/i, '').replace(/^\s*with\s+(aria|label|text)\b/i, '').replace(/[-_]+/g, ' ').trim();
      if (label && label.toLowerCase() !== String(id).toLowerCase()) {
        const hit = await this.findByText(label);
        if (hit) {
          await this.click(hit.x + Math.round(hit.w / 2), hit.y + Math.round(hit.h / 2));
          await sleep(250);
          return hit;
        }
      }
      // Models miscopy one character of long UUID ids (choice elements use
      // them). If exactly one live id is a near-match, click that instead.
      try {
        const ids = (await run(`Array.from(document.querySelectorAll('[id]')).map((e) => e.id).filter(Boolean)`)) || [];
        const near = ids.filter((cand) => cand !== String(id) && editDistance(cand, String(id)) <= 3);
        if (near.length === 1) return this.clickControl(near[0]);
      } catch (e) { /* fall through to the not-found error */ }
      throw new Error(`control ${id} not found`);
    }
    if (rect.x < 0 || rect.y < 0 || rect.x >= rect.vw || rect.y >= rect.vh) {
      // Below-fold/fixed-footer controls (e.g. feedback "Continue Activity")
      // cannot be reached by coordinate clicks: DOM-click instead.
      const clicked = await run(`(() => {
        const el = document.getElementById(${JSON.stringify(id)});
        if (!el) return false;
        try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* fixed-position: still click */ }
        el.click();
        return true;
      })()`);
      await sleep(350);
      if (clicked) return rect;
    }
    await this.click(rect.x + Math.round(rect.w / 2), rect.y + Math.round(rect.h / 2));
    await sleep(250);
    return rect;
  }

  /** Is this control a real dropdown, and what text does it show? */
  async choiceKind(controlId) {
    return this.runIn(`(() => {
      const el = document.getElementById(${JSON.stringify(controlId)});
      if (!el) return null;
      const role = (el.getAttribute('role') || '').toLowerCase();
      return {
        combobox: role === 'combobox' || el.tagName === 'SELECT',
        text: ((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()),
      };
    })()`);
  }

  /** Click the choice element whose text is the option (answer boxes are
   * role=presentation on i-Ready). Exact text match on the given control
   * first; otherwise the LAST exact match in the document (answered
   * questions above the live one reuse the same labels). */
  async clickChoice(controlId, optionText) {
    const norm = (s) => String(s || '').replace(/[×✕✖*·•]/g, 'x').replace(/\s+/g, ' ').trim().toLowerCase();
    const wanted = norm(String(optionText || '').replace(/,/g, ''));
    if (controlId) {
      const kind = await this.choiceKind(controlId).catch(() => null);
      if (kind && norm(kind.text.replace(/,/g, '')) === wanted) return this.clickControl(controlId);
    }
    const hit = await this.runIn(`(() => {
      const wanted = ${JSON.stringify(wanted)};
      const norm = (s) => String(s || '').replace(/[×✕✖*·•]/g, 'x').replace(/\\s+/g, ' ').trim().toLowerCase();
      const els = Array.from(document.querySelectorAll('button,[role=button],[role=presentation],[role=option],[role=radio],[role=checkbox]')).filter((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05
          && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
          && !/leave-lesson-button|top-bar-close-button|keep-working-button/.test(el.id || '');
      });
      const matches = els.filter((el) => {
        const t = norm((el.innerText || '').replace(/,/g, ''));
        const a = norm((el.getAttribute('aria-label') || '').replace(/,/g, ''));
        return t === wanted || a === wanted;
      });
      if (!matches.length) return null;
      const el = matches[matches.length - 1];
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    if (!hit) throw new Error(`no choice with text "${optionText}"`);
    await this.click(hit.x + Math.round(hit.w / 2), hit.y + Math.round(hit.h / 2));
    await sleep(250);
    return hit;
  }

  /** Open a combobox and click the option whose text matches. Idempotent:
   * if the combobox already shows the wanted value, do nothing. Polls for
   * the rendered options because the dropdown opens asynchronously. */
  async selectOption(controlId, optionText) {
    // Normalize multiplication glyphs: models often emit 'x' or '*' where
    // the page uses '×', which would otherwise never match.
    const norm = (s) => String(s || '').replace(/[×✕✖*·•]/g, 'x').replace(/\s+/g, ' ').trim().toLowerCase();
    const wanted = norm(optionText);
    const evalIn = async (expr) => {
      let ctx = null;
      try { ctx = await this.activityContext(); } catch (e) { /* main frame */ }
      return ctx ? this.frameEval(ctx, expr) : this.mainEval(expr);
    };
    const current = await evalIn(`(() => {
      const el = document.getElementById(${JSON.stringify(controlId)});
      return el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '';
    })()`);
    if (norm(current) === wanted) return current;
    await this.clickControl(controlId);
    let decoded = [];
    let option = null;
    for (let i = 0; i < 8 && !option; i++) {
      decoded = await evalIn(`(() => {
        const opts = Array.from(document.querySelectorAll('[role=option]')).filter((o) => {
          const r = o.getBoundingClientRect();
          const cs = getComputedStyle(o);
          return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
        });
        return opts.map((o) => { const r = o.getBoundingClientRect(); return {
          text: (o.innerText || '').replace(/\\s+/g, ' ').trim(),
          x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; });
      })()`);
      option = decoded.find((o) => norm(o.text) === wanted)
        || decoded.find((o) => norm(o.text).includes(wanted) || wanted.includes(norm(o.text)));
      if (!option) {
        await sleep(250);
        if (i === 3) { try { await this.clickControl(controlId); } catch (e) { /* keep polling */ } }
      }
    }
    if (!option) throw new Error(`option "${optionText}" not visible; saw: ${decoded.map((o) => o.text).join(' | ')}`);
    await this.click(option.x + Math.round(option.w / 2), option.y + Math.round(option.h / 2));
    await sleep(200);
    return option.text;
  }

  /** Type into a control, replacing whatever it already holds. Never append:
   * appending turned "1" then "4" into "14" in i-Ready's ones box and every
   * retry compounded the wrong answer. */
  async typeInto(controlId, text) {
    const wanted = text === undefined || text === null ? '' : String(text);
    if (controlId) {
      const st = await this.activateField(controlId);
      if (!st || !st.found) throw new Error(`control ${controlId} not found`);
      if (st.editable === false) throw new Error(`control ${controlId} has no editable field`);
    }
    await this.replaceText(wanted);
    let now = controlId ? await this.fieldState(controlId).catch(() => null) : null;
    if (controlId && now && now.editable && String(now.value) !== wanted) {
      // Keyboard input ignored (some widgets only accept their own keypad):
      // set the value through React's input tracker and fire input/change.
      await this.setFieldNative(controlId, wanted);
      now = await this.fieldState(controlId).catch(() => now);
    }
    if (controlId && now && now.editable && wanted && String(now.value) === '') {
      throw new Error(`typing into ${controlId} did not take`);
    }
    return now ? now.value : wanted;
  }

  /** Execute one model action. Unknown types throw, so the caller can report them. */
  /** Center point (frame coords) of an element by id, or null. */
  async controlCenter(controlId) {
    return this.runIn(`(() => {
      const el = document.getElementById(${JSON.stringify(controlId)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
  }

  /** Drop point inside the tile-bank bin whose header text matches:
   * header center is on the title strip; aim just below it into the bin. */
  async binPoint(headerText) {
    return this.runIn(`(() => {
      const wanted = ${JSON.stringify(String(headerText || '').replace(/\s+/g, ' ').trim().toLowerCase())};
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      let best = null;
      for (const el of document.querySelectorAll('[class*="bucketHeader"]')) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width <= 1 || r.height <= 1 || cs.visibility === 'hidden' || cs.display === 'none') continue;
        if (norm(el.innerText || el.textContent) !== wanted) continue;
        if (!best || r.width > best.w) best = r;
      }
      if (!best) return null;
      return { x: Math.round(best.x + best.width / 2), y: Math.round(best.y + best.height / 2 + 55) };
    })()`);
  }

  async act(action) {
    switch (action.type) {
      case 'click':
        // Models sometimes emit the string "null"/"undefined" as a controlId.
        if (action.controlId && !/^(null|undefined)$/i.test(String(action.controlId).trim())) {
          return this.clickControl(action.controlId);
        }
        if (action.text === undefined && action.x === undefined) return null;
        if (action.text !== undefined && action.x === undefined) {
          const hit = await this.findByText(action.text);
          if (!hit) throw new Error(`no control with text "${action.text}"`);
          return this.click(hit.x + Math.round(hit.w / 2), hit.y + Math.round(hit.h / 2));
        }
        return this.click(action.x, action.y);
      case 'select': {
        // Some local models emit "select" for a text box. If the target is
        // editable, type the value instead of opening a dropdown.
        const st = action.controlId ? await this.fieldState(action.controlId).catch(() => null) : null;
        if (st && st.editable) return this.typeInto(action.controlId, action.option);
        // Not a dropdown: the "selection" is a choice element (i-Ready
        // answer boxes are role=presentation). selectOption alone no-ops
        // when the element's own text equals the option, which looped
        // forever on estimate screens — click the choice instead.
        const kind = action.controlId ? await this.choiceKind(action.controlId).catch(() => null) : null;
        if (kind && kind.combobox) return this.selectOption(action.controlId, action.option);
        return this.clickChoice(action.controlId, action.option);
      }
      case 'type':
        return this.typeInto(action.controlId, action.text);
      case 'key':
        return this.pressKey(action.key);
      case 'drag': {
        // Accept coordinates (model) or element targets (planner): a drag
        // needs a source point and a destination point either way. Bins
        // have no ids, so targetText resolves the titled bin header.
        let from = action.from;
        let to = action.to;
        if (!from && action.controlId) from = await this.controlCenter(action.controlId);
        if (!to && action.targetControlId) to = await this.controlCenter(action.targetControlId);
        if (!to && (action.targetText || action.text)) to = await this.binPoint(action.targetText || action.text);
        if (!from || !to) throw new Error('drag needs from/to coordinates, controlId+targetText, or targetControlId');
        return this.drag(from, to, action);
      }
      case 'placeTiles':
        return this.placeTiles(action.text, action.times);
      case 'scroll':
        return this.scroll(action.dy || 0, action.dx || 0);
      case 'wait':
        await sleep(Math.min(action.ms || 500, 10000));
        return null;
      default:
        throw new Error(`unknown action type: ${action.type}`);
    }
  }

  async findByText(text) {
    const ctx = await this.activityContext();
    const needle = String(text).toLowerCase();
    // No player frame (dashboard/other apps): search the main frame instead
    // of dereferencing a null context.
    const run = ctx ? (e) => this.frameEval(ctx, e) : (e) => this.mainEval(e);
    const hits = await run(`(() => {
      const out = [];
      for (const el of document.querySelectorAll('button,a,[role=button],[role=link],[role=option],[role=radio],[role=checkbox],[role=presentation],[data-dex-id]')) {
        const t = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
        if (!t) continue;
        if (el.id === 'leave-lesson-button' || el.id === 'top-bar-close-button' || el.id === 'keep-working-button') continue;
        if (/leave lesson/i.test(t)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) <= 0.05) continue;
        // Skip disabled controls (e.g. greyed Done after grading): clicking
        // them is a no-op that looks like progress to a naive advance().
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (r.x < -60 || r.y < -60 || r.x > window.innerWidth + 400 || r.y > window.innerHeight + 400) continue;
        out.push({ text: t, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
          inView: r.x >= 0 && r.y >= 0 && r.x + r.width <= window.innerWidth + 1 && r.y + r.height <= window.innerHeight + 1 });
      }
      return out;
    })()`);
    return hits.find((h) => h.text.toLowerCase() === needle)
      || hits.find((h) => h.text.toLowerCase().includes(needle));
  }

  /** Click a visible button by exact text via DOM click. For sr-only or
   * clipped controls (some modal buttons) coordinate clicks land on the
   * overlay instead of the element, while .click() activates it. */
  async clickTextDom(text) {
    let ctx = null;
    try { ctx = await this.activityContext(); } catch (e) { /* main frame */ }
    const run = ctx ? (e) => this.frameEval(ctx, e) : (e) => this.mainEval(e);
    const needle = String(text).trim().toUpperCase();
    return run(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
        return r.width > 1 && r.height > 1 && cs.display !== 'none'; };
      const b = Array.from(document.querySelectorAll('button,[role=button]')).find((el) => {
        if (!vis(el)) return false;
        const inner = (el.innerText || '').replace(/\\s+/g, ' ').trim().toUpperCase();
        const aria = (el.getAttribute('aria-label') || '').trim().toUpperCase();
        return inner === ${JSON.stringify(needle)} || aria === ${JSON.stringify(needle)}
          || ((inner + ' ' + aria).trim() === ${JSON.stringify(needle)});
      });
      if (!b) return false;
      b.click();
      return true;
    })()`);
  }

  /** Exit an open feedback panel ("Continue Activity" × button). Only
   * present while feedback is showing; clicking it reveals the next part. */
  async dismissFeedback() {
    try {
      if (await this.clickTextDom('Continue Activity')) { await sleep(900); return true; }
    } catch (e) { /* fall through to id click */ }
    try {
      await this.clickControl('feedback-exit-btn');
      return true;
    } catch (e) { return false; }
  }

  /** Wait for a feedback icon to become visible; returns 'correct' | 'incorrect' | null. */
  async waitFeedback(timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ctx = await this.activityContext();
      if (ctx) {
        const fb = await this.frameEval(ctx, `(() => {
          const vis = (el) => { const r = el.getBoundingClientRect();
            const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && Number(s.opacity) > 0.05; };
          const done = (sel) => Array.from(document.querySelectorAll(sel)).some(vis);
          return { correct: done('.correct-feedback-icon'), incorrect: done('.incorrect-feedback-icon') };
        })()`);
        if (fb.correct) return 'correct';
        if (fb.incorrect) return 'incorrect';
      }
      await sleep(400);
    }
    return null;
  }

  /**
   * Answer the "Are you still there?" idle prompt in either the player frame or
   * the outer page. Returns true when a prompt was dismissed.
   */
  async dismissIdle() {
    const expr = `(() => {
      const vis = (el) => { const r = el.getBoundingClientRect();
        const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const txt = (document.body && document.body.innerText) || '';
      if (!/are you still there/i.test(txt)) return { prompt: false };
      const b = Array.from(document.querySelectorAll('button,[role=button]')).find((el) =>
        vis(el) && /keep working|continue|i'?m here|stay|resume|yes/i.test((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')));
      if (!b) return { prompt: true, clicked: false };
      const r = b.getBoundingClientRect();
      // DOM click first: coordinate clicks missed this button (stale iframe
      // offset / wrong first match) and the modal then blocked every action
      // while the loop churned dismissals forever.
      try { b.click(); } catch (e) {}
      return { prompt: true, clicked: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`;

    for (const scope of ['player', 'main']) {
      let res = null;
      let ctx = null;
      try {
        if (scope === 'player') {
          ctx = await this.activityContext();
          if (!ctx) continue;
          res = await this.frameEval(ctx, expr);
        } else {
          res = await this.mainEval(expr);
        }
      } catch (e) {
        continue;
      }
      if (res && res.prompt) {
        if (res.clicked) {
          // Verify closure: if the DOM click somehow missed, fall back to a
          // coordinate click so this cannot churn forever.
          await sleep(600);
          let still = false;
          try {
            const check = `(() => /are you still there/i.test(((document.body || {}).innerText) || ''))()`;
            still = scope === 'player'
              ? await this.frameEval(ctx, check)
              : await this.mainEval(check);
          } catch (e) { /* assume closed */ }
          if (still) {
            const px = res.x + (scope === 'player' ? this.offset.x : 0);
            const py = res.y + (scope === 'player' ? this.offset.y : 0);
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', buttons: 1, clickCount: 1 });
            await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', buttons: 0, clickCount: 1 });
            await sleep(700);
          }
        }
        return true;
      }
    }
    return false;
  }

  /** Advance: click an explicit done/next/check/submit control if present, else wait for auto-advance. */
  async advance() {
    let hit = null;
    // 'continue activity' (feedback exit) only exists after feedback has
    // been shown; 'go to feedback' only exists after Done graded the
    // screen. Both are safe before Done, and disabled controls are skipped
    // by findByText so a greyed Done never shadows the real advance path.
    for (const label of ['continue activity', 'go to feedback', 'done', 'next', 'continue', 'check answer', 'submit', 'check', 'dashboard']) {
      hit = await this.findByText(label);
      if (hit) break;
    }
    if (hit) {
      // DOM click first: coordinate clicks occasionally miss on React
      // buttons (observed on the Section Complete NEXT button), while
      // element.click() reliably fires their handlers, on- or off-screen.
      const domOk = await this.clickTextDom(hit.text).catch(() => false);
      if (domOk) { await sleep(700); return true; }
      await this.click(hit.x + Math.round(hit.w / 2), hit.y + Math.round(hit.h / 2));
      await sleep(700);
      return true;
    }
    await sleep(1500);
    return false;
  }

  async goto(url) {
    // The navigate response can be lost when the page unloads; verify by
    // polling location.href instead of trusting the ack.
    try { await this.cdp.send('Page.navigate', { url }); } catch (e) { /* verify below */ }
    for (let i = 0; i < 20; i++) {
      try {
        const href = await this.mainEval('location.href');
        if (href === url || href.startsWith(url)) break;
      } catch (e) { /* still navigating */ }
      await sleep(500);
    }
    await sleep(1000);
  }

  /** Dashboard: open the MY PATH topic list (no-op if it is already shown). */
  async openMyPath() {
    // Already showing the topic/lesson list? (The dashboard card also mentions
    // "Topic 1:", so only real list controls count here.)
    const hasList = await this.mainEval(`(() => {
      const t = (document.body && document.body.innerText) || '';
      return !!document.querySelector('#ms-lesson-button-START') || /RESUME|START LESSON/i.test(t);
    })()`).catch(() => false);
    if (!hasList) {
      const ok = await this.mainEval(`(() => {
        const els = Array.from(document.querySelectorAll('button,[role=tab],[role=button],a'));
        const label = (el) => (((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim());
        // Dashboard card ("MY PATH Level 4, Topic 1: ... GO") or the nav tab.
        const b = els.find((el) => /MY PATH/i.test(label(el)) && /GO\\b|Topic/i.test(label(el)))
          || els.find((el) => /^MY PATH$/i.test(label(el)));
        if (!b) return false;
        b.scrollIntoView({ block: 'center' });
        b.click();
        return true;
      })()`);
      if (!ok) throw new Error('MY PATH button not found (are you on the dashboard?)');
      await sleep(1500);
    }
    // The list streams in behind a "Loading" state; wait for its controls.
    for (let i = 0; i < 12; i++) {
      const ready = await this.mainEval(`(() => {
        const t = (document.body && document.body.innerText) || '';
        return !!document.querySelector('#ms-lesson-button-START') || /RESUME|START LESSON/i.test(t);
      })()`).catch(() => false);
      if (ready) break;
      await sleep(700);
    }
  }

  /** Topic list: resume the lesson that says RESUME, else START the next
   * unfinished lesson (the ms-lesson-button-START control), else a passed
   * lesson tile as a last resort. */
  async resumeLesson() {
    const label = await this.mainEval(`(() => {
      const els = Array.from(document.querySelectorAll('button,[role=button]'));
      const b = els.find((el) => /RESUME/i.test(el.innerText))
        || document.getElementById('ms-lesson-button-START')
        || els.find((el) => /START LESSON \\d+/i.test(el.getAttribute('aria-label') || ''))
        || els.find((el) => /LESSON \\d+/i.test(el.innerText));
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      b.click();
      return ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim().slice(0, 80);
    })()`);
    await sleep(2500);
    return label;
  }

  /** Resume dialog ("LESSON N: ...", NEXT). */
  async dismissResumeDialog() {
    const clicked = await this.mainEval(`(() => {
      const modal = document.querySelector('#ms-pro-lesson-resume-modal');
      if (!modal) return 'none';
      const b = Array.from(modal.querySelectorAll('button')).find((el) => /next/i.test(el.innerText) || /next/i.test(el.getAttribute('aria-label') || ''));
      if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return 'no-next';
      const r = b.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    })()`);
    if (clicked && clicked.startsWith('{"')) {
      const p = JSON.parse(clicked);
      await this.click(p.x - this.offset.x, p.y - this.offset.y);
      await sleep(2000);
      return true;
    }
    // Fresh-lesson start dialog (#lesson-start-modal): GO enters the player.
    // GO starts disabled and enables after the intro brief; callers poll.
    const startClicked = await this.mainEval(`(() => {
      const modal = document.querySelector('#lesson-start-modal');
      if (!modal) return false;
      const b = Array.from(modal.querySelectorAll('button')).find((el) =>
        /^GO\\b/i.test((((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '')).trim())));
      if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      b.click();
      return true;
    })()`);
    if (startClicked) {
      await sleep(2000);
      return true;
    }
    return false;
  }
}

module.exports = { IReady, PLAYER_RE };
