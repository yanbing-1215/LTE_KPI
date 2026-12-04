/**
 * Host half of the KPI query bundle.
 *
 * Exposes same-origin routes under `/plugins/dsh-kpi-query`:
 *
 *   GET  /config            settings + ODBC DSN list + record counts
 *   GET  /meta              static catalogs (grains, dimensions, bands, domains)
 *   POST /test              connectivity probe
 *   GET  /cities            distinct city prefixes in a range
 *   GET  /subnets           distinct subnet names in a range
 *   GET  /cells             server-side cell prefix search
 *   GET  /availability      data availability per family (for the 同比 hint)
 *
 *   GET  /groups            list groups
 *   POST /group/save        create or rename a group
 *   POST /group/delete      delete a group
 *
 *   GET  /templates         list templates
 *   POST /template/save     create or update a template
 *   POST /template/delete   delete a template
 *   POST /template/import   import a JSON template bundle
 *   GET  /template/export   export a JSON template bundle
 *
 *   GET  /kpis              list KPI definitions
 *   POST /kpi/save          create or update a KPI
 *   POST /kpi/delete        delete a KPI
 *   POST /kpi/validate      parse-check an expression without saving
 *   POST /kpi/import        import KPIs from xlsx/json
 *   GET  /kpi/export        export KPIs as xlsx
 *
 *   GET  /counters          paged / filtered counter dictionary
 *   POST /counter/save      create or update one counter
 *   POST /counter/delete    delete one counter
 *   POST /counter/toggle    enable / disable counters in bulk
 *   POST /counter/import    import counters from xlsx/csv/json
 *   GET  /counter/export    export the dictionary as xlsx
 *   POST /counter/scan      scan SYS.SYSCOLUMN to discover new candidates
 *
 *   POST /preview           build the SQL for a query without running it
 *   POST /query             run one page of a KPI query
 *   POST /cancel            kill the running query (真停止)
 *   POST /export            CSV / XLSX export, inline or as a background job
 *   GET  /jobs              list background export jobs
 *   GET  /download/<id>     download a finished export
 *
 *   POST /analysis          exception analysis over three time windows
 *   POST /dashboard         per-city multi-KPI daily trend board
 *   POST /sql/run           run one hand-written statement (SQL tab)
 *   POST /sql/test          connectivity probe for the SQL tab
 *   GET  /sql/dsns          ODBC DSNs found in the registry
 *   GET  /runs              recent query log
 *   GET  /backup            download the metadata database
 *   POST /restore           replace the metadata database
 *   POST /reset             clear all user data
 *
 * The ODBC call itself runs in 32-bit Windows PowerShell 5.1 through
 * `odbc-query.ps1`; killing that process tears down the ODBC handle, so the
 * server session really is cancelled.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MetadataStore } from './lib/db.js';
import { RunRegistry, executeQuery } from './lib/odbc.js';
import {
  BANDS,
  FAMILIES,
  GRAINS,
  MAX_CELLS,
  MAX_EXPORT_ROWS,
  DIMENSION_LABEL,
  VECTOR_FAMILIES,
  bucketsPerDay,
} from './lib/catalog.js';
import {
  buildQuery,
  buildAvailabilityQuery,
  buildCellSearchQuery,
  buildCityListQuery,
  buildSubnetListQuery,
  countQuery,
  fullQuery,
  page,
} from './lib/sqlgen.js';
import { planQuery, buildScope, evaluateKpi } from './lib/kpi.js';
import { validate as validateExpression, dimensionScopeKey } from './lib/expr.js';
import { upgradeExpression } from './lib/upgrade.js';
import { analyzeTrend, normalizeSensitivity } from './lib/trend.js';
import { buildExportTable, toCsv, toXlsx } from './lib/report.js';
import { readXlsxBuffer, writeXlsxBuffer } from './lib/xlsx.js';
import { SQL_MAX_ROWS_LIMIT, analyzeSql, listDsns, normalizeDsn } from './lib/sqlconsole.js';

const PLUGIN_ID = 'dsh-kpi-query';
const ROUTE_BASE = '/plugins/dsh-kpi-query';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const IMPORT_BODY_BYTES = 16 * 1024 * 1024;
const JOB_TTL_MS = 30 * 60 * 1000;

const DOMAINS = [
  { id: 'access', label: '接入' },
  { id: 'drop', label: '掉线' },
  { id: 'call', label: '掉话' },
  { id: 'handover', label: '切换' },
  { id: 'load', label: '负荷' },
  { id: 'interference', label: '干扰' },
  { id: 'other', label: '其他' },
];

const DEFAULT_SETTINGS = Object.freeze({
  dsn: 'LTE_ENM',
  user: 'dcbo',
  pageSize: 500,
  timeoutMs: 300000,
  countTimeoutMs: 120000,
  bitness: 'auto',
  dataDir: '',
  maxGroups: 200000,
  // Free-form SQL console (the 6th tab). Kept separate from `timeoutMs` because
  // a hand-written statement can be much cheaper than a 46-KPI cross-family
  // query, and the row cap is enforced here rather than trusted from the client.
  sqlMaxRows: 1000,
  sqlTimeoutMs: 120000,
  sqlAllowWrite: false,
  sqlMaxBytes: 256 * 1024,
});

/**
 * Seed table keys -> counter family.
 *
 * The historical seed files use short keys (`fdd_plain`) while an imported sheet
 * usually carries the physical table (`dc.DC_E_ERBS_ENODEBFUNCTION_RAW`), so both
 * spellings have to resolve. The entries are derived from the catalogue: a new
 * physical family is enough, no list here to keep in sync.
 */
const FAMILY_BY_TABLE_KEY = (() => {
  const map = {
    fdd_plain: 'plain',
    fdd_vector: 'vector',
    fdd_relation: 'relation',
    // The historical seed uses this spelling for the FDD detail table.
    'dc.dc_e_erbs_eutrancellfdd_v': 'vector',
  };
  for (const [id, family] of Object.entries(FAMILIES)) {
    for (const table of [family.day, family.raw]) {
      if (!table) continue;
      const lower = String(table).toLowerCase();
      map[lower] = id;
      map[lower.replace(/^dc\./, '')] = id;
    }
  }
  return Object.freeze(map);
})();

export const name = PLUGIN_ID;
export const inject = ['webServer'];

/* ------------------------------------------------------------------ helpers */

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code !== undefined) error.code = code;
  return error;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendBinary(res, buffer, { filename, contentType }) {
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': buffer.length,
    'cache-control': 'no-store',
    // Content-Disposition must be ASCII-safe; the UI also shows the name.
    'content-disposition': `attachment; filename="${filename.replace(/[^\x20-\x7e]/g, '_')}"`,
    'x-filename': encodeURIComponent(filename),
  });
  res.end(buffer);
}

/* ---------------------------------------------------------------- HTTP I/O */

function allowsResourceRequest(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  try {
    return new URL(origin).host === request.headers.get('host');
  } catch {
    return false;
  }
}

function allowsNodeRequest(req) {
  const headers = req.headers ?? {};
  const site = headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === headers.host;
  } catch {
    return false;
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number.parseInt(String(req.headers?.['content-length'] ?? ''), 10);
    if (Number.isFinite(declared) && declared > limit) {
      reject(httpError(413, '请求体过大', 'PAYLOAD_TOO_LARGE'));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(httpError(413, '请求体过大', 'PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (error) => reject(error));
  });
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const buffer = await readBody(req, limit);
  const text = buffer.toString('utf8');
  if (text.trim() === '') return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw httpError(400, '请求体不是合法的 JSON 对象', 'BAD_REQUEST');
  }
}

/* ------------------------------------------------------------- seed loading */

async function loadSeedJson(relative) {
  const file = path.join(HERE, relative);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Brings stored formulas up to the SQL-style form the current build documents.
 *
 * Runs at most once per metadata database (tracked by the `exprStyle` setting),
 * because it edits rows the user owns: an installed copy created by the first
 * release holds `pmRrcConnEstabSucc/pmRrcConnEstabAtt`, and the SQL generator
 * needs `sum(...)` wrappers to know which aggregate to push down. The rewrite is
 * value-preserving (sum() is the identity in the evaluator) and re-parsed before
 * it is stored, so a formula it cannot handle is left exactly as it was.
 */
async function upgradeKpiExpressions(db, logger) {
  if (db.getSetting('exprStyle', '') === 'sql') return { upgraded: 0, skipped: 0 };
  const lookup = (name) => {
    const row = db.getCounterByName(name);
    if (!row) return null;
    return { name: row.name, agg: row.agg || 'sum' };
  };
  let upgraded = 0;
  let skipped = 0;
  for (const kpi of db.listKpis()) {
    const next = upgradeExpression(kpi.expression, lookup);
    if (next === kpi.expression) {
      skipped += 1;
      continue;
    }
    try {
      db.updateKpi(kpi.id, { expression: next });
      upgraded += 1;
    } catch {
      skipped += 1;
    }
  }
  db.setSetting('exprStyle', 'sql');
  if (upgraded) logger?.info?.(`[kpi-query] upgraded ${upgraded} KPI expressions to SQL style`);
  return { upgraded, skipped };
}

/**
 * Seeds the catalogue the first time the store is opened, and only then.
 * Never overwrites an edited row, so reinstalling cannot destroy hand-tuned
 * labels or thresholds. After the seed the stored formulas are upgraded once.
 */
async function seedStore(db, logger) {
  if (db.isEmpty()) {
    let counters = 0;
    let kpis = 0;

    const counterSeed = await loadSeedJson('seed/counters.json');
    if (counterSeed?.counters?.length) {
      const result = db.bulkUpsertCounters(counterSeed.counters);
      counters = result.total;
    }

    const kpiSeed = await loadSeedJson('seed/kpis.json');
    if (kpiSeed?.kpis?.length) {
      const result = db.importKpis(kpiSeed.kpis);
      kpis = result.imported;
    }

    if (!db.listGroups().length) {
      db.createGroup('通用模板', 0);
      db.createGroup('我的模板', 10);
    }

    logger?.info?.(`[kpi-query] seeded ${counters} counters, ${kpis} KPIs`);
  }

  const upgrade = await upgradeKpiExpressions(db, logger);
  return { seeded: true, ...upgrade };
}

/* ------------------------------------------------------------ query executor */

function familyTables(grain) {
  return Object.fromEntries(Object.entries(FAMILIES).map(([key, family]) => [key, grain === 'day' ? family.day : family.raw]));
}

/** Weekday-safe date arithmetic on ISO `YYYY-MM-DD` strings. */
function shiftDays(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const stamp = new Date(Date.UTC(y, m - 1, d));
  stamp.setUTCDate(stamp.getUTCDate() + days);
  return stamp.toISOString().slice(0, 10);
}

function shiftYears(iso, years) {
  const [y, m, d] = iso.split('-').map(Number);
  const target = new Date(Date.UTC(y + years, m - 1, d));
  // 29 Feb → 28 Feb in a non-leap year.
  if (target.getUTCMonth() !== m - 1) target.setUTCDate(0);
  return target.toISOString().slice(0, 10);
}

function dayCount(from, to) {
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);
  const a = Date.UTC(y1, m1 - 1, d1);
  const b = Date.UTC(y2, m2 - 1, d2);
  return Math.round((b - a) / 86400000) + 1;
}

