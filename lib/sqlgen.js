// SQL generation for the KPI query page.
//
// Design constraints that shaped this file (all measured, see README):
//
//   1. The plain and vector families have DISJOINT counter sets, so a query that
//      mixes them has to read two tables and join. We build one subquery per
//      family and FULL OUTER JOIN them on the grouping keys.
//   2. Ratio KPIs must never be pushed into SQL: SUM()-ing a ratio produces
//      "average of rates", which cannot be re-aggregated when the user changes
//      the dimension. So SQL only ever emits SUM(raw_counter); the expression is
//      evaluated in memory afterwards.
//   3. IQ rejects an expression in GROUP BY (-149) and rejects TOP inside a
//      derived table when it is not the outermost query, so every dimension is
//      materialised as an alias in an inner query, and paging uses
//      "TOP n START AT m" on the outermost query ONLY.
//   4. The inner query must group by EXACTLY the columns the page needs. Adding
//      spare dimension columns would multiply the row count (32k cells instead of
//      3 cities) and then TOP would silently truncate whole cities.
//   5. Filtering by band requires joining DIM_CV_ERBS_EUTRANCELL because the
//      fact tables have no frequency column (measured: 0 such columns).

import {
  EARFCN_BY_BAND,
  FAMILIES,
  GRAINS,
  HOUR_GRAINS,
  QUARTER_GRAINS,
  CITY_SQL,
  SUBNET_SQL,
  SUBNET_FILTER_SQL,
  DIM_COLUMN,
  dimensionKeys,
  escapeLiteral,
  ident,
  likePrefix,
} from './catalog.js';
import { dimensionScopeKey } from './expr.js';
import { counterColumn, sliceColumn } from './kpi.js';

export class SqlBuildError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SqlBuildError';
  }
}

function asIntList(values, label) {
  return values.map((value) => {
    const num = Number(value);
    if (!Number.isInteger(num)) throw new SqlBuildError(`${label} 含有非法值「${value}」`);
    return num;
  });
}

/** Thrown when a family has no EUtranCellFDD but the request needs it. */
function cellColumnError(label) {
  return new SqlBuildError(
    `「${label}」表的计数器是按基站汇总的，没有小区列：不能按小区统计，也不能用小区或频段筛选。请把统计维度改成地市或基站，并清空小区筛选与频段筛选。`,
  );
}

/** The SELECT/WHERE/GROUP expression that produces a key column for an alias. */
function keyExpression(alias, key, { cellCapable = true, label = '该' } = {}) {
  switch (key) {
    case DIM_COLUMN.city:
      return CITY_SQL(alias);
    case DIM_COLUMN.subnet:
      return SUBNET_SQL(alias);
    case DIM_COLUMN.cell:
      // The ENodeB-level tables aggregate over the whole base station and carry
      // no EUtranCellFDD at all (measured: selecting it fails with
      // "Column 'EUtranCellFDD' not found"). Refusing here yields a readable
      // message instead of a raw driver error.
      if (!cellCapable) throw cellColumnError(label);
      return `${alias}.EUtranCellFDD`;
    case DIM_COLUMN.erbs:
      return `${alias}.ERBS`;
    default:
      throw new SqlBuildError(`未知的分组列「${key}」`);
  }
}

/**
 * Translates the UI filter object into per-alias WHERE fragments.
 *
 * The identical fragment is applied to every family subquery, so a cell that
 * only exists in the vector table still has to satisfy the city/subnet/band
 * filter, and vice versa.
 */
