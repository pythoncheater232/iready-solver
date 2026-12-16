// Vision agent: adapts to whatever layout is on screen. Returns a JSON action plan.
const Anthropic = require('@anthropic-ai/sdk');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const SYSTEM = `You are driving a browser to solve the question shown on the current page.

You receive:
1. A screenshot of the lesson screen.
2. The visible page text and any MathJax text.
3. A list of visible controls. Each has: role, id, text/aria label, rectangle {x,y,w,h} in CSS pixels, and for comboboxes its options.

Return ONLY JSON:
{"reason": "<one short sentence>", "confidence": 0-1, "actions": [ ... ]}

Allowed actions (use the smallest set that fully answers the question):
- {"type":"select","controlId":"<id>","option":"<exact option text>"}   preferred for role=combobox
- {"type":"click","controlId":"<id>"}                                    preferred for buttons/choices
- {"type":"click","x":123,"y":456}                                       coordinates in screenshot pixels
- {"type":"type","controlId":"<id>","text":"..."}                        fills a text field
- {"type":"drag","from":{"x":1,"y":2},"to":{"x":3,"y":4},"duration":700} for drag-and-drop: from the tile center to the dropzone center (dropzone controls are listed in CONTROLS), one tile per drag
- {"type":"placeTiles","text":"× 10","times":3} for tile-builder widgets: places that bank tile into the dropzone N times (preferred over drag when a dropzone control is listed). Tiles with inDropzone=true are already placed.
- {"type":"key","key":"Enter|Tab|Backspace|ArrowDown|Escape"}
- {"type":"scroll","dy":400}
- {"type":"wait","ms":500}

Rules:
- The layout varies: choice lists, dropdowns, number pads, drag targets, multi-part questions. Decide from the screenshot; do not assume a fixed form.
- Coordinates are CSS pixels of the screenshot. Click the visual center of the target.
- Answer every part of the question, then stop. Do not press a submit/check button unless the controls list has one (hasCheck=true); otherwise changes are graded automatically.
- NEVER use commas in a numeric answer (write 160000, not 160,000): i-Ready rejects answers containing commas.
- MathJax text can lose structure (fractions/exponents). Trust the screenshot when they disagree.
- If a previous attempt was marked incorrect, look at what was selected and choose differently.
- No prose outside the JSON.`;

/** Compact list of answer fields: current value plus EMPTY/DISABLED flags,
 * so a text-only model never has to guess which boxes still need an answer. */
function fieldsText(screen) {
  const fields = (screen.controls || []).filter((c) =>
    c.role === 'textbox' || c.role === 'combobox' || c.tag === 'input' || c.tag === 'textarea');
  if (!fields.length) return '(none)';
  return fields.map((c) => {
    const value = c.value !== undefined ? c.value : (c.text || '');
    const flags = [value === '' ? 'EMPTY' : '', c.disabled ? 'DISABLED' : ''].filter(Boolean).join(' ');
    return `- ${c.role} id=${c.id || '(none)'} value=${JSON.stringify(value)}${flags ? ' ' + flags : ''}`;
  }).join('\n');
}

function buildUserText(screen, attempt, memoryHint, customInstructions) {  const controls = (screen.controls || []).slice(0, 160).map((c) => {
    const base = { role: c.role, id: c.id, text: c.text, aria: c.aria, rect: { x: c.x, y: c.y, w: c.w, h: c.h } };
    if (c.options) base.options = c.options;
    if (c.value) base.value = c.value;
    if (c.checked) base.checked = c.checked;
    if (c.draggable) base.draggable = true;
    if (c.inDropzone) base.inDropzone = true;
    if (c.dropzone) base.dropzone = true;
    if (c.inTray) base.inTray = true;
    if (c.inBin) base.inBin = true;
    return base;
  });
  return [
    `SCREEN TEXT:\n${screen.text || ''}`,
    `MATH TEXT: ${(screen.math || []).join(' | ')}`,
    `ANSWER FIELDS:\n${fieldsText(screen)}`,
    `HAS CHECK BUTTON: ${Boolean(screen.hasCheck)}`,
    `CONTROLS:\n${JSON.stringify(controls)}`,
    attempt ? `PREVIOUS ATTEMPT WAS ${attempt.toUpperCase()}. Choose a different answer.` : '',
    memoryHint ? `MEMORY FROM PREVIOUS SOLVES:\n${memoryHint}` : '',
    customInstructions ? `CUSTOM INSTRUCTIONS FROM THE USER — follow these on every question unless they conflict with the rules above:\n${customInstructions}` : '',
  ].filter(Boolean).join('\n\n');
}

/** Recover complete action objects from a truncated reply: scan for
 * balanced {...} chunks that parse and carry a string "type". */
function salvageActions(text) {
  const actions = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (esc) { esc = false; continue; }
      if (ch === '\\' && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) continue;
    const cand = text.slice(i, end + 1);
    if (!/"type"\s*:/.test(cand)) continue;
    try {
      const obj = JSON.parse(cand.replace(/,\s*([}\]])/g, '$1'));
      if (obj && typeof obj.type === 'string') { actions.push(obj); i = end; }
    } catch (e) { /* not a clean action object; keep scanning */ }
  }
  return actions;
}