function rowsToObjects(result) {
  const names = result.columns.map((column) => column.name);
  return result.rows.map((row) => {
    const object = {};
    for (let index = 0; index < names.length; index += 1) object[names[index]] = row[index] ?? null;
    return object;
  });
}

/* ------------------------------------------------------------------ exports */

/**
 * Export bundles held in memory. A 30-minute TTL is enough for the user to click
 * the download link, and it keeps multi-megabyte CSV buffers out of the disk.
 */
class ExportJobs {
  constructor() {
    this.jobs = new Map();
  }

  put({ filename, contentType, buffer, rows }) {
    const id = randomUUID();
    this.jobs.set(id, { id, filename, contentType, buffer, rows, createdAt: Date.now() });
    this.sweep();
    return this.jobs.get(id);
  }

  get(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (Date.now() - job.createdAt > JOB_TTL_MS) {
      this.jobs.delete(id);
      return null;
    }
    return job;
  }

  list() {
    this.sweep();
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      filename: job.filename,
      rows: job.rows,
      bytes: job.buffer.length,
      createdAt: job.createdAt,
    }));
  }

  sweep() {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (now - job.createdAt > JOB_TTL_MS) this.jobs.delete(id);
    }
  }
}

/* -------------------------------------------------------------- xlsx helpers */

/** Reads a base64 xlsx/csv payload from the client into a 2-D array of cells. */
async function readTabular(payload) {
  if (!payload || typeof payload !== 'object') throw httpError(400, '缺少导入文件', 'BAD_REQUEST');
  const { format, data } = payload;
  if (typeof data !== 'string' || data === '') throw httpError(400, '导入文件内容为空', 'BAD_REQUEST');
  if (format === 'xlsx') {
    const buffer = Buffer.from(data, 'base64');
    const workbook = await readXlsxBuffer(buffer);
    const sheet = workbook.sheets?.[0];
    if (!sheet) throw httpError(400, 'Excel 文件里没有工作表', 'BAD_REQUEST');
    return sheet.rows ?? [];
  }
  const text = format === 'base64' ? Buffer.from(data, 'base64').toString('utf8') : data;
  return parseDelimited(text);
}

