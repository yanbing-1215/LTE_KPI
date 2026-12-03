// Result-table assembly and export (CSV + XLSX).
//
// Two rules drove the format decisions here:
//
//   1. A CSV export must be pure data — one header row plus rows, nothing else.
//      Explanatory preamble rows break every downstream tool and are what people
//      complain about. The KPI definitions therefore go into a SECOND XLSX sheet,
//      and into a sidecar .txt only when the user explicitly asks for CSV.
//   2. Units belong in the HEADER, not appended to every cell. Writing "99.70%"
//      into a cell makes Excel treat the whole column as text; writing 99.70 with
//      a "(%)" header keeps it numeric and sortable.

import { writeXlsxBuffer } from './xlsx.js';

/** Rates are stored as fractions; unit '%' means "display ×100". */
export const PERCENT_UNIT = '%';

export function isPercent(kpi) {
  return String(kpi?.unit ?? '').trim() === PERCENT_UNIT;
}

/**
 * Header label for one KPI column, including its unit.
 * A percentage column is scaled by 100, so the header says "(%)", not the cell.
 */
export function kpiHeader(kpi) {
  const unit = String(kpi?.unit ?? '').trim();
  if (!unit) return kpi.name;
  if (unit === PERCENT_UNIT) return `${kpi.name}(%)`;
  return `${kpi.name}(${unit})`;
}

/** Converts a stored value into the number that should appear in the cell. */
export function displayValue(kpi, value) {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  const scaled = isPercent(kpi) ? num * 100 : num;
  // Guards against 99.69999999999999 style noise in the exported file.
  return Math.round(scaled * 1e6) / 1e6;
}

/**
 * Builds the export table from a run result.
 *
 * @param {object} run
 * @param {string[]} run.keyColumns   grain keys + dimension key, already ordered
 * @param {Array<{name:string,unit:string,expression:string,deps:string[]}>} run.kpis
 * @param {Array<object>} run.rows     one object per row keyed by column name
 */
export function buildExportTable({ keyColumns, kpis, rows }) {
  const header = [...keyColumns.map((key) => keyLabel(key)), ...kpis.map((kpi) => kpiHeader(kpi))];
  const body = rows.map((row) =>
    [
      ...keyColumns.map((key) => row[key] ?? null),
      ...kpis.map((kpi) => displayValue(kpi, row[kpi.name])),
    ],
  );
  return { header, body };
}

const KEY_LABELS = {
  DATE_ID: '日期',
  HOUR_ID: '小时',
  MIN_ID: '15分钟',
  DIM_CITY: '地市',
  DIM_SUBNET: '子网',
  DIM_CELL: '小区',
  DIM_ERBS: '基站',
};

export function keyLabel(key) {
  return KEY_LABELS[key] ?? key;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const text = String(value);
  // Excel needs the quotes whenever the text could be split or reinterpreted.
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/**
 * CSV with a UTF-8 BOM and CRLF endings — without the BOM Excel opens Chinese
 * headers as mojibake, which is the single most common complaint about CSV
 * exports in a Chinese Windows environment.
 */
export function toCsv({ header, body }) {
  const lines = [header.map(csvCell).join(',')];
  for (const row of body) lines.push(row.map(csvCell).join(','));
  return Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8'),
  ]);
}

/** Column widths estimated from the content so XLSX does not need manual resizing. */
function widthsFor(header, body) {
  return header.map((label, index) => {
    let max = displayWidth(label);
    for (const row of body) max = Math.max(max, displayWidth(row[index]));
    return Math.min(40, Math.max(10, max + 2));
  });
}

function displayWidth(value) {
  if (value === null || value === undefined) return 0;
  const text = String(value);
  let width = 0;
  for (const ch of text) width += /[\u4e00-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1;
  return width;
}

/**
 * XLSX with two sheets: the data sheet (frozen header, autofilter, sensible
 * widths) and 指标说明 documenting every KPI so a recipient can reproduce the
 * numbers without opening the plugin.
 */
export async function toXlsx({ header, body, kpis, meta }) {
  const dataSheet = {
    name: '数据',
    widths: widthsFor(header, body),
    rows: [header, ...body],
    // freezeHeader pins row 1 (A2 is the top-left of the scrolling pane).
    freezeHeader: true,
    autoFilter: true,
    headerBold: true,
  };

  const explainRows = [
    ['指标名称', '单位', '表达式', '依赖计数器', '预警阈值', '严重阈值', '方向', '业务域'],
    ...kpis.map((kpi) => [
      kpi.name,
      String(kpi.unit ?? ''),
      kpi.expression ?? '',
      Array.isArray(kpi.deps) ? kpi.deps.join(', ') : '',
      kpi.warnValue ?? '',
      kpi.critValue ?? '',
      kpi.direction === 'low' ? '越低越差' : '越高越差',
      kpi.domain ?? '',
    ]),
  ];

  const infoRows = [['项目', '值']];
  for (const [label, value] of Object.entries(meta ?? {})) infoRows.push([label, value]);

  const workbook = {
    sheets: [
      dataSheet,
      {
        name: '指标说明',
        widths: [30, 8, 70, 50, 12, 12, 12, 12],
        rows: explainRows,
        freezeHeader: true,
        headerBold: true,
      },
      {
        name: '查询信息',
        widths: [16, 80],
        rows: infoRows,
        freezeHeader: true,
        headerBold: true,
      },
    ],
  };

  return Buffer.from(await writeXlsxBuffer(workbook));
}

/**
 * Human-readable SQL/parameter sidecar for CSV downloads. Kept as a separate
 * file precisely so the CSV itself stays machine-readable.
 */
export function toSidecarText({ header, kpis, meta, keyColumns = [] }) {
  const lines = ['# KPI 查询导出说明', ''];
  for (const [label, value] of Object.entries(meta ?? {})) lines.push(`${label}: ${value}`);
  lines.push('', '## 列说明');
  // The header starts with the grouping keys, so kpis[] is offset by that many
  // columns. Indexing kpis by the raw column position would attach every KPI's
  // formula to the wrong header — silently, and only visibly wrong in the file.
  header.forEach((label, index) => {
    const kpi = index < keyColumns.length ? null : kpis[index - keyColumns.length];
    if (!kpi) {
      lines.push(`${index + 1}. ${label}`);
    } else {
      const deps = Array.isArray(kpi.deps) && kpi.deps.length ? ` [依赖: ${kpi.deps.join(', ')}]` : '';
      lines.push(`${index + 1}. ${label} = ${kpi.expression}${deps}`);
    }
  });
  return Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
}
