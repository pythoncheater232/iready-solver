// Solves whatever i-Ready screen is in front of it, one screen at a time.
// Used by both the CLI and the Electron UI so the logic exists once.
const { solve } = require('./llm');
const { planMathScreen } = require('../sites/iready-math');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Generic-site feedback by visible text (non-i-Ready apps have no feedback
// icons). Conservative patterns: a question merely containing the word
// "correct?" must not count as a positive grade.
function textFeedback(text) {
  const t = String(text || '');
  if (/\b(incorrect|wrong|try again|not quite)\b/i.test(t)) return 'incorrect';
  if (/\bcorrect\s*[!.]/i.test(t) || /well done|great job|that'?s right/i.test(t)) return 'correct';
  return null;
}

// Advance-only screens (interstitials, "click to continue" arrows) have no
// question controls at all: no fields, no options, nothing to answer. The
// DOM read already lists every button, so those screens are clicked
// through from the DOM — no screenshot, no model call (the DOM read costs
// milliseconds; a model round-trip costs ~10s). Conservative by design:
// any unclassifiable button (could be an answer option) bails to the model.
const ADVANCE_LABEL_RE = /continue|next|done|dashboard|check|submit|go to|feedback|arrow/i;
const CHROME_LABEL_RE = /close|play|pause|info|settings|help|volume|mute|audio/i;

function routineOnlyScreen(screen) {
  let sawAdvance = false;
  for (const c of screen.controls || []) {
    const id = String(c.id || '');
    if (id.startsWith('top-bar-') || id.startsWith('audio-btn') || id === 'menu-btn' || id === 'mathpad-close-button') continue;
    const role = c.role || '';
    if (c.draggable || c.inDropzone) return false;
    if (role === 'textbox' || role === 'combobox' || role === 'radio' || role === 'checkbox') return false;
    if (c.tag === 'input' || c.tag === 'textarea' || c.tag === 'select') return false;
    if (role !== 'button' && role !== 'menuitem' && role !== 'link' && c.tag !== 'button') return false;
    if (role === 'link') continue;
    if (c.disabled) continue; // greyed out: cannot answer or advance right now
    const label = `${c.text || ''} ${c.aria || ''} ${id}`;
    if (ADVANCE_LABEL_RE.test(label)) { sawAdvance = true; continue; }
    if (CHROME_LABEL_RE.test(label)) continue;
    return false;
  }
  return sawAdvance;
}

/**
 * Read the current screen, ask the model for an action plan, replay it, and
 * report the grade. One screen per call.
 */
async function answerOne(agent, { provider, apiKey, model, baseUrl, generic = false, memory = null, customInstructions = '', extraHint = '', attempt, onStatus, onInfo, dismissIdle = true }) {
  if (dismissIdle) await agent.dismissIdle();
  if (agent.dismissFeedback) await agent.dismissFeedback().catch(() => {});
  let screen = await agent.readScreen();
  if (screen.hasModal && agent.dismissModals) {
    // A modal (Settings / idle prompt) covers the question: every click and
    // keystroke would hit the backdrop. Close it before reading again.
    if (onStatus) onStatus('Closing a dialog over the question');
    await agent.dismissModals().catch(() => {});
    screen = await agent.readScreen();
  }
  if (screen.scope !== 'player' && !generic) return { skipped: 'not-in-player', screen };

  // Learned problems replay instantly: no screenshot, no model call.
  let plan = null;
  let fromCache = false;
  if (memory) {
    const hit = memory.lookup(screen);
    if (hit) {
      plan = hit.plan;
      fromCache = true;
      if (onStatus) onStatus(`Memory: replaying a known solution (${hit.entry.hits} prior solves)`);
    }
  }
  let image = null;
  if (!plan && !generic) {
    // Place-value screens have an exact answer; compute it locally instead
    // of asking a small model that copies the visible digits.
    const mathPlan = planMathScreen(screen);
    if (mathPlan) {
      plan = mathPlan;
      if (onStatus) onStatus(`Math: ${mathPlan.reason}`);
    }
  }
  if (!plan && !generic && typeof agent.advance === 'function' && routineOnlyScreen(screen)) {
    // Advance-only screen (Continue arrow / interstitial): the DOM read
    // already shows there is no question to answer, so click through
    // from the DOM instead of paying for a screenshot + model call.
    if (onStatus) onStatus('Fast path: advance-only screen — clicking through');
    const moved = await agent.advance().catch(() => false);
    const after = moved ? await agent.readScreen().catch(() => null) : null;
    if (after && norm(after.text) !== norm(screen.text)) {
      return { screen, plan: { reason: 'fast-path advance', confidence: 1, actions: [] }, feedback: null, actionError: null, succeeded: 1, submitted: false, fromCache: false };
    }
    if (onStatus) onStatus('Fast path did not move — asking the model');
  }
  if (!plan) {
    if (onStatus) onStatus('Reading screen');
    // Screenshots only help vision models; a text-only local model answers
    // from the DOM map alone, so capturing one is pure latency there.
    const visionModel = provider !== 'local' || /35b|gemma|vl|vision/i.test(model || '');
    // DOM-poor screen (almost no controls or text): the page data may hide
    // the question, so capture a screenshot — vision models get it as
    // input, and the GUI preview shows it either way.
    const domPoor = (screen.controls || []).filter((c) => !String(c.id || '').startsWith('top-bar-')).length <= 2
      || (screen.text || '').trim().length < 40;
    image = (visionModel || domPoor) ? await agent.screenshot() : null;
    if (domPoor && !visionModel && onStatus) onStatus('Screen looks empty in the page data — screenshot shown in the app');
  }
  if (onInfo) onInfo({ image, text: screen.text, feedback: screen.feedback, hasCheck: screen.hasCheck });
  if (!plan) {
    if (onStatus) onStatus('Asking the model');

    // Local models can take a minute per call. Tick the status every 5s so a
    // long inference does not look like a frozen GUI (and Stop stays obvious).
    const startedAt = Date.now();
    const tick = setInterval(() => {
      if (onStatus) onStatus(`Asking the model… ${Math.round((Date.now() - startedAt) / 1000)}s`);
    }, 5000);
    try {
      plan = await solve({ image, screen, provider, apiKey, attempt, model, baseUrl, memoryHint: [memory ? memory.hint(screen) : '', extraHint].filter(Boolean).join('\n'), customInstructions });
    } catch (e) {
      // A malformed reply (common from small models) must not kill the loop:
      // report it as a retryable failed action; the stuck guard still stops
      // a loop whose replies stay unusable.
      if (onStatus) onStatus(`Model reply unusable: ${e.message}`);
      return { screen, plan: null, feedback: null, actionError: e.message, succeeded: 0, submitted: false };
    } finally {
      clearInterval(tick);
    }
  }
  if (onStatus) {
    const conf = typeof plan.confidence === 'number' ? ` (${Math.round(plan.confidence * 100)}% sure)` : '';
    onStatus(plan.reason ? `Plan${conf}: ${plan.reason}` : 'Applying plan');
    if (plan.thinking) onStatus(`Model thinking: ${plan.thinking}`);
  }

  // A modal can appear during the (slow) model call and would obscure the
  // page the actions are about to hit: close it before replaying the plan.
  if (agent.dismissModals) await agent.dismissModals().catch(() => {});
  else if (dismissIdle) await agent.dismissIdle();

  // One flaky action (e.g. a dropdown that opened slowly) must not kill the
  // loop: record it, keep applying the rest, and let the caller retry the
  // screen. The unchanged-screen guard still stops a truly stuck loop.
  let actionError = null;
  let succeeded = 0;
  for (const action of plan.actions) {
    try {
      await agent.act(action);
      succeeded++;
    } catch (e) {
      actionError = e.message;
      if (onStatus) onStatus(`Action failed (${action.type}): ${e.message}`);
    }
  }

  // DOM-driven submit (no extra screenshot, no model call): typing or
  // selecting often makes a Done/Check/Submit button appear, or grades
  // automatically. Poll the live DOM briefly for either outcome, then
  // click the submit control ourselves the moment it exists. Never
  // force-submit when every action failed: that grades blanks. A failed
  // trailing click after a successful select must not block submission.
  let submitted = false;
  // Feedback already visible before our actions is stale (leftover from a
  // previous attempt): only NEW grades count during the pre-submit poll.
  const baseFb = screen.feedback || {};
  const baseTf = textFeedback(screen.text);
  let feedback = await agent.waitFeedback(600);
  if (feedback === 'correct' && baseFb.correct) feedback = null;
  if (feedback === 'incorrect' && baseFb.incorrect) feedback = null;
  if (!feedback && succeeded > 0) {
    const deadline = Date.now() + 2500;
    while (!feedback && Date.now() < deadline) {
      const now = await agent.readScreen().catch(() => null);
      if (!now) break;
      if (now.feedback && (now.feedback.correct || now.feedback.incorrect)) {
        const grade = now.feedback.correct ? 'correct' : 'incorrect';
        if ((grade === 'correct' && !baseFb.correct) || (grade === 'incorrect' && !baseFb.incorrect)) {
          feedback = grade;
          break;
        }
      }
      const tf = textFeedback(now.text);
      if (tf && tf !== baseTf) { feedback = tf; break; }
      if (now.hasCheck) {
        if (onStatus) onStatus('Submitting answer');
        await agent.advance();
        submitted = true;
        // Some gadgets (estimate warm-ups) grade without feedback icons:
        // they collapse to the chosen answer and show a Next arrow.
        // Watch for an icon, banner text, or any screen change — without
        // burning the full feedback timeout.
        const doneAt = Date.now();
        let changedAt = 0;
        while (!feedback && Date.now() - doneAt < 4500) {
          const s2 = await agent.readScreen().catch(() => null);
          if (!s2) break;
          if (s2.feedback && (s2.feedback.correct || s2.feedback.incorrect)) {
            feedback = s2.feedback.correct ? 'correct' : 'incorrect';
            break;
          }
          const tf = textFeedback(s2.text);
          if (tf) { feedback = tf; break; }
          // Screen changed (gadget collapsed/banner): the grade icons lag
          // the text by up to a second — give them a grace window instead
          // of declaring "no grade" and learning from the wrong outcome.
          if (norm(s2.text) !== norm(screen.text)) {
            if (!changedAt) changedAt = Date.now();
            else if (Date.now() - changedAt > 1200) break;
          }
          await sleep(300);
        }
        break;
      }
      await sleep(300);
    }
  }
  if (memory && plan) {
    try { memory.record(screen, plan, feedback, fromCache); } catch (e) { /* learning is best-effort */ }
    // No grade ever arrives for routine screens (Continue arrows and
    // interstitials), so record() never learns them: teach click-only
    // plans once the click visibly leaves the screen, and future visits
    // replay instantly with no model call.
    if (!fromCache && feedback == null && succeeded > 0 && !actionError
      && plan.actions.every((a) => a.type === 'click')) {
      const after = await agent.readScreen().catch(() => null);
      if (after && norm(after.text) !== norm(screen.text)) {
        try { memory.recordRoutine(screen, plan); } catch (e) { /* learning is best-effort */ }
        if (onStatus) onStatus('Learned this screen — will replay instantly next time');
      }
    }
  }
  return { screen, plan, feedback, actionError, succeeded, submitted, fromCache };
}
/**
 * Keep answering screens until the lesson ends, the cap is hit, or stop() returns true.
 * Handles: idle prompts, wrong answers (one retry), auto-advance, explicit Done/Next,
 * and returning to the dashboard between lessons.
 */
/**
 * Self-recovery when the loop is stuck: try, in order, dismissing dialogs,
 * advance controls (next/continue/done/dashboard), scrolling to reveal
 * below-fold controls then advancing again, corner icon buttons, and Enter.
 * Returns true if the screen visibly changed. This is the "figure out what
 * to click" path for unfamiliar apps (i-Ready transitions, Lexia/PowerUp,
 * arbitrary sites) so the user never has to babysit a stuck screen.
 */
async function troubleshoot(agent, onStatus) {
  const keyOf = async () => {
    const s = await agent.readScreen().catch(() => null);
    return s ? `${norm(s.text).slice(0, 400)}|${(s.controls || []).length}` : null;
  };
  const before = await keyOf();
  const changed = async () => {
    const k = await keyOf();
    return Boolean(k && k !== before);
  };
  const note = (m) => { if (onStatus) onStatus(`Troubleshooting: ${m}`); };
  try {
    await agent.dismissIdle().catch(() => {});
    if (agent.dismissFeedback) await agent.dismissFeedback().catch(() => {});
    await sleep(800);
    if (await changed()) return true;
    note('trying advance controls (next/continue/done)');
    await agent.advance().catch(() => {});
    await sleep(1200);
    if (await changed()) return true;
    note('scrolling to reveal hidden controls');
    await agent.scroll(700).catch(() => {});
    await sleep(800);
    await agent.advance().catch(() => {});
    await sleep(1200);
    if (await changed()) return true;
    note('trying corner icon buttons');
    const scr = await agent.readScreen().catch(() => null);
    const icon = scr && (scr.controls || []).find((c) => (c.role === 'button' || c.role === 'presentation')
      && c.x > 900 && c.y > 500 && c.w > 10 && c.w <= 90 && c.h > 10 && c.h <= 70 && !c.inDropzone);
    if (icon) {
      await agent.click(icon.x + Math.round(icon.w / 2), icon.y + Math.round(icon.h / 2)).catch(() => {});
      await sleep(1200);
      if (await changed()) return true;
    }
    note('trying Enter key');
    await agent.pressKey('Enter').catch(() => {});
    await sleep(1200);
    return changed();
  } catch (e) {
    return false;
  }
}

async function runLoop(agent, options = {}) {
  const {
    provider, apiKey, model, baseUrl,
    generic = false,
    customInstructions = '',
    memory = null,
    maxSteps = 250,
    autoEnter = true,
    dismissIdle = true,
    retryWrong = true,
    autoAdvance = true,
    onStatus = () => {}, onInfo = () => {}, onResult = () => {},
    shouldStop = () => false,
  } = options;

  let solved = 0;
  let attempt = null;
  let unchanged = 0;
  let lastKey = null;
  let notPlayer = 0;
  let topAdvances = 0;
  let incompleteHint = '';
  let repeatHint = '';
  let lastPlanSig = '';
  let recoveries = 0;
  let unfixedStreak = 0;

  const read = () => agent.readScreen();
  // A loaded question has controls beyond the player top bar. The shell that
  // appears behind the start modal has only Info/Settings/Pause.
  const loadingShell = (s) => /Lesson Loading|Lesson Loaded/.test((s && s.text) || '');
  const meaningful = (s) => !loadingShell(s) && (s.controls || []).some((c) => !String(c.id || '').startsWith('top-bar-') && (c.aria || '') !== 'Pause lesson');
  const playerReady = async () => {
    const s = await read();
    return s.scope === 'player' && meaningful(s);
  };
  const enterLesson = async () => {
    // Dashboard -> My Path -> resume/unfinished lesson -> dismiss dialog -> player.
    // Start/resume modals live in the main frame even once the player shell
    // exists (a fresh dashboard tab auto-opens the resume modal over a
    // hidden shell), so check them before trusting a player-scope read.
    try {
      const hasModal = await agent.mainEval(
        `!!document.querySelector('#lesson-start-modal') || !!document.querySelector('#ms-pro-lesson-resume-modal')`);
      if (hasModal) {
        onStatus('Starting lesson');
        for (let i = 0; i < 40; i++) {
          await agent.dismissResumeDialog().catch(() => {});
          if (await playerReady()) return true;
          await sleep(700);
        }
        return true;
      }
    } catch (e) { /* player shell not up yet */ }
    const screen = await read();
    if (screen.scope === 'player') {
      if (meaningful(screen)) return true;
      // Shell only (still loading): give the question a bounded window.
      for (let i = 0; i < 20; i++) {
        await sleep(700);
        if (await playerReady()) return true;
        try {
          if (await agent.mainEval(`!!document.querySelector('#ms-pro-lesson-resume-modal')`)) {
            await agent.dismissResumeDialog().catch(() => {});
          }
        } catch (e) { /* ignore */ }
      }
      return false;
    }
    if (screen.scope !== 'main') return false;
    const text = screen.text || '';
    // Completion/results dialog sits over the dashboard: dismiss it via its
    // NEXT/DASHBOARD button first, otherwise MY PATH is unreachable.
    const controls = screen.controls || [];
    if (controls.some((c) => c.id === 'lesson-start-modal')) {
      // GO stays disabled while the lesson loads (spinner). Poll here rather
      // than in the main loop so the not-in-lesson guard does not give up
      // during a slow load.
      onStatus('Starting lesson');
      for (let i = 0; i < 40; i++) {
        await agent.dismissResumeDialog().catch(() => {});
        const s = await read();
        if (s.scope === 'player' && meaningful(s)) return true;
        await sleep(700);
      }
      return true;
    }
    if (controls.some((c) => c.role === 'dialog')) {
      const target = controls.find((c) => c.role === 'button'
        && (/^(next|dashboard)$/i.test((c.text || '').trim()) || /^(next|dashboard)$/i.test((c.aria || '').trim())));
      if (/lesson complete|section complete|passed/i.test(text) && target) {
        onStatus('Dismissing completion dialog');
        const label = (target.text || target.aria).trim();
        try {
          // Modal buttons can be sr-only/clipped: DOM-click first, then
          // fall back to a coordinate click by text.
          if (!(await agent.clickTextDom(label))) await agent.act({ type: 'click', text: label });
        } catch (e) { return false; }
        await sleep(1800);
        return true;
      }
    }
    if (!/my path|teacher assigned|lessons?\b/i.test(text)) return false;
    onStatus('Opening a lesson');
    try { await agent.openMyPath(); } catch (e) { return false; }
    await sleep(1200);
    const label = await agent.resumeLesson();
    if (!label) return false;
    onStatus(`Opening: ${norm(label).slice(0, 60)}`);
    await sleep(1500);
    await agent.dismissResumeDialog();
    for (let i = 0; i < 20; i++) {
      await sleep(700);
      await agent.dismissResumeDialog().catch(() => {});
      const s = await read();
      if (s.scope === 'player' && meaningful(s)) return true;
    }
    return false;
  };

  for (let step = 0; step < maxSteps; step++) {
    if (shouldStop()) return { stopped: 'requested', solved };

    if (dismissIdle && (await agent.dismissIdle())) onStatus('Dismissed idle prompt');

    // A Settings panel or other modal covers the question: clicks and
    // keystrokes hit the backdrop, so every "answer" silently failed.
    if (agent.dismissModals && (await agent.dismissModals().catch(() => false))) {
      onStatus('Dismissed a dialog over the question');
      await sleep(700);
      continue;
    }

    // Feedback panel open (little × at the bottom): exit it immediately and
    // re-read — the next part is underneath. Never burn model calls or the
    // stuck guard on a screen that is only showing feedback.
    if (agent.dismissFeedback && (await agent.dismissFeedback().catch(() => false))) {
      onStatus('Exited feedback');
      await sleep(1200);
      continue;
    }

    let screen = await read();
    // Player shell still loading: the question has not rendered yet. Wait for
    // it; if it never arrives, reload the tab once (lands back on the
    // dashboard, and the enter-lesson path below resumes from there).
    if (!generic && screen.scope === 'player' && loadingShell(screen)) {
      onStatus('Lesson still loading — waiting');
      for (let i = 0; i < 10; i++) {
        await sleep(2000);
        screen = await read().catch(() => screen);
        if (!loadingShell(screen)) break;
      }
      if (loadingShell(screen)) {
        onStatus('Lesson stuck loading — reloading');
        await agent.cdp.send('Page.reload').catch(() => {});
        await sleep(6000);
        continue;
      }
    }
    // i-Ready's generic error page ("Hmmm. Looks like there's a problem here.
    // Try tapping the Go button.") appears when the dashboard/session fails to
    // load. Click its GO button to retry instead of treating it as a dead
    // screen; fall back to a reload if the button is not found.
    if (!generic && /there'?s a problem here|try tapping the go button/i.test(screen.text || '')) {
      onStatus('i-Ready error page — clicking GO to retry');
      const clicked = await agent.clickTextDom('GO').catch(() => false);
      if (!clicked) await agent.cdp.send('Page.reload').catch(() => {});
      await sleep(3000);
      continue;
    }
    if (!generic && (screen.scope !== 'player' || !meaningful(screen))) {
      if (!autoEnter) return { stopped: 'not-in-lesson', solved };
      notPlayer++;
      if (notPlayer > 12) {
        onStatus('Not in a lesson — troubleshooting navigation');
        const fixed = await troubleshoot(agent, onStatus).catch(() => false);
        if (!fixed) return { stopped: 'not-in-lesson-stuck', solved };
        notPlayer = 0;
        await sleep(1000);
        continue;
      }
      await enterLesson().catch(() => {});
      await sleep(1500);
      continue;
    }
    if (generic && !meaningful(screen)) {
      // User-chosen URL/app page: no lesson flow to enter, just wait for
      // content to render (bounded by the same stuck guard).
      notPlayer++;
      if (notPlayer > 12) {
        onStatus('Empty page — troubleshooting what to click');
        const fixed = await troubleshoot(agent, onStatus).catch(() => false);
        if (!fixed) return { stopped: 'empty-screen', solved };
        notPlayer = 0;
        await sleep(1000);
        continue;
      }
      onStatus('Waiting for page content');
      await sleep(1200);
      continue;
    }
    notPlayer = 0;

    // Leftover incorrect mark from a previous attempt. First sighting:
    // fall through to answerOne with attempt='incorrect' so the retry uses
    // the remembered wrong answer instead of advancing blindly (and without
    // burning the unchanged-screen guard). If a retry already happened and
    // the mark persists, advance — bounded so a no-op advance cannot spin.
    if (screen.feedback && screen.feedback.incorrect) {
      if (attempt === 'incorrect') {
        topAdvances++;
        if (topAdvances >= 3) return { stopped: 'stuck-screen', solved };
        onStatus('Previous attempt marked incorrect; advancing');
        await agent.advance();
        await sleep(1500);
        attempt = null;
        continue;
      }
      attempt = 'incorrect';
    }

    const key = `${norm(screen.text).slice(0, 400)}|${(screen.controls || []).length}`;
    if (key === lastKey) {
      unchanged++;
      if (unchanged >= 2) {
        // Do not just stop: actively troubleshoot what to click, then retry.
        // Bounded (25 total recoveries / 2 consecutive no-change) so a truly
        // stuck screen still terminates with a visible status.
        recoveries++;
        onStatus('Stuck — troubleshooting what to click');
        const fixed = await troubleshoot(agent, onStatus).catch(() => false);
        unfixedStreak = fixed ? 0 : unfixedStreak + 1;
        if (unfixedStreak >= 3 || recoveries >= 25) return { stopped: 'stuck-screen', solved };
        unchanged = 0;
        lastKey = null;
        incompleteHint = '';
        repeatHint = '';
        lastPlanSig = '';
        attempt = null;
        await sleep(1000);
        continue;
      }
    } else {
      unchanged = 0;
      lastKey = key;
      repeatHint = '';
      lastPlanSig = '';
    }
    topAdvances = 0;

    let result;
    try {
      result = await answerOne(agent, { provider, apiKey, model, baseUrl, generic, memory, customInstructions, extraHint: [incompleteHint, repeatHint].filter(Boolean).join('\n'), attempt, onStatus, onInfo, dismissIdle });
    } catch (e) {
      onStatus(`Solver error: ${e.message}`);
      return { stopped: 'error', error: e.message, solved };
    }

    if (result.skipped) {
      // Screen changed under us (lesson ended mid-step): click through
      // from the DOM now instead of idling a beat first.
      if (autoAdvance && (await agent.advance().catch(() => false))) { await sleep(400); continue; }
      await sleep(1200);
      continue;
    }

    const { feedback } = result;
    // Same plan twice on the same screen = the model is looping (stale
    // question, wrong action type). Say so on the next ask instead of
    // letting it repeat verbatim; the unchanged guard escalates sooner too.
    const planSig = result.plan ? `${key}|${JSON.stringify(result.plan.actions || [])}` : '';
    if (planSig && planSig === lastPlanSig) {
      repeatHint = "Your previous plan was already applied and the screen did not change. Answer the LAST question still visible on this screen (earlier ones are already answered and ignore clicks), acting on that question's own choice controls.";
      onStatus('Same plan repeated with no change — telling the model');
    } else {
      repeatHint = '';
    }
    if (planSig) lastPlanSig = planSig;
    if (result.actionError && !feedback && !result.submitted) {
      // Partially applied plan: re-ask on the (now changed) screen instead
      // of advancing past an unanswered question.
      onStatus(`Retrying after failed action: ${result.actionError}`);
      await sleep(600);
      continue;
    }
    if (feedback === 'correct') {
      incompleteHint = '';
      solved++;
      onStatus('Correct' + (result.plan && result.plan.reason ? ` — ${result.plan.reason}` : ''));
      onResult(true);
      attempt = null;
      // Graded and accepted: either it auto-advanced or a Done/Next is waiting.
      // After a submit always advance: the filled-in answer changes the
      // screen text, so a text-equality check alone strands the loop
      // re-answering an already-graded screen.
      if (autoAdvance) {
        const after = await read();
        if (after.scope !== 'player' || result.submitted || norm(after.text) === norm(result.screen.text)) {
          await agent.advance();
        }
      }
      await sleep(1200);
    } else if (feedback === 'incorrect') {
      incompleteHint = '';
      onResult(false);
      // After grading, i-Ready disables the math boxes. Retyping is ignored,
      // so a "retry" would submit the same answer forever. Move on instead.
      const after = await read();
      const locked = (after.controls || []).some((c) =>
        (c.role === 'textbox' || c.tag === 'input') && c.disabled);
      if (locked) {
        onStatus('Wrong answer; screen locked — moving on');
        attempt = null;
        if (autoAdvance) await agent.advance();
        await sleep(1500);
      } else if (attempt === 'incorrect') {
        onStatus('Wrong twice; moving on');
        attempt = null;
        if (autoAdvance) await agent.advance();
        await sleep(1200);
      } else if (retryWrong) {
        attempt = 'incorrect';
        onStatus('Wrong answer; retrying with a different answer');
      } else {
        onStatus('Wrong answer; moving on (no retry)');
        attempt = null;
        if (autoAdvance) await agent.advance();
        await sleep(1200);
      }
    } else {
      // No explicit grade (auto-advance or delayed feedback). Advance if
      // stuck, and always advance after a submit: feedback screens change
      // the text (pager/hints), which must not reset the stuck guard or
      // strand the loop re-answering an already-submitted screen.
      if (autoAdvance) {
        const after = await read();
        if (!result.submitted) {
          // Multi-part screens: if fields are still empty, the plan was
          // incomplete — do not advance past them; hint the next ask.
          const empties = (after.controls || [])
            .filter((c) => ((c.role === 'textbox' || c.tag === 'input') && !String(c.value || c.text || '').trim())
              || (c.role === 'combobox' && (/select an answer/i.test(c.text || '') || !String(c.text || '').trim() || String(c.text || '').trim() === '?')))
            .map((c) => `${c.role} ${c.aria || c.text || c.id || ''}`.trim());
          incompleteHint = empties.length
            ? `Your previous plan left these answer fields EMPTY: ${empties.join('; ')}. Fill EVERY empty field on this screen (every part of multi-part questions), then submit.`
            : '';
          if (incompleteHint) onStatus('Plan incomplete: empty fields remain');
        } else {
          incompleteHint = '';
        }
        if (!incompleteHint && (after.scope !== 'player' || result.submitted || norm(after.text) === norm(result.screen.text))) {
          await agent.advance();
        }
      }
      attempt = null;
      await sleep(1200);
    }
  }

  return { stopped: 'max-steps', solved };
}

module.exports = { answerOne, runLoop, routineOnlyScreen };