function buildFilters(filters, alias, { grain, cellCapable = true, label = '该' }) {
  const parts = [
    `${alias}.DATE_ID between '${escapeLiteral(filters.from)}' and '${escapeLiteral(filters.to)}'`,
    // The warehouse keeps re-loaded batches with ROWSTATUS='DUPLICATE' alongside
    // the kept ones, and flagged rows as 'SUSPECTED'. Summing them double-counts:
    // on 2026-11-20 for WX the plain RAW table holds 710,683,684 RRC attempts of
    // which 18,256,944 are DUPLICATE, while the DAY roll-up -- which the warehouse
    // built from the kept rows only -- holds exactly 692,421,614, i.e. the LOADED
    // subset. Aggregated rows carry 'AGGREGATED'. So a query may only read
    // LOADED/AGGREGATED rows, otherwise hour/15-minute results disagree with the
    // day result by a few percent.
    `${alias}.ROWSTATUS in ('LOADED', 'AGGREGATED')`,
  ];

  if (filters.cities?.length) {
    const list = filters.cities.map((city) => `'${escapeLiteral(String(city).trim())}'`).join(', ');
    parts.push(`${CITY_SQL(alias)} in (${list})`);
  }

  if (filters.subnets?.length) {
    const list = filters.subnets.map((name) => SUBNET_FILTER_SQL(alias, String(name).trim())).join(' or ');
    parts.push(`(${list})`);
  }

  // A cell filter on a family without EUtranCellFDD is a user error, not an
  // empty result: the server would answer "Column 'EUtranCellFDD' not found"
  // and the page would show it as a failure.
  if (!cellCapable && (filters.cells?.length || filters.cellPrefix)) {
    throw cellColumnError(label);
  }

  if (filters.cells?.length) {
    const list = filters.cells.map((cell) => `'${escapeLiteral(String(cell).trim())}'`).join(', ');
    parts.push(`${alias}.EUtranCellFDD in (${list})`);
  } else if (filters.cellPrefix) {
    parts.push(`${alias}.EUtranCellFDD like '${likePrefix(filters.cellPrefix)}'`);
  }

  if (filters.hours?.length) {
    if (!HOUR_GRAINS.has(grain)) throw new SqlBuildError('时间维度为「天」时不能按小时过滤，请改用小时维度或多小时汇总');
    parts.push(`${alias}.HOUR_ID in (${asIntList(filters.hours, '小时').join(', ')})`);
  }

  if (filters.quarters?.length) {
    if (!QUARTER_GRAINS.has(grain)) throw new SqlBuildError('只有 15 分钟维度或 15 分钟汇总才能按分钟过滤');
    parts.push(`${alias}.MIN_ID in (${asIntList(filters.quarters, '15分钟').join(', ')})`);
  }

  return parts;
}

/**
 * Band filtering needs a DIM join. 218,921 DIM rows cover 43,207 cells, so the
 * join has to hit a de-duplicated subquery (only 4 cells in the whole DIM have
 * more than one earfcndl, so min() is a safe collapse).
 */
function bandClause(alias, bands, { cellCapable = true, label = '该' } = {}) {
  // The band mapping is a cell-level DIM join, so it needs EUtranCellFDD on the
  // fact table; the ENodeB-level families do not have it.
  if (!cellCapable) throw cellColumnError(label);
  const earfcns = [];
  for (const band of bands) {
    const list = EARFCN_BY_BAND.get(band);
    if (!list) throw new SqlBuildError(`未知频段「${band}」`);
    earfcns.push(...list);
  }
  const uniq = [...new Set(earfcns)].sort((a, b) => a - b);
  if (!uniq.length) return null;
  return {
    join: `join (select EUtranCellId as DIM_CELL_ID, min(earfcndl) as DIM_EARFCN
            from dc.DIM_CV_ERBS_EUTRANCELL group by EUtranCellId) DIMB
       on DIMB.DIM_CELL_ID = ${alias}.EUtranCellFDD`,
    where: `DIMB.DIM_EARFCN in (${uniq.join(', ')})`,
  };
}

/**
 * Dimension columns that only exist in the 15-minute RAW tables. The DAY tables
 * are one row per cell per day, so they have no HOUR_ID / MIN_ID at all
 * (measured: selecting HOUR_ID from DC_E_ERBS_EUTRANCELLFDD_DAY fails with
 * "Column 'HOUR_ID' not found"). A formula such as
 * `sum(x) / count(DISTINCT hour_id)` therefore has to read RAW even at day grain.
 */
