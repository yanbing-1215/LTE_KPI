// Metadata store for the KPI query plugin.
//
// Everything the user can edit (groups, templates, KPI definitions, counter
// dictionary, settings) lives in ONE SQLite file so that "备份/还原" is a file
// copy and so that a ~1800-row dictionary plus hundreds of templates do not
// risk the read-modify-write races of JSON documents.
//
// Uses node:sqlite, which ships with Node 24 — no third-party dependency.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { FAMILIES, VECTOR_FAMILIES } from './catalog.js';

/**
 * Families known to the query builder. Derived from the catalogue so that adding
 * a physical table family never leaves the dictionary whitelist behind.
 */
const FAMILY_VALUES = Object.keys(FAMILIES);

/** Coerces a stored or submitted family onto the known set. */
function normalizeFamily(value, fallback = 'plain') {
  const text = String(value ?? '').trim();
  return FAMILY_VALUES.includes(text) ? text : fallback;
}

const SCHEMA_VERSION = 2;

/**
 * Counters whose warehouse aggregation is not SUM. The authority is
 * Counter.xlsx `Time Aggregation` (Sheet2): 757 SUM, 8 MAX, 2 MIN, 26 blank.
 * It cannot be inferred from the name — `pmPdcchMaxCceAvail` looks like a MAX
 * but is summed, and both `pmPdcchMaxCceAvail` and `pmErabQciMax` prove it.
 * Verified against the warehouse: for one day of Wuxi, `max(DAY.x)` equals
 * `max(RAW.x)` for every cell for all eight MAX counters (17,252/17,252),
 * while it equals `sum(RAW.x)` for only ~450 of them, and `pmPdcchMaxCceAvail`
 * matches `sum(RAW.x)` for all 17,296.
 */
const AGG_BY_NAME = Object.freeze({
  pmActiveUeUlMax: 'max',
  pmTtiBundlingUeMax: 'max',
  pmRrcConnMax: 'max',
  pmActiveUeDlMax: 'max',
  pmPdcpBitrateUlDrbMax: 'max',
  pmErabMax: 'max',
  pmPucchSrMax: 'max',
  pmPdcpBitrateDlDrbMax: 'max',
  pmPdcpBitrateDlDrbMin: 'min',
  pmPdcpBitrateUlDrbMin: 'min',
  // ENodeB level license counter: the number of connected users is a peak, and
  // the warehouse aggregates it with MAX (measured: sum over the whole network
  // for one day is 45,227,333 while max is 1,290, the real peak).
  pmLicConnectedUsersMax: 'max',
});

const AGG_VALUES = ['sum', 'max', 'min'];

/** Normalises an aggregation keyword; unknown values fall back to `sum`. */
function normalizeAgg(value, name) {
  if (name) {
    const forced = AGG_BY_NAME[String(name).trim()];
    if (forced) return forced;
  }
  const text = String(value ?? '').trim().toLowerCase();
  return AGG_VALUES.includes(text) ? text : 'sum';
}

const SCHEMA = `
create table if not exists grp (
  id    integer primary key autoincrement,
  name  text    not null unique,
  sort  integer not null default 0
);

create table if not exists template (
  id          integer primary key autoincrement,
  group_id    integer,
  name        text    not null,
  dimension   text    not null default 'cell',
  filters_json text   not null default '{}',
  time_json   text    not null default '{}',
  kpi_ids_json text   not null default '[]',
  sort        integer not null default 0
);

create table if not exists kpi (
  id          integer primary key autoincrement,
  name        text    not null unique,
  unit        text    not null default '',
  expression  text    not null,
  deps_json   text    not null default '[]',
  family      text    not null default 'plain',
  direction   text    not null default 'high',
  warn_value  real,
  crit_value  real,
  enabled     integer not null default 1,
  domain      text    not null default 'other'
);

create table if not exists counter (
  id         integer primary key autoincrement,
  table_key  text    not null,
  name       text    not null,
  cn_label   text    not null default '',
  data_type  text    not null default '',
  family     text    not null default 'plain',
  is_vector  integer not null default 0,
  agg        text    not null default 'sum',
  enabled    integer not null default 0,
  note       text    not null default '',
  unique (table_key, name)
);

create table if not exists run_log (
  id         integer primary key autoincrement,
  ts         text    not null,
  sql        text    not null,
  rows       integer not null default 0,
  elapsed_ms integer not null default 0,
  ok         integer not null default 1,
  error      text    not null default ''
);

create table if not exists setting (
  key   text primary key,
  value text not null
);

create index if not exists idx_template_group on template(group_id);
create index if not exists idx_counter_name on counter(name);
create index if not exists idx_counter_enabled on counter(enabled, family);
`;

