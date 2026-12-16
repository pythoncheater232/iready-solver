#!/usr/bin/env node
// CLI for the i-Ready solver. Attaches to the long-lived Chrome profile and
// never closes it, so the Clever/i-Ready login survives between runs.
//
//   node iready-cli.js --watch              print the current screen map
//   node iready-cli.js --open-mypath        dashboard -> resume lesson -> player
//   node iready-cli.js --plan plan.json     replay a fixed action plan
//   node iready-cli.js --ask                one model solve
//   node iready-cli.js --loop               solve until the lesson/dashboard ends
//   node iready-cli.js --login              open the Clever portal
const fs = require('node:fs');
const { ensureChrome } = require('./engine/chrome');
const { IReady } = require('./sites/iready');
const { runLoop, answerOne } = require('./agent/runner');
const { Memory } = require('./agent/memory');
const memory = new Memory();

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const PORT = Number(opt('--port', process.env.CDP_PORT || 9400));
const PROFILE = opt('--profile', undefined) || undefined;
const MAX_STEPS = Number(opt('--max-steps', 250));
const PROVIDER = process.env.AI_TYPE;
const API_KEY = process.env.API_KEY;
const MODEL = process.env.READY_MODEL || undefined;

function summarize(screen) {
  console.log(`scope=${screen.scope} feedback=${JSON.stringify(screen.feedback || {})} hasCheck=${screen.hasCheck}`);
  console.log('TEXT:', JSON.stringify((screen.text || '').slice(0, 300)));
  console.log('MATH:', JSON.stringify(screen.math || []));
  if ((screen.controls || []).length) {
    console.log('CONTROLS:');
    screen.controls.slice(0, 40).forEach((c, i) => {
      console.log(` ${i} ${c.role} id=${c.id || '-'} rect=${c.x},${c.y},${c.w},${c.h} ` +
        `${c.text ? 'text=' + JSON.stringify(c.text) : ''}${c.options ? ' options=' + JSON.stringify(c.options) : ''}`);
    });
  }
}

async function runPlan(agent, planFile) {
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const snapshot = await agent.readScreen();
  for (const action of plan.actions) {
    if (action.controlIndex !== undefined && !action.controlId) {
      const c = snapshot.controls[action.controlIndex];
      if (!c || !c.id) throw new Error(`control index ${action.controlIndex} has no id`);
      action.controlId = c.id;
    }
    console.log('ACT', JSON.stringify(action));
    await agent.act(action);
  }
  return agent.waitFeedback(12000);
}

(async () => {
  const chrome = await ensureChrome({ port: PORT, profile: PROFILE });
  if (chrome.launched) console.log('launched chrome pid', chrome.pid);
  const agent = await new IReady({ port: PORT }).connect();
  console.log('attached to', agent.target.url);

  if (flag('--login')) {
    await agent.goto('https://clever.com/in/YOUR_DISTRICT/student/portal');
    console.log('Clever portal opened in the persistent browser. Sign in once; do not close it.');
    process.exit(0);
  }

  if (flag('--open-mypath')) {
    await agent.openMyPath();
    console.log('topic:', await agent.resumeLesson());
    console.log('resume dialog:', await agent.dismissResumeDialog());
    await new Promise((r) => setTimeout(r, 3000));
  }

  const planFile = opt('--plan', null);
  if (planFile) {
    const feedback = await runPlan(agent, planFile);
    console.log('FEEDBACK', feedback);
    process.exit(feedback === 'incorrect' ? 1 : 0);
  }

  if (flag('--ask')) {
    if (!PROVIDER || !API_KEY) { console.error('set AI_TYPE and API_KEY'); process.exit(2); }
    const out = await answerOne(agent, {
      provider: PROVIDER, apiKey: API_KEY, model: MODEL, memory,
      onStatus: (s) => console.log('[status]', s),
    });
    if (out.skipped) { console.error('not inside a lesson player'); process.exit(3); }
    console.log('PLAN', JSON.stringify(out.plan));
    console.log('FEEDBACK', out.feedback);
    process.exit(0);
  }

  if (flag('--loop')) {
    if (!PROVIDER || !API_KEY) { console.error('set AI_TYPE and API_KEY'); process.exit(2); }
    const result = await runLoop(agent, {
      provider: PROVIDER, apiKey: API_KEY, model: MODEL, memory,
      maxSteps: MAX_STEPS,
      onStatus: (s) => console.log('[status]', s),
      onResult: (ok) => console.log('[result]', ok ? 'correct' : 'incorrect'),
    });
    console.log('DONE', JSON.stringify(result));
    process.exit(0);
  }

  summarize(await agent.readScreen());
  process.exit(0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
