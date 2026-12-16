// Deterministic answers for i-Ready's place-value mathpad screens.
//
// A small text-only model copies the digits it sees ("break apart 271" ->
// 2, 7, 1) instead of 200, 70, 1, and on retries it appends values across
// boxes. These layouts have an exact answer derivable from the question
// text, so compute it locally and skip the model entirely.

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// i-Ready prints thousands separators ("3,642"). Strip them so Number() and
// the digit arithmetic below see plain integers.
function stripCommas(s) {
  let out = String(s || '');
  for (let i = 0; i < 4; i++) out = out.replace(/(\d),(?=\d{3}\b)/g, '$1');
  return out;
}

function textFields(screen) {
  return (screen.controls || []).filter((c) =>
    (c.role === 'textbox' || c.role === 'input' || c.tag === 'input')
    && c.id && c.role !== 'button');
}

function isEmpty(c) {
  // Use the live input value only. `text` on these controls is the aria label
  // ("hundreds"), not a value, so treating it as a value hid empty fields.
  return c.value === undefined || c.value === null || String(c.value).trim() === '';
}

function planFor(fields, values, reason) {
  return {
    reason,
    confidence: 1,
    actions: fields.map((f, i) => ({ type: 'type', controlId: f.id, text: String(values[i]) })),
  };
}

function byLabel(fields, name) {
  return fields.find((f) => new RegExp(name, 'i').test(`${f.aria || ''} ${f.text || ''}`));
}

const PLACES = [
  { name: 'thousands', weight: 1000 },
  { name: 'hundreds', weight: 100 },
  { name: 'tens', weight: 10 },
  { name: 'ones', weight: 1 },
];

/** Column sum for place `weight`: (digit of a + digit of b) * weight. */
function columnSum(a, b, weight) {
  const da = Math.floor(a / weight) % 10;
  const db = Math.floor(b / weight) % 10;
  return (da + db) * weight;
}

/**
 * Return a ready-to-run plan for a recognised place-value screen, or null
 * when the layout is not one of those (then the model decides).
 */
function planMathScreen(screen) {
  const text = stripCommas(clean(screen.text));
  const fields = textFields(screen);
  // No early return on empty fields: estimate screens have no textboxes
  // at all, and the branches below fail safe to null without fields.

  // "First, break apart 271 into hundreds, tens, and ones."
  const apart3 = text.match(/break apart\s+(\d{1,7})\s+into hundreds, tens, and ones/i);
  if (apart3) {
    const n = Number(apart3[1]);
    const targets = [byLabel(fields, 'hundreds'), byLabel(fields, 'tens'), byLabel(fields, 'ones')];
    if (targets.every(Boolean)) {
      const values = PLACES.slice(1).map((p) => columnSum(n, 0, p.weight));
      return planFor(targets, values, `break apart ${n} = ${values.join(' + ')}`);
    }
  }

  // "Break apart 3,642 into thousands, hundreds, tens, and ones."
  const apart4 = text.match(/break apart\s+(\d{1,7})\s+into thousands, hundreds, tens, and ones/i);
  if (apart4) {
    const n = Number(apart4[1]);
    const targets = PLACES.map((p) => byLabel(fields, p.name));
    if (targets.every(Boolean)) {
      const values = PLACES.map((p) => columnSum(n, 0, p.weight));
      return planFor(targets, values, `break apart ${n} = ${values.join(' + ')}`);
    }
  }

  // "Which number is the best estimate for 592 + 185?" with boxed numeric
  // choices (role=presentation). Several warm-ups share one screen; the
  // answered ones sit above, so only the last choice row (greatest y) is
  // the live question.
  const estimates = [...text.matchAll(/best estimate for\s+(\d{1,7})\s*\+\s*(\d{1,7})/gi)];
  if (estimates.length) {
    const last = estimates[estimates.length - 1];
    const sum = Number(last[1]) + Number(last[2]);
    const numeric = (screen.controls || []).filter((c) => {
      if (!c.id || /^audio-btn-|^top-bar-/.test(c.id)) return false;
      if (!['presentation', 'button', 'radio', 'option'].includes(c.role || '') && c.tag !== 'button') return false;
      return /^\d+$/.test(String(c.text || '').replace(/,/g, '').trim());
    });
    if (numeric.length >= 2) {
      const rowY = Math.max(...numeric.map((c) => c.y || 0));
      const row = numeric.filter((c) => Math.abs((c.y || 0) - rowY) < 12);
      if (row.length >= 2) {
        let best = null;
        for (const c of row) {
          const v = Number(String(c.text).replace(/,/g, ''));
          if (!best || Math.abs(v - sum) < Math.abs(best.v - sum)) best = { c, v };
        }
        return {
          reason: `best estimate for ${last[1]} + ${last[2]} = ${sum} is ${best.v}`,
          confidence: 1,
          actions: [{ type: 'click', controlId: best.c.id }],
        };
      }
    }
  }

  // "What is 521 + 314?" / "Find 271 + 265." / "What is the sum? 521 + 314 ="
  const add = text.match(/(?:what is|find)\s+(\d{1,7})\s*\+\s*(\d{1,7})/i)
    || text.match(/(?:sum|total)[^0-9]{0,60}(\d{1,7})\s*\+\s*(\d{1,7})/i);
  if (!add) return null;
  const a = Number(add[1]);
  const b = Number(add[2]);

  // A single empty box asks for the total.
  const empty = fields.filter(isEmpty);
  if (empty.length === 1) {
    return planFor(empty, [a + b], `${a} + ${b} = ${a + b}`);
  }

  // Boxes labelled thousands/hundreds/tens/ones: one sum per column.
  const labeled = PLACES
    .map((p) => ({ place: p, field: byLabel(fields, p.name) }))
    .filter((x) => x.field);
  if (labeled.length >= 3) {
    const values = labeled.map(({ place }) => columnSum(a, b, place.weight));
    return planFor(labeled.map((x) => x.field), values,
      `${a} + ${b} by place value = ${values.join(' + ')}`);
  }

  // Unlabelled boxes: left-to-right is most-significant first.
  if (empty.length === 3 || empty.length === 4) {
    const places = empty.length === 4 ? PLACES : PLACES.slice(1);
    const cols = empty.slice().sort((x, y) => x.x - y.x);
    const values = places.map((p) => columnSum(a, b, p.weight));
    return planFor(cols, values, `${a} + ${b} by place value = ${values.join(' + ')}`);
  }

  return null;
}

module.exports = { planMathScreen };
