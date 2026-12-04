// KPI resolution and in-memory evaluation.
//
// A KPI is (expression, dependency counters). The database only ever supplies
// SUM(raw_counter) per group; this module turns those sums into KPI values.
// Doing it here rather than in SQL is deliberate: SUM(rate) is "average of
// rates" and cannot be re-aggregated when the user switches dimension.
//
// Vector counters need one extra decision per counter: which DCVECTOR_INDEX bin
// to read. The user's reference formula spells it out
//   sum(case when DCVECTOR_INDEX=1 then pmErabQciLevSum else 0 end)/720
// so the bin is recovered FROM THE EXPRESSION rather than being a hidden global
// setting. That keeps the formula working verbatim and makes the chosen bin
// visible on screen.

import { extractIdentifiers, parse, evaluateAst, DIMENSION_NAMES, dimensionScopeKey } from './expr.js';
import { VECTOR_FAMILIES } from './catalog.js';

export class KpiError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KpiError';
  }
}

const RESERVED = new Set(['dcvector_index']);

/**
 * Result-column label for one counter projection.
 *
 * A vector counter can legitimately be needed at several DCVECTOR_INDEX bins in
 * the SAME query: QCI1_ERAB建立成功率 reads pmErabEstabSuccInitQci at bin 1 and
 * QCI5_ERAB建立成功率 reads the very same physical column at bin 5. SQL cannot
 * project one name twice, so each (column, bin) pair gets its own label and the
 * bin-less form keeps the bare name (so existing CSVs and the raw-column view
 * stay unchanged when no bin is involved).
 */
export function counterColumn(name, vectorIndex) {
  const base = String(name ?? '');
  if (vectorIndex === null || vectorIndex === undefined) return base;
  return `${base}__v${Number(vectorIndex)}`;
}

/**
 * Comparisons on `DCVECTOR_INDEX` that pick which bin(s) of a vector counter to
 * read.
 *
 * Both shapes matter in practice:
 * - Equality picks one bin: QCI1 traffic is `DCVECTOR_INDEX = 1`, and a weighted
 *   average over a distribution needs every bin at once (`CCE利用率` sums bins
 *   0..19 with weights 2.5%..97.5%).
 * - A range picks a slice: CQI is reported as 16 bins where bin N is "CQI = N",
 *   so "64QAM share" is `DCVECTOR_INDEX >= 10`.
 *
 * Equality used to be the only accepted form and was limited to one bin per KPI,
 * which made a weighted average over a distribution impossible to express.
 */
const SLICE_OPS = new Set(['=', '<', '>', '<=', '>=', '<>', '!=']);

/** Suffix per comparison. `=` keeps the historical `__vN` form. */
const SLICE_CODES = { '<': 'lt', '>': 'gt', '<=': 'le', '>=': 'ge', '<>': 'ne', '!=': 'ne' };

/** Mirror a comparison when DCVECTOR_INDEX sits on the right-hand side. */
const SLICE_FLIP = { '=': '=', '<': '>', '>': '<', '<=': '>=', '>=': '<=', '<>': '<>', '!=': '!=' };

/**
 * Result-column label for one counter read through a bin selector.
 *
 * One physical column can be needed several ways in one query (a distribution is
 * normalised by its own total, and a weighted average reads every bin), so the
 * label carries the selector: `pmRadioUeRepCqiDistr__vge10`,
 * `pmPdcchCceUtil__v7`, and the bare `pmRadioUeRepCqiDistr` all coexist.
 *
 * Equality keeps the historical `__vN` spelling so existing templates, exports
 * and column references stay valid.
 */
export function sliceColumn(name, slice) {
  const base = String(name ?? '');
  if (!slice) return base;
  if (slice.op === '=') return counterColumn(base, Number(slice.value));
  const code = SLICE_CODES[slice.op] ?? 'eq';
  return `${base}__v${code}${Number(slice.value)}`;
}

/** Human-readable form of a slice, e.g. `DCVECTOR_INDEX >= 10`. */
export function sliceLabel(slice) {
  return slice ? `DCVECTOR_INDEX ${slice.op} ${Number(slice.value)}` : '';
}

/**
 * Reads a `DCVECTOR_INDEX <op> <literal>` comparison, normalising the flipped
 * form (`10 <= DCVECTOR_INDEX`) to the canonical one.
 * @returns {{op:string, value:number}|null}
 */
