// Sybase IQ catalogue knowledge: which physical table backs which logical
// family, how the filter dimensions map onto SQL fragments, and how to validate
// counter names before they reach a query.
//
// All facts here were measured against the live DSN (see README "数据库事实"
// section): the plain and vector families have DISJOINT counter sets, the fact
// tables carry no frequency column at all, and the city has to be derived from
// the ERBS id because the database has no administrative dimension.

/** Logical families -> the tables each time grain reads from.
 *
 * `cell` says whether the family carries EUtranCellFDD. The ENodeB-level tables
 * do not: they aggregate over the whole base station, so a cell filter or a
 * DIM_CELL grouping has to be refused instead of being pushed into SQL that the
 * server would reject with "Column 'EUtranCellFDD' not found".
 */
export const FAMILIES = {
  plain: {
    label: '常规',
    day: 'dc.DC_E_ERBS_EUTRANCELLFDD_DAY',
    raw: 'dc.DC_E_ERBS_EUTRANCELLFDD_RAW',
    hasVectorIndex: false,
    cell: true,
  },
  vector: {
    label: '向量',
    day: 'dc.DC_E_ERBS_EUTRANCELLFDD_V_DAY',
    raw: 'dc.DC_E_ERBS_EUTRANCELLFDD_V_RAW',
    hasVectorIndex: true,
    cell: true,
  },
  relation: {
    label: '邻区',
    day: 'dc.DC_E_ERBS_EUTRANCELLRELATION_DAY',
    raw: 'dc.DC_E_ERBS_EUTRANCELLRELATION_RAW',
    hasVectorIndex: false,
    cell: true,
  },
  events: {
    label: '事件',
    day: 'dc.DC_E_ERBS_EVENTS_EUTRANCELLFDD_DAY',
    raw: 'dc.DC_E_ERBS_EVENTS_EUTRANCELLFDD_RAW',
    hasVectorIndex: false,
    cell: true,
  },
  eventsVector: {
    label: '事件向量',
    day: 'dc.DC_E_ERBS_EVENTS_EUTRANCELLFDD_V_DAY',
    raw: 'dc.DC_E_ERBS_EVENTS_EUTRANCELLFDD_V_RAW',
    hasVectorIndex: true,
    cell: true,
  },
  enodebFunction: {
    label: '基站级',
    day: 'dc.DC_E_ERBS_ENODEBFUNCTION_DAY',
    raw: 'dc.DC_E_ERBS_ENODEBFUNCTION_RAW',
    hasVectorIndex: false,
    cell: false,
  },
  ueMeas: {
    label: '测量控制',
    day: 'dc.DC_E_ERBS_PMUEMEASCONTROL_V_DAY',
    raw: 'dc.DC_E_ERBS_PMUEMEASCONTROL_V_RAW',
    hasVectorIndex: true,
    cell: true,
  },
};

/** Families whose counters are stored one value per DCVECTOR_INDEX bin. */
export const VECTOR_FAMILIES = new Set(
  Object.entries(FAMILIES)
    .filter(([, family]) => family.hasVectorIndex)
    .map(([id]) => id),
);

/** Families that cannot filter or group by EUtranCellFDD. */
export const CELL_LESS_FAMILIES = new Set(
  Object.entries(FAMILIES)
    .filter(([, family]) => family.cell === false)
    .map(([id]) => id),
);

/**
 * Time dimensions -> the key columns plus the retention cap in days.
 *
 * `keys` is exactly the GROUP BY list, so a grain whose keys are coarser than
 * the data it reads performs a roll-up: `hourSpan` reads the 15-minute detail
 * rows and groups by date only, which merges every selected hour into one row
 * per day. That is the "多个小时汇聚" case users need when they pick a handful
 * of hours and want a single figure per day rather than one row per hour.
 *
 * `raw` says which physical table family to read: the DAY views are one row per
 * cell per day and have no HOUR_ID / MIN_ID, so anything finer OR any roll-up of
 * finer data must come from RAW.
 */
export const GRAINS = {
  day: { label: '天', keys: ['DATE_ID'], maxDays: 366, raw: false },
  hourSpan: { label: '多小时汇总', keys: ['DATE_ID'], maxDays: 31, raw: true, needs: 'hours' },
  hour: { label: '小时', keys: ['DATE_ID', 'HOUR_ID'], maxDays: 31, raw: true },
  quarterSpan: { label: '15分钟汇总', keys: ['DATE_ID', 'HOUR_ID'], maxDays: 7, raw: true, needs: 'quarters' },
  quarter: { label: '15分钟', keys: ['DATE_ID', 'HOUR_ID', 'MIN_ID'], maxDays: 7, raw: true },
};

