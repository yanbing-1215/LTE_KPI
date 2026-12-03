// Expression upgrade helpers.
//
// The first released build let a KPI formula be a bare arithmetic expression
// over counter names (`pmRrcConnEstabSucc/pmRrcConnEstabAtt`). Formulas written
// that way still evaluate correctly, but 网管口径 formulas are normally written
// in SQL style (`sum(pmRrcConnEstabSucc)/sum(pmRrcConnEstabAtt)`), and the
// SQL-generating layer derives the aggregation from that wrapper. So that an
// installed copy picks up the new style, stored formulas are upgraded in place
// by wrapping every bare counter reference in its aggregation function.
//
// Guarantees:
//   * a counter already inside sum()/avg()/count()/min()/max() is left alone;
//   * a counter inside a `case ... end` causes the WHOLE case block to be
//     wrapped once (`sum(case when ... then x else 0 end)`), which is both the
//     SQL shape people write by hand and the only shape that stays correct
//     when the aggregate has to be pushed down;
//   * function names, keywords and the vector pseudo-column DCVECTOR_INDEX are
//     never wrapped;
//   * the result is re-parsed before it is returned; if the rewrite fails to
//     parse, the original string is returned unchanged.

import { parse, tokenize } from './expr.js';

const AGG_FUNCTIONS = new Set(['sum', 'avg', 'count', 'min', 'max']);
const NOT_COUNTERS = new Set([
  'dcvector_index',
  'case',
  'when',
  'then',
  'else',
  'end',
  'and',
  'or',
  'not',
  'null',
  'true',
  'false',
  'distinct',
]);

/** Index ranges [start, end) of every `case ... end` block, nesting aware. */function caseRegions(tokens) {
  const regions = [];
  const stack = [];
  tokens.forEach((token, index) => {
    if (token.type !== 'ident') return;
    const key = token.text.toLowerCase();
    if (key === 'case') stack.push(index);
    else if (key === 'end' && stack.length) regions.push([stack.pop(), index]);
  });
  return regions;
}

/**
 * Rewrites one formula into SQL-looking form.
 *
 * @param {string} source  the stored formula
 * @param {(name:string)=>({name:string,agg?:string}|null)} lookup  counter dictionary
 * @returns {string} the upgraded formula (unchanged when nothing applies)
 */
export function upgradeExpression(source, lookup) {
  const text = String(source ?? '');
  if (!text.trim()) return text;

  let tokens;
  try {
    tokens = tokenize(text);
  } catch {
    return text;
  }

  const significant = tokens.filter((token) => token.type !== 'eof');
  const regions = caseRegions(significant);
  const inRegion = new Array(significant.length).fill(-1);
  regions.forEach(([start, end], regionIndex) => {
    for (let index = start; index <= end; index += 1) inRegion[index] = regionIndex;
  });

  /** @type {{start:number,end:number,text:string}[]} */
  const edits = [];
  const wrappedRegions = new Set();

  significant.forEach((token, index) => {
    if (token.type !== 'ident') return;
    const key = token.text.toLowerCase();
    if (NOT_COUNTERS.has(key)) return;
    const next = significant[index + 1];
    if (next && next.text === '(') return; // function call, not a counter
    const def = lookup(key);
    if (!def) return;

    // Already aggregated? `sum( x )` — look back over the opening paren.
    const prev = significant[index - 1];
    if (prev && prev.text === '(') {
      const before = significant[index - 2];
      if (before && before.type === 'ident' && AGG_FUNCTIONS.has(before.text.toLowerCase())) return;
    }

    const agg = def.agg === 'max' || def.agg === 'min' ? def.agg : 'sum';
    const regionIndex = inRegion[index];
    if (regionIndex >= 0) {
      // Wrap the enclosing case block once instead of the single reference.
      if (wrappedRegions.has(regionIndex)) return;
      wrappedRegions.add(regionIndex);
      const [start, end] = regions[regionIndex];
      // Already `sum(case ... end)`? Then there is nothing left to do.
      const beforeCase = significant[start - 1];
      const beforeParen = significant[start - 2];
      if (
        beforeCase &&
        beforeCase.text === '(' &&
        beforeParen &&
        beforeParen.type === 'ident' &&
        AGG_FUNCTIONS.has(beforeParen.text.toLowerCase())
      ) {
        return;
      }
      const from = significant[start].position;
      const to = significant[end].position + significant[end].text.length;
      edits.push({ start: from, end: to, text: `sum(${text.slice(from, to)})` });
      return;
    }

    // Use the counter's dictionary aggregation so a peak counter becomes
    // max(pmRrcConnMax) rather than sum(pmRrcConnMax).
    edits.push({
      start: token.position,
      end: token.position + token.text.length,
      text: `${agg}(${token.text})`,
    });
  });

  if (!edits.length) return text;

  // Apply right-to-left so earlier offsets stay valid.
  let output = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
  }

  try {
    parse(output);
  } catch {
    return text;
  }
  return output;
}