function vectorPredicateOf(node) {
  if (!node || node.type !== 'binary' || !SLICE_OPS.has(node.op)) return null;
  const { left, right } = node;
  if (left?.type === 'identifier' && left.key === 'dcvector_index' && right?.type === 'number') {
    return { op: node.op, value: right.value };
  }
  if (right?.type === 'identifier' && right.key === 'dcvector_index' && left?.type === 'number') {
    return { op: SLICE_FLIP[node.op], value: left.value };
  }
  return null;
}

/**
 * The single counter a `then` branch reduces to, unwrapping `sum()/max()/min()`.
 * Returns null when the branch combines several counters, in which case the
 * selector cannot be pushed down as one projection.
 */
function singleCounterOf(node) {
  if (!node) return null;
  if (node.type === 'identifier') {
    if (RESERVED.has(node.key) || DIMENSION_NAMES.has(node.key)) return null;
    return { key: node.key, name: node.name };
  }
  if (node.type === 'call' && AGG_WRAPPERS.has(node.key) && (node.args ?? []).length === 1) {
    return singleCounterOf(node.args[0]);
  }
  return null;
}

/** `else 0 end` or `end` both mean "no contribution when the range misses". */
function elseContributesNothing(node) {
  if (node.else === null || node.else === undefined) return true;
  return node.else.type === 'number' && Number(node.else.value) === 0;
}

/**
 * Rewrites bin-restricted counter reads so the evaluator never has to know about
 * `DCVECTOR_INDEX` at all.
 *
 * Both selectors are handled, and for the same reason: one physical column read
 * through several selectors is several different numbers, so each read becomes
 * its own projection with its own label.
 *
 * - A bin RANGE: `sum(case when DCVECTOR_INDEX >= 10 then pmX else 0 end)` — a
 *   distribution normalised by its own total (CQI, 64QAM).
 * - A single bin: `sum(case when DCVECTOR_INDEX = 1 then pmX else 0 end)` — QCI1
 *   traffic, or one column of a weighted average over every bin (CCE utilisation
 *   sums all 20 bins with different weights).
 *
 * The second case used to be limited to one bin per KPI, which made a weighted
 * average over a distribution impossible to express at all (`CCE利用率` needs
 * bins 0..19 at once). Rewriting removes that limit: the AST holds a plain column
 * reference per selector, so any number of bins can coexist.
 *
 * The `case` node is mutated in place because its parent already holds the
 * reference.
 *
 * @returns {Map<string,{key:string,name:string,op:string,value:number}>}
 */
export function applyVectorSlices(ast) {
  const slices = new Map();
  walk(ast, (node) => {
    if (node.type !== 'case') return;
    const whens = node.whens ?? [];
    if (whens.length !== 1) return;
    const predicate = vectorPredicateOf(whens[0].when);
    if (!predicate) return;
    if (!elseContributesNothing(node)) return;
    const only = singleCounterOf(whens[0].then);
    if (!only) return;
    // A counter may legitimately be selected many times in one formula (a
    // numerator over `>= 10` and another over `< 7`, 20 weighted bins, or the same
    // bin appearing in both numerator and denominator), so each distinct
    // (op, value) pair gets its own projection rather than overwriting.
    //
    // The rewrite must happen even when the pair is already registered: leaving the
    // second occurrence as a `case` node would let `extractVectorBins` still see
    // `DCVECTOR_INDEX = 1` and add a bare projection with the very same label,
    // which IQ rejects as "Alias … is not unique".
    const id = `${only.key}|${predicate.op}|${predicate.value}`;
    if (!slices.has(id)) {
      slices.set(id, { key: only.key, name: only.name, op: predicate.op, value: predicate.value });
    }
    const label = sliceColumn(only.name, predicate);
    node.type = 'identifier';
    node.name = label;
    node.key = label.toLowerCase();
    node.position = whens[0].then.position ?? node.position;
    delete node.whens;
    delete node.else;
  });
  return slices;
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  switch (node.type) {
    case 'unary':
      walk(node.operand, visit);
      break;
    case 'binary':
      walk(node.left, visit);
      walk(node.right, visit);
      break;
    case 'call':
      (node.args ?? []).forEach((arg) => walk(arg, visit));
      break;
    case 'case':
      (node.whens ?? []).forEach((item) => {
        walk(item.when, visit);
        walk(item.then, visit);
      });
      walk(node.else, visit);
      break;
    default:
      break;
  }
}

