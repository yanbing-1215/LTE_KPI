// Free-form SQL console support for the KPI plugin's SQL tab.
//
// This started life as the standalone `@local/dsh-sql-query` plugin. Only the
// parts the KPI plugin did not already have were carried over: the read-only
// statement guard (splitting on top-level semicolons, so a `;` inside a string
// literal or a comment does not count) and the ODBC DSN enumeration.
//
// Deliberately NOT carried over: its own powershell runner, its own result
// normaliser (it stringified every cell, which would turn arithmetic into
// text), and its own concurrency limiter. The KPI plugin already owns an ODBC
// bridge with a RunRegistry, which is what makes the 停止 button a real
// server-side cancel, so the console reuses `lib/odbc.js` instead.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/** Statements the console accepts while `sqlAllowWrite` is false. */
export const READ_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES']);

/** Upper bounds the host enforces regardless of what the client asks for. */
export const SQL_MAX_ROWS_LIMIT = 20000;
export const SQL_MAX_BYTES = 256 * 1024;

/**
 * Split SQL on top-level semicolons, ignoring semicolons inside quotes and
 * comments. Returns the trimmed, non-empty statements.
 */
export function splitStatements(text) {
  const statements = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i += 1;
        else inDouble = false;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === ';') {
      statements.push(text.slice(start, i));
      start = i + 1;
    }
  }
  statements.push(text.slice(start));
  return statements.map((statement) => statement.trim()).filter((statement) => statement !== '');
}

/** The first bare word of a statement, ignoring leading comments. */
export function firstKeyword(statement) {
  const stripped = statement
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();
  const match = /^([A-Za-z_]+)/.exec(stripped);
  return match === null ? '' : match[1].toUpperCase();
}

/**
 * Validate one statement for the console and return it.
 * `fail(status, message, code)` is the host's error factory, injected so this
 * module does not drag in the plugin's HTTP helpers.
 */
export function analyzeSql(rawSql, { allowWrite = false, maxSqlBytes = SQL_MAX_BYTES } = {}, fail) {
  const sql = typeof rawSql === 'string' ? rawSql.trim() : '';
  if (sql === '') throw fail(400, '请先输入 SQL 语句', 'EMPTY_SQL');
  if (Buffer.byteLength(sql, 'utf8') > maxSqlBytes) {
    throw fail(413, `SQL 语句过长（上限 ${Math.floor(maxSqlBytes / 1024)} KB）`, 'SQL_TOO_LONG');
  }
  const statements = splitStatements(sql);
  if (statements.length === 0) throw fail(400, 'SQL 语句为空', 'EMPTY_SQL');
  if (statements.length > 1) throw fail(400, '一次只能执行一条 SQL 语句', 'MULTI_STATEMENT');
  const statement = statements[0];
  if (!allowWrite && !READ_KEYWORDS.has(firstKeyword(statement))) {
    throw fail(
      403,
      '当前为只读模式：只允许 SELECT / WITH / SHOW / DESCRIBE / EXPLAIN 等查询语句。如需执行写操作，请在插件设置里启用 SQL 写入。',
      'READ_ONLY',
    );
  }
  return statement;
}

/** Reject a DSN name that would break the key=value connection string. */
export function normalizeDsn(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const dsn = raw === '' ? fallback : raw;
  if (typeof dsn !== 'string' || dsn === '' || dsn.length > 128) return null;
  if (/[;{}="'\r\n\t\u0000]/.test(dsn)) return null;
  return dsn;
}

/* ------------------------------------------------------------ DSN discovery */

let dsnCache = { at: 0, names: [] };
const DSN_CACHE_MS = 60 * 1000;

function regExecutable() {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'reg.exe');
  return existsSync(candidate) ? candidate : 'reg.exe';
}

function queryRegistry(key) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(regExecutable(), ['query', key], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve('');
      return;
    }
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => resolve(''));
    child.on('close', () => {
      const buffer = Buffer.concat(chunks);
      try {
        resolve(new TextDecoder('gbk').decode(buffer));
      } catch {
        resolve(buffer.toString('utf8'));
      }
    });
  });
}

/**
 * ODBC DSNs visible to either registry view. reg.exe prints the system codepage
 * (GBK on this machine), so the output is decoded as GBK rather than UTF-8.
 */
export async function listDsns() {
  const now = Date.now();
  if (now - dsnCache.at < DSN_CACHE_MS && dsnCache.names.length > 0) return dsnCache.names;
  const keys = [
    'HKCU\\SOFTWARE\\ODBC\\ODBC.INI',
    'HKLM\\SOFTWARE\\ODBC\\ODBC.INI',
    'HKLM\\SOFTWARE\\WOW6432Node\\ODBC\\ODBC.INI',
  ];
  const names = new Set();
  for (const key of keys) {
    const text = await queryRegistry(key);
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!/^HKEY_/i.test(trimmed)) continue;
      const marker = trimmed.toLowerCase().indexOf('\\odbc.ini\\');
      if (marker < 0) continue;
      const name = trimmed.slice(marker + '\\odbc.ini\\'.length).trim();
      if (name !== '' && name.length <= 128) names.add(name);
    }
  }
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  dsnCache = { at: now, names: sorted };
  return sorted;
}
