// Launch / reuse a Chrome instance using the persistent i-Ready profile.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CDP, devtoolsVersion, targets, connectWs } = require('./cdp');

const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';
const DEFAULT_PROFILE = process.env.READY_PROFILE
  || path.join(os.homedir(), '.local', 'share', 'iready-solver', 'profile');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function isUp(port) {
  try { await devtoolsVersion(port); return true; } catch (e) { return false; }
}

async function waitPort(port, ms = 20000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await isUp(port)) return true;
    await sleep(400);
  }
  throw new Error(`Chrome DevTools port ${port} did not open`);
}

/** PID of the browser process (not a --type= child) serving this debug port. */
async function findBrowserPid(port) {
  let entries = [];
  try { entries = await fs.promises.readdir('/proc'); } catch (e) { return null; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // Must be an actual Chrome binary: matching cmdline text alone would also
      // match a shell or node process whose *arguments* mention the port.
      const exe = await fs.promises.readlink(`/proc/${entry}/exe`);
      if (!/(^|\/)(google-chrome[^/]*|chrome|chromium[^/]*)$/.test(exe)) continue;
      const cmd = (await fs.promises.readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0').join(' ');
      if (cmd.includes(`--remote-debugging-port=${port}`) && !cmd.includes('--type=')) return Number(entry);
    } catch (e) { /* process vanished */ }
  }
  return null;
}

/**
 * Can a page in this browser actually execute CDP? /json/version and
 * /json/list keep answering from the browser process even when every
 * renderer session is wedged, so a healthy HTTP port proves nothing.
 */
async function pageHealthy(port, ms = 5000) {
  let list = [];
  try { list = await targets(port); } catch (e) { return false; }
  const pages = list.filter((t) => t.type === 'page');
  if (!pages.length) return true; // nothing to probe yet
  for (const page of pages.slice(0, 3)) {
    const cdp = new CDP(page.webSocketDebuggerUrl, { timeout: ms });
    try {
      await cdp.opened;
      const r = await cdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true });
      if (r.result && r.result.value === 2) return true;
    } catch (e) { /* try next target */ } finally { cdp.close(); }
  }
  return false;
}

/** Kill a wedged instance on `port` (SIGTERM, then SIGKILL) and clear stale locks. */
async function restartChrome(port, profile = DEFAULT_PROFILE) {
  const pid = await findBrowserPid(port);
  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch (e) { /* already gone */ }
    let deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await isUp(port))) await sleep(300);
    if (await isUp(port)) {
      try { process.kill(pid, 'SIGKILL'); } catch (e) { /* already gone */ }
      deadline = Date.now() + 6000;
      while (Date.now() < deadline && (await isUp(port))) await sleep(300);
    }
  }
  // Locks are only safe to drop once the port is down; otherwise a second
  // browser would fight the running one for the profile.
  if (!(await isUp(port))) {
    for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      const p = path.join(profile, lock);
      if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch (e) { /* best effort */ } }
    }
  }
  return Boolean(pid);
}

/**
 * Ensure a Chrome with remote debugging is running on `port`.
 * Reuses an existing instance if the port answers.
 * @param {{port?:number, profile?:string, url?:string, headless?:boolean}} opts
 */
async function ensureChrome({ port = 9400, profile = DEFAULT_PROFILE, profileDirectory, url = 'about:blank', headless = false } = {}) {
  if (await isUp(port)) {
    if (await pageHealthy(port)) return { port, launched: false };
    // HTTP answers but no renderer session does: wedged instance. Confirm
    // once more before killing it (a busy page can miss a single probe).
    await sleep(1500);
    if (await pageHealthy(port)) return { port, launched: false };
    await restartChrome(port, profile);
  }

  fs.mkdirSync(profile, { recursive: true });
  for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    const p = path.join(profile, lock);
    // A stale lock (dangling symlink) blocks startup; only remove when the browser is down.
    if (fs.existsSync(p) && !(await isUp(port))) {
      try { fs.unlinkSync(p); } catch (e) {}
    }
  }

  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1100,750',
    // The lesson player waits on an autoplay audio test; without this a fresh
    // profile stalls forever on its "Lesson Loading" interstitial.
    '--autoplay-policy=no-user-gesture-required',
    // Keep rAF/CSS transitions running while occluded behind the GUI
    // (applies to future launches; a running instance is never restarted).
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ];
  if (profileDirectory) args.push(`--profile-directory=${profileDirectory}`);
  if (headless) args.push('--headless=new');
  args.push(url);

  const child = spawn(CHROME, args, { detached: true, stdio: 'ignore' });
  child.unref();
  await waitPort(port);
  // A profile carrying school monitoring extensions (GoGuardian, Securly,
  // Dyknow) accepts the DevTools websocket but never answers page commands.
  // Detect it here instead of hanging in readScreen later.
  if (!(await pageHealthy(port, 8000))) {
    await sleep(1500);
    if (!(await pageHealthy(port, 8000))) {
      const label = `${path.basename(profile)}${profileDirectory ? '/' + profileDirectory : ''}`;
      const err = new Error(`Chrome profile ${label} cannot be automated: DevTools page sessions never answer (school monitoring extensions block them). Use a profile without them.`);
      err.code = 'PROFILE_BLOCKED';
      throw err;
    }
  }
  return { port, launched: true, pid: child.pid };
}

module.exports = { ensureChrome, isUp, pageHealthy, restartChrome, DEFAULT_PROFILE, CHROME };