function parsePlan(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('model returned no JSON');
  const raw = text.slice(start, end + 1);
  let obj = null;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    try {
      // Small models often emit trailing commas; one repair pass covers most.
      obj = JSON.parse(raw.replace(/,\s*([}\]])/g, '$1'));
    } catch (e2) {
      // Truncated reply (token cap hit mid-plan): salvage complete actions.
      const salvaged = salvageActions(text);
      if (salvaged.length) return { reason: 'salvaged from truncated reply', confidence: 0.3, actions: salvaged };
      throw e;
    }
  }
  if (!Array.isArray(obj.actions)) throw new Error('model returned no actions array');
  return obj;
}

async function solveWithClaude({ image, screen, apiKey, attempt, model, memoryHint, customInstructions }) {
  const client = new Anthropic({ apiKey });
  const msg = await client.messages.create({
    model: model || 'claude-3-5-sonnet-latest',
    max_tokens: 1200,
    temperature: 0,
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: buildUserText(screen, attempt, memoryHint, customInstructions) },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } },
      ],
    }],
  });
  return parsePlan(msg.content.filter((c) => c.type === 'text').map((c) => c.text).join(''));
}

// Current vision-capable Gemini models, tried in order. A retired model id
// returns 404; we move to the next instead of failing the whole solve.
const GEMINI_MODELS = ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-1.5-flash'];

async function solveWithGemini({ image, screen, apiKey, attempt, model, memoryHint, customInstructions }) {
  const genAI = new GoogleGenerativeAI(apiKey);
  const candidates = [model, ...GEMINI_MODELS].filter(Boolean);
  const seen = new Set();
  let lastError;
  for (const id of candidates) {
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const m = genAI.getGenerativeModel({
        model: id,
        systemInstruction: SYSTEM,
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      });
      const result = await m.generateContent([
        buildUserText(screen, attempt, memoryHint, customInstructions),
        { inlineData: { mimeType: 'image/png', data: image } },
      ]);
      return parsePlan(result.response.text());
    } catch (e) {
      lastError = e;
      // Only a missing/retired model is worth retrying; auth and quota errors
      // are real and must surface immediately.
      if (!/404|not found|not supported|no longer|unsupported model/i.test(e.message || '')) throw e;
    }
  }
  throw lastError;
}

async function solve({ image, screen, provider, apiKey, attempt, model, baseUrl, memoryHint, customInstructions }) {
  if (!apiKey) throw new Error('missing API key');
  const instructions = String(customInstructions || '').trim().slice(0, 2000);
  if (provider === 'claude') return solveWithClaude({ image, screen, apiKey, attempt, model, memoryHint, customInstructions: instructions });
  if (provider === 'gemini') return solveWithGemini({ image, screen, apiKey, attempt, model, memoryHint, customInstructions: instructions });
  if (provider === 'local') return solveWithLocal({ image, screen, apiKey, attempt, model, baseUrl, memoryHint, customInstructions: instructions });
  throw new Error(`unknown provider: ${provider}`);
}

// Text-only prompt for a local OpenAI-compatible server (no vision available).
const LOCAL_SYSTEM = `You answer the question on the current page by returning a JSON action plan.
You do NOT see an image. You receive the page text, MathJax text, and a list of visible
controls. Each control has: role, id, text/aria label, rect {x,y,w,h}, value, and for
comboboxes its option labels.

Return ONLY JSON:
{"reason": "<one short sentence>", "confidence": 0-1, "actions": [ ... ]}

Allowed actions:
- {"type":"select","controlId":"<id>","option":"<exact option text>"}   for role=combobox
- {"type":"click","controlId":"<id>"}                                    for buttons/radio/checkbox/option
- {"type":"click","x":<cx>,"y":<cy>}    cx = rect.x + rect.w/2, cy = rect.y + rect.h/2
- {"type":"type","controlId":"<id>","text":"..."}
- {"type":"key","key":"Enter"}
- {"type":"drag","from":{"x":..,"y":..},"to":{"x":..,"y":..}}   drag-and-drop: "from" = center of the draggable tile/control rect, "to" = center of the dropzone/bucket control rect (look in CONTROLS for a dropzone/building-area control). Drag one tile at a time; repeat for each tile that must move. On tile-sort screens the titled bins are controls with dropzone=true and their text is the bin title; tray tiles have inTray=true. NEVER try to click a tile or a bin to move it — clicks do nothing on these screens, only a drag moves the tile.
- {"type":"placeTiles","text":"× 10","times":3}  PREFERRED for tile-builder widgets: places that bank tile into the dropzone N times (the bank tile respawns after each placement). Compute times from the target/preview numbers.
- Tiles with inDropzone=true are already placed; only bank tiles (no inDropzone flag) still need placing. Do not click tiles that are already in the dropzone.
- {"type":"scroll","dy":400}
- {"type":"wait","ms":500}

Rules:
- Read the question from SCREEN TEXT and MATH TEXT. Work out the correct answer.
- Prefer select/click by controlId; use coordinates only when no control matches.
- controlId MUST be copied exactly from CONTROLS. Never invent an id and never put a rectangle like "358,7,41,46" in controlId; for a rectangle use {"type":"click","x":..,"y":..}.
- Answer EVERY blank and EVERY part of the question. Screens often have multiple parts (e.g. choose an expression AND type a product). If any textbox/math-field is empty or any combobox says "Select an Answer", fill it too before finishing.
- ANSWER FIELDS lists each field with its CURRENT value. A field whose value is "" is EMPTY and must be filled. A field that already shows a number is already answered — do not retype the same number and do not append to it.
- PLACE-VALUE / SPLIT-ADDITION: when a number is split into hundreds+tens+ones and empty boxes sit under the Hundreds / Tens / Ones headings, each box wants the SUM of that column, not the digits printed above it. Example: 521 + 314 -> 500+300=800, 20+10=30, 1+4=5, so type 800, 30, 5. Never put two digits in a ones box (a ones sum is 0-9).
- PAIR/TOTAL DIRECTIONS (game-show rounds): add up EVERY pair first, then pick the pair that satisfies the direction (less than / more than / at least). Re-check the inequality sign before answering — the hint lines restate the estimates and are easy to misread.
- Compute the arithmetic yourself. Never copy numbers that are already printed in the question.
- If a Settings or "Are you still there?" dialog is open, close it first (CANCEL / KEEP WORKING).
- NEVER use commas in a numeric answer (write 160000, not 160,000): i-Ready rejects answers containing commas.
- If HAS CHECK BUTTON is true, click the Done/Check/Submit control last; otherwise the answer grades automatically after the last change.
- If a previous attempt was marked incorrect, choose a different answer.
- No prose outside the JSON.`;

