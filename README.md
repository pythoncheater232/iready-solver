# i-Ready Solver

An Electron app that drives i-Ready lessons through a persistent Chrome profile
signed in via Clever SSO. A local or remote vision model reads each question
screen and answers it (click, type, select, drag, tile placement) until the
lesson or dashboard is reached.

This is a rework of the open IXL-Solver concept, adapted to i-Ready's Clever
single-sign-on flow and its lesson player iframe.

## Core idea

i-Ready signs in through Clever SSO and runs a device check, so automating the
password form is fragile and would mean storing credentials. Instead, the app:

1. Launches (or reuses) one long-lived Chrome instance on its own profile with
   remote debugging enabled.
2. Lets you sign in once through Clever and open a lesson.
3. Attaches over Chrome DevTools Protocol (CDP) and reads the screen plus every
   visible control.
4. Sends a screenshot + control map to your AI model, which returns a JSON
   action plan (click / type / select / drag / wait).
5. Replays the plan, reads the grade, and repeats until the lesson ends.

Chrome is never closed by the app, so the Clever/i-Ready session survives
between runs.

## Layout of the code

```
engine/cdp.js        raw CDP client (works with Chrome 151+)
engine/chrome.js     launch / reuse the persistent Chrome
sites/iready.js      dashboard -> lesson player, screen map, actions
agent/llm.js         Claude / Gemini / local model prompts + JSON plan
agent/runner.js      solve loop (idle prompt, retry, advance)
agent/memory.js      persistent learning memory for solved screens
index.js             Electron main process
preload.js           main<->renderer bridge
index.html / renderer.js   GUI
iready-cli.js        command-line front end
```

## Prerequisites

