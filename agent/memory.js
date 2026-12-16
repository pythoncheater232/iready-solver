// Persistent learning memory: problems solved correctly are stored by a
// structural screen signature (host + normalized text + control skeleton),
// with actions saved by control *description* (role/label/options/index)
// instead of raw DOM ids, which change between visits. On a matching
// screen the stored plan is remapped onto the current controls and
// replayed without a model call. Wrong answers are remembered per screen
// and fed back into the model prompt. Stored as JSON next to the browser
// profile; override with READY_LEARN_FILE.
const fs = require('fs');
const path = require('path');
const os = require('os');

const norm = (s) => String(s || '').replace(/[×✕✖*·•]/g, 'x').replace(/\s+/g, ' ').trim().toLowerCase();
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const MAX_ENTRIES = 500;

function defaultFile() {
  return process.env.READY_LEARN_FILE
    || path.join(os.homedir(), '.local', 'share', 'iready-solver', 'learned.json');
}

function labelFromId(id) {
  let label = String(id).trim();
  const quoted = label.match(/'([^']+)'|"([^"]+)"/);
  if (quoted) label = quoted[1] || quoted[2];
  else label = label.replace(/^(button|btn)\b/i, '').replace(/^\s*with\s+(aria|label|text)\b/i, '').replace(/[-_]+/g, ' ').trim();
  return label;
}