/** Grains whose WHERE clause may restrict HOUR_ID. */
export const HOUR_GRAINS = new Set(['hourSpan', 'hour', 'quarterSpan', 'quarter']);

/** Grains whose WHERE clause may restrict MIN_ID. */
export const QUARTER_GRAINS = new Set(['quarterSpan', 'quarter']);

/**
 * Rows per day a grain can produce, used by the group-count budget guard.
 * Derived from the keys so it cannot drift from the actual GROUP BY.
 */
export function bucketsPerDay(grain) {
  const keys = GRAINS[grain]?.keys ?? ['DATE_ID'];
  if (keys.includes('MIN_ID')) return 96;
  if (keys.includes('HOUR_ID')) return 24;
  return 1;
}

export const MAX_CELLS = 2000;
export const MAX_EXPORT_ROWS = 500000;
export const DEFAULT_PAGE_SIZE = 500;

/**
 * ERFCN -> band. Measured against DIM_CV_ERBS_EUTRANCELL, which is the only
 * populated source of earfcndl; these eleven values are the ONLY values present
 * in the data, so the map is exhaustive rather than a guess.
 */
export const BAND_BY_EARFCN = new Map([
  [1500, 'L1800'],
  [1506, 'L1800'],
  [1525, 'L1800'],
  [1650, 'L1800'],
  [1850, 'L1800'],
  [3715, 'L900'],
  [3745, 'L900'],
  [100, 'L2100'],
  [300, 'L2100'],
  [325, 'L2100'],
  [425, 'L2100'],
]);

/** Band -> the earfcndl whitelist used as a SQL predicate. */
export const EARFCN_BY_BAND = (() => {
  const map = new Map();
  for (const [earfcn, band] of BAND_BY_EARFCN) {
    if (!map.has(band)) map.set(band, []);
    map.get(band).push(earfcn);
  }
  for (const list of map.values()) list.sort((a, b) => a - b);
  return map;
})();

export const BANDS = ['L1800', 'L900', 'L2100'];

/**
 * The fact tables store a full FDN in SN, e.g.
 *   SubNetwork=wuxi_g1_06,MeContext=WXEAFL339258
 *   SubNetwork=wuxi_g2_01,MeContext=WXEAFL856207,ManagedElement=WXEAFL856207
 * The subnet NAME is only the part between "SubNetwork=" and the first comma.
 */
export const SUBNET_SQL = (alias) =>
  `substr(${alias}.SN, 12, charindex(',', ${alias}.SN) - 12)`;

/** City = the two-letter ERBS prefix (WX / CZ / YZ / ...). */
export const CITY_SQL = (alias) => `substr(${alias}.ERBS, 1, 2)`;

/**
 * A cheap, DIM-free subnet filter. The prefix "SubNetwork=<name>," is exact and
 * index-friendly, which beats evaluating the substr expression per row.
 */
export const SUBNET_FILTER_SQL = (alias, name) =>
  `${alias}.SN like 'SubNetwork=${escapeLiteral(name)},%'`;

export function escapeLiteral(value) {
  return String(value).replace(/'/g, "''");
}

/** Quotes a LIKE prefix so % and _ inside a user search term stay literal. */
export function likePrefix(term) {
  return `${String(term).replace(/'/g, "''").replace(/[%_]/g, (ch) => `[${ch}]`)}%`;
}

export function ident(name) {
  const trimmed = String(name ?? '').trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new Error(`非法的列名「${trimmed}」`);
  }
  return trimmed;
}

/**
 * Where the query builder declares its derived dimension columns. The inner
 * query always projects these aliases so the outer query can group and sort on
 * plain names (IQ rejects an expression in GROUP BY, so every dimension has to
 * be materialised in a derived table first).
 */
export const DIM_COLUMN = {
  city: 'DIM_CITY',
  subnet: 'DIM_SUBNET',
  cell: 'DIM_CELL',
  erbs: 'DIM_ERBS',
};

export const DIMENSION_LABEL = {
  cell: '小区',
  erbs: '基站',
  city: '地市',
};

/** Which key columns a dimension groups by, in output order. */
export function dimensionKeys(dimension) {
  if (dimension === 'city') return [DIM_COLUMN.city];
  if (dimension === 'erbs') return [DIM_COLUMN.erbs];
  return [DIM_COLUMN.cell];
}