/** Minimal RFC4180-ish parser: enough for our own CSV exports and Excel's. */
function parseDelimited(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    if (quoted) {
      if (ch === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      /* handled by \n */
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((value) => String(value ?? '').trim() !== ''));
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** Column index by one of several accepted header names. */
function headerIndex(header, names) {
  const normalised = header.map((cell) => cellText(cell).toLowerCase().replace(/\s+/g, ''));
  for (const name of names) {
    const index = normalised.indexOf(name.toLowerCase().replace(/\s+/g, ''));
    if (index >= 0) return index;
  }
  return -1;
}

/* ------------------------------------------------------------------- plugin */

export function apply(ctx, config = {}) {
  const raw = config !== null && typeof config === 'object' ? config : {};
  const settings = {
    dsn: typeof raw.dsn === 'string' && raw.dsn.trim() !== '' ? raw.dsn.trim() : DEFAULT_SETTINGS.dsn,
    user: typeof raw.user === 'string' ? raw.user.trim() : DEFAULT_SETTINGS.user,
    pageSize: clampInt(raw.pageSize, DEFAULT_SETTINGS.pageSize, 50, 5000),
    timeoutMs: clampInt(raw.timeoutMs, DEFAULT_SETTINGS.timeoutMs, 5000, 900000),
    countTimeoutMs: clampInt(raw.countTimeoutMs, DEFAULT_SETTINGS.countTimeoutMs, 5000, 600000),
    bitness: raw.bitness === 'x86' || raw.bitness === 'x64' ? raw.bitness : 'auto',
    dataDir: typeof raw.dataDir === 'string' ? raw.dataDir.trim() : '',
    maxGroups: clampInt(raw.maxGroups, DEFAULT_SETTINGS.maxGroups, 1000, 10000000),
    sqlMaxRows: clampInt(raw.sqlMaxRows, DEFAULT_SETTINGS.sqlMaxRows, 1, SQL_MAX_ROWS_LIMIT),
    sqlTimeoutMs: clampInt(raw.sqlTimeoutMs, DEFAULT_SETTINGS.sqlTimeoutMs, 5000, 900000),
    sqlAllowWrite: raw.sqlAllowWrite === true,
    sqlMaxBytes: clampInt(raw.sqlMaxBytes, DEFAULT_SETTINGS.sqlMaxBytes, 1024, 4 * 1024 * 1024),
  };

  const registry = new RunRegistry();
  const jobs = new ExportJobs();
  const startedAt = Date.now();

  let db = null;
  let dbPath = '';
  let readyPromise = null;

  const openStore = () => {
    const dir = settings.dataDir !== '' ? settings.dataDir : path.join(homedirSafe(), '.dsh', 'kpi-query');
    dbPath = path.join(dir, 'metadata.db');
    db = new MetadataStore(dbPath);
    return db;
  };

  const store = () => {
    if (db) return db;
    const instance = openStore();
    // The seed only runs on the first open, and only when the file is empty.
    readyPromise = seedStore(instance, ctx.logger).catch((error) => {
      ctx.logger?.warn?.(`[kpi-query] seed failed: ${String(error?.message ?? error)}`);
    });
    return instance;
  };

  const ready = async () => {
    const instance = store();
    if (readyPromise) await readyPromise;
    return instance;
  };

  const reopenStore = async () => {
    readyPromise = null;
    const instance = openStore();
    readyPromise = seedStore(instance, ctx.logger).catch(() => {});
    await readyPromise;
    return instance;
  };

  /** Wraps a node-style route so every failure becomes a JSON envelope. */
  const nodeRoute = (handler) => async (req, res) => {
    try {
      if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
      await handler(req, res);
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500;
      try {
        sendJson(res, status, {
          ok: false,
          error: String(error?.message ?? error),
          code: error?.code ?? 'ERROR',
        });
      } catch {
        // Response already started; nothing left to say.
      }
    }
  };

  /** Wraps a resource route (Web Fetch handler) with the same envelope. */
  const resourceRoute = (handler) => async (request) => {
    try {
      if (!allowsResourceRequest(request)) {
        return jsonResponse({ ok: false, error: 'forbidden', code: 'FORBIDDEN' }, 403);
      }
      return await handler(request);
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500;
      return jsonResponse({ ok: false, error: String(error?.message ?? error), code: error?.code ?? 'ERROR' }, status);
    }
  };

  const activeRuns = () => registry.list().length;

  // --------------------------------------------------------------- ODBC calls

  async function runSql(sql, { maxRows = 0, label = 'query', timeoutMs = settings.timeoutMs, dsn = '' } = {}) {
    const override = dsn !== '' ? dsn : store().getSetting('dsn', settings.dsn);
    const user = store().getSetting('user', settings.user);
    const password = store().getSetting('password', '');

    if (password === '' && user === '') {
      // No credentials configured: let the DSN carry them.
    }

    const result = await executeQuery(
      { bitness: settings.bitness },
      {
        dsn: override,
        user,
        password: password === '' ? undefined : password,
        sql,
        maxRows,
        timeoutMs,
        registry,
        label,
      },
    );
    // A cancelled run resolves (not rejects) with { ok:false, cancelled:true } and
    // carries no rows/columns. Turn it into the usual error envelope, otherwise
    // every caller that reads `result.rows` dies with a TypeError instead of
    // telling the user the query was stopped.
    if (result.cancelled === true) {
      throw httpError(409, result.error || '查询已被用户停止', 'CANCELLED');
    }
    return result;
  }

  /** Counter lookup bound to an already-open store (so seeding has finished). */
  function makeLookup(store_) {
    return (name) => {
      const row = store_.getCounterByName(name);
      if (!row) return null;
      // `agg` must survive this hop: without it the SQL generator falls back to
      // SUM and a peak counter such as pmRrcConnMax is added across 96 bins.
      return { name: row.name, family: row.family, agg: row.agg || 'sum' };
    };
  }

  /**
   * Resolves the KPI list of a request and builds both the grouped query and the
   * executable statements. Shared by /preview, /query, /export and /analysis.
   */
  async function prepare(body) {
    const store_ = await ready();
    const counterLookup = makeLookup(store_);
    const kpis = resolveRequestedKpis(store_, body);
    if (!kpis.length) throw httpError(400, '请至少选择一个指标', 'BAD_KPI');
    const plan = planQuery(kpis, counterLookup);
    const filters = normalizeFilters(body.filters ?? body);
    // buildQuery rejects bad filter combinations (reversed range, hours on a day
    // grain, unknown band…). Those are caller mistakes, not server faults, so
    // they must surface as 400 rather than the generic 500 below.
    let query;
    try {
      query = buildQuery({
        grain: body.grain ?? 'day',
        dimension: body.dimension ?? 'cell',
        filters,
        counterDefs: plan.counterDefs,
        dimensionCounts: plan.dimensionCounts,
      });
    } catch (error) {
      if (error?.name === 'SqlBuildError') throw httpError(400, error.message, 'BAD_FILTER');
      throw error;
    }
    return { kpis, plan, filters, query, grain: body.grain ?? 'day', dimension: body.dimension ?? 'cell' };
  }

  function resolveRequestedKpis(store_, body) {
    const rows = store_.listKpis();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byName = new Map(rows.map((row) => [row.name, row]));
    const requested = Array.isArray(body.kpiIds) ? body.kpiIds : Array.isArray(body.kpis) ? body.kpis : [];
    const out = [];
    for (const entry of requested) {
      if (entry === null || entry === undefined) continue;
      if (typeof entry === 'number' || /^\d+$/.test(String(entry))) {
        const row = byId.get(Number(entry));
        if (row) out.push(row);
        continue;
      }
      if (typeof entry === 'string') {
        const row = byName.get(entry);
        if (row) out.push(row);
        continue;
      }
      if (typeof entry === 'object') {
        // Inline definition (used by the 指标 tab's live preview).
        if (entry.id !== undefined && byId.has(Number(entry.id))) out.push(byId.get(Number(entry.id)));
        else if (typeof entry.name === 'string' && byName.has(entry.name)) out.push(byName.get(entry.name));
        else if (entry.expression) out.push(entry);
      }
    }
    if (!out.length && Array.isArray(body.kpiNames)) {
      for (const name of body.kpiNames) {
        const row = byName.get(String(name));
        if (row) out.push(row);
      }
    }
    return out;
  }

  function normalizeFilters(input) {
    const source = input !== null && typeof input === 'object' ? input : {};
    const from = cellText(source.from);
    const to = cellText(source.to);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw httpError(400, '必须选择开始日期和结束日期', 'BAD_RANGE');
    }
    const cells = Array.isArray(source.cells) ? source.cells.map(cellText).filter(Boolean) : [];
    if (cells.length > MAX_CELLS) {
      throw httpError(400, `最多只能选择 ${MAX_CELLS} 个小区`, 'TOO_MANY_CELLS');
    }
    const hours = Array.isArray(source.hours)
      ? [...new Set(source.hours.map((hour) => Number(hour)).filter((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23))].sort(
          (a, b) => a - b,
        )
      : [];
    const quarters = Array.isArray(source.quarters)
      ? [...new Set(source.quarters.map((q) => Number(q)).filter((q) => [0, 15, 30, 45].includes(q)))].sort((a, b) => a - b)
      : [];
    return {
      from,
      to,
      cities: Array.isArray(source.cities) ? source.cities.map(cellText).filter(Boolean) : [],
      subnets: Array.isArray(source.subnets) ? source.subnets.map(cellText).filter(Boolean) : [],
      cells,
      cellPrefix: cellText(source.cellPrefix) || '',
      bands: Array.isArray(source.bands) ? source.bands.map(cellText).filter(Boolean) : [],
      hours,
      quarters,
    };
  }

  /** Turns raw SQL rows into the final table: sum counters, then evaluate KPIs. */
  function decorate(rows, plan) {
    return rows.map((row) => {
      for (const item of plan.plans) {
        const scope = buildScope(row, item);
        row[item.kpi.name] = evaluateKpi(item, scope);
      }
      return row;
    });
  }

  function kpiView(plan) {
    return plan.plans.map((item) => ({
      id: item.kpi.id ?? null,
      name: item.kpi.name,
      unit: item.kpi.unit ?? '',
      expression: item.kpi.expression ?? '',
      deps: Array.isArray(item.kpi.deps) ? item.kpi.deps : [],
      domain: item.kpi.domain ?? 'other',
      direction: item.kpi.direction ?? 'high',
      warnValue: item.kpi.warnValue ?? null,
      critValue: item.kpi.critValue ?? null,
      families: item.families,
    }));
  }

  // ------------------------------------------------------------------ routes

  async function handleConfig() {
    const store_ = await ready();
    return jsonResponse({
      ok: true,
      settings: {
        dsn: store_.getSetting('dsn', settings.dsn),
        user: store_.getSetting('user', settings.user),
        hasPassword: store_.getSetting('password', '') !== '',
        pageSize: settings.pageSize,
        timeoutMs: settings.timeoutMs,
        bitness: settings.bitness,
        maxGroups: settings.maxGroups,
        maxCells: MAX_CELLS,
        maxExportRows: MAX_EXPORT_ROWS,
        dataFile: dbPath,
        sqlMaxRows: settings.sqlMaxRows,
        sqlTimeoutMs: settings.sqlTimeoutMs,
        sqlAllowWrite: settings.sqlAllowWrite,
      },
      counts: store_.counts(),
      activeRuns: activeRuns(),
      uptimeMs: Date.now() - startedAt,
    });
  }

  async function handleMeta() {
    return jsonResponse({
      ok: true,
      grains: Object.entries(GRAINS).map(([id, grain]) => ({
        id,
        label: grain.label,
        keys: grain.keys,
        maxDays: grain.maxDays,
        raw: grain.raw === true,
        needs: grain.needs ?? null,
      })),
      dimensions: Object.entries(DIMENSION_LABEL).map(([id, label]) => ({ id, label })),
      bands: BANDS,
      domains: DOMAINS,
      families: Object.entries(FAMILIES).map(([id, family]) => ({
        id,
        label: family.label,
        // The counter page uses this to grey out a "按小区" option that the
        // family cannot answer.
        cell: family.cell !== false,
        vector: VECTOR_FAMILIES.has(id),
      })),
      limits: { maxCells: MAX_CELLS, maxExportRows: MAX_EXPORT_ROWS, pageSize: settings.pageSize },
    });
  }

  async function handleSettingsSave(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    for (const key of ['dsn', 'user']) {
      if (typeof body[key] === 'string' && body[key].trim() !== '') store_.setSetting(key, body[key].trim());
    }
    if (typeof body.password === 'string') store_.setSetting('password', body.password);
    if (body.clearPassword === true) store_.setSetting('password', '');
    sendJson(res, 200, { ok: true });
  }

  async function handleTest(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const result = await runSql('select 1 as OK from SYS.SYSUSER where user_id = 0', {
      maxRows: 5,
      label: 'probe',
      timeoutMs: 60000,
    });
    sendJson(res, 200, {
      ok: true,
      bitness: result.bitness,
      serverVersion: result.serverVersion,
      database: result.database,
      elapsedMs: result.elapsedMs,
    });
  }

  /* ------------------------------------------------------- SQL console (tab 6) */

  /**
   * Run one hand-written statement. The statement is validated first (single
   * statement, read-only unless `sqlAllowWrite`), then handed to the same
   * `runSql` the KPI pages use, so 停止 kills the PowerShell child the same way.
   */
  async function handleSqlRun(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const statement = analyzeSql(
      body.sql,
      { allowWrite: settings.sqlAllowWrite, maxSqlBytes: settings.sqlMaxBytes },
      httpError,
    );
    const requestedDsn = typeof body.dsn === 'string' && body.dsn.trim() !== '' ? body.dsn.trim() : '';
    let dsn = '';
    if (requestedDsn !== '') {
      const normalized = normalizeDsn(requestedDsn, settings.dsn);
      if (normalized === null) throw httpError(400, '数据源名称不合法（不能包含 ; { } = " 或换行）', 'BAD_DSN');
      dsn = normalized;
    }
    const maxRows = clampInt(body.maxRows, settings.sqlMaxRows, 1, SQL_MAX_ROWS_LIMIT);
    const result = await runSql(statement, {
      maxRows,
      label: 'sql console',
      timeoutMs: settings.sqlTimeoutMs,
      dsn,
    });
    sendJson(res, 200, {
      ok: true,
      sql: statement,
      dsn: dsn !== '' ? dsn : store().getSetting('dsn', settings.dsn),
      columns: result.columns,
      rows: result.rows,
      rowCount: result.rows.length,
      truncated: result.truncated === true,
      elapsedMs: result.elapsedMs,
      bitness: result.bitness,
      serverVersion: result.serverVersion,
      database: result.database,
      maxRows,
    });
  }

  /** Connectivity probe for the SQL tab; same statement as the settings dialog. */
  async function handleSqlTest(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req).catch(() => ({}));
    const requestedDsn = typeof body?.dsn === 'string' && body.dsn.trim() !== '' ? body.dsn.trim() : '';
    let dsn = '';
    if (requestedDsn !== '') {
      const normalized = normalizeDsn(requestedDsn, settings.dsn);
      if (normalized === null) throw httpError(400, '数据源名称不合法（不能包含 ; { } = " 或换行）', 'BAD_DSN');
      dsn = normalized;
    }
    const result = await runSql('select 1 as OK from SYS.SYSUSER where user_id = 0', {
      maxRows: 5,
      label: 'sql probe',
      timeoutMs: Math.min(settings.sqlTimeoutMs, 60000),
      dsn,
    });
    sendJson(res, 200, {
      ok: true,
      dsn: dsn !== '' ? dsn : store().getSetting('dsn', settings.dsn),
      bitness: result.bitness,
      serverVersion: result.serverVersion,
      database: result.database,
      elapsedMs: result.elapsedMs,
    });
  }

  async function handleSqlDsns(request) {
    const names = await listDsns();
    const current = store().getSetting('dsn', settings.dsn);
    return jsonResponse({
      ok: true,
      dsns: names,
      current,
      allowWrite: settings.sqlAllowWrite,
      maxRows: settings.sqlMaxRows,
      maxRowsLimit: SQL_MAX_ROWS_LIMIT,
      timeoutMs: settings.sqlTimeoutMs,
    });
  }

  async function handleCities(request) {
    const url = new URL(request.url);
    const to = url.searchParams.get('to') ?? new Date().toISOString().slice(0, 10);
    const from = url.searchParams.get('from') ?? shiftDays(to, -7);
    const result = await runSql(buildCityListQuery({ from, to }), { label: 'cities', timeoutMs: 60000 });
    return jsonResponse({ ok: true, cities: rowsToObjects(result).map((row) => row.CITY) });
  }

  async function handleSubnets(request) {
    const url = new URL(request.url);
    const to = url.searchParams.get('to') ?? new Date().toISOString().slice(0, 10);
    const from = url.searchParams.get('from') ?? shiftDays(to, -7);
    const result = await runSql(buildSubnetListQuery({ from, to }), { label: 'subnets', timeoutMs: 60000 });
    return jsonResponse({ ok: true, subnets: rowsToObjects(result).map((row) => row.SUBNET).filter(Boolean) });
  }

  async function handleCells(request) {
    const url = new URL(request.url);
    const raw = cellText(url.searchParams.get('prefix'));
    if (raw.length < 2) return jsonResponse({ ok: true, cells: [] });
    const band = cellText(url.searchParams.get('band')) || null;
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500);
    const result = await runSql(buildCellSearchQuery({ prefix: raw, band, limit }), {
      label: 'cells',
      timeoutMs: 60000,
    });
    return jsonResponse({ ok: true, cells: rowsToObjects(result).map((row) => row.CELL) });
  }

  async function handleAvailability(request) {
    const url = new URL(request.url);
    const to = cellText(url.searchParams.get('to'));
    const from = cellText(url.searchParams.get('from'));
    if (!from || !to) throw httpError(400, '必须提供 from 与 to', 'BAD_RANGE');
    const result = await runSql(buildAvailabilityQuery({ from, to }), { label: 'availability', timeoutMs: 120000 });
    return jsonResponse({ ok: true, families: rowsToObjects(result).map((row) => ({
      table: row.TBL,
      min: row.MIN_D,
      max: row.MAX_D,
    })) });
  }

  /* --------------------------------------------------------------- groups */

  async function handleGroups(request) {
    const store_ = await ready();
    return jsonResponse({ ok: true, groups: store_.listGroups() });
  }

  async function handleGroupSave(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    const name = cellText(body.name);
    if (!name) throw httpError(400, '分组名称不能为空', 'BAD_REQUEST');
    const group = body.id ? store_.renameGroup(Number(body.id), name) : store_.createGroup(name, Number(body.sort) || 0);
    sendJson(res, 200, { ok: true, group, groups: store_.listGroups() });
  }

  async function handleGroupDelete(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    sendJson(res, 200, { ok: true, groups: store_.deleteGroup(Number(body.id)) });
  }

  /* ------------------------------------------------------------ templates */

  async function handleTemplates(request) {
    const store_ = await ready();
    return jsonResponse({ ok: true, templates: store_.listTemplates() });
  }

  async function handleTemplateSave(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    // Templates may be saved with ids (the normal path) or with names, so a
    // hand-written import or a script call does not need to know the ids.
    let kpiIds = Array.isArray(body.kpiIds) ? body.kpiIds.map((id) => Number(id)) : [];
    if (!kpiIds.length && Array.isArray(body.kpiNames) && body.kpiNames.length) {
      const byName = new Map(store_.listKpis().map((row) => [row.name, row.id]));
      kpiIds = body.kpiNames.map((name) => byName.get(String(name))).filter((id) => id !== undefined);
    }
    const input = {
      groupId: body.groupId === null || body.groupId === undefined ? null : Number(body.groupId),
      name: cellText(body.name),
      dimension: cellText(body.dimension) || 'cell',
      filters: body.filters ?? {},
      time: body.time ?? {},
      kpiIds,
      sort: Number(body.sort) || 0,
    };
    const template = body.id ? store_.updateTemplate(Number(body.id), input) : store_.createTemplate(input);
    sendJson(res, 200, { ok: true, template, templates: store_.listTemplates() });
  }

  async function handleTemplateDelete(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    sendJson(res, 200, { ok: true, templates: store_.deleteTemplate(Number(body.id)) });
  }

  async function handleTemplateImport(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req, IMPORT_BODY_BYTES);
    const store_ = await ready();
    let payload = body.payload;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        throw httpError(400, '模板文件不是合法的 JSON', 'BAD_REQUEST');
      }
    }
    if (!payload || typeof payload !== 'object') throw httpError(400, '模板文件内容为空', 'BAD_REQUEST');
    const result = store_.importTemplates(payload, { replace: body.replace === true });
    sendJson(res, 200, { ok: true, ...result, templates: store_.listTemplates() });
  }

  async function handleTemplateExport() {
    const store_ = await ready();
    return jsonResponse({ ok: true, payload: store_.exportTemplates() });
  }

  /* ------------------------------------------------------------------ KPIs */

  async function handleKpis(request) {
    const url = new URL(request.url);
    const store_ = await ready();
    const list = store_.listKpis({ enabledOnly: url.searchParams.get('enabled') === '1' });
    return jsonResponse({ ok: true, kpis: list, domains: DOMAINS });
  }

  async function handleKpiSave(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    const expression = cellText(body.expression);
    if (!expression) throw httpError(400, '指标表达式不能为空', 'BAD_REQUEST');
    const check = validateExpression(expression);
    if (!check.ok) throw httpError(400, `表达式有误：${check.error}`, 'BAD_EXPRESSION');
    // Derive deps/family from the expression when the caller did not supply them,
    // so a formula saved through the API (not just the editor) still records its
    // counters and table family. Group-level counts such as count(DISTINCT hour_id)
    // are not counters and are intentionally left out of deps.
    let derivedDeps = [];
    let derivedFamily = '';
    try {
      const resolved = planQuery([{ name: cellText(body.name) || '预览', expression }], makeLookup(store_));
      derivedDeps = resolved.counterDefs.map((item) => item.name);
      if (resolved.families.length === 1) derivedFamily = resolved.families[0];
    } catch {
      derivedDeps = [];
      derivedFamily = '';
    }
    const input = {
      name: cellText(body.name),
      unit: cellText(body.unit),
      expression,
      deps: Array.isArray(body.deps) && body.deps.length ? body.deps.map(cellText) : derivedDeps,
      family: cellText(body.family) || derivedFamily || 'plain',
      direction: body.direction === 'low' ? 'low' : 'high',
      warnValue: body.warnValue === '' || body.warnValue === null || body.warnValue === undefined ? null : Number(body.warnValue),
      critValue: body.critValue === '' || body.critValue === null || body.critValue === undefined ? null : Number(body.critValue),
      enabled: body.enabled !== false,
      domain: cellText(body.domain) || 'other',
    };
    if (!input.name) throw httpError(400, '指标名称不能为空', 'BAD_REQUEST');
    const kpi = body.id ? store_.updateKpi(Number(body.id), input) : store_.createKpi(input);
    sendJson(res, 200, { ok: true, kpi, kpis: store_.listKpis() });
  }

  async function handleKpiDelete(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    sendJson(res, 200, { ok: true, kpis: store_.deleteKpi(Number(body.id)) });
  }

  async function handleKpiValidate(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const expression = cellText(body.expression);
    const check = validateExpression(expression);
    const plan = (async () => {
      if (!check.ok) return null;
      try {
        const resolved = planQuery([{ name: body.name ?? '预览', expression }], makeLookup(await ready()));
        return {
          counters: resolved.counterDefs,
          families: resolved.families,
          // Group-level counts such as count(DISTINCT hour_id): not counters, so
          // the editor lists them separately.
          dimensions: resolved.dimensionCounts ?? [],
          bins: resolved.plans[0]?.vectorBins ?? [],
          // Surfaced so the editor can explain "库内是 MAX，表达式写的是 SUM".
          warnings: resolved.warnings ?? [],
        };
      } catch (error) {
        return { error: error.message };
      }
    })();
    sendJson(res, 200, { ok: true, valid: check.ok, error: check.error ?? null, ...(await plan) });
  }

  async function handleKpiImport(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req, IMPORT_BODY_BYTES);
    const store_ = await ready();
    let list = [];
    if (Array.isArray(body.kpis)) {
      list = body.kpis;
    } else {
      const rows = await readTabular(body.file);
      if (!rows.length) throw httpError(400, '导入文件没有数据行', 'BAD_REQUEST');
      const header = rows[0];
      const nameIndex = headerIndex(header, ['指标名称', 'name']);
      const exprIndex = headerIndex(header, ['表达式', '应答公式', 'expression']);
      const unitIndex = headerIndex(header, ['单位', 'unit']);
      const domainIndex = headerIndex(header, ['业务域', 'domain']);
      if (nameIndex < 0 || exprIndex < 0) {
        throw httpError(400, '导入文件缺少「指标名称」或「表达式」列', 'BAD_REQUEST');
      }
      list = rows.slice(1).map((row) => ({
        name: cellText(row[nameIndex]),
        expression: cellText(row[exprIndex]),
        unit: unitIndex >= 0 ? cellText(row[unitIndex]) : '',
        domain: domainIndex >= 0 ? cellText(row[domainIndex]) : 'other',
      }));
    }
    const prepared = [];
    const rejected = [];
    for (const entry of list) {
      const expression = cellText(entry.expression);
      const check = validateExpression(expression);
      if (!check.ok) {
        rejected.push({ name: entry.name ?? '', error: check.error });
        continue;
      }
      try {
        const resolved = planQuery([{ name: entry.name ?? '', expression }], makeLookup(store_));
        prepared.push({
          name: cellText(entry.name),
          expression,
          unit: cellText(entry.unit),
          domain: cellText(entry.domain) || 'other',
          direction: entry.direction === 'low' ? 'low' : 'high',
          family: resolved.families.length === 1 ? resolved.families[0] : 'plain',
          deps: resolved.counterDefs.map((counter) => counter.name),
          warnValue: entry.warnValue ?? null,
          critValue: entry.critValue ?? null,
          enabled: entry.enabled !== false,
        });
      } catch (error) {
        rejected.push({ name: entry.name ?? '', error: error.message });
      }
    }
    const result = prepared.length ? store_.importKpis(prepared) : { imported: 0, total: 0 };
    sendJson(res, 200, { ok: true, ...result, rejected, kpis: store_.listKpis() });
  }

  async function handleKpiExport(request) {
    const url = new URL(request.url);
    const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'xlsx';
    const store_ = await ready();
    const kpis = store_.listKpis();
    const header = ['指标名称', '表达式', '单位', '业务域', '方向', '预警阈值', '严重阈值', '依赖计数器', '启用'];
    const body = kpis.map((kpi) => [
      kpi.name,
      kpi.expression,
      kpi.unit,
      kpi.domain,
      kpi.direction === 'low' ? '越低越差' : '越高越差',
      kpi.warnValue ?? '',
      kpi.critValue ?? '',
      (kpi.deps ?? []).join(', '),
      kpi.enabled ? '是' : '否',
    ]);
    if (format === 'csv') {
      return new Response(toCsv({ header, body }), {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="kpi-definitions.csv"',
          'cache-control': 'no-store',
        },
      });
    }
    const buffer = Buffer.from(
      await writeXlsxBuffer({
        sheets: [{ name: '指标', widths: [24, 60, 8, 10, 10, 10, 10, 46, 6], rows: [header, ...body], freezeHeader: true, autoFilter: true, headerBold: true }],
      }),
    );
    return new Response(buffer, {
      status: 200,
      headers: {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': 'attachment; filename="kpi-definitions.xlsx"',
        'cache-control': 'no-store',
      },
    });
  }

  /* ------------------------------------------------------------- counters */

  async function handleCounters(request) {
    const url = new URL(request.url);
    const store_ = await ready();
    const all = store_.listCounters({
      enabledOnly: url.searchParams.get('enabled') === '1',
      family: cellText(url.searchParams.get('family')) || null,
    });
    const keyword = cellText(url.searchParams.get('q')).toLowerCase();
    const filtered = keyword
      ? all.filter(
          (counter) =>
            counter.name.toLowerCase().includes(keyword) ||
            String(counter.cnLabel ?? '').toLowerCase().includes(keyword) ||
            String(counter.note ?? '').toLowerCase().includes(keyword),
        )
      : all;
    const offset = clampInt(url.searchParams.get('offset'), 0, 0, 100000);
    const limit = clampInt(url.searchParams.get('limit'), 200, 1, 2000);
    return jsonResponse({
      ok: true,
      total: filtered.length,
      offset,
      limit,
      counters: filtered.slice(offset, offset + limit),
    });
  }

  async function handleCounterSave(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    const name = cellText(body.name);
    if (!name) throw httpError(400, '计数器名称不能为空', 'BAD_REQUEST');
    // A counter name is the only handle the KPI engine has: expressions are
    // parsed by name, so a typo or a stray space silently produces a KPI that
    // resolves to null. The import path already enforces this shape.
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      throw httpError(400, '计数器名称只能用字母开头的字母、数字与下划线（例如 pmRrcConnEstabAtt）', 'BAD_REQUEST');
    }
    const existing = store_.getCounterByName(name);
    const declaredFamily = cellText(body.family);
    if (existing) {
      // Same name, different physical family: the dictionary lookup is by name
      // alone, so keeping both would make every KPI that references it
      // ambiguous. Refuse instead of quietly rewriting the other row.
      if (declaredFamily && declaredFamily !== existing.family) {
        throw httpError(
          409,
          `计数器 ${name} 已登记在「${FAMILIES[existing.family]?.label || existing.family}」表族，同名计数器不能跨族重复登记`,
          'CONFLICT',
        );
      }
      // The name is the unique handle, so an existing row is always an edit —
      // whether or not the caller knew its id. Reporting created:false lets the
      // UI say 已更新 instead of pretending a second row appeared.
      const updated = store_.updateCounter(existing.id, {
        cnLabel: cellText(body.cnLabel) || existing.cnLabel,
        isVector: body.isVector === true || existing.isVector,
        agg: cellText(body.agg) || existing.agg,
        enabled: body.enabled === undefined ? existing.enabled : body.enabled === true,
        note: body.note === undefined ? existing.note : cellText(body.note),
      });
      sendJson(res, 200, { ok: true, counter: updated, created: false });
      return;
    }
    const family = Object.hasOwn(FAMILIES, declaredFamily) ? declaredFamily : 'plain';
    // The 表名 column only breaks ties for a hand-entered sheet; a manual add
    // knows its family, so point the row at that family's DAY table and the
    // name→family reverse lookup keeps working.
    const tableKey = cellText(body.tableKey) || FAMILIES[family].day;
    const counter = store_.upsertCounter({
      tableKey,
      name,
      cnLabel: cellText(body.cnLabel),
      dataType: cellText(body.dataType),
      family,
      isVector: body.isVector === true,
      agg: cellText(body.agg) || 'sum',
      enabled: body.enabled !== false,
      note: cellText(body.note),
    });
    sendJson(res, 200, { ok: true, counter, created: true });
  }

  async function handleCounterDelete(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    const counters = store_.deleteCounter(Number(body.id));
    sendJson(res, 200, { ok: true, counters });
  }

  async function handleCounterToggle(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const store_ = await ready();
    const names = Array.isArray(body.names) ? body.names.map(cellText).filter(Boolean) : [];
    const targets = Array.isArray(body.ids) ? body.ids.map(Number) : [];
    const enabled = body.enabled === true;
    if (names.length) {
      if (enabled) {
        store_.enableCounters(names);
      } else {
        for (const name of names) {
          const row = store_.getCounterByName(name);
          if (row) store_.setCounterEnabled(row.id, false);
        }
      }
    }
    for (const id of targets) store_.setCounterEnabled(id, enabled);
    sendJson(res, 200, { ok: true, counts: store_.counts() });
  }

  async function handleCounterImport(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req, IMPORT_BODY_BYTES);
    const store_ = await ready();
    let list = [];
    if (Array.isArray(body.counters)) {
      list = body.counters;
    } else {
      const rows = await readTabular(body.file);
      if (!rows.length) throw httpError(400, '导入文件没有数据行', 'BAD_REQUEST');
      const header = rows[0];
      const nameIndex = headerIndex(header, ['字段', '计数器', 'name']);
      const tableIndex = headerIndex(header, ['表名', 'table', 'tableKey']);
      const typeIndex = headerIndex(header, ['datatype', '数据类型', 'type']);
      const labelIndex = headerIndex(header, ['中文名', 'cnlabel', 'label']);
      const aggIndex = headerIndex(header, ['timeaggregation', '时间聚合', '聚合', 'agg']);
      const enabledIndex = headerIndex(header, ['启用', 'enabled', 'enable']);
      // Optional in older sheets: the exported dictionary carries them, and a
      // hand-made sheet uses them to say "this counter is a vector one" without
      // spelling the physical table.
      const familyIndex = headerIndex(header, ['族', 'family']);
      const vectorIndex = headerIndex(header, ['向量型', 'isvector', 'vector']);
      if (nameIndex < 0) throw httpError(400, '导入文件缺少「字段」列', 'BAD_REQUEST');
      list = rows.slice(1).map((row) => ({
        name: cellText(row[nameIndex]),
        tableKey: tableIndex >= 0 ? cellText(row[tableIndex]) : '',
        dataType: typeIndex >= 0 ? cellText(row[typeIndex]) : '',
        cnLabel: labelIndex >= 0 ? cellText(row[labelIndex]) : '',
        family: familyIndex >= 0 ? cellText(row[familyIndex]) : '',
        agg: aggIndex >= 0 ? cellText(row[aggIndex]) : '',
        isVector: vectorIndex >= 0 ? /^(是|yes|true|1)$/i.test(cellText(row[vectorIndex])) : undefined,
        // Honour the 启用 column when the file has one (an exported dictionary
        // round-trips): 否/0/false means disabled, anything else keeps it on.
        enabled: enabledIndex >= 0 ? !/^(否|no|false|0)$/i.test(cellText(row[enabledIndex])) : undefined,
      }));
    }
    const prepared = [];
    for (const entry of list) {
      const name = cellText(entry.name);
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) continue;
      const tableKey = cellText(entry.tableKey);
      // Three sources, in priority order: the explicit 族 column, then the
      // physical table name, then the plain family. Matching the table is what
      // makes a sheet exported from another database work unchanged.
      const declaredFamily = cellText(entry.family).trim();
      const byTable = FAMILY_BY_TABLE_KEY[tableKey.toLowerCase()] ?? null;
      const family = Object.hasOwn(FAMILIES, declaredFamily)
        ? declaredFamily
        : byTable ?? 'plain';
      prepared.push({
        tableKey: tableKey || FAMILIES[family].day.toLowerCase(),
        name,
        cnLabel: cellText(entry.cnLabel),
        dataType: cellText(entry.dataType),
        family,
        // A 向量型 column is accepted as a hint, but the family is authoritative:
        // a bin only exists in the tables that really have DCVECTOR_INDEX.
        isVector: VECTOR_FAMILIES.has(family) || entry.isVector === true,
        // A missing column leaves the decision to the store, which knows the
        // Counter.xlsx defaults for the eight MAX / two MIN counters.
        agg: cellText(entry.agg) || undefined,
        enabled: entry.enabled !== false,
        note: cellText(entry.note),
      });
    }
    const result = store_.bulkUpsertCounters(prepared);
    sendJson(res, 200, { ok: true, ...result });
  }

  async function handleCounterExport(request) {
    const url = new URL(request.url);
    const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'xlsx';
    const store_ = await ready();
    const counters = store_.listCounters({});
    const header = ['表名', '字段', 'Data Type', '中文名', '族', '聚合', '向量型', '启用', '备注'];
    const body = counters.map((counter) => [
      counter.tableKey,
      counter.name,
      counter.dataType,
      counter.cnLabel,
      counter.family,
      (counter.agg || 'sum').toUpperCase(),
      counter.isVector ? '是' : '否',
      counter.enabled ? '是' : '否',
      counter.note,
    ]);
    if (format === 'csv') {
      return new Response(toCsv({ header, body }), {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="counters.csv"',
          'cache-control': 'no-store',
        },
      });
    }
    const buffer = Buffer.from(
      await writeXlsxBuffer({
        sheets: [{ name: '计数器', widths: [34, 40, 16, 30, 10, 8, 8, 6, 40], rows: [header, ...body], freezeHeader: true, autoFilter: true, headerBold: true }],
      }),
    );
    return new Response(buffer, {
      status: 200,
      headers: {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': 'attachment; filename="counters.xlsx"',
        'cache-control': 'no-store',
      },
    });
  }

  /**
   * Discovers counters that exist in the database but not in the local
   * dictionary. The dictionary is authoritative for enabling, so a scan only
   * ever ADDS disabled candidates — it never silently turns a KPI on, and it
   * never deletes or rewrites a hand-curated label.
   */
  async function handleCounterScan(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const family = Object.hasOwn(FAMILIES, body.family) ? body.family : 'plain';
    const table = FAMILIES[family].day;
    // NOTE: every VIEW appears TWICE in SYS.SYSTABLE with distinct table_id (the
    // live catalog row and its shadow), and BOTH declare the identical column set.
    // Joining on table_name alone therefore yields every column twice — the FDD
    // DAY view reports 2612 pm rows for 1306 real columns. DISTINCT on the column
    // name is what keeps the candidate list truthful.
    const sql = `select distinct c.column_name as COL
from SYS.SYSTABLE t join SYS.SYSCOLUMN c on c.table_id = t.table_id
where t.table_name = '${table.split('.').pop().toUpperCase()}'
  and c.column_name like 'pm%'
order by c.column_name`;
    const result = await runSql(sql, { label: 'counter-scan', timeoutMs: 120000 });
    const store_ = await ready();
    const known = new Set(store_.listCounters({}).map((counter) => counter.name.toLowerCase()));
    const seen = new Set();
    const candidates = rowsToObjects(result)
      .map((row) => cellText(row.COL))
      .filter((column) => {
        if (!/^pm[a-z0-9_]+$/i.test(column) || known.has(column.toLowerCase())) return false;
        const key = column.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    sendJson(res, 200, {
      ok: true,
      family,
      table,
      total: candidates.length,
      candidates: candidates.map((column) => ({ name: column, family })),
    });
  }

  /* ------------------------------------------------------- query + preview */

  async function handlePreview(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const prepared = await prepare(body);
    const limit = clampInt(body.page?.limit, settings.pageSize, 1, 5000);
    const offset = clampInt(body.page?.offset, 0, 0, 10000000);
    sendJson(res, 200, {
      ok: true,
      sql: page(prepared.query, { offset, limit }),
      countSql: countQuery(prepared.query),
      keys: prepared.query.keys,
      columns: prepared.query.columns,
      kpis: kpiView(prepared.plan),
      counters: prepared.plan.counterDefs,
      families: prepared.plan.families,
      warnings: prepared.plan.warnings ?? [],
    });
  }

  async function handleQuery(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const prepared = await prepare(body);
    const limit = clampInt(body.page?.limit, settings.pageSize, 1, 5000);
    const offset = clampInt(body.page?.offset, 0, 0, 10000000);

    // Budget guard: cells x time buckets. Enforced server-side so a crafted
    // request cannot hand the database a six-million-group query. The buckets per
    // day come from the grain's own GROUP BY keys, and a roll-up grain that filters
    // down to a few hours produces at most one row per (day, dimension), so the
    // hour selection can only shrink it.
    const days = dayCount(prepared.filters.from, prepared.filters.to);
    const perDay = bucketsPerDay(prepared.grain);
    const buckets = days * perDay;
    const cells = prepared.filters.cells.length || Math.max(1, prepared.dimension === 'city' ? 3 : 32000);
    const estimate = buckets * cells;
    if (estimate > settings.maxGroups) {
      throw httpError(
        400,
        `本次查询预计产生约 ${Math.round(estimate / 1000)}K 个分组，超过上限 ${Math.round(settings.maxGroups / 1000)}K。请缩短时间范围、缩小小区范围或改用更粗的统计维度。`,
        'TOO_MANY_GROUPS',
      );
    }

    const count = await runSql(countQuery(prepared.query), {
      maxRows: 1,
      label: 'count',
      timeoutMs: settings.countTimeoutMs,
    });
    const total = Number(rowsToObjects(count)[0]?.TOTAL ?? 0);

    const paged = await runSql(page(prepared.query, { offset, limit }), {
      maxRows: limit,
      label: 'page',
      timeoutMs: settings.timeoutMs,
    });
    const rows = decorate(rowsToObjects(paged), prepared.plan);

    const store_ = await ready();
    store_.logRun({ sql: page(prepared.query, { offset, limit }), rows: rows.length, elapsedMs: paged.elapsedMs, ok: true });

    sendJson(res, 200, {
      ok: true,
      keys: prepared.query.keys,
      grain: prepared.grain,
      dimension: prepared.dimension,
      filters: prepared.filters,
      kpis: kpiView(prepared.plan),
      rows,
      total,
      offset,
      limit,
      elapsedMs: paged.elapsedMs,
      truncated: paged.truncated,
      bitness: paged.bitness,
      warnings: prepared.plan.warnings ?? [],
    });
  }

  async function handleCancel(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const killed = registry.cancelAll(() => true);
    sendJson(res, 200, { ok: true, killed });
  }

  /* --------------------------------------------------------------- exports */

  async function handleExport(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const prepared = await prepare(body);
    const format = body.format === 'xlsx' ? 'xlsx' : 'csv';
    const full = await runSql(fullQuery(prepared.query, MAX_EXPORT_ROWS), {
      maxRows: MAX_EXPORT_ROWS,
      label: 'export',
      timeoutMs: settings.timeoutMs,
    });
    const rows = decorate(rowsToObjects(full), prepared.plan);
    const table = buildExportTable({
      keyColumns: [...GRAINS[prepared.grain].keys, ...prepared.query.keys],
      kpis: prepared.plan.plans.map((item) => item.kpi),
      rows,
    });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const filenameBase = `KPI查询_${prepared.filters.from}_${prepared.filters.to}_${stamp}`;

    const store_ = await ready();
    const meta = {
      数据源: store_.getSetting('dsn', settings.dsn),
      统计维度: prepared.dimension,
      时间维度: GRAINS[prepared.grain].label,
      时间范围: `${prepared.filters.from} ~ ${prepared.filters.to}`,
      城市: prepared.filters.cities.join('、') || '全部',
      子网: prepared.filters.subnets.join('、') || '全部',
      频段: prepared.filters.bands.join('、') || '全部',
      小区数: prepared.filters.cells.length || '全部',
      行数: rows.length,
      导出时间: new Date().toLocaleString('zh-CN'),
    };

    let buffer;
    let contentType;
    let filename;
    if (format === 'xlsx') {
      buffer = await toXlsx({ header: table.header, body: table.body, kpis: prepared.plan.plans.map((item) => item.kpi), meta });
      contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      filename = `${filenameBase}.xlsx`;
    } else {
      buffer = toCsv({ header: table.header, body: table.body });
      contentType = 'text/csv; charset=utf-8';
      filename = `${filenameBase}.csv`;
    }

    store_.logRun({ sql: fullQuery(prepared.query, MAX_EXPORT_ROWS), rows: rows.length, elapsedMs: full.elapsedMs, ok: true });

    // Large exports become a background job so the browser does not hold a
    // 50 MB response open while the user waits.
    if (rows.length > 50000) {
      const job = jobs.put({ filename, contentType, buffer, rows: rows.length });
      sendJson(res, 200, { ok: true, job: true, id: job.id, filename, rows: rows.length, bytes: buffer.length });
      return;
    }
    sendBinary(res, buffer, { filename, contentType });
  }

  async function handleJobs(request) {
    return jsonResponse({ ok: true, jobs: jobs.list() });
  }

  async function handleDownload(req, res, id) {
    const job = jobs.get(id);
    if (!job) throw httpError(404, '导出文件不存在或已过期', 'NOT_FOUND');
    sendBinary(res, job.buffer, { filename: job.filename, contentType: job.contentType });
  }

  /* -------------------------------------------------------------- analysis */

  /**
   * Exception analysis.
   *
   * Runs ONE query at day grain covering the current window, the previous
   * equal-length window and the same window one year earlier, then classifies
   * each DATE_ID into a window in memory. Counters are additive, so the summed
   * counters of a window are exactly the sum of its day rows — which keeps this
   * a single pass while still evaluating every KPI on window totals.
   */
  async function handleAnalysis(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const prepared = await prepare({ ...body, grain: 'day' });
    const { filters } = prepared;

    const span = dayCount(filters.from, filters.to);
    const prevFrom = shiftDays(filters.from, -span);
    const prevTo = shiftDays(filters.to, -span);
    const yoyFrom = shiftYears(filters.from, -1);
    const yoyTo = shiftYears(filters.to, -1);

    const windows = {
      current: { from: filters.from, to: filters.to },
      prev: { from: prevFrom, to: prevTo },
      yoy: { from: yoyFrom, to: yoyTo },
    };

    // One query PER WINDOW (current / prev / yoy), not one query spanning
    // min(current, prev, yoy)..max(...).
    //
    // A spanning query is a year-long range as soon as year-over-year is wanted.
    // That was tolerable on the pre-aggregated _DAY tables but not on RAW (a ~3M
    // row/day view, forced when the formula needs count(DISTINCT hour_id)), and
    // per-window is strictly better on _DAY too: two cities × 3 days × 3 windows
    // went from 44 s to a few seconds because each query only touches the window
    // the user asked for instead of a year of rows. It is also the only correct
    // strategy for RAW.
    const availability = await runSql(buildAvailabilityQuery({ from: yoyFrom, to: filters.to }), {
      label: 'analysis-availability',
      timeoutMs: settings.countTimeoutMs,
    });
    const availabilityRows = rowsToObjects(availability).map((row) => ({
      table: row.TBL,
      min: row.MIN_D,
      max: row.MAX_D,
    }));

    const dayRows = [];
    let elapsedMs = availability.elapsedMs;
    const executedSql = [];
    let spanQuery = null;
    for (const bucket of ['current', 'prev', 'yoy']) {
      const window = windows[bucket];
      const query = buildQuery({
        grain: 'day',
        dimension: prepared.dimension,
        filters: { ...filters, from: window.from, to: window.to },
        counterDefs: prepared.plan.counterDefs,
        dimensionCounts: prepared.plan.dimensionCounts,
      });
      if (!spanQuery) spanQuery = query;
      const sql = fullQuery(query, MAX_EXPORT_ROWS);
      executedSql.push(sql);
      try {
        const result = await runSql(sql, {
          maxRows: MAX_EXPORT_ROWS,
          label: `analysis-${bucket}`,
          timeoutMs: settings.timeoutMs,
        });
        elapsedMs += result.elapsedMs;
        for (const row of rowsToObjects(result)) {
          // Tag the window so the merge below does not depend on string compares
          // of DATE_ID (a window can legitimately be empty).
          row.__WINDOW = bucket;
          dayRows.push(row);
        }
      } catch (error) {
        // A window outside the retained data must not fail the whole analysis:
        // the client shows an empty cell plus the "最早可用" hint.
        ctx.logger?.warn?.(`[kpi-query] analysis window ${bucket} failed: ${error?.message ?? error}`);
      }
    }
    const keys = spanQuery.keys;

    const perKey = new Map();
    // Keyed by SQL projection label, not the bare counter name: the same vector
    // counter can appear at two DCVECTOR_INDEX bins in one query (QCI1 and QCI5
    // read pmErabEstabSuccInitQci at bins 1 and 5), and each bin is its own column.
    const counterNames = prepared.plan.counterDefs.map((counter) => counter.column ?? counter.name);
    // Roll-up across days must use the same function the warehouse used to build
    // the DAY rows: a peak counter's window value is the MAX of its daily peaks,
    // not their sum (summing pmRrcConnMax over 7 days invents a number that was
    // never observed on the network).
    const aggOf = new Map(
      prepared.plan.counterDefs.map((counter) => [
        counter.column ?? counter.name,
        counter.agg === 'max' || counter.agg === 'min' ? counter.agg : 'sum',
      ]),
    );
    // Dimension counts (`count(DISTINCT hour_id)`) cannot be rebuilt across days:
    // the same hour appears on every day, so summing the daily distinct counts
    // would claim 7×24 hours in a week. The window value is therefore the widest
    // single-day coverage (max), never a sum.
    const dimensionColumns = (prepared.plan.dimensionCounts ?? []).map((item) =>
      dimensionScopeKey(item.key, item.distinct),
    );

    for (const row of dayRows) {
      const bucket = row.__WINDOW;
      if (!bucket) continue;
      const keyParts = keys.map((key) => String(row[key] ?? ''));
      const keyId = keyParts.join('\u0000');
      if (!perKey.has(keyId)) {
        const entry = { key: Object.fromEntries(keys.map((key, index) => [key, keyParts[index]])), buckets: {} };
        perKey.set(keyId, entry);
      }
      const entry = perKey.get(keyId);
      if (!entry.buckets[bucket]) {
        entry.buckets[bucket] = Object.fromEntries(
          [...counterNames, ...dimensionColumns].map((name) => [name, null]),
        );
      }
      const target = entry.buckets[bucket];
      for (const name of dimensionColumns) {
        const value = row[name];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        const existing = target[name];
        target[name] = existing === null ? value : Math.max(existing, value);
      }
      for (const name of counterNames) {
        const value = row[name];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        const agg = aggOf.get(name) || 'sum';
        const existing = target[name];
        if (existing === null) target[name] = value;
        else if (agg === 'max') target[name] = Math.max(existing, value);
        else if (agg === 'min') target[name] = Math.min(existing, value);
        else target[name] += value;
      }
    }

    const kpis = kpiView(prepared.plan);
    const rows = [];
    for (const entry of perKey.values()) {
      const values = [];
      for (const item of prepared.plan.plans) {
        const cell = {};
        for (const bucket of ['current', 'prev', 'yoy']) {
          const sums = entry.buckets[bucket];
          if (!sums) {
            cell[bucket] = null;
            continue;
          }
          const scope = buildScope({ ...sums }, item);
          cell[bucket] = evaluateKpi(item, scope);
        }
        cell.mom = cell.current !== null && cell.prev !== null && cell.prev !== 0 ? (cell.current - cell.prev) / cell.prev : null;
        cell.yoy = cell.current !== null && cell.yoy !== null && cell.yoy !== 0 ? (cell.current - cell.yoy) / cell.yoy : null;
        cell.severity = severityOf(item.kpi, cell.current);
        values.push(cell);
      }
      rows.push({ key: entry.key, values });
    }

    // Worst first: a critical current value outranks a warning, then the size of
    // the 环比 move breaks ties.
    const rank = { crit: 3, warn: 2, ok: 1, none: 0 };
    rows.sort((left, right) => {
      const score = (row) => row.values.reduce((sum, cell) => sum + (rank[cell.severity] ?? 0), 0);
      return score(right) - score(left);
    });

    const summary = kpis.map((kpi, index) => {
      let warn = 0;
      let crit = 0;
      let abnormal = 0;
      for (const row of rows) {
        const severity = row.values[index].severity;
        if (severity === 'crit') crit += 1;
        else if (severity === 'warn') warn += 1;
        if (severity === 'crit' || severity === 'warn') abnormal += 1;
      }
      return { name: kpi.name, domain: kpi.domain, warn, crit, abnormal };
    });

    const store_ = await ready();
    store_.logRun({ sql: executedSql.join(';\n'), rows: rows.length, elapsedMs, ok: true });

    sendJson(res, 200, {
      ok: true,
      keys,
      dimension: prepared.dimension,
      windows,
      span,
      kpis,
      rows,
      summary,
      availability: availabilityRows,
      elapsedMs,
      warnings: prepared.plan.warnings ?? [],
    });
  }

  /* ------------------------------------------------------------- dashboard */

  /**
   * Multi-city, multi-KPI daily trend board.
   *
   * One query at day grain / city dimension returns every (city, day) row for the
   * selected KPIs, and evaluating a KPI on a single (city, day) row is exactly what
   * the query tab already does per result row — a day bucket is the finest grain
   * `_DAY` has, so the series feeding the charts needs no roll-up at all.
   *
   * The trend verdict itself comes from lib/trend.js, which combines the
   * least-squares slope, its R² and a first-half/second-half comparison, so a
   * single noisy endpoint cannot turn a flat series into 恶化.
   */
  async function handleDashboard(req, res) {
    if (!allowsNodeRequest(req)) throw httpError(403, 'forbidden', 'FORBIDDEN');
    const body = await readJsonBody(req);
    const prepared = await prepare({ ...body, grain: 'day', dimension: 'city' });
    const sensitivity = normalizeSensitivity(body.sensitivity);
    const { filters } = prepared;

    const days = dayCount(filters.from, filters.to);
    if (days > 400) {
      throw httpError(400, `看板最多对比 400 天，当前选择了 ${days} 天，请缩短日期范围`, 'RANGE_TOO_LONG');
    }

    // Per-row cost is one tuple per city per day, so the guard is much looser than
    // the query tab's cells x buckets estimate — but it still exists.
    const cityEstimate = Math.max(1, filters.cities.length || 3);
    if (days * cityEstimate > settings.maxGroups) {
      throw httpError(400, '看板的分组数量超过上限，请缩短日期范围', 'TOO_MANY_GROUPS');
    }

    const sql = fullQuery(prepared.query, MAX_EXPORT_ROWS);
    const result = await runSql(sql, {
      maxRows: MAX_EXPORT_ROWS,
      label: 'dashboard',
      timeoutMs: settings.timeoutMs,
    });
    const raw = rowsToObjects(result);

    // The axis is the requested range, not the dates that happen to have data: a
    // city with a gap has to keep the gap, otherwise the line would silently
    // bridge it and a real outage would read as a smooth trend.
    const dates = [];
    for (let index = 0; index < days; index += 1) dates.push(shiftDays(filters.from, index));
    const onAxis = new Set(dates);

    // Keyed by SQL projection label, not the bare counter name — the same vector
    // counter can be projected twice at different DCVECTOR_INDEX bins.
    const counterNames = prepared.plan.counterDefs.map((counter) => counter.column ?? counter.name);
    const dimensionColumns = (prepared.plan.dimensionCounts ?? []).map((item) =>
      dimensionScopeKey(item.key, item.distinct),
    );

    const order = [];
    const byCity = new Map();
    for (const row of raw) {
      const city = String(row.DIM_CITY ?? '').trim() || '(未知)';
      const date = String(row.DATE_ID ?? '').slice(0, 10);
      if (!onAxis.has(date)) continue;
      let entry = byCity.get(city);
      if (!entry) {
        entry = { city, byDate: new Map() };
        byCity.set(city, entry);
        order.push(city);
      }
      const sums = {};
      for (const name of counterNames) {
        const value = row[name];
        sums[name] = typeof value === 'number' && Number.isFinite(value) ? value : null;
      }
      for (const name of dimensionColumns) {
        const value = row[name];
        sums[name] = typeof value === 'number' && Number.isFinite(value) ? value : null;
      }
      entry.byDate.set(date, sums);
    }
    order.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));

    const kpis = kpiView(prepared.plan);
    // Per-board direction override, keyed by KPI id. The dictionary's direction is
    // not trustworthy for ratio KPIs (RRC建立成功率 is stored as 'high' although a
    // fall is the bad case), so the board has to let the user correct it. Doing it
    // here — before the trends are computed — keeps verdict, summary and the
    // worst/best pick consistent, instead of flipping labels on the client.
    const overrides = body.directionOverrides && typeof body.directionOverrides === 'object' ? body.directionOverrides : {};
    const boards = kpis.map((kpi, index) => {
      const item = prepared.plan.plans[index];
      const declared = kpi.direction === 'low' ? 'low' : 'high';
      const requested = overrides[String(kpi.id)];
      const direction = requested === 'low' || requested === 'high' ? requested : declared;

      const cities = order.map((city) => {
        const entry = byCity.get(city);
        const values = dates.map((date) => {
          const sums = entry.byDate.get(date);
          if (!sums) return null;
          const value = evaluateKpi(item, buildScope({ ...sums }, item));
          return typeof value === 'number' && Number.isFinite(value) ? value : null;
        });
        const lastValue = values.length ? values[values.length - 1] : null;
        return {
          city,
          values,
          trend: analyzeTrend(dates.map((date, position) => ({ date, value: values[position] })), direction, sensitivity),
          severity: severityOf({ ...kpi, direction }, lastValue),
        };
      });

      // Province-level read: the unweighted mean of the city values per day. It is
      // labelled 各地市均值 in the UI because it is deliberately NOT a total —
      // summing a ratio across cities would be meaningless.
      const overallValues = dates.map((date, position) => {
        const present = cities.map((city) => city.values[position]).filter((value) => value !== null);
        if (!present.length) return null;
        return present.reduce((sum, value) => sum + value, 0) / present.length;
      });
      const overall = {
        label: '各地市均值',
        values: overallValues,
        trend: analyzeTrend(dates.map((date, position) => ({ date, value: overallValues[position] })), direction, sensitivity),
      };

      let worsening = 0;
      let improving = 0;
      let flat = 0;
      let none = 0;
      for (const city of cities) {
        // Bucket by verdict first so the four pills always add up to the number of
        // cities. 'none' means "too few readings", which is a different fact from
        // a flat verdict on a full series, so it is checked after the verdict.
        const verdict = city.trend.verdict;
        if (verdict === 'worsening') worsening += 1;
        else if (verdict === 'improving') improving += 1;
        else if (city.trend.confidence === 'none') none += 1;
        else flat += 1;
      }

      // The city to look at first: the steepest move *toward the bad side*, and
      // only among cities whose verdict actually says so. Naming a 平稳 city as
      // 恶化最快 would put a red bold line on a board with nothing wrong.
      const sized = cities.filter((city) => typeof city.trend.slopePct === 'number');
      const badSign = direction === 'low' ? -1 : 1;
      const scored = sized.map((city) => ({
        city: city.city,
        score: city.trend.slopePct * badSign,
        verdict: city.trend.verdict,
      }));
      scored.sort((left, right) => right.score - left.score);
      const worst = scored.length && scored[0].score > 0 && scored[0].verdict === 'worsening'
        ? { city: scored[0].city, slopePct: scored[0].score }
        : null;
      const best = scored.length && scored[scored.length - 1].score < 0 && scored[scored.length - 1].verdict === 'improving'
        ? { city: scored[scored.length - 1].city, slopePct: scored[scored.length - 1].score }
        : null;

      return {
        ...kpi,
        direction,
        // What the dictionary said, so the UI can mark the board as corrected and
        // offer a one-click restore instead of hiding the fact of the override.
        declaredDirection: declared,
        dates,
        overall,
        cities,
        summary: { cities: cities.length, worsening, improving, flat, none, worst, best },
      };
    });

    const store_ = await ready();
    store_.logRun({ sql, rows: raw.length, elapsedMs: result.elapsedMs, ok: true });

    let availability = [];
    try {
      const available = await runSql(buildAvailabilityQuery({ from: filters.from, to: filters.to }), {
        label: 'dashboard-availability',
        timeoutMs: settings.countTimeoutMs,
      });
      availability = rowsToObjects(available).map((row) => ({ table: row.TBL, min: row.MIN_D, max: row.MAX_D }));
    } catch (error) {
      ctx.logger?.warn?.(`[kpi-query] dashboard availability failed: ${error?.message ?? error}`);
    }

    sendJson(res, 200, {
      ok: true,
      dimension: 'city',
      span: days,
      dates,
      filters,
      sensitivity,
      boards,
      rowCount: raw.length,
      elapsedMs: result.elapsedMs,
      truncated: result.truncated,
      warnings: prepared.plan.warnings ?? [],
      availability,
    });
  }

  function severityOf(kpi, value) {
    if (value === null || value === undefined) return 'none';
    const warn = kpi.warnValue === null || kpi.warnValue === undefined ? null : Number(kpi.warnValue);
    const crit = kpi.critValue === null || kpi.critValue === undefined ? null : Number(kpi.critValue);
    const direction = kpi.direction === 'low' ? 'low' : 'high';
    // Thresholds are entered in display units (e.g. 99.5 for a percentage), so a
    // 'low' comparison on a fraction-valued KPI has to be scaled the same way the
    // export scales it.
    const scale = String(kpi.unit ?? '').trim() === '%' ? 100 : 1;
    const shown = value * scale;
    if (crit !== null) {
      if (direction === 'high' ? shown >= crit : shown <= crit) return 'crit';
    }
    if (warn !== null) {
      if (direction === 'high' ? shown >= warn : shown <= warn) return 'warn';
    }
    return 'ok';
  }

  /* ----------------------------------------------------------------- runs */

  async function handleRuns(request) {
    const url = new URL(request.url);
    const store_ = await ready();
    return jsonResponse({ ok: true, runs: store_.listRuns(clampInt(url.searchParams.get('limit'), 20, 1, 200)) });
  }

  /* --------------------------------------------------------------- backup */

  async function handleBackup() {
    const store_ = await ready();
    store_.checkpoint();
    const buffer = await readFile(dbPath);
    return new Response(buffer, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': buffer.length,
        'content-disposition': `attachment; filename="kpi-query-metadata.db"`,
        'cache-control': 'no-store',
      },
    });
  }

  async function handleRestore(req, res) {
    const body = await readJsonBody(req, IMPORT_BODY_BYTES);
    if (typeof body.data !== 'string' || body.data === '') throw httpError(400, '备份文件内容为空', 'BAD_REQUEST');
    const buffer = Buffer.from(body.data, 'base64');
    const check = MetadataStore.validateBackup(buffer);
    if (!check.ok) throw httpError(400, check.error ?? '备份文件不是有效的 SQLite 数据库', 'BAD_BACKUP');
    const store_ = store();
    store_.close();
    db = null;
    await mkdir(path.dirname(dbPath), { recursive: true });
    await writeFile(dbPath, buffer);
    const fresh = await reopenStore();
    sendJson(res, 200, { ok: true, counts: fresh.counts() });
  }

  async function handleReset(req, res) {
    const body = await readJsonBody(req);
    if (body.confirm !== 'CLEAR') throw httpError(400, '请确认清空操作', 'BAD_REQUEST');
    const store_ = await ready();
    store_.clearAll();
    await seedStore(store_, ctx.logger);
    sendJson(res, 200, { ok: true, counts: store_.counts() });
  }

  /* ------------------------------------------------------- route wiring */

  ctx.effect(
    () => {
      const disposers = [
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/config`, resource: resourceRoute(handleConfig) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/meta`, resource: resourceRoute(handleMeta) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/settings/save`, handler: nodeRoute(handleSettingsSave) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/test`, handler: nodeRoute(handleTest) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/cities`, resource: resourceRoute(handleCities) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/subnets`, resource: resourceRoute(handleSubnets) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/cells`, resource: resourceRoute(handleCells) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/availability`, resource: resourceRoute(handleAvailability) }),

        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/groups`, resource: resourceRoute(handleGroups) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/group/save`, handler: nodeRoute(handleGroupSave) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/group/delete`, handler: nodeRoute(handleGroupDelete) }),

        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/templates`, resource: resourceRoute(handleTemplates) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/template/save`, handler: nodeRoute(handleTemplateSave) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/template/delete`, handler: nodeRoute(handleTemplateDelete) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/template/import`, handler: nodeRoute(handleTemplateImport) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/template/export`, resource: resourceRoute(handleTemplateExport) }),

        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/kpis`, resource: resourceRoute(handleKpis) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/kpi/save`, handler: nodeRoute(handleKpiSave) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/kpi/delete`, handler: nodeRoute(handleKpiDelete) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/kpi/validate`, handler: nodeRoute(handleKpiValidate) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/kpi/import`, handler: nodeRoute(handleKpiImport) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/kpi/export`, resource: resourceRoute(handleKpiExport) }),

        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counters`, resource: resourceRoute(handleCounters) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counter/save`, handler: nodeRoute(handleCounterSave) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counter/delete`, handler: nodeRoute(handleCounterDelete) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counter/toggle`, handler: nodeRoute(handleCounterToggle) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counter/import`, handler: nodeRoute(handleCounterImport) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counter/export`, resource: resourceRoute(handleCounterExport) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/counter/scan`, handler: nodeRoute(handleCounterScan) }),

        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/preview`, handler: nodeRoute(handlePreview) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/query`, handler: nodeRoute(handleQuery) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/cancel`, handler: nodeRoute(handleCancel) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/export`, handler: nodeRoute(handleExport) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/jobs`, resource: resourceRoute(handleJobs) }),
        ctx.webServer.register({
          kind: 'prefix',
          path: `${ROUTE_BASE}/download/`,
          handler: nodeRoute(async (req, res) => {
            const id = decodeURIComponent(String(req.url ?? '').split('/').pop() ?? '');
            await handleDownload(req, res, id);
          }),
        }),

        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/analysis`, handler: nodeRoute(handleAnalysis) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/dashboard`, handler: nodeRoute(handleDashboard) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/sql/run`, handler: nodeRoute(handleSqlRun) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/sql/test`, handler: nodeRoute(handleSqlTest) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/sql/dsns`, resource: resourceRoute(handleSqlDsns) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/runs`, resource: resourceRoute(handleRuns) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/backup`, resource: resourceRoute(handleBackup) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/restore`, handler: nodeRoute(handleRestore) }),
        ctx.webServer.register({ kind: 'exact', path: `${ROUTE_BASE}/reset`, handler: nodeRoute(handleReset) }),
      ];

      // Every handler funnels errors through one envelope so the client always
      // sees {ok:false,error,code} rather than an HTML error page.
      const wrapped = disposers.map((dispose) => dispose);
      return () => {
        for (const dispose of wrapped) {
          try {
            dispose();
          } catch {
            // Already disposed by the server.
          }
        }
      };
    },
    'kpi-query: routes',
  );

  // Kill any straggler child process when the plugin unloads.
  ctx.effect(
    () => () => {
      try {
        registry.cancelAll(() => true);
      } catch {
        /* nothing to kill */
      }
      try {
        db?.close();
      } catch {
        /* already closed */
      }
    },
    'kpi-query: teardown',
  );

  ctx.logger?.info?.(
    `[kpi-query] ready at ${ROUTE_BASE} (dsn=${settings.dsn}, pageSize=${settings.pageSize}, dataDir=${settings.dataDir || 'default'})`,
  );
}

/** %USERPROFILE% (or the platform equivalent) without importing node:os twice. */
function homedirSafe() {
  return process.env.USERPROFILE || process.env.HOME || process.cwd();
}