class Memory {
  constructor(file = defaultFile()) {
    this.file = file;
    this.entries = {};
    this.wrong = {};
    this.statsData = { records: 0, replays: 0 };
    this.load();
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.entries = j.entries || {};
      this.wrong = j.wrong || {};
      this.statsData = j.stats || this.statsData;
    } catch (e) { /* first run: empty memory */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ entries: this.entries, wrong: this.wrong, stats: this.statsData }));
      fs.renameSync(tmp, this.file);
    } catch (e) { /* memory is best-effort; never crash the solver */ }
  }

  hostOf(screen) {
    try { return new URL(screen.url || '').host; } catch (e) { return ''; }
  }

  signature(screen) {
    const skeleton = (screen.controls || [])
      .map((c) => `${c.role}:${(c.options || []).map(norm).join('/')}`).join('|');
    return `${this.hostOf(screen)}\n${clean(screen.text).slice(0, 4000)}\n${skeleton}`;
  }

  descriptor(screen, controlId) {
    const controls = screen.controls || [];
    const idx = controls.findIndex((c) => c.id && c.id === controlId);
    if (idx < 0) return null;
    const c = controls[idx];
    return { index: idx, role: c.role, text: c.text || '', aria: c.aria || '' };
  }

  selectorOf(d) {
    return `${d.role} ${d.aria || d.text || ('#' + d.index)}`;
  }

  /** Convert a live plan into cacheable actions, or null if any action
   * cannot be remapped onto a future screen (coords, drags, keys). */
  mappableActions(screen, actions) {
    const out = [];
    for (const a of actions) {
      if (a.type === 'select') {
        const d = this.descriptor(screen, a.controlId);
        if (!d) return null;
        out.push({ type: 'select', desc: d, option: a.option });
      } else if (a.type === 'click' && a.controlId && !/^(null|undefined)$/i.test(String(a.controlId).trim())) {
        const d = this.descriptor(screen, a.controlId);
        if (d) out.push({ type: 'click', desc: d });
        else out.push({ type: 'click', text: labelFromId(a.controlId) });
      } else if (a.type === 'click' && a.text !== undefined) {
        out.push({ type: 'click', text: a.text });
      } else if (a.type === 'type' && a.controlId) {
        const d = this.descriptor(screen, a.controlId);
        if (!d) return null;
        out.push({ type: 'type', desc: d, text: a.text });
      } else if (a.type === 'wait') {
        out.push({ type: 'wait', ms: a.ms });
      } else {
        return null;
      }
    }
    return out.length ? out : null;
  }

  findControl(screen, desc, option) {
    const controls = screen.controls || [];
    let pool;
    if (option !== undefined) {
      const wanted = norm(option);
      pool = controls.filter((c) => c.role === 'combobox'
        && (c.options || []).some((o) => norm(o) === wanted || norm(o).includes(wanted) || wanted.includes(norm(o))));
    } else {
      pool = controls.filter((c) => c.role === desc.role);
    }
    if (!pool.length) return null;
    if (desc.index != null && pool.includes(controls[desc.index])) return controls[desc.index];
    return pool.find((c) => (desc.aria && c.aria === desc.aria) || (desc.text && c.text === desc.text)) || pool[0];
  }

  /** Replay plan for an identical screen, remapped to current control ids. */
  lookup(screen) {
    const entry = this.entries[this.signature(screen)];
    if (!entry) return null;
    const actions = [];
    for (const ca of entry.actions) {
      if (ca.type === 'select') {
        const c = this.findControl(screen, ca.desc, ca.option);
        if (!c || !c.id) return null;
        actions.push({ type: 'select', controlId: c.id, option: ca.option });
      } else if (ca.type === 'click' && ca.desc) {
        const c = this.findControl(screen, ca.desc);
        if (!c || !c.id) return null;
        actions.push({ type: 'click', controlId: c.id });
      } else if (ca.type === 'click') {
        actions.push({ type: 'click', text: ca.text });
      } else if (ca.type === 'type') {
        const c = this.findControl(screen, ca.desc);
        if (!c || !c.id) return null;
        actions.push({ type: 'type', controlId: c.id, text: ca.text });
      } else if (ca.type === 'wait') {
        actions.push({ type: 'wait', ms: ca.ms });
      } else {
        return null;
      }
    }
    return { plan: { actions, reason: `memory (${entry.hits} prior solves)` }, entry };
  }

  hint(screen) {
    const parts = [];
    for (const w of this.wrong[this.signature(screen)] || []) {
      parts.push(`Previously wrong on this screen: ${w.selector} -> "${w.bad}". Do not choose that again.`);
    }
    const host = this.hostOf(screen);
    const hostCount = Object.keys(this.entries).filter((k) => k.startsWith(host)).length;
    if (hostCount) parts.push(`Memory: ${hostCount} solved screen(s) learned for ${host || 'this site'}.`);
    return parts.join('\n');
  }

  record(screen, plan, feedback, fromCache) {
    if (!plan || !Array.isArray(plan.actions)) return;
    const sig = this.signature(screen);
    if (feedback === 'correct') {
      this.statsData.records++;
      if (fromCache && this.entries[sig]) {
        this.entries[sig].hits = (this.entries[sig].hits || 0) + 1;
        this.statsData.replays++;
      } else {
        const mappable = this.mappableActions(screen, plan.actions);
        if (mappable) {
          this.entries[sig] = {
            actions: mappable, hits: 1, host: this.hostOf(screen), learnedAt: new Date().toISOString(),
          };
          const keys = Object.keys(this.entries);
          if (keys.length > MAX_ENTRIES) {
            for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete this.entries[k];
          }
        }
      }
      delete this.wrong[sig];
    } else if (feedback === 'incorrect') {
      const list = this.wrong[sig] || (this.wrong[sig] = []);
      for (const a of plan.actions) {
        if (a.type === 'select' && a.controlId) {
          const d = this.descriptor(screen, a.controlId);
          if (d && !list.some((w) => w.selector === this.selectorOf(d) && w.bad === a.option)) {
            list.push({ selector: this.selectorOf(d), bad: a.option });
          }
        } else if (a.type === 'click' && a.controlId) {
          const d = this.descriptor(screen, a.controlId);
          if (d) {
            const bad = d.aria || d.text || a.controlId;
            if (!list.some((w) => w.selector === this.selectorOf(d) && w.bad === bad)) {
              list.push({ selector: this.selectorOf(d), bad });
            }
          }
        }
      }
      delete this.entries[sig]; // a proven-wrong grade kills any stored plan for this screen
    }
    this.save();
  }

  /** Learn a screen whose plan needs no grade to be correct: click-only
   * plans (Continue arrows, interstitial buttons). Stored under the same
   * signature so lookup() replays it instantly next time. The runner only
   * calls this after the click visibly left the screen. */
  recordRoutine(screen, plan) {
    if (!plan || !Array.isArray(plan.actions) || !plan.actions.length) return;
    if (!plan.actions.every((a) => a.type === 'click')) return;
    const sig = this.signature(screen);
    if (this.entries[sig]) return; // already learned (graded answer wins)
    const mappable = this.mappableActions(screen, plan.actions);
    if (!mappable) return;
    // Choice clicks are answers, not routine navigation: learning a wrong
    // pick here replays it forever. Routine means nav buttons
    // (Continue/Next/Done) only.
    if (mappable.some((a) => a.desc && ['presentation', 'radio', 'checkbox', 'option'].includes(a.desc.role))) return;
    this.entries[sig] = {
      actions: mappable, hits: 1, host: this.hostOf(screen), learnedAt: new Date().toISOString(), routine: true,
    };
    const keys = Object.keys(this.entries);
    if (keys.length > MAX_ENTRIES) {
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete this.entries[k];
    }
    this.statsData.records++;
    this.save();
  }

  stats() {
    return {
      entries: Object.keys(this.entries).length,
      wrongScreens: Object.keys(this.wrong).length,
      records: this.statsData.records || 0,
      replays: this.statsData.replays || 0,
    };
  }
}

module.exports = { Memory };
