// Raw CDP client for Chrome 151 (puppeteer 23 cannot handshake with it).
const WebSocket = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(wsUrl, { timeout = 30000 } = {}) {
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    this.timeout = timeout;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? ' ' + JSON.stringify(msg.error.data) : ''}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const cb = this.listeners.get(msg.method);
        if (cb) cb(msg.params, msg.sessionId);
      }
    });
  }

  on(method, cb) { this.listeners.set(method, cb); }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, this.timeout);
    });
  }

  close() { try { this.ws.close(); } catch (e) {} }
}

// Always bound the probe: a stale process can accept the TCP connection and
// never answer, which used to hang every port scan forever.
const PROBE_TIMEOUT = 1500;

async function devtoolsVersion(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT) });
  if (!res.ok) throw new Error(`devtools ${port}: HTTP ${res.status}`);
  return res.json();
}

async function targets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(PROBE_TIMEOUT) });
  return res.json();
}

async function connectBrowser(port) {
  const version = await devtoolsVersion(port);
  const cdp = new CDP(version.webSocketDebuggerUrl);
  await cdp.opened;
  return { cdp, version };
}

async function connectWs(wsUrl, timeout = 5000) {
  // A wedged renderer still appears in /json/list but never answers CDP:
  // probe with a short timeout before trusting the connection.
  const cdp = new CDP(wsUrl, { timeout });
  try {
    await cdp.opened;
    const probe = await cdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true });
    if (!probe.result || probe.result.value !== 2) throw new Error('probe failed');
    cdp.timeout = 30000;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // The lesson player animates screen transitions with rAF/CSS; when the
    // Chrome window sits occluded behind the GUI, Chromium throttles those
    // animations and transitions freeze mid-wipe. Focus emulation makes the
    // page believe it is focused without stealing the user's window.
    try { await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (e) { /* older Chrome */ }
    return cdp;
  } catch (e) {
    cdp.close();
    throw e;
  }
}

async function connectPage(port, match = /i-ready|about:blank/) {
  const list = await targets(port);
  const pages = list.filter((t) => t.type === 'page');
  const candidates = pages.filter((t) => match.test(t.url));
  const ordered = candidates.length ? candidates : pages;
  let lastErr = null;
  let browser = null;
  try { browser = (await connectBrowser(port)).cdp; } catch (e) { /* probe-only below */ }

  // A tab counts as responsive only if it answers a trivial evaluate: wedged
  // and discarded tabs open the socket (or hang it) and then never reply.
  const probe = async (cdp) => {
    const r = await cdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true });
    return r.result && r.result.value === 2;
  };
  const tryTarget = async (target) => {
    const cdp = await connectWs(target.webSocketDebuggerUrl, 3000);
    try {
      if (await probe(cdp)) return { cdp, target };
    } catch (e) { lastErr = e; }
    cdp.close();
    // Discarded/suspended tabs never answer until activated (which reloads).
    if (browser) {
      await browser.send('Target.activateTarget', { targetId: target.id });
      await sleep(900);
      const cdp2 = await connectWs(target.webSocketDebuggerUrl, 3000);
      try {
        if (await probe(cdp2)) return { cdp: cdp2, target };
      } catch (e) { lastErr = e; }
      cdp2.close();
    }
    return null;
  };

  for (const target of ordered) {
    try {
      const got = await tryTarget(target);
      if (got) { if (browser) browser.close(); return got; }
    } catch (e) { lastErr = e; /* try next tab */ }
  }

  // No usable tab (none open, or all wedged): make a fresh one when the
  // browser itself answers, instead of failing the whole attach.
  if (browser) {
    try {
      const r = await browser.send('Target.createTarget', { url: 'about:blank' });
      await sleep(600);
      const fresh = (await targets(port)).find((t) => t.id === r.targetId);
      if (fresh) {
        const cdp = await connectWs(fresh.webSocketDebuggerUrl, 3000);
        if (await probe(cdp)) { browser.close(); return { cdp, target: fresh }; }
        cdp.close();
      }
    } catch (e) { lastErr = e; }
    browser.close();
  }
  throw new Error(`no responsive page target${lastErr ? ': ' + lastErr.message : ''}`);
}

async function connectTarget(port, targetId) {
  const list = await targets(port);
  const target = list.find((t) => t.id === targetId);
  if (!target) throw new Error(`target ${targetId} not found`);
  const cdp = await connectWs(target.webSocketDebuggerUrl);
  return { cdp, target };
}

async function createTarget(port, url) {
  const { cdp } = await connectBrowser(port);
  try {
    const r = await cdp.send('Target.createTarget', { url });
    return r.targetId;
  } finally {
    cdp.close();
  }
}

/** Flatten Page.getFrameTree into an array of frame descriptors. */
function flattenFrames(node, out = []) {
  if (!node) return out;
  out.push(node.frame);
  for (const child of node.childFrames || []) flattenFrames(child, out);
  return out;
}

/** All http(s) page tabs reachable on a debug port. */
async function listTabs(port) {
  try {
    const list = await targets(port);
    return list
      .filter((t) => t.type === 'page' && /^https?:/i.test(t.url))
      .map((t) => ({ port, id: t.id, url: t.url, title: t.title }));
  } catch (e) {
    return [];
  }
}

/** Page tabs across every candidate debug port (other Chrome windows too). */
async function scanTabs(ports) {
  const out = [];
  for (const port of ports) out.push(...(await listTabs(port)));
  return out;
}

/**
 * The already-open page tab for `url`: exact URL match first (ignoring
 * hash and a trailing slash). With exactly one http(s) page open, that
 * tab is the loaded site even if the pasted URL differs in query params.
 * Nothing is ever created here — matching an open tab is the point.
 */
function matchTargetForUrl(list, url) {
  const pages = (list || []).filter((t) => t.type === 'page' && /^https?:/i.test(t.url || ''));
  if (!pages.length) return null;
  const norm = (u) => {
    try {
      const x = new URL(u);
      x.hash = '';
      if (x.pathname.length > 1 && x.pathname.endsWith('/')) x.pathname = x.pathname.slice(0, -1);
      return x.href;
    } catch (e) { return String(u || ''); }
  };
  const want = norm(url);
  return pages.find((t) => norm(t.url) === want) || (pages.length === 1 ? pages[0] : null);
}

module.exports = { CDP, devtoolsVersion, targets, connectBrowser, connectPage, connectTarget, createTarget, flattenFrames, listTabs, scanTabs, matchTargetForUrl };
