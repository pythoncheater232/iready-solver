// Electron main process for the i-Ready solver.
// The browser is a long-lived Chrome on the persistent profile; this app only
// attaches over CDP, so the login done once in that browser is never repeated.
const { app, BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');
const { ensureChrome, DEFAULT_PROFILE, DATA_DIR } = require('./engine/chrome');
const { targets, connectBrowser, matchTargetForUrl } = require('./engine/cdp');
const { IReady } = require('./sites/iready');
const { runLoop } = require('./agent/runner');
const { Memory } = require('./agent/memory');

const PORT = Number(process.env.CDP_PORT || 9400);
const DASHBOARD = 'https://login.i-ready.com/mspro/dashboard/home';
const CLEVER = 'https://clever.com/in/YOUR_DISTRICT/student/portal';
// Text that appears on your district's Clever/i-Ready login page, used to
// recognize the login screen. Override with READY_DISTRICT_LOGIN_TEXT.
const DISTRICT_LOGIN_TEXT = process.env.READY_DISTRICT_LOGIN_TEXT || 'YOUR_DISTRICT';

let win = null;
let ai = '';
let aiApiKey = '';
let model = '';
let localBase = '';
let localModel = '';
let genericMode = false;
let customUrl = '';
let customInstructions = '';
let activeTargetId = null;
let activeProfileIdx = 0;
let profile1Name = 'Profile 1';
let profile2Dir = '';
let profile2DirName = '';

const PROFILE2_DIR = join(DATA_DIR, 'profile2');
const PROFILE_CLEAN_DIR = join(DATA_DIR, 'profile-clean');
const PROFILE_ROOT = process.env.READY_PROFILE || DEFAULT_PROFILE;

function slotName(idx) {
  return idx === 3 ? 'Account 4' : idx === 2 ? 'Clean Chrome' : `Account ${idx + 1}`;
}

function profileFor(idx) {
  if (idx === 3) {
    // Account 4 shares the healthy default Chrome with Account 1; its lesson
    // loads from that profile, and the account is chosen at the
    // Clever/Google sign-in there.
    return {
      port: PORT,
      dir: PROFILE_ROOT,
      profileDirectory: profile1Name || 'Profile 1',
    };
  }
  if (idx === 2) {
    return {
      port: PORT + 2,
      dir: PROFILE_CLEAN_DIR,
      profileDirectory: 'Default',
    };
  }
  if (idx === 1) {
    return {
      port: PORT + 1,
      dir: profile2Dir || PROFILE2_DIR,
      profileDirectory: profile2DirName || 'Default',
    };
  }
  return {
    port: PORT,
    dir: PROFILE_ROOT,
    profileDirectory: profile1Name || 'Default',
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running = false;
let stopFlag = false;
let answered = 0;
let sessionReady = false;
let autoStarted = false;
let pendingStart = false;
const OPTIONS = { autoEnter: true, dismissIdle: true, retryWrong: true, autoAdvance: true };
const memory = new Memory();

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
  else console.log(channel, ...args);
}

async function attach(targetId, slot, url) {
  const s = slot || profileFor(activeProfileIdx);
  try {
    // Open on Clever, never straight at i-Ready: the dashboard URL alone lands
    // on i-Ready's login form. Signing in through Clever and clicking its
    // i-Ready tile is the only path that carries the session. A custom site
    // URL (paste-a-URL mode) replaces Clever as the page to drive.
    await ensureChrome({ port: s.port, profile: s.dir, profileDirectory: s.profileDirectory, headless: false, url: url || customUrl || CLEVER });
  } catch (e) {
    if (e.code === 'PROFILE_BLOCKED') send('status', e.message);
    throw e;
  }
  return new IReady({ port: s.port }).connect(targetId, customUrl ? /^https?:/i : undefined);
}

async function stopRunningLoop() {
  stopFlag = true;
  for (let i = 0; i < 900 && running; i++) await sleep(100);
  if (running) return false;
  stopFlag = false;
  return true;
}

async function startSolving() {
  if (running) return;
  if (!ai || !aiApiKey) { pendingStart = true; send('ai-request'); return; }

  running = true;
  stopFlag = false;
  answered = 0;
  send('status', 'Attaching to the i-Ready browser');
  send('question-status', '');

  let agent;
  try {
    agent = await attach(activeTargetId);
  } catch (e) {
    send('status', 'Could not attach: ' + e.message);
    running = false;
    return;
  }

  // Never "solve" a login form or the Clever portal: they are not problems,
  // and clicking around there is what made the app look broken on startup.
  try {
    const probe = await agent.readScreen();
    const text = (probe && probe.text) || '';
    // Judge by the URL *path* and the screen, never the hostname: every
    // i-Ready page (lessons included) lives on login.i-ready.com.
    let path = '';
    try { path = new URL((agent.target && agent.target.url) || '').pathname; } catch (e) { path = ''; }
    const loginish = probe.scope !== 'player' && (
      /i-Ready Connect Login|Forgot Username|Sign in to Clever|Log in with Clever/i.test(text)
      || new RegExp(DISTRICT_LOGIN_TEXT, 'i').test(text)
      || /^\/(login)(\/|$)/i.test(path)
      || /\/oauth\/authorize/i.test(path)
      || /\/student\/portal\/?$/i.test(path));
    if (loginish && !genericMode) {
      running = false;
      send('status', 'ready');
      send('question-status', 'Not in a lesson yet — open the lesson/activity tab (or press Start once it is up).');
      return;
    }
  } catch (e) {
    // A tab that cannot even be read is not solvable; report instead of looping.
    running = false;
    send('status', 'ready');
    send('question-status', 'That tab did not respond: ' + e.message);
    return;
  }

  send('status', 'ready');
  let result;
  try {
    result = await runLoop(agent, {
      provider: ai,
      apiKey: aiApiKey,
      model: ai === 'local' ? (localModel || model || undefined) : model,
      baseUrl: ai === 'local' ? (localBase || undefined) : undefined,
      generic: genericMode,
      memory,
      customInstructions,
      autoEnter: OPTIONS.autoEnter,
      dismissIdle: OPTIONS.dismissIdle,
      retryWrong: OPTIONS.retryWrong,
      autoAdvance: OPTIONS.autoAdvance,
      shouldStop: () => stopFlag || (win && win.isDestroyed()),
      onStatus: (s) => send('question-status', s),
      onInfo: ({ image }) => {
        send('solve-info', { image, qcount: answered, smartscore: '—' });
      },
      onResult: (ok) => {
        if (ok) {
          answered++;
          send('solve-info', { image: null, qcount: answered, smartscore: '—' });
        }
      },
    });
    if (result.stopped === 'error') {
      const msg = result.error || 'unknown error';
      send('question-status', 'Error: ' + msg);
      if (/api key|401|403|invalid.*key|permission|unauthor|forbidden/i.test(msg)) {
        // Bad/expired credential: allow a corrected key to auto-start again.
        autoStarted = false;
        send('ai-error', 'The API key was rejected. Paste a valid one.');
      }
    } else {
      send('question-status', `Stopped: ${result.stopped} (${result.solved} correct, ${memory.stats().entries} learned)`);
    }
  } catch (e) {
    send('question-status', 'Error: ' + e.message);
  } finally {
    running = false;
    send('status', 'ready');
  }
}

// Launch-once behavior: once the saved session and saved API key are both
// loaded, start solving without asking the user to click anything.
function maybeAutoStart() {
  if (autoStarted) return;
  if (!sessionReady) return;
  if (!ai || !aiApiKey) return;
  autoStarted = true;
  startSolving();
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 900,
    height: 640,
    webPreferences: { preload: join(__dirname, 'preload.js') },
  });
  win.removeMenu();
  // Register before loadFile: the renderer asks for accounts as soon as it runs.
  ipcMain.handle('list-accounts', () => {
    // Neutral labels only: never read or display the signed-in email, so the
    // UI cannot surface personal account information.
    return [
      { idx: 0, label: 'Account 1' },
      { idx: 1, label: 'Account 2 (sign in there)' },
      { idx: 2, label: 'Clean Chrome (new sign-in)' },
      { idx: 3, label: 'Account 4 (sign in there)' },
    ];
  });
  await win.loadFile('index.html');

  app.on('window-all-closed', () => {
    stopFlag = true;
    // Deliberately do not close Chrome: it holds the login and must outlive this app.
    if (process.platform !== 'darwin') app.quit();
  });

  ipcMain.on('ai-key', (_event, arg) => {
    [ai, aiApiKey, localBase, localModel] = arg;
    localBase = localBase || '';
    localModel = localModel || '';
    model = process.env.READY_MODEL || undefined;
    send('ai-result', true);
    send('status', 'ready');
    // A Start pressed before the key loaded must not be swallowed: run it now.
    if (pendingStart) {
      pendingStart = false;
      startSolving();
    } else {
      maybeAutoStart();
    }
  });

  ipcMain.on('set-local-config', (_event, base, modelName) => {
    localBase = String(base || '').trim();
    localModel = String(modelName || '').trim();
  });

  // Pick an account slot only: no Chrome is launched and nothing attaches
  // until the user presses Open Clever login / Login Chrome / Start.
  ipcMain.on('account-idx', (_event, idx) => {
    const next = [0, 1, 2, 3].includes(Number(idx)) ? Number(idx) : 0;
    if (running) {
      send('question-status', 'Stop the current solve before switching account');
      return;
    }
    activeProfileIdx = next;
    activeTargetId = null;
    genericMode = false;
    customUrl = '';
    autoStarted = false;
    sessionReady = false;
    send('question-status', `${slotName(next)} selected — press "Open Clever login" when ready`);
    send('status', 'ready');
  });

  // Switch the driven Chrome profile (Account 1 / Account 2 in the GUI).
  // Each slot is its own Chrome instance on its own debug port with its own
  // persistent sign-in session.
  ipcMain.on('set-profile', async (_event, idx, dir2, dirName2, name1) => {
    const next = [0, 1, 2, 3].includes(Number(idx)) ? Number(idx) : 0;
    if (dir2 !== undefined) profile2Dir = String(dir2 || '').trim();
    if (dirName2 !== undefined) profile2DirName = String(dirName2 || '').trim();
    if (name1 !== undefined) profile1Name = String(name1 || '').trim() || 'Default';
    if (next === activeProfileIdx && !running) return;
    if (running && !(await stopRunningLoop())) {
      send('question-status', 'Stopping current solve before switching profile; try again in a moment');
      return;
    }
    activeProfileIdx = next;
    activeTargetId = null;
    genericMode = false;
    customUrl = '';
    autoStarted = false;
    sessionReady = false;
    send('status', `Opening ${slotName(next)}…`);
    try {
      const agent = await attach(undefined, profileFor(next));
      const screen = await agent.readScreen().catch(() => null);
      const text = (screen && screen.text) || '';
      const loggedIn = Boolean(screen && (screen.scope === 'player'
        || (screen.scope === 'main' && /my path|teacher assigned|dashboard|lessons?\b|clever|sign in|portal/i.test(text))));
      sessionReady = loggedIn;
      send('status', loggedIn ? 'ready' : `${slotName(next)} open — use "Open Clever login" to sign in to this account`);
      if (loggedIn) maybeAutoStart();
    } catch (e) {
      send('status', e.code === 'PROFILE_BLOCKED'
        ? `${slotName(next)}: ${e.message}`
        : 'Could not open profile: ' + e.message);
    }
  });

  ipcMain.on('set-option', (_event, name, value) => {
    if (Object.prototype.hasOwnProperty.call(OPTIONS, name)) OPTIONS[name] = !!value;
    send('option-changed', name, !!value);
  });

  ipcMain.on('start', () => { startSolving(); });

  // Paste-a-URL mode: drive the site the user already has open in the
  // persistent Chrome profile. This never opens or navigates a tab: the
  // user loads the site in that Chrome themselves, pastes its URL, and
  // the app attaches to the matching open tab.
  ipcMain.on('solve-url', async (_event, raw) => {
    let url;
    try {
      url = new URL(String(raw || '').trim());
      if (!/^https?:$/.test(url.protocol)) throw new Error('only http and https URLs are supported');
    } catch (e) {
      send('question-status', 'Invalid URL: ' + e.message);
      return;
    }
    if (running && !(await stopRunningLoop())) {
      send('question-status', 'Stop the current solve first');
      return;
    }
    const slot = profileFor(activeProfileIdx);
    const list = await targets(slot.port).catch(() => []);
    const tab = matchTargetForUrl(list, url.href);
    if (!tab) {
      send('status', 'ready');
      send('question-status', 'That site is not open in this Chrome yet — open ' + url.href + ' there first, then press Solve this site again. Nothing was opened for you.');
      return;
    }
    try {
      const { cdp: b } = await connectBrowser(slot.port);
      await b.send('Target.activateTarget', { targetId: tab.id });
      b.close();
    } catch (e) { /* tab still usable without activation */ }
    customUrl = tab.url || url.href;
    genericMode = true;
    activeTargetId = tab.id;
    autoStarted = false;
    sessionReady = true;
    send('status', 'ready');
    send('question-status', 'Using the tab already open: ' + customUrl);
    startSolving();
  });

  // Free-text instructions from Settings, added to every model prompt.
  ipcMain.on('set-custom-instructions', (_event, text) => {
    customInstructions = String(text || '').trim().slice(0, 2000);
  });
  ipcMain.on('stop', () => {
    stopFlag = true;
    send('question-status', 'Stopping after the current screen');
  });

  ipcMain.on('open-login', async () => {
    genericMode = false;
    customUrl = '';
    activeTargetId = null;
    try {
      const slot = profileFor(activeProfileIdx);
      const agent = await attach(undefined, slot);
      const existing = (await targets(slot.port).catch(() => []))
        .find((t) => t.type === 'page' && /clever\.com/i.test(t.url));
      if (existing) {
        try {
          const { cdp: b } = await connectBrowser(slot.port);
          await b.send('Target.activateTarget', { targetId: existing.id });
          b.close();
        } catch (e) { /* tab still usable without activation */ }
        activeTargetId = existing.id;
        send('question-status', 'Clever is already open — sign in there.');
      } else {
        await agent.openNewTab(CLEVER);
        activeTargetId = agent.target.id;
        send('question-status', 'Clever opened. Sign in once; the session is kept.');
      }
      send('status', 'ready');
    } catch (e) {
      send('status', 'Could not open Clever: ' + e.message);
    }
  });

  // Manual sign-in: just put the chosen account's Chrome on Clever.
  // Nothing is attached for solving and nothing auto-starts.
  ipcMain.on('open-chrome-login', async () => {
    if (running) {
      send('question-status', 'Stop the current solve first');
      return;
    }
    customUrl = '';
    genericMode = false;
    try {
      const slot = profileFor(activeProfileIdx);
      const agent = await attach(undefined, slot);
      const existing = (await targets(slot.port).catch(() => []))
        .find((t) => t.type === 'page' && /clever\.com/i.test(t.url));
      if (existing) {
        try {
          const { cdp: b } = await connectBrowser(slot.port);
          await b.send('Target.activateTarget', { targetId: existing.id });
          b.close();
        } catch (e) { /* tab still there without activation */ }
      } else {
        await agent.openNewTab(CLEVER);
      }
      send('question-status', `${slotName(activeProfileIdx)}: Chrome is on Clever — sign in there, click i-Ready, then press Start here.`);
      send('status', 'ready');
    } catch (e) {
      send('status', 'Could not open Chrome: ' + e.message);
    }
  });

  // Passive startup check: look only if that account's Chrome is already
  // running. Launching the app must never pop Chrome open on its own.
  send('status', 'Checking the saved i-Ready session');
  try {
    const slot = profileFor(activeProfileIdx);
    const pages = await targets(slot.port).catch(() => null);
    if (!pages) {
      send('question-status', 'No Chrome open yet. Pick an account and press "Open Clever login".');
      send('status', 'ready');
    } else {
      const agent = await attach(undefined, slot);
      const screen = await agent.readScreen();
      const text = screen.text || '';
      // readScreen() only ever returns scope 'main' or 'player'. A valid session
      // shows either the lesson player or a dashboard that lists the path.
      const loggedIn = screen.scope === 'player'
        || (screen.scope === 'main' && /my path|teacher assigned|dashboard|lessons?\b/i.test(text));
      if (loggedIn) {
        sessionReady = true;
        send('status', 'ready');
      } else {
        send('question-status', 'Not signed in. Use "Open Clever login", then start.');
        send('status', 'ready');
      }
    }
  } catch (e) {
    send('question-status', 'Chrome check failed: ' + e.message);
    send('status', 'ready');
  }
  send('ai-request');
});