const RAW_ONLY_DIMENSIONS = new Set(['hour_id', 'min_id']);

/** True when the query must read the RAW tables regardless of grain. */
function needsRaw(dimensionCounts) {
  return (dimensionCounts ?? []).some((item) => RAW_ONLY_DIMENSIONS.has(item.key));
}

/**
 * One family subquery: aggregate every needed counter, grouped by EXACTLY the
 * grain keys plus the requested dimension keys.
 *
 * A counter may carry its own `vectorIndex`. That is not a UI filter but a KPI
 * property: `pmErabQciLevSum` only means "VoLTE traffic" when the DCVECTOR_INDEX
 * row is restricted to bin 1, so the restriction has to follow the counter, not
 * the query. Counters without a bin (distributions such as
 * pmRadioRecInterferencePwr) are summed across every bin.
 *
 * Dimension aggregates (`count(DISTINCT hour_id)`) are projected as reserved
 * `__cd_*` / `__cn_*` columns. They cannot be derived in memory: a distinct count
 * is not summable from per-row values, so the database has to compute it inside
 * the same GROUP BY that produces the KPI's other inputs.
 */
function buildFamilySubquery({ family, table, counters, keys, grain, filters, dimensionCounts }) {
  const alias = `F_${family}`;
  const grainKeys = GRAINS[grain].keys;
  const cellCapable = FAMILIES[family]?.cell !== false;
  const label = FAMILIES[family]?.label ?? family;

  const selectParts = [
    ...grainKeys.map((key) => `${alias}.${key}`),
    ...keys.map((key) => `${keyExpression(alias, key, { cellCapable, label })} as ${key}`),
  ];
  const groupParts = [
    ...grainKeys.map((key) => `${alias}.${key}`),
    ...keys.map((key) => keyExpression(alias, key, { cellCapable, label })),
  ];

  for (const item of dimensionCounts ?? []) {
    const column = dimensionScopeKey(item.key, item.distinct);
    const target = `${alias}.${item.name}`;
    selectParts.push(`${item.distinct ? 'count(distinct' : 'count('} ${target}) as ${column}`);
  }

  for (const counter of counters) {
    const name = ident(counter.name);
    const bin = counter.vectorIndex;
    const slice = counter.slice ?? null;
    // One physical column can serve several bins or ranges at once (QCI1 and QCI5
    // KPIs read the same QCI counter at different DCVECTOR_INDEX values; a CQI
    // distribution is normalised by its own total while the numerator reads only
    // CQI >= 10), so the projection label carries the selector. Without it IQ
    // rejects the statement because the same alias would appear twice in one
    // select list.
    const column = slice ? sliceColumn(counter.name, slice) : counterColumn(counter.name, bin);
    // The aggregation function comes from the counter dictionary and mirrors the
    // warehouse's own Time Aggregation (Counter.xlsx). Summing a peak counter
    // across 96 bins or 17k cells produces a number that exists nowhere: for one
    // day of Wuxi, sum(DAY.pmRrcConnMax) = 558,928 while the real network peak is
    // max(...) = 355. The MAX/MIN counters must therefore never be SUMmed.
    const agg = counter.agg === 'max' || counter.agg === 'min' ? counter.agg : 'sum';
    const predicate = slice
      ? `${alias}.DCVECTOR_INDEX ${slice.op} ${Number(slice.value)}`
      : bin === null || bin === undefined
        ? null
        : `${alias}.DCVECTOR_INDEX = ${Number(bin)}`;
    if (predicate === null) {
      selectParts.push(`${agg}(${alias}.${name}) as ${column}`);
    } else if (agg === 'sum') {
      // An ABSENT bin contributes 0 to a total, which is what a distribution
      // wants ("this QCI's traffic in this cell", "this cell's CQI >= 10 share").
      selectParts.push(
        `sum(case when ${predicate} then ${alias}.${name} else 0 end) as ${column}`,
      );
    } else {
      // An ABSENT bin must be NULL for MAX/MIN: with `else 0` a MAX over bins
      // would collapse to 0 for every cell that does not carry the bin.
      selectParts.push(
        `${agg}(case when ${predicate} then ${alias}.${name} end) as ${column}`,
      );
    }
  }

  const where = buildFilters(filters, alias, { grain, cellCapable, label });
  const band = filters.bands?.length ? bandClause(alias, filters.bands, { cellCapable, label }) : null;
  if (band) where.push(band.where);

  const sql = [
    `select ${selectParts.join(', ')}`,
    `from ${table} ${alias}`,
    band ? band.join : null,
    `where ${where.join(' and ')}`,
    `group by ${groupParts.join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    family,
    sql,
    columns: [
      ...(dimensionCounts ?? []).map((item) => dimensionScopeKey(item.key, item.distinct)),
      ...counters.map((counter) =>
        counter.slice
          ? sliceColumn(counter.name, counter.slice)
          : counterColumn(counter.name, counter.vectorIndex),
      ),
    ],
  };
}

/**
 * Combines the family subqueries. With one family this degenerates to a plain
 * select, which is the common case and also the fastest.
 *
 * IQ's FULL OUTER JOIN does not coalesce keys, so each key is projected from the
 * first side; a cell present only in a later family therefore needs the join to
 * be anchored on a family that is guaranteed to have every row — which holds
 * here because every cell reporting vector counters also reports plain counters
 * (verified: 17,296 WX cells appear in both DAY tables for one day).
 */
function combineFamilies(subs, keys, grain, dimensionCounts) {
  const grainKeys = GRAINS[grain].keys;
  const keyCols = [...grainKeys, ...keys];
  const dimensionColumns = (dimensionCounts ?? []).map((item) => dimensionScopeKey(item.key, item.distinct));

  if (subs.length === 1) {
    const [only] = subs;
    return {
      inner: only.sql,
      columns: only.columns,
    };
  }

  const [first, ...rest] = subs;
  const selects = [...keyCols.map((key) => `T0.${key}`)];
  // Dimension counts must appear EXACTLY ONCE in the select list. Projecting
  // `T0.__cd_x` here and then `coalesce(T0.__cd_x, T1.__cd_x) as __cd_x` in the
  // join loop makes IQ reject the statement with
  //   Column '__cd_eutrancellfdd' found in more than one table or it is used
  //   more than once in the SELECT list -- it needs a correlation name
  // so every side skips them and they are emitted once, after the joins.
  //
  // The owners must be collected from the sides that REALLY carry the column:
  // the RAW-only distinct counts are computed by a dedicated probe subquery, so
  // for those the DAY side has no `__cd_hour_id` at all, and naming it would fail
  // with "Column '__cd_hour_id' not found".
  const dimensionOwners = new Map();
  const registerOwner = (name, tag) => {
    const owners = dimensionOwners.get(name) ?? [];
    if (!owners.includes(tag)) owners.push(tag);
    dimensionOwners.set(name, owners);
  };
  first.columns.forEach((name) => {
    if (dimensionColumns.includes(name)) {
      registerOwner(name, 'T0');
      return;
    }
    selects.push(`T0.${name}`);
  });

  let from = `(${first.sql}) T0`;
  rest.forEach((sub, index) => {
    const tag = `T${index + 1}`;
    const on = keyCols.map((key) => `${tag}.${key} = T0.${key}`).join(' and ');
    from += `\nfull outer join (${sub.sql}) ${tag}\n  on ${on}`;
    // Counter columns belong to exactly one family, so a plain projection is
    // right. Dimension counts exist on every side that reads the matching table
    // and can differ (the vector table only sees cells that report vector
    // counters), so the first non-null wins — that is the widest row set and the
    // value the formula means. Only record which sides carry the column; the
    // projection itself is emitted once below.
    sub.columns.forEach((name) => {
      if (dimensionColumns.includes(name)) {
        registerOwner(name, tag);
        return;
      }
      selects.push(`${tag}.${name}`);
    });
  });

  for (const [name, owners] of dimensionOwners) {
    // A single owner needs no coalesce, and IQ rejects `coalesce(x)` outright
    // ("Wrong number of parameters to function 'coalesce'").
    selects.push(owners.length === 1 ? `${owners[0]}.${name} as ${name}` : `coalesce(${owners.map((tag) => `${tag}.${name}`).join(', ')}) as ${name}`);
  }

  // Dimension counts are projected once per family, so the flat list would carry
  // each of them two or three times; callers use it to key result columns.
  const columns = [...new Set(subs.flatMap((sub) => sub.columns))];

  return {
    inner: `select ${selects.join(', ')}\nfrom ${from}`,
    columns,
  };
}

/**
 * Groups counters by family so each physical table is read once.
 *
 * The entries keep their full shape ({name, family, vectorIndex}) because the
 * per-counter bin restriction has to survive the grouping.
 */
function groupByFamily(counterDefs) {
  const byFamily = new Map();
  for (const counter of counterDefs) {
    const family = FAMILIES[counter.family] ? counter.family : 'plain';
    if (!byFamily.has(family)) byFamily.set(family, []);
    byFamily.get(family).push({
      name: counter.name,
      vectorIndex:
        counter.vectorIndex === null || counter.vectorIndex === undefined ? null : Number(counter.vectorIndex),
      // A bin RANGE (CQI >= 10) travels with the counter like a bin does: it turns
      // one physical column into a separate projection of that column.
      slice: counter.slice ? { op: counter.slice.op, value: Number(counter.slice.value) } : null,
      // Carried through per family: it decides SUM vs MAX/MIN in the projection.
      agg: counter.agg === 'max' || counter.agg === 'min' ? counter.agg : 'sum',
    });
  }
  return byFamily;
}

function validate({ grain, dimension, filters, counterDefs, dimensionCounts }) {
  if (!GRAINS[grain]) throw new SqlBuildError(`未知的时间维度「${grain}」`);
  if (!filters?.from || !filters?.to) throw new SqlBuildError('必须选择开始日期和结束日期');
  if (filters.from > filters.to) throw new SqlBuildError('开始日期不能晚于结束日期');
  // A formula may consist only of dimension counts (`count(DISTINCT hour_id)`),
  // in which case there is no counter column to select at all.
  if (!counterDefs?.length && !dimensionCounts?.length) {
    throw new SqlBuildError('至少需要一个计数器才能查询');
  }
  if (!dimensionKeys(dimension)) throw new SqlBuildError(`未知的统计维度「${dimension}」`);
  // Selecting cells and grouping by city/erbs is legitimate: it means "these
  // cells, rolled up to their city (or eNodeB)". The previous restriction here
  // blocked exactly the workflow users asked for, so it is gone; the cell list is
  // simply a WHERE predicate and the GROUP BY stays at the chosen dimension.
  const grainSpec = GRAINS[grain];
  if (grainSpec.needs === 'hours' && !filters.hours?.length) {
    throw new SqlBuildError('「多小时汇总」需要至少选择一个小时');
  }
  if (grainSpec.needs === 'quarters' && !filters.quarters?.length) {
    throw new SqlBuildError('「15分钟汇总」需要至少选择一个15分钟时段');
  }
  if (filters.quarters?.length && !QUARTER_GRAINS.has(grain)) {
    throw new SqlBuildError('只有 15 分钟维度或 15 分钟汇总才能按分钟过滤');
  }
}

/**
 * Assembles the grouped (unpaged) query plus everything the caller needs to wrap
 * it. Callers must page with `paged(...)` so that TOP is applied to the outer
 * query only.
 *
 * @param {object} options
 * @param {'day'|'hourSpan'|'hour'|'quarterSpan'|'quarter'} options.grain
 * @param {'cell'|'erbs'|'city'} options.dimension
 * @param {object} options.filters {from,to,cities,subnets,cells,bands,hours,quarters,vectorIndex}
 * @param {Array<{name:string,family:string}>} options.counterDefs
 * @returns {{grouped:string, columns:string[], keys:string[], grain:string, dimension:string}}
 */
export function buildQuery({ grain, dimension, filters, counterDefs, dimensionCounts }) {
  validate({ grain, dimension, filters, counterDefs, dimensionCounts });

  const keys = dimensionKeys(dimension);
  for (const counter of counterDefs ?? []) {
    const bin = counter.vectorIndex;
    if (bin === null || bin === undefined) continue;
    if (!Number.isInteger(Number(bin)) || Number(bin) < 0) {
      throw new SqlBuildError('向量序号必须是大于等于 0 的整数');
    }
    const family = FAMILIES[counter.family] ? counter.family : 'plain';
    if (!FAMILIES[family].hasVectorIndex) {
      throw new SqlBuildError(`计数器 ${counter.name} 不属于向量型表，不能指定向量序号`);
    }
  }

  // A distinct count over HOUR_ID/MIN_ID cannot come from the DAY tables at all:
  // they are one row per cell per day, so they have no such column (measured:
  // selecting HOUR_ID from DC_E_ERBS_EUTRANCELLFDD_DAY fails with
  // "Column 'HOUR_ID' not found"). Grains that themselves read detail data (the
  // two roll-up grains) pin RAW for everything, as GRAINS[grain].raw records.
  //
  // Hoisting every counter to RAW because TWO indicators normalize by
  // count(DISTINCT hour_id) is catastrophically expensive: measured on one day of
  // Wuxi, 44 ordinary indicators cost 15.4 s on DAY and 91.8 s on RAW, and all 46
  // together on RAW took 492 s — far past the 300 s statement limit, which the
  // browser then reported as "Failed to fetch". So the RAW-only counts get their
  // own tiny probe subquery (narrow projection, same keys) and everything joins
  // it, exactly like the family joins do: the counters stay on DAY, only the
  // distinct counts read detail data.
  const raw = GRAINS[grain].raw;
  const allCounts = dimensionCounts ?? [];
  const splitCounts = !raw && needsRaw(allCounts);
  const inlineCounts = splitCounts ? allCounts.filter((item) => !RAW_ONLY_DIMENSIONS.has(item.key)) : allCounts;
  const probeCounts = splitCounts ? allCounts.filter((item) => RAW_ONLY_DIMENSIONS.has(item.key)) : [];
  const tableFor = (family) => (raw ? FAMILIES[family].raw : FAMILIES[family].day);

  const subs = [];
  for (const [family, counters] of groupByFamily(counterDefs ?? [])) {
    subs.push(
      buildFamilySubquery({
        family,
        table: tableFor(family),
        counters,
        keys,
        grain,
        filters,
        dimensionCounts: inlineCounts,
      }),
    );
  }
  // A formula that only normalises by dimension counts still needs a row source
  // to count over; the plain table is the canonical one.
  if (!subs.length && !probeCounts.length) {
    subs.push(
      buildFamilySubquery({
        family: 'plain',
        table: tableFor('plain'),
        counters: [],
        keys,
        grain,
        filters,
        dimensionCounts: inlineCounts,
      }),
    );
  }
  if (probeCounts.length) {
    // RAW only, but the projection is just the grouping keys plus one
    // count(DISTINCT ...) per RAW-only dimension, so it stays a few seconds even
    // over a long window — the expensive counters never enter this subquery.
    subs.push(
      buildFamilySubquery({
        family: 'plain',
        table: FAMILIES.plain.raw,
        counters: [],
        keys,
        grain,
        filters,
        dimensionCounts: probeCounts,
      }),
    );
  }

  const combined = combineFamilies(subs, keys, grain, dimensionCounts);
  // The ORDER BY must be a total order over ALL grouping keys. Ordering by the
  // dimension alone leaves ties inside a page, and since paging is done with
  // TOP n START AT m (IQ has no OFFSET), an unstable order can return the same
  // row on two pages and skip another. Grain keys come first so the output reads
  // chronologically.
  const orderBy = [...GRAINS[grain].keys, ...keys].join(', ');

  return {
    grouped: combined.inner,
    orderBy,
    columns: combined.columns,
    keys,
    grain,
    dimension,
    raw,
  };
}

/**
 * Applies paging to a built query.
 *
 * `TOP n START AT m` is used instead of OFFSET because IQ rejects LIMIT and
 * because TOP inside a nested derived table is rejected outright
 * ("Feature, TOP/FIRST/LIMIT in a view, is not supported").
 */
export function page(query, { offset = 0, limit = 500 } = {}) {
  const start = Math.max(1, Math.floor(Number(offset) || 0) + 1);
  const top = Math.max(1, Math.min(10000, Math.floor(Number(limit) || 500)));
  const head = start === 1 ? `select top ${top} *` : `select top ${top} start at ${start} *`;
  return `${head} from (${query.grouped}) R order by ${query.orderBy}`;
}

/** Row-count wrapper, so the page can show "共 N 行" without fetching them. */
export function countQuery(query) {
  return `select count(*) as TOTAL from (${query.grouped}) C`;
}

/**
 * Unbounded fetch for exports and for the analysis module. The caller is
 * responsible for holding this under MAX_EXPORT_ROWS.
 */
export function fullQuery(query, limit) {
  const cap = Math.min(Number(limit) || 500000, 500000);
  return `select top ${cap} * from (${query.grouped}) R order by ${query.orderBy}`;
}

/**
 * Probes how far back each family actually holds data, so the UI can grey out
 * unavailable 同比 columns instead of returning an empty table. Deliberately
 * bounded by the requested range: an unbounded min(DATE_ID) on the biggest view
 * took over ten minutes before it had to be killed.
 */
export function buildAvailabilityQuery({ from, to }) {
  return Object.values(FAMILIES)
    .map(
      (family) =>
        `select '${family.day}' as TBL, min(DATE_ID) as MIN_D, max(DATE_ID) as MAX_D from ${family.day} where DATE_ID between '${escapeLiteral(from)}' and '${escapeLiteral(to)}' and ROWSTATUS in ('LOADED', 'AGGREGATED')`,
    )
    .join('\nunion all\n');
}

/** Distinct city prefixes present in a date range; seeds the city selector. */
export function buildCityListQuery({ from, to }) {
  return `select distinct substr(ERBS, 1, 2) as CITY
from dc.DC_E_ERBS_EUTRANCELLFDD_DAY
where DATE_ID between '${escapeLiteral(from)}' and '${escapeLiteral(to)}'
  and ROWSTATUS in ('LOADED', 'AGGREGATED')
order by CITY`;
}

/** Distinct subnet names present in a date range; seeds the subnet selector. */
export function buildSubnetListQuery({ from, to }) {
  return `select distinct substr(SN, 12, charindex(',', SN) - 12) as SUBNET
from dc.DC_E_ERBS_EUTRANCELLFDD_DAY
where DATE_ID between '${escapeLiteral(from)}' and '${escapeLiteral(to)}'
  and ROWSTATUS in ('LOADED', 'AGGREGATED')
order by SUBNET`;
}

/**
 * Cell lookup for the server-side prefix search. DIM_CV_ERBS_EUTRANCELL holds
 * 218,921 rows for only 43,207 distinct cells, so the de-duplication is mandatory
 * or the selector would show each cell up to five times.
 */
export function buildCellSearchQuery({ prefix, band, limit = 100 }) {
  const cap = Math.max(1, Math.min(1000, Number(limit) || 100));
  const where = [`EUtranCellId like '${likePrefix(prefix)}'`];
  if (band) {
    const list = EARFCN_BY_BAND.get(band);
    if (!list) throw new SqlBuildError(`未知频段「${band}」`);
    where.push(`earfcndl in (${list.join(', ')})`);
  }
  return `select distinct top ${cap} EUtranCellId as CELL
from dc.DIM_CV_ERBS_EUTRANCELL
where ${where.join(' and ')}
order by CELL`;
}
