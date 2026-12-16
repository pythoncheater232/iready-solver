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
 * a's place-value pieces after regrouping for a − b: simulate borrows from
 * the ones up (each column that is short takes 10x its weight from the next
 * higher piece). E.g. 316 − 144 → [200, 110, 6]. A piece can go negative
 * only when a < b, which callers treat as bail.
 */
function regroupedPieces(a, b, weights) {
  const pieces = weights.map((w) => (Math.floor(a / w) % 10) * w);
  for (let i = pieces.length - 1; i >= 0; i--) {
    const w = weights[i];
    const need = (Math.floor(b / w) % 10) * w;
    if (pieces[i] < need && i > 0) {
      pieces[i] += 10 * w;
      pieces[i - 1] -= 10 * w;
    }
  }
  return pieces;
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

  // "First, break apart 683 into hundreds, tens, and ones. Next, break
  // apart 432 ..." — two triples may share one screen. Chunk the fields
  // into rows (by y) in reading order, match row i to number i, and skip
  // rows already filled: the old first-match code re-typed 683's values
  // while 432's boxes were the empty ones.
  const apart3 = [...text.matchAll(/break apart\s+(\d{1,7})\s+into hundreds, tens, and ones/gi)];
  if (apart3.length) {
    const boxes = fields.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const rows = [];
    for (const f of boxes) {
      const row = rows.find((r) => Math.abs(r.y - f.y) < 30);
      if (row) row.fields.push(f);
      else rows.push({ y: f.y, fields: [f] });
    }
    rows.sort((a, b) => a.y - b.y);
    for (let i = 0; i < Math.min(rows.length, apart3.length); i++) {
      if (rows[i].fields.length < 3) continue;
      const n = Number(apart3[i][1]);
      const values = PLACES.slice(1).map((p) => columnSum(n, 0, p.weight));
      const targets = [];
      const vals = [];
      rows[i].fields.slice(0, 3).forEach((f, j) => {
        if (isEmpty(f)) { targets.push(f); vals.push(values[j]); }
      });
      if (targets.length) return planFor(targets, vals, `break apart ${n} = ${values.join(' + ')}`);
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

  // Goal-estimate: a table of per-class counts, a goal threshold, and
  // choices like "Yes, the total ... is a bit greater than 800" / "close to
  // 1,000" / "a bit less than 800". Small models compute the sum right and
  // then flip the inequality in words (673 called "greater than 700"), so
  // pick by distance with the direction word matching the sign.
  const goal = text.match(/goal is to collect (more|less) than\s+(\d{1,7})/i);
  if (goal) {
    const T = Number(goal[2]);
    const summands = [...text.matchAll(/class\s*[a-z]\s+(\d{1,7})/gi)].map((m) => Number(m[1]));
    const choices = (screen.controls || []).filter((c) =>
      c.id && /total number of/i.test(clean(c.text)));
    if (summands.length >= 2 && choices.length >= 2) {
      const S = summands.reduce((a, b) => a + b, 0);
      let best = null;
      for (const c of choices) {
        const ct = clean(c.text);
        const than = ct.match(/than\s+(\d{1,7})/i);
        const close = ct.match(/close to\s+(\d{1,7})/i);
        let score = null;
        if (than) {
          const v = Number(than[1]);
          const dirOk = /greater than/i.test(ct) ? S > v : /less than/i.test(ct) ? S < v : false;
          if (dirOk && Math.abs(v - T) < 1) score = Math.abs(v - S);
        } else if (close) {
          score = Math.abs(Number(close[1]) - S);
        }
        if (score !== null && (!best || score < best.score)) best = { c, score };
      }
      if (best) {
        return {
          reason: `${summands.join(' + ')} = ${S} vs goal ${T}: "${clean(best.c.text).slice(0, 60)}"`,
          confidence: 1,
          actions: [{ type: 'click', controlId: best.c.id }],
        };
      }
    }
  }

  // Pair choice: each answer is two priced/weighed items ("X for $2,109
  // plus Y for $3,211", "a car that weighs 1,904 pounds and ... 2,838") and
  // the prompt gives a total threshold ("must be less than $5,000", "can
  // pull a total of 5,000 pounds", "more than 800 all together"). Models
  // sum the pairs right and then flip the inequality — or stubbornly repeat
  // the same wrong pair on retries — so evaluate every pair here.
  {
    const ptxt = text.replace(/(\d)\.(\d{3})\b/g, '$1$2');
    let op = null;
    let T = null;
    const cap = ptxt.match(/total of\s+\$?\s*(\d{1,7})/i);
    const dir = ptxt.match(/(less than|more than|at least|at most|greater than|exceeds?|exactly|equals?)\s*\$?\s*(\d{1,7})/i);
    const near = ptxt.match(/(?:closest to|nearest to|about|approximately)\s*\$?\s*(\d{1,7})/i);
    if (cap && !/(less|more|greater|at least|at most)/i.test(ptxt.slice(Math.max(0, cap.index - 30), cap.index + 10))) {
      op = '<='; T = Number(cap[1]);
    } else if (dir) {
      const w = dir[1].toLowerCase();
      T = Number(dir[2]);
      op = /less/.test(w) ? '<' : /at most/.test(w) ? '<=' : /at least/.test(w) ? '>=' : /more|greater|exceed/.test(w) ? '>' : '=';
    } else if (near) {
      op = '~'; T = Number(near[1]);
    }
    if (op && T !== null) {
      const pairs = [];
      for (const c of (screen.controls || [])) {
        if (!c.id || !['presentation', 'button', 'radio', 'option'].includes(c.role || '')) continue;
        const ct = clean(c.text).replace(/(\d)\.(\d{3})\b/g, '$1$2').replace(/,/g, '');
        if (!/plus|weighs|pounds|for\s*\$|\band\b/i.test(ct)) continue;
        const nums = [...ct.matchAll(/\d+/g)].map((m) => Number(m[0])).filter((n) => n > 0);
        if (nums.length >= 2) pairs.push({ c, sum: nums[0] + nums[1] });
      }
      if (pairs.length >= 2) {
        const sat = (s, o) => o === '<' ? s < T : o === '<=' ? s <= T : o === '>' ? s > T : o === '>=' ? s >= T : o === '=' ? s === T : true;
        const est = (s) => Math.round(s / 100) * 100;
        let pool = pairs.filter((p) => sat(p.sum, op));
        const estPool = pairs.filter((p) => sat(est(p.sum), op));
        if (op !== '~' && estPool.length === 1) pool = estPool;
        let pick = null;
        if (op === '~') pick = pairs.reduce((a, b) => (Math.abs(b.sum - T) < Math.abs(a.sum - T) ? b : a));
        else if (pool.length === 1) pick = pool[0];
        else if (pool.length > 1) pick = pool.reduce((a, b) => (Math.abs(b.sum - T) < Math.abs(a.sum - T) ? b : a));
        if (pick) {
          return {
            reason: `pair sums ${pairs.map((p) => p.sum).join(', ')} vs ${op} ${T}: "${clean(pick.c.text).slice(0, 60)}"`,
            confidence: 1,
            actions: [{ type: 'click', controlId: pick.c.id }],
          };
        }
      }
    }
  }

  // Tile-sort: "decide whether the sum is closer to 800 or 900" with an
  // expression tile in the tray and titled bins. Clicks cannot move tiles
  // (the model looped here, and once dragged a correct tile into the wrong
  // bin), so the planner owns placement: drag tray tiles to the nearer
  // bin, drag misplaced tiles back, and submit when already correct.
  const closer = text.match(/closer to\s+(\d{1,7})\s+or\s+(\d{1,7})/i);
  if (closer) {
    const lo = Number(closer[1]);
    const hi = Number(closer[2]);
    const exprOf = (c) => c.id && clean(c.text).match(/^(\d{1,7})\s*\+\s*(\d{1,7})$/);
    const targetFor = (sum) => Math.abs(sum - lo) <= Math.abs(sum - hi) ? lo : hi;
    const dragTo = (tile, sum) => {
      const pick = targetFor(sum);
      return {
        reason: `${clean(tile.text)} = ${sum} is closer to ${pick}`,
        confidence: 1,
        actions: [{ type: 'drag', controlId: tile.id, targetText: `Closer to ${pick}` }],
      };
    };
    const trayTile = (screen.controls || []).find((c) => exprOf(c) && c.inTray);
    if (trayTile) {
      const m = exprOf(trayTile);
      return dragTo(trayTile, Number(m[1]) + Number(m[2]));
    }
    const bins = (screen.controls || []).filter((c) => c.dropzone && c.text);
    for (const tile of (screen.controls || []).filter((c) => exprOf(c) && c.inBin)) {
      const m = exprOf(tile);
      const sum = Number(m[1]) + Number(m[2]);
      const want = targetFor(sum);
      const cx = (tile.x || 0) + Math.round((tile.w || 0) / 2);
      const cy = (tile.y || 0) + Math.round((tile.h || 0) / 2);
      const cur = bins.find((b) => cx >= b.x && cx <= b.x + b.w && cy >= b.y - 4 && cy <= b.y + b.h + 160);
      if (!cur || clean(cur.text).toLowerCase() !== `closer to ${want}`) return dragTo(tile, sum);
    }
    if (screen.hasCheck && (screen.controls || []).some((c) => exprOf(c) && c.inBin)) {
      return {
        reason: 'tile already in the correct bin; submitting',
        confidence: 1,
        actions: [{ type: 'click', text: 'Done' }],
      };
    }
  }

  // Regroup-choice: "Do you need to regroup before you subtract?" over
  // A − B with Yes-hundred / Yes-ten / No choices. Compare digits column
  // by column from the ones up; the first column that borrows decides.
  if (/do you need to regroup/i.test(text)) {
    const m = text.match(/(\d{1,7})\s*[−–-]\s*(\d{1,7})/);
    const choices = (screen.controls || []).filter((c) => c.id && /regroup|no regrouping/i.test(clean(c.text)));
    if (m && choices.length >= 2) {
      const A = Number(m[1]);
      const B = Number(m[2]);
      const dig = (n, w) => Math.floor(n / w) % 10;
      let want = /no regrouping/i;
      if (dig(A, 1) < dig(B, 1)) want = /regroup a ten/i;
      else if (dig(A, 10) < dig(B, 10)) want = /regroup a hundred/i;
      else if (dig(A, 100) < dig(B, 100)) want = /regroup a thousand/i;
      const pick = choices.find((c) => want.test(clean(c.text)));
      if (pick) {
        return {
          reason: `${A} − ${B}: columns ${dig(A, 100)}${dig(A, 10)}${dig(A, 1)} vs ${dig(B, 100)}${dig(B, 10)}${dig(B, 1)} -> "${clean(pick.text).slice(0, 50)}"`,
          confidence: 1,
          actions: [{ type: 'click', controlId: pick.id }],
        };
      }
    }
  }

  // Regrouping break-apart blank: "Complete the equation to show how to
  // break apart 316 using regrouping. 316 = 200 + [ ] + 6" (316 − 144, the
  // hundred was regrouped into tens, so the blank is 110, not the 100 the
  // model typed). Derive the regrouped pieces from A − B by simulating the
  // borrows, then only fire when the visible equation (last "A =" tail)
  // agrees: exactly one empty addend slot, every printed addend equal to
  // its regrouped piece, and A − (printed sum) equal to the blank piece.
  // Any disagreement bails to the model instead of guessing.
  const apartRegroup = text.match(/break apart\s+(\d{1,7})\s+using regrouping/i);
  if (apartRegroup && fields.length === 1) {
    const A = Number(apartRegroup[1]);
    const sub = text.match(/(\d{1,7})\s*[−–-]\s*(\d{1,7})/);
    const gradedR = screen.feedback && (screen.feedback.correct || screen.feedback.incorrect);
    if (sub && Number(sub[1]) === A && !gradedR) {
      const B = Number(sub[2]);
      const weights = [];
      for (let w = 1; w <= A; w *= 10) weights.unshift(w);
      const pieces = regroupedPieces(A, B, weights);
      const tailIdx = text.lastIndexOf(`${A} =`);
      if (tailIdx >= 0) {
        const chunks = text.slice(tailIdx + `${A} =`.length).split('+');
        if (chunks.length === pieces.length) {
          let blank = -1;
          let knownSum = 0;
          let ok = true;
          for (let i = 0; i < chunks.length; i++) {
            const t = chunks[i].trim();
            if (!t) {
              if (blank >= 0) { ok = false; break; }
              blank = i;
              continue;
            }
            const m = t.match(/^(\d+)([\s\S]*)$/);
            if (!m) { ok = false; break; }
            const rest = m[2].trim();
            // A following digit/"." means the mathpad keys (1 2 3 ...), not
            // a printed addend — this slot is the blank.
            if (/^[0-9.]/.test(rest)) {
              if (blank >= 0) { ok = false; break; }
              blank = i;
              continue;
            }
            const v = Number(m[1]);
            if (v !== pieces[i]) { ok = false; break; }
            knownSum += v;
          }
          if (ok && blank >= 0 && A - knownSum === pieces[blank]) {
            return planFor(fields, [pieces[blank]],
              `break apart ${A} using regrouping: ${A} = ${pieces.join(' + ')} (blank ${pieces[blank]})`);
          }
        }
      }
    }
  }

  // Regroup-count micro-step: "Complete the equation to show how many
  // ones there are now" after regrouping a ten into ones. The single box
  // wants the regrouped place value: digit + 10 if this column borrowed,
  // minus 1 digit if the column below borrowed from it.
  const regroupCount = text.match(/how many (ones|tens|hundreds|thousands)(?:\s+are)?\s+there\s+(?:are\s+)?now/i);
  if (regroupCount) {
    const m = text.match(/(\d{1,7})\s*[−–-]\s*(\d{1,7})/);
    const box = fields.find((f) => isEmpty(f)) || fields[0];
    if (m && box) {
      const A = Number(m[1]);
      const B = Number(m[2]);
      const dig = (n, w) => Math.floor(n / w) % 10;
      const w = { ones: 1, tens: 10, hundreds: 100, thousands: 1000 }[regroupCount[1].toLowerCase()];
      const borrowedInto = dig(A, w) < dig(B, w);
      const lowerW = w / 10;
      const borrowedOut = lowerW >= 1 && dig(A, lowerW) < dig(B, lowerW);
      const value = (dig(A, w) - (borrowedOut ? 1 : 0) + (borrowedInto ? 10 : 0)) * w;
      return planFor([box], [value], `${A} − ${B}: ${regroupCount[1]} now = ${value}`);
    }
  }

  // Stacked-column boxes: "Now, subtract hundreds from hundreds, tens from
  // tens, and ones from ones" over A − B (or the addition twin). One box
  // per column holds the digit difference. On borrowing screens the naive
  // digit difference goes negative (316 − 144: tens 1 − 4), and bailing to
  // the model there made it type the final difference (172) into the
  // hundreds box — so compute columns from a's regrouped pieces instead
  // ([200,110,6] − [100,40,4] = 100,70,2). Only a still-negative column
  // (A < B) bails. Rows are matched positionally because on these screens
  // the box aria-labels carry values, not place names.
  const colPhrase = text.match(/(subtract|add) hundreds from hundreds/i)
    || text.match(/(subtract|add) hundreds to hundreds/i);
  const colExpr = colPhrase && text.match(/(\d{1,7})\s*[+\u2212\u2013-]\s*(\d{1,7})/);
  if (colPhrase && colExpr) {
    const isSub = /subtract/i.test(colPhrase[1]);
    const A = Number(colExpr[1]);
    const B = Number(colExpr[2]);
    const places = PLACES.filter((p) => p.weight >= 1 && (/thousands/i.test(text) || p.weight < 1000));
    const digit = (n, w) => Math.floor(n / w) % 10;
    let values = places.map((p) => (isSub ? digit(A, p.weight) - digit(B, p.weight) : digit(A, p.weight) + digit(B, p.weight)) * p.weight);
    if (isSub && values.some((v) => v < 0)) {
      const pieces = regroupedPieces(A, B, places.map((p) => p.weight));
      values = places.map((p, i) => pieces[i] - digit(B, p.weight) * p.weight);
    }
    if (!values.some((v) => v < 0)) {
      const boxes = fields.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
      const rows = [];
      for (const f of boxes) {
        const row = rows.find((r) => Math.abs(r.y - f.y) < 30);
        if (row) row.fields.push(f);
        else rows.push({ y: f.y, fields: [f] });
      }
      const row = rows.filter((r) => r.fields.length === places.length).pop();
      // Math boxes read disabled until activated (typeInto activates), so
      // disabled alone must not bail — only a live grade locks the screen.
      const graded = screen.feedback && (screen.feedback.correct || screen.feedback.incorrect);
      if (row && !graded) {
        // The same screen often ends with a lone total box ("What is the
        // difference? 683 − 432 = [ ]") below the columns — fill it too, or
        // the submit poll grades whatever stale value sits there.
        const trailing = rows.filter((r) => r.y > row.y + 30 && r.fields.length === 1);
        const targets = row.fields.slice();
        const vals = values.slice();
        if (trailing.length) {
          targets.push(trailing[trailing.length - 1].fields[0]);
          vals.push(isSub ? A - B : A + B);
        }
        const op = isSub ? '\u2212' : '+';
        return planFor(targets, vals, `${A} ${op} ${B} by place value = ${values.join(' + ')}${trailing.length ? `; total ${vals[vals.length - 1]}` : ''}`);
      }
    }
  }

  // Final difference box on its own screen/part: "What is the difference?
  // 683 − 432 = [ ]". Models copy a column value (200) into it instead of
  // the total (251).
  const finSub = text.match(/difference[^0-9]{0,80}(\d{1,7})\s*[−–-]\s*(\d{1,7})\s*=/i);
  if (finSub) {
    const A = Number(finSub[1]);
    const B = Number(finSub[2]);
    if (A >= B) {
      const boxes = fields.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x));
      const rows = [];
      for (const f of boxes) {
        const row = rows.find((r) => Math.abs(r.y - f.y) < 30);
        if (row) row.fields.push(f);
        else rows.push({ y: f.y, fields: [f] });
      }
      const singles = rows.filter((r) => r.fields.length === 1);
      const graded2 = screen.feedback && (screen.feedback.correct || screen.feedback.incorrect);
      if (singles.length && !graded2) {
        return planFor([singles[singles.length - 1].fields[0]], [A - B], `${A} − ${B} = ${A - B}`);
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