/**
 * Finds the vector bins an expression asks for.
 *
 * Accepts both `DCVECTOR_INDEX = 1` and `1 = DCVECTOR_INDEX`, and ignores a bin
 * compared against a non-literal (which cannot be honoured in SQL).
 */
export function extractVectorBins(ast) {
  const bins = new Set();
  walk(ast, (node) => {
    if (node.type !== 'binary' || node.op !== '=') return;
    const left = node.left?.type === 'identifier' ? node.left.key : null;
    const right = node.right?.type === 'identifier' ? node.right.key : null;
    if (left === 'dcvector_index' && node.right?.type === 'number') bins.add(node.right.value);
    if (right === 'dcvector_index' && node.left?.type === 'number') bins.add(node.left.value);
  });
  return [...bins].sort((a, b) => a - b);
}

/**
 * Counter names an expression depends on, in first-appearance order and with the
 * reserved identifier removed.
 *
 * Dimension columns (`EUtranCellFDD`, `hour_id`, ...) are skipped: they are group
 * keys, not counters, so `count(DISTINCT EUtranCellFDD)` must not be reported as
 * "unregistered counter EUtranCellFDD".
 */
export function extractCounters(ast) {
  const seen = new Map();
  walk(ast, (node) => {
    if (node.type !== 'identifier') return;
    if (RESERVED.has(node.key)) return;
    if (DIMENSION_NAMES.has(node.key)) return;
    if (!seen.has(node.key)) seen.set(node.key, node.name);
  });
  return [...seen.values()];
}

/**
 * Dimension aggregates an expression asks for, e.g. `count(DISTINCT hour_id)`.
 *
 * Each entry becomes one extra projection in every family subquery, so the value
 * is computed per group by the database (a distinct count cannot be summed from
 * per-row values in memory).
 *
 * @returns {Array<{key:string,name:string,distinct:boolean}>}
 */
export function extractDimensionCounts(ast) {
  const seen = new Map();
  walk(ast, (node) => {
    if (node.type !== 'call') return;
    if (node.key !== 'count' && node.key !== 'sum') return;
    if ((node.args ?? []).length !== 1) return;
    const argument = node.args[0];
    if (argument?.type !== 'identifier') return;
    if (!DIMENSION_NAMES.has(argument.key)) return;
    const distinct = node.distinct === true;
    const id = `${distinct ? 'cd' : 'cn'}:${argument.key}`;
    if (!seen.has(id)) seen.set(id, { key: argument.key, name: argument.name, distinct });
  });
  return [...seen.values()];
}

/**
 * Aggregate wrappers the user may write around a counter: `sum(x)`, `max(x)`,
 * `min(x)`. They do not change the arithmetic — the value is still the one the
 * SQL produced for that group — but they DO select which aggregate the SQL
 * generator uses, so a formula can say `max(pmRrcConnMax)` and be honoured.
 *
 * Only a bare identifier argument counts: `sum(case when ... end)` describes a
 * shape, not a counter, so it leaves the dictionary aggregation untouched.
 */
const AGG_WRAPPERS = new Set(['sum', 'max', 'min']);

export function extractAggOverrides(ast) {
  const overrides = new Map();
  walk(ast, (node) => {
    if (node.type !== 'call' || !AGG_WRAPPERS.has(node.key)) return;
    if ((node.args ?? []).length !== 1) return;
    const argument = node.args[0];
    if (argument?.type !== 'identifier') return;
    if (RESERVED.has(argument.key)) return;
    overrides.set(argument.key, node.key);
  });
  return overrides;
}

/**
 * Turns a stored KPI row into an executable plan.
 *
 * @param {object} kpi  {id,name,unit,expression,deps,family,direction,warnValue,critValue,domain}
 * @param {(name:string)=>object|null} lookupCounter  dictionary lookup, case-insensitive
 * @returns {{ast, counters:Array<{name,family,vectorIndex,agg}>, families:string[], vectorBins:number[], warnings:string[]}}
 */