- Node.js (>= 18)
- Google Chrome (or Chromium) installed
- An AI provider: Claude API key, Gemini API key, or a local OpenAI-compatible
  server (e.g. http://127.0.0.1:8010/v1)

## Installation

```bash
# clone / unpack this folder, then:
npm install
```

`node_modules` is gitignored and not part of the release.

## Platform setup

### Windows 10 / 11

Double-click **setup.bat**, or open PowerShell/CMD in this folder and run:

```powershell
.\setup.bat
```

It will:
1. Check that Node.js is installed
2. Run `npm install`
3. Create `.env` from `.env.example` (if you don't already have one)
4. Launch the app with `npm start`

Before launching, edit `.env` and paste your AI key (`AI_KEY`) and set `READY_DISTRICT_LOGIN_TEXT` to a word from your school district's Clever/i-Ready login page.

### Arch Linux

Make the script executable and run it:

```bash
chmod +x setup.sh
./setup.sh
```

It will:
1. Check that Node.js is installed (`sudo pacman -S nodejs npm` if missing)
2. Run `npm install`
3. Create `.env` from `.env.example` (if you don't already have one)
4. Launch the app with `npm start`

Before launching, edit `.env` and paste your AI key (`AI_KEY`) and set `READY_DISTRICT_LOGIN_TEXT` to a word from your school district's Clever/i-Ready login page.

## Configuration

Create a `.env` (copy `.env.example`) or export the variables before running:

| Variable | Purpose | Default |
|---|---|---|
| `AI_TYPE` | `claude`, `gemini`, or `local` | `local` |
| `AI_KEY` | API key for the chosen provider | (required) |
| `READY_MODEL` | model id override | provider default |
| `LOCAL_AI_BASE` | local OpenAI-compatible base URL | `http://127.0.0.1:8010/v1` |
| `LOCAL_AI_MODEL` | local model name | `sparkx2.5-4b` |
| `CDP_PORT` | Chrome remote-debugging port | `9400` |
| `READY_PROFILE` | Chrome user-data directory | `~/.local/share/iready-solver/profile` |
| `READY_LEARN_FILE` | learned-problems memory file | `~/.local/share/iready-solver/learned.json` |
| `READY_DISTRICT_LOGIN_TEXT` | text on your district's Clever/i-Ready login page | `YOUR_DISTRICT` |

Example `.env`:

```
AI_TYPE=local
AI_KEY=sk-local-...
READY_DISTRICT_LOGIN_TEXT=YOUR_DISTRICT
```

Set `READY_DISTRICT_LOGIN_TEXT` to a word or phrase that appears on your
school district's Clever / i-Ready login page so the app recognizes the login
screen and does not try to "solve" it.

## Usage

### GUI

```bash
npm start
```

1. Pick an account from the dropdown (each slot is its own Chrome profile/port).
2. Press **Open Clever login** — this puts the chosen Chrome on your district's
   Clever portal. Sign in once; the session is kept.
3. Click the i-Ready tile and open a lesson.
4. Press **Start**. The AI-key screen appears on first run — paste your key and
   choose a provider.
5. **Stop** halts after the current screen.

Settings let you toggle auto-enter, idle-prompt dismissal, retry-on-wrong, and
auto-advance, plus the local model base URL/name. The **Custom instructions**
box in Settings adds your own free-text rules to every prompt (saved
automatically; the deterministic place-value math screens ignore it).

### Paste any site URL

The **Solve this site** box drives the app at any web page, not just i-Ready.
First open the site yourself in the app's Chrome window, then paste its
`http`/`https` URL here and press **Solve this site**. The app attaches to
that already-open tab — it never opens or navigates a tab for you — and runs
the same read -> plan -> act loop on it. If the URL is not open in that
Chrome, it says so and does nothing. The activity may live inside an app
frame (for example Lexia PowerUp); the app finds the frame holding the
controls automatically and clicks land correctly inside it. This uses generic mode: the page is treated as
a normal page (no i-Ready player-frame assumptions), so it works for quizzes,
forms, and other sites that render questions as text fields and buttons.

This is a best-effort generic driver, not a per-site integration: it can click,
type, select and drag on whatever controls it finds, but it does not know a
given site's rules. The deterministic place-value math planner is i-Ready only.


### CLI

```bash
npm run watch            # inspect the current screen map
npm run start:cli        # solve loop (needs AI_TYPE and AI_KEY)
node iready-cli.js --open-mypath    # dashboard -> lesson -> player
node iready-cli.js --plan plan.json # replay exact actions
AI_TYPE=claude AI_KEY=... node iready-cli.js --ask   # one screen
AI_TYPE=local AI_KEY=... node iready-cli.js --loop   # until dashboard/stop
```

## Action schema (what the model returns)

```json
{"reason": "...", "confidence": 0.9, "actions": [
  {"type": "select", "controlId": "combobox-…", "option": "…"},
  {"type": "click", "controlId": "…"},
  {"type": "click", "x": 512, "y": 300},
  {"type": "type", "controlId": "…", "text": "1040"},
  {"type": "drag", "from": {"x": 100, "y": 200}, "to": {"x": 400, "y": 200}},
  {"type": "key", "key": "Enter"},
  {"type": "scroll", "dy": 400},
  {"type": "wait", "ms": 500}
]}
```

Coordinates are CSS pixels of the screenshot. The prompt tells the model to
answer from the screenshot when MathJax text is ambiguous.

## Important notes

- **Deterministic math for place-value screens.** i-Ready's "break apart / add
  by place value" screens have an exact answer that is computed locally
  (`sites/iready-math.js`) instead of asking the model: a small text-only model
  tends to copy the digits it sees (`2,7,1`) instead of the column sums
  (`200,70,1`). Estimate warm-ups ("best estimate for A + B" with boxed
  choices) are handled the same way: the nearest choice is computed and
  clicked. The same local planner also owns the other exact-answer layouts
  small models fumble: tile-sort drags into the nearer titled bin, goal and
  pair estimates (per-item sums are summed and the inequality direction is
  checked in code, not in words), stacked subtraction/addition column boxes
  including the final total, and the regroup steps (which column borrows,
  "how many ones/tens are there now", and the break-apart-with-regrouping
  blank). Those layouts compute the answer from the question text and skip
  the model — including on retries, where a wrong pick would otherwise be
  repeated. The model still drives every other question type. If the model
  repeats an identical plan on an unchanged screen, the loop says so in the
  prompt and escalates to troubleshooting sooner instead of re-asking.
- **Fast path for routine screens.** Screens with no question controls at all
  (Continue arrows, interstitials, completion dialogs) are clicked through
  directly from the DOM read — no screenshot, no model call. The "Are you
  still there?" idle prompt is dismissed with a DOM click on its button
  (verified closed, with a coordinate-click fallback) so it cannot block
  actions while the loop churns. Click-only plans
  that visibly leave a screen are also learned and replayed instantly on
  repeat visits. Answer-choice clicks are never learned as routine (a wrong
  pick would replay forever), a proven-wrong grade deletes any stored plan
  for that screen, and the grade is confirmed present before anything is
  memorized from a submitted screen. Text-only local models skip screenshots entirely; only
  vision models get one.
- **Screenshot when the DOM is poor, and visible thinking.** If a screen has
  almost no controls/text in the page data, a screenshot is captured for the
  vision model and the GUI preview. The app also keeps a scrolling activity
  log: every plan (with the model's confidence), any reasoning text the model
  returns, and each CORRECT/WRONG grade with the plan that produced it.
- **No credentials are stored in code.** The AI key is typed into the GUI at
  runtime and kept in the browser's localStorage only. i-Ready/Clever passwords
  are never handled by this app.
- **Keep the Chrome window open.** i-Ready ends the server-side session when the
  browser closes; the app deliberately leaves Chrome running so the sign-in
  survives between runs.
- **Profiles with school monitoring extensions** (GoGuardian, Securly, Dyknow,
  etc.) accept the DevTools socket but never answer page commands. The app
  reports `PROFILE_BLOCKED` if you pick one — use a profile without them.
- Use on your own account. It answers questions in your lesson; it does not
  change grades and never touches i-Ready credentials.

## License

MIT. See LICENSE. This repository contains no personal data, API keys, or
school-district information — all such values are placeholders you fill in via
`.env` at first run.