async function solveWithLocal({ image, screen, apiKey, attempt, model, baseUrl, memoryHint, customInstructions }) {
  // Default: the fast keyed 8010 gateway (4B, ~10s/question, proven live).
  // Choosing the 35B in GUI Settings (base http://127.0.0.1:8080/v1, model
  // qwen4-35b) enables vision + low reasoning effort, with the 8010 gateway
  // as automatic fallback because llama-swap is shared and can evict it.
  const primaryBase = (baseUrl || process.env.LOCAL_AI_BASE || 'http://127.0.0.1:8010/v1').replace(/\/+$/, '');
  const primaryModel = model || process.env.LOCAL_AI_MODEL || 'sparkx2.5-4b';
  const visionCapable = /35b|gemma|vl|vision/i.test(primaryModel);
  const attempts = [];
  if (visionCapable && image) attempts.push({ base: primaryBase, model: primaryModel, withImage: true, timeout: 240000 });
  attempts.push({ base: primaryBase, model: primaryModel, withImage: false, timeout: primaryBase.includes(':8010') ? 120000 : 240000 });
  if (!primaryBase.includes(':8010')) {
    attempts.push({ base: 'http://127.0.0.1:8010/v1', model: 'sparkx2.5-4b', withImage: false, timeout: 120000 });
  }

  let lastError = null;
  const tried = new Set();
  for (const a of attempts) {
    const key = `${a.base}|${a.model}|${a.withImage}`;
    if (tried.has(key)) continue;
    tried.add(key);
    try {
      const userText = buildUserText(screen, attempt, memoryHint, customInstructions);
      const body = {
        model: a.model,
        temperature: 0,
        // The 35B spends tokens on reasoning; the 4B sometimes rambles and
        // truncates mid-plan. Give both room to finish the JSON object.
        max_tokens: /35b/i.test(a.model) ? 2000 : 1600,
        messages: [
          { role: 'system', content: a.withImage ? SYSTEM : LOCAL_SYSTEM },
          a.withImage
            ? { role: 'user', content: [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + image } }] }
            : { role: 'user', content: userText },
        ],
      };
      // llama-swap's 35B config defaults to high reasoning effort, which can
      // burn the whole budget before any answer text. Ask for low effort.
      if (/35b/i.test(a.model)) body.reasoning_effort = 'low';
      const r = await fetch(a.base + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(a.timeout),
      });
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        throw new Error(`local model HTTP ${r.status}: ${t.slice(0, 200)}`);
      }
      const j = await r.json();
      const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
      const content = msg.content || '';
      // Keep the model's reasoning visible: the GUI log shows it, so the
      // user can see whether the thinking was right when the grade lands.
      const thinking = msg.reasoning_content ? String(msg.reasoning_content).replace(/\s+/g, ' ').trim().slice(0, 600) : '';
      try {
        const plan = parsePlan(content);
        if (thinking) plan.thinking = thinking;
        return plan;
      } catch (e) {
        // Reasoning models sometimes leave the answer only in
        // reasoning_content when the budget runs out.
        if (msg.reasoning_content) {
          const plan = parsePlan(msg.reasoning_content);
          if (thinking) plan.thinking = thinking;
          return plan;
        }
        throw e;
      }
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('local model failed');
}

module.exports = { solve, SYSTEM, LOCAL_SYSTEM, parsePlan };