export function resolveKpi(kpi, lookupCounter) {
  const expression = String(kpi?.expression ?? '').trim();
  if (!expression) throw new KpiError(`指标「${kpi?.name ?? ''}」没有表达式`);

  let ast;
  try {
    ast = parse(expression);
  } catch (error) {
    throw new KpiError(`指标「${kpi.name}」表达式有误：${error.message}`);
  }

  // Order matters: counters and bins are read from the ORIGINAL expression, then
  // range-restricted reads are rewritten into plain column references. Reading
  // them afterwards would find the synthetic `__vge10` label instead of a
  // counter name and report it as unregistered.
  const names = extractCounters(ast);
  const dimensionCounts = extractDimensionCounts(ast);
  if (!names.length && !dimensionCounts.length) {
    throw new KpiError(`指标「${kpi.name}」的表达式没有引用任何计数器`);
  }
  const vectorSlices = applyVectorSlices(ast);
  // Group the rewritten ranges by counter so the projection loop below can emit
  // one column per (counter, range).
  const slicesByName = new Map();
  for (const item of vectorSlices.values()) {
    if (!slicesByName.has(item.key)) slicesByName.set(item.key, []);
    slicesByName.get(item.key).push(item);
  }

  const vectorBins = extractVectorBins(ast);
  if (vectorBins.length > 1) {
    throw new KpiError(
      `指标「${kpi.name}」同时引用了多个向量序号（${vectorBins.join('、')}），一个指标只能使用一个`,
    );
  }
  const bin = vectorBins.length ? vectorBins[0] : null;

  const counters = [];
  const missing = [];
  const warnings = [];
  const overrides = extractAggOverrides(ast);
  // Which counters are still referenced WITHOUT a selector after the rewrite. A
  // counter read only through `case when DCVECTOR_INDEX … end` has no bare
  // reference left, so projecting it again would add a column nobody reads.
  const bareUsed = new Set(extractIdentifiers(ast).map((name) => String(name).toLowerCase()));
  for (const name of names) {
    const def = lookupCounter?.(name) ?? null;
    if (!def) {
      missing.push(name);
      continue;
    }
    // Whether the counter lives in a table that stores one value per
    // DCVECTOR_INDEX bin. Read from the catalogue so a new vector family (the
    // event and measurement-control tables) needs no edit here.
    const isVector = VECTOR_FAMILIES.has(def.family);
    // The dictionary aggregation (Counter.xlsx Time Aggregation) is the default;
    // an explicit sum()/max()/min() wrapper in the formula wins, so the user can
    // write the SQL they are used to. A peak counter cannot be summed by accident
    // because the dictionary already says 'max', but a deliberate override is
    // still reported so a typo never changes the number silently.
    const dictAgg = def.agg === 'max' || def.agg === 'min' ? def.agg : 'sum';
    const written = overrides.get(String(name).toLowerCase()) ?? null;
    let agg = written ?? dictAgg;
    if (written && written !== dictAgg) {
      warnings.push(`${def.name} 在库内的聚合方式是 ${dictAgg.toUpperCase()}，表达式写的是 ${written.toUpperCase()}，已按表达式执行`);
    }
    const slices = slicesByName.get(String(name).toLowerCase()) ?? [];
    // A vector counter only gets a bin when the expression asked for one;
    // without it every bin is summed, which is what a distribution counter
    // such as pmRadioRecInterferencePwrPrb wants.
    const vectorIndex = isVector && bin !== null ? bin : null;
    // Skip the unrestricted projection when every reference to this counter went
    // through a selector, and when no selector was involved at all.
    const needsBare = bareUsed.has(String(name).toLowerCase()) || !slices.length;
    if (needsBare) {
      counters.push({
        name: def.name,
        family: def.family,
        vectorIndex,
        slice: null,
        // The physical column is projected once per (name, bin), so the in-memory
        // reader must look up the same label the SQL emitted.
        column: counterColumn(def.name, vectorIndex),
        agg,
      });
    }
    // Selector-restricted reads are separate projections of the same physical
    // column: `>= 10` for the 64QAM numerator, no restriction for the
    // denominator, and one projection per bin of a weighted average. Each keeps
    // its own label so all of them can be selected in one statement.
    for (const item of slices) {
      if (!isVector) {
        throw new KpiError(
          `指标「${kpi.name}」对非向量型计数器 ${def.name} 使用了 DCVECTOR_INDEX 条件`,
        );
      }
      counters.push({
        name: def.name,
        family: def.family,
        vectorIndex: null,
        slice: { op: item.op, value: item.value },
        column: sliceColumn(def.name, item),
        agg,
      });
    }
  }
  if (missing.length) {
    throw new KpiError(`指标「${kpi.name}」引用了未登记的计数器：${missing.join('、')}`);
  }

  const families = [...new Set(counters.map((counter) => counter.family))];
  // A formula that only normalises by a dimension count still needs one table to
  // count over; the plain family is the canonical row source.
  if (!families.length) families.push('plain');

  return {
    ast,
    counters,
    families,
    vectorBins: bin === null ? [] : [bin],
    dimensionCounts,
    warnings,
  };
}