function bool(value) {
  return value === true || value === 1 || value === '1';
}

function jsonParse(text, fallback) {
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

/**
 * Thin typed wrapper around the raw sqlite handle: every row leaving this module
 * has already been normalised (booleans as booleans, JSON columns as values) so
 * that the route handlers stay free of per-field conversion noise.
 */
export class MetadataStore {
  #db;
  #file;
  #settings = new Map();

  constructor(file) {
    this.#file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#db.exec('pragma journal_mode = WAL');
    this.#db.exec('pragma foreign_keys = on');
    this.#db.exec(SCHEMA);
    const version = this.#db.prepare('pragma user_version').get();
    const current = version?.user_version ?? 0;
    if (current === 0) {
      this.#db.exec(`pragma user_version = ${SCHEMA_VERSION}`);
    } else if (current > SCHEMA_VERSION) {
      throw new Error(
        `元数据库版本 ${current} 高于本插件支持的 ${SCHEMA_VERSION}，请升级插件后再打开。`,
      );
    } else if (current < SCHEMA_VERSION) {
      this.#migrate(current);
    }
    this.reloadSettings();
  }

  get file() {
    return this.#file;
  }

  /**
   * Schema upgrades for databases created by an older plugin build. v1 → v2 adds
   * the per-counter aggregation function; every existing row becomes 'sum', then
   * the known MAX/MIN counters are corrected so an upgraded install behaves
   * exactly like a fresh one.
   */
  #migrate(current) {
    if (current < 2) {
      const columns = this.#db.prepare(`pragma table_info(counter)`).all().map((row) => row.name);
      if (!columns.includes('agg')) {
        this.#db.exec(`alter table counter add column agg text not null default 'sum'`);
      }
      const fix = this.#db.prepare('update counter set agg = ? where name = ? collate nocase');
      for (const [name, agg] of Object.entries(AGG_BY_NAME)) fix.run(agg, name);
    }
    this.#db.exec(`pragma user_version = ${SCHEMA_VERSION}`);
  }

  close() {
    try {
      this.#db.close();
    } catch {
      /* already closed */
    }
  }

  isEmpty() {
    const row = this.#db.prepare('select count(*) as n from kpi').get();
    const row2 = this.#db.prepare('select count(*) as n from counter').get();
    return (row?.n ?? 0) === 0 && (row2?.n ?? 0) === 0;
  }

  // ---------------------------------------------------------------- settings

  reloadSettings() {
    this.#settings.clear();
    for (const row of this.#db.prepare('select key, value from setting').all()) {
      this.#settings.set(row.key, row.value);
    }
  }

  getSetting(key, fallback = '') {
    return this.#settings.has(key) ? this.#settings.get(key) : fallback;
  }

  setSetting(key, value) {
    const text = value === null || value === undefined ? '' : String(value);
    this.#db
      .prepare('insert into setting(key, value) values(?, ?) on conflict(key) do update set value = excluded.value')
      .run(key, text);
    this.#settings.set(key, text);
    return text;
  }

  allSettings() {
    return Object.fromEntries(this.#settings);
  }

  // ------------------------------------------------------------------ groups

  listGroups() {
    return this.#db
      .prepare('select id, name, sort from grp order by sort, name')
      .all()
      .map((row) => ({ ...row }));
  }

  createGroup(name, sort = 0) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) throw new Error('分组名称不能为空');
    const exists = this.#db.prepare('select id from grp where name = ?').get(trimmed);
    if (exists) throw new Error(`分组「${trimmed}」已存在`);
    const info = this.#db.prepare('insert into grp(name, sort) values(?, ?)').run(trimmed, Number(sort) || 0);
    return { id: Number(info.lastInsertRowid), name: trimmed, sort: Number(sort) || 0 };
  }

  renameGroup(id, name) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) throw new Error('分组名称不能为空');
    this.#db.prepare('update grp set name = ? where id = ?').run(trimmed, Number(id));
    return this.listGroups();
  }

  deleteGroup(id) {
    const gid = Number(id);
    this.#db.prepare('update template set group_id = null where group_id = ?').run(gid);
    this.#db.prepare('delete from grp where id = ?').run(gid);
    return this.listGroups();
  }

  // --------------------------------------------------------------- templates

  #templateRow(row) {
    return {
      id: row.id,
      groupId: row.group_id,
      name: row.name,
      dimension: row.dimension,
      filters: jsonParse(row.filters_json, {}),
      time: jsonParse(row.time_json, {}),
      kpiIds: jsonParse(row.kpi_ids_json, []),
      sort: row.sort,
    };
  }

  listTemplates() {
    return this.#db
      .prepare('select * from template order by sort, name')
      .all()
      .map((row) => this.#templateRow(row));
  }

  createTemplate(input) {
    const name = String(input?.name ?? '').trim();
    if (!name) throw new Error('模板名称不能为空');
    const info = this.#db
      .prepare(
        `insert into template(group_id, name, dimension, filters_json, time_json, kpi_ids_json, sort)
         values(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.groupId === null || input.groupId === undefined ? null : Number(input.groupId),
        name,
        String(input.dimension ?? 'cell'),
        JSON.stringify(input.filters ?? {}),
        JSON.stringify(input.time ?? {}),
        JSON.stringify(input.kpiIds ?? []),
        Number(input.sort) || 0,
      );
    return this.#templateRow(
      this.#db.prepare('select * from template where id = ?').get(Number(info.lastInsertRowid)),
    );
  }

  updateTemplate(id, input) {
    const existing = this.#db.prepare('select * from template where id = ?').get(Number(id));
    if (!existing) throw new Error('模板不存在或已被删除');
    const merged = { ...this.#templateRow(existing), ...input };
    const name = String(merged.name ?? '').trim();
    if (!name) throw new Error('模板名称不能为空');
    this.#db
      .prepare(
        `update template set group_id = ?, name = ?, dimension = ?, filters_json = ?,
                            time_json = ?, kpi_ids_json = ?, sort = ? where id = ?`,
      )
      .run(
        merged.groupId === null || merged.groupId === undefined ? null : Number(merged.groupId),
        name,
        String(merged.dimension ?? 'cell'),
        JSON.stringify(merged.filters ?? {}),
        JSON.stringify(merged.time ?? {}),
        JSON.stringify(merged.kpiIds ?? []),
        Number(merged.sort) || 0,
        Number(id),
      );
    return this.#templateRow(this.#db.prepare('select * from template where id = ?').get(Number(id)));
  }

  deleteTemplate(id) {
    this.#db.prepare('delete from template where id = ?').run(Number(id));
    return this.listTemplates();
  }

  importTemplates(payload, { replace = false } = {}) {
    const groups = Array.isArray(payload?.groups) ? payload.groups : [];
    const templates = Array.isArray(payload?.templates) ? payload.templates : [];
    if (replace) {
      this.#db.exec('delete from template');
      this.#db.exec('delete from grp');
    }
    const groupIdByName = new Map();
    for (const group of this.listGroups()) groupIdByName.set(group.name, group.id);
    let groupSort = groupIdByName.size;
    for (const group of groups) {
      const name = String(group?.name ?? '').trim();
      if (!name || groupIdByName.has(name)) continue;
      const created = this.createGroup(name, Number(group.sort) || groupSort++);
      groupIdByName.set(name, created.id);
    }
    let imported = 0;
    for (const template of templates) {
      const name = String(template?.name ?? '').trim();
      if (!name) continue;
      let groupId = null;
      const groupName = String(template?.groupName ?? template?.group ?? '').trim();
      if (groupName) {
        if (!groupIdByName.has(groupName)) {
          const created = this.createGroup(groupName, groupSort++);
          groupIdByName.set(groupName, created.id);
        }
        groupId = groupIdByName.get(groupName);
      }
      this.createTemplate({
        groupId,
        name,
        dimension: template.dimension,
        filters: template.filters,
        time: template.time,
        kpiIds: template.kpiIds,
        sort: template.sort,
      });
      imported += 1;
    }
    return { imported, groups: this.listGroups().length, templates: this.listTemplates().length };
  }

  exportTemplates() {
    const groups = this.listGroups();
    const byId = new Map(groups.map((group) => [group.id, group.name]));
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      groups: groups.map((group) => ({ name: group.name, sort: group.sort })),
      templates: this.listTemplates().map((template) => ({
        groupName: byId.get(template.groupId) ?? '',
        name: template.name,
        dimension: template.dimension,
        filters: template.filters,
        time: template.time,
        kpiIds: template.kpiIds,
        sort: template.sort,
      })),
    };
  }

  // -------------------------------------------------------------------- KPIs

  #kpiRow(row) {
    return {
      id: row.id,
      name: row.name,
      unit: row.unit,
      expression: row.expression,
      deps: jsonParse(row.deps_json, []),
      family: row.family,
      direction: row.direction,
      warnValue: row.warn_value === null ? null : Number(row.warn_value),
      critValue: row.crit_value === null ? null : Number(row.crit_value),
      enabled: bool(row.enabled),
      domain: row.domain,
    };
  }

  listKpis({ enabledOnly = false } = {}) {
    const sql = enabledOnly
      ? 'select * from kpi where enabled = 1 order by domain, name'
      : 'select * from kpi order by domain, name';
    return this.#db.prepare(sql).all().map((row) => this.#kpiRow(row));
  }

  getKpi(id) {
    const row = this.#db.prepare('select * from kpi where id = ?').get(Number(id));
    return row ? this.#kpiRow(row) : null;
  }

  #normalizeKpi(input) {
    return {
      name: String(input?.name ?? '').trim(),
      unit: String(input?.unit ?? '').trim(),
      expression: String(input?.expression ?? '').trim(),
      deps: Array.isArray(input?.deps) ? input.deps.map((dep) => String(dep)) : [],
      family: normalizeFamily(input?.family),
      direction: ['high', 'low'].includes(input?.direction) ? input.direction : 'high',
      warnValue: input?.warnValue === null || input?.warnValue === undefined || input.warnValue === ''
        ? null
        : Number(input.warnValue),
      critValue: input?.critValue === null || input?.critValue === undefined || input.critValue === ''
        ? null
        : Number(input.critValue),
      enabled: input?.enabled === false ? 0 : 1,
      domain: String(input?.domain ?? 'other'),
    };
  }

  createKpi(input) {
    const kpi = this.#normalizeKpi(input);
    if (!kpi.name) throw new Error('指标名称不能为空');
    if (!kpi.expression) throw new Error('指标表达式不能为空');
    const dup = this.#db.prepare('select id from kpi where name = ?').get(kpi.name);
    if (dup) throw new Error(`指标「${kpi.name}」已存在`);
    const info = this.#db
      .prepare(
        `insert into kpi(name, unit, expression, deps_json, family, direction, warn_value, crit_value, enabled, domain)
         values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        kpi.name,
        kpi.unit,
        kpi.expression,
        JSON.stringify(kpi.deps),
        kpi.family,
        kpi.direction,
        kpi.warnValue,
        kpi.critValue,
        kpi.enabled,
        kpi.domain,
      );
    return this.getKpi(Number(info.lastInsertRowid));
  }

  updateKpi(id, input) {
    const existing = this.getKpi(id);
    if (!existing) throw new Error('指标不存在或已被删除');
    const kpi = this.#normalizeKpi({ ...existing, ...input });
    if (!kpi.name) throw new Error('指标名称不能为空');
    if (!kpi.expression) throw new Error('指标表达式不能为空');
    const dup = this.#db.prepare('select id from kpi where name = ? and id <> ?').get(kpi.name, Number(id));
    if (dup) throw new Error(`指标「${kpi.name}」已存在`);
    this.#db
      .prepare(
        `update kpi set name = ?, unit = ?, expression = ?, deps_json = ?, family = ?,
                        direction = ?, warn_value = ?, crit_value = ?, enabled = ?, domain = ?
         where id = ?`,
      )
      .run(
        kpi.name,
        kpi.unit,
        kpi.expression,
        JSON.stringify(kpi.deps),
        kpi.family,
        kpi.direction,
        kpi.warnValue,
        kpi.critValue,
        kpi.enabled,
        kpi.domain,
        Number(id),
      );
    return this.getKpi(id);
  }

  deleteKpi(id) {
    this.#db.prepare('delete from kpi where id = ?').run(Number(id));
    return this.listKpis();
  }

  importKpis(list) {
    let imported = 0;
    for (const item of Array.isArray(list) ? list : []) {
      const name = String(item?.name ?? '').trim();
      if (!name) continue;
      const existing = this.#db.prepare('select id from kpi where name = ?').get(name);
      if (existing) {
        this.updateKpi(existing.id, item);
      } else {
        this.createKpi(item);
      }
      imported += 1;
    }
    return { imported, total: this.listKpis().length };
  }

  // --------------------------------------------------------------- counters

  #counterRow(row) {
    return {
      id: row.id,
      tableKey: row.table_key,
      name: row.name,
      cnLabel: row.cn_label,
      dataType: row.data_type,
      family: row.family,
      isVector: bool(row.is_vector),
      agg: row.agg ?? 'sum',
      enabled: bool(row.enabled),
      note: row.note,
    };
  }

  listCounters({ enabledOnly = false, family = null } = {}) {
    const where = [];
    const params = [];
    if (enabledOnly) where.push('enabled = 1');
    if (family) {
      where.push('family = ?');
      params.push(family);
    }
    const sql = `select * from counter ${where.length ? `where ${where.join(' and ')}` : ''} order by enabled desc, name`;
    return this.#db.prepare(sql).all(...params).map((row) => this.#counterRow(row));
  }

  getCounterByName(name) {
    const row = this.#db.prepare('select * from counter where name = ? collate nocase').get(String(name));
    return row ? this.#counterRow(row) : null;
  }

  upsertCounter(input) {
    const tableKey = String(input?.tableKey ?? 'fdd_tdd').trim() || 'fdd_tdd';
    const name = String(input?.name ?? '').trim();
    if (!name) throw new Error('计数器名称不能为空');
    const family = normalizeFamily(input?.family);
    const existing = this.#db
      .prepare('select * from counter where table_key = ? and name = ? collate nocase')
      .get(tableKey, name);
    const enabled = input?.enabled === undefined ? (existing ? bool(existing.enabled) : false) : Boolean(input.enabled);
    const cnLabel = input?.cnLabel !== undefined ? String(input.cnLabel) : existing?.cn_label ?? '';
    const dataType = input?.dataType !== undefined ? String(input.dataType) : existing?.data_type ?? '';
    const note = input?.note !== undefined ? String(input.note) : existing?.note ?? '';
    const isVector = VECTOR_FAMILIES.has(family) || input?.isVector === true;
    // The aggregation belongs to the counter, not to the KPI: the warehouse
    // pre-aggregates DAY rows with it, so re-aggregating a peak with SUM would
    // invent a number ("sum of 17k cell peaks") that exists nowhere.
    const agg = normalizeAgg(input?.agg ?? existing?.agg, name);
    if (existing) {
      this.#db
        .prepare(
          `update counter set cn_label = ?, data_type = ?, family = ?, is_vector = ?, agg = ?, enabled = ?, note = ?
           where id = ?`,
        )
        .run(cnLabel, dataType, family, isVector ? 1 : 0, agg, enabled ? 1 : 0, note, existing.id);
      return this.#counterRow(this.#db.prepare('select * from counter where id = ?').get(existing.id));
    }
    const info = this.#db
      .prepare(
        `insert into counter(table_key, name, cn_label, data_type, family, is_vector, agg, enabled, note)
         values(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(tableKey, name, cnLabel, dataType, family, isVector ? 1 : 0, agg, enabled ? 1 : 0, note);
    return this.#counterRow(this.#db.prepare('select * from counter where id = ?').get(Number(info.lastInsertRowid)));
  }

  setCounterEnabled(id, enabled) {
    this.#db.prepare('update counter set enabled = ? where id = ?').run(enabled ? 1 : 0, Number(id));
  }

  updateCounter(id, patch) {
    const row = this.#db.prepare('select * from counter where id = ?').get(Number(id));
    if (!row) throw new Error('计数器不存在或已被删除');
    const family = patch?.family !== undefined ? normalizeFamily(patch.family, row.family) : row.family;
    const agg = normalizeAgg(patch?.agg ?? row.agg, row.name);
    const enabled = patch?.enabled === undefined ? bool(row.enabled) : patch.enabled === true;
    this.#db
      .prepare(
        'update counter set cn_label = ?, note = ?, family = ?, is_vector = ?, agg = ?, enabled = ? where id = ?',
      )
      .run(
        patch?.cnLabel !== undefined ? String(patch.cnLabel) : row.cn_label,
        patch?.note !== undefined ? String(patch.note) : row.note,
        family,
        VECTOR_FAMILIES.has(family) ? 1 : 0,
        agg,
        enabled ? 1 : 0,
        Number(id),
      );
    return this.#counterRow(this.#db.prepare('select * from counter where id = ?').get(Number(id)));
  }

  deleteCounter(id) {
    this.#db.prepare('delete from counter where id = ?').run(Number(id));
  }

  bulkUpsertCounters(list) {
    let added = 0;
    let updated = 0;
    for (const item of Array.isArray(list) ? list : []) {
      const name = String(item?.name ?? '').trim();
      if (!name) continue;
      const existed = Boolean(
        this.#db
          .prepare('select id from counter where table_key = ? and name = ? collate nocase')
          .get(String(item?.tableKey ?? 'fdd_tdd'), name),
      );
      this.upsertCounter(item);
      if (existed) updated += 1;
      else added += 1;
    }
    return { added, updated, total: this.listCounters().length };
  }

  enableCounters(names) {
    const stmt = this.#db.prepare('update counter set enabled = 1 where name = ? collate nocase');
    let touched = 0;
    for (const name of Array.isArray(names) ? names : []) touched += Number(stmt.run(String(name)).changes);
    return touched;
  }

  // ---------------------------------------------------------------- run log

  logRun({ sql, rows = 0, elapsedMs = 0, ok = true, error = '' }) {
    this.#db
      .prepare('insert into run_log(ts, sql, rows, elapsed_ms, ok, error) values(?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), String(sql).slice(0, 40000), Number(rows) || 0, Math.round(Number(elapsedMs) || 0), ok ? 1 : 0, String(error).slice(0, 4000));
    // keep the log bounded so the metadata file cannot grow without limit
    this.#db.exec('delete from run_log where id <= (select max(id) - 200 from run_log)');
  }

  listRuns(limit = 30) {
    return this.#db
      .prepare('select id, ts, rows, elapsed_ms as elapsedMs, ok, error, sql from run_log order by id desc limit ?')
      .all(Math.max(1, Math.min(200, Number(limit) || 30)))
      .map((row) => ({ ...row, ok: bool(row.ok) }));
  }

  // ------------------------------------------------------------ whole-store

  counts() {
    const one = (sql) => Number(this.#db.prepare(sql).get()?.n ?? 0);
    return {
      groups: one('select count(*) as n from grp'),
      templates: one('select count(*) as n from template'),
      kpis: one('select count(*) as n from kpi'),
      counters: one('select count(*) as n from counter'),
      countersEnabled: one('select count(*) as n from counter where enabled = 1'),
    };
  }

  clearAll() {
    this.#db.exec('delete from template');
    this.#db.exec('delete from grp');
    this.#db.exec('delete from kpi');
    this.#db.exec('delete from counter');
    this.#db.exec('delete from run_log');
  }

  /** Replaces the whole metadata file with an uploaded backup. */
  static validateBackup(buffer) {
    if (!buffer || buffer.length < 1024) throw new Error('备份文件太小，不是有效的元数据库');
    const header = buffer.subarray(0, 16).toString('latin1');
    if (header !== 'SQLite format 3\u0000') throw new Error('备份文件不是 SQLite 数据库');
  }

  vacuum() {
    try {
      this.#db.exec('vacuum');
    } catch {
      /* non-fatal */
    }
  }

  checkpoint() {
    try {
      this.#db.exec('pragma wal_checkpoint(TRUNCATE)');
    } catch {
      /* non-fatal */
    }
  }
}