/**
 * Builds the evaluation scope for one result row.
 *
 * The scope carries the summed counter values plus the vector bin, so an
 * expression containing `case when DCVECTOR_INDEX = 1 ...` evaluates to the same
 * number the SQL produced instead of collapsing to the ELSE branch.
 */
export function buildScope(row, plan) {
  const scope = { DCVECTOR_INDEX: plan.vectorBins.length ? plan.vectorBins[0] : null };
  for (const counter of plan.counters) {
    // `column` is the SQL projection label; it differs from the counter name when
    // the counter is read at one DCVECTOR_INDEX bin or through a bin range.
    const source = counter.column ?? counter.name;
    const value = row[source];
    const number =
      typeof value === 'number' ? value : value === null || value === undefined ? null : Number(value);
    const normalized = Number.isFinite(number) ? number : null;
    // A sliced read is a separate projection of the same physical column, so it
    // lives under its own synthetic key (`pmX__vge10`). Writing it under the bare
    // counter name would clobber the unrestricted total used by the denominator.
    scope[String(source).toLowerCase()] = normalized;
    // Bin-restricted and unrestricted reads stay reachable by the bare name, which
    // is what an equality `case when DCVECTOR_INDEX = 1` in the formula resolves.
    if (!counter.slice) scope[counter.name] = normalized;
  }
  // Dimension aggregates come straight from the SQL as `__cd_*` / `__cn_*`
  // columns; the evaluator reads them back through the same reserved key.
  for (const item of plan.dimensionCounts ?? []) {
    const column = dimensionScopeKey(item.key, item.distinct);
    const value = row[column];
    const number = typeof value === 'number' ? value : value === null || value === undefined ? null : Number(value);
    scope[column] = Number.isFinite(number) ? number : null;
  }
  return scope;
}

/** Evaluates one KPI against an already built scope. */
export function evaluateKpi(plan, scope) {
  try {
    const value = evaluateAst(plan.ast, scope);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    // A single bad row must not kill the whole table.
    return null;
  }
}

/**
 * Resolves every KPI of a query into one plan, deduplicating counters so the SQL
 * selects each physical column once even when several KPIs share it.
 *
 * @returns {{plans:Array, counterDefs:Array<{name,family,vectorIndex}>, families:string[]}}
 */
export function planQuery(kpis, lookupCounter) {
  const plans = [];
  const byName = new Map();
  const dimensionByName = new Map();
  const families = new Set();
  const warnings = [];

  for (const kpi of kpis) {
    const plan = resolveKpi(kpi, lookupCounter);
    plans.push({ kpi, ...plan });
    plan.families.forEach((family) => families.add(family));
    (plan.warnings ?? []).forEach((message) => warnings.push(message));
    for (const item of plan.dimensionCounts ?? []) {
      const id = `${item.distinct ? 'cd' : 'cn'}:${item.key}`;
      if (!dimensionByName.has(id)) dimensionByName.set(id, item);
    }
    for (const counter of plan.counters) {
      // The bin (or bin range) is part of the identity: one physical column read
      // at two bins, or through two different ranges, is two different numbers, so
      // it becomes two projections (each with its own label) instead of an error.
      const sliceId = counter.slice ? `${counter.slice.op}${counter.slice.value}` : '';
      const key = `${counter.family}:${counter.name}:${counter.vectorIndex ?? ''}:${sliceId}`;
      const existing = byName.get(key);
      if (!existing) {
        byName.set(key, { ...counter });
      } else if (existing.agg !== counter.agg) {
        // One physical column at one bin can only carry one aggregate. Asking for
        // both sum(x) and max(x) in one query is genuinely ambiguous.
        throw new KpiError(
          `计数器 ${counter.name} 在同一个查询里被要求使用不同的聚合方式（${existing.agg.toUpperCase()} 与 ${counter.agg.toUpperCase()}），请分成两次查询`,
        );
      }
    }
  }

  return {
    plans,
    counterDefs: [...byName.values()],
    dimensionCounts: [...dimensionByName.values()],
    families: [...families],
    warnings,
  };
}
