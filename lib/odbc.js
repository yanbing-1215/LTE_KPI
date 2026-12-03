/**
 * ODBC bridge: runs one statement through Windows PowerShell 5.1 +
 * System.Data.Odbc and returns a normalized result.
 *
 * Why a child process at all: the only IQ driver installed on this machine is
 * 32-bit (`...\ASIQ-12_7\win32\dbodbc9.dll`), while the Host runs on 64-bit
 * Node. `SysWOW64\WindowsPowerShell` is the 32-bit host, so it can load that
 * driver. A side bonus: killing the child tears down the connection, which is
 * what makes the 停止 button a real server-side cancel.
 *
 * Request and response travel as UTF-8 JSON files, never as stdout, so long
 * result sets and Chinese driver messages cross the codepage boundary intact.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const RUNNER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'odbc-query.ps1')
const TEMP_ROOT = path.join(tmpdir(), 'dsh-kpi-query')

/** Values that would break the key=value connection string. */
const UNSAFE_CONNECTION_VALUE = /[;{}"'\r\n\t\u0000]/

export class OdbcError extends Error {
  constructor(message, code = 'QUERY_FAILED', extra = {}) {
    super(message)
    this.name = 'OdbcError'
    this.code = code
    Object.assign(this, extra)
  }
}

export function assertConnectionValue(value, label) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text.length > 128) throw new OdbcError(`${label} 不能为空且不得超过 128 个字符`, 'BAD_CONNECTION')
  if (UNSAFE_CONNECTION_VALUE.test(text)) {
    throw new OdbcError(`${label} 不能包含分号、引号、大括号、单引号或换行`, 'BAD_CONNECTION')
  }
  return text
}

export function powerShellPath(arch) {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const folder = arch === 'x86' ? 'SysWOW64' : 'System32'
  const candidate = path.join(root, folder, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(candidate) ? candidate : null
}

function looksLikeArchMismatch(message) {
  return /IM014|体系结构|architecture mismatch/i.test(String(message ?? ''))
}

/**
 * Keep numeric cells numeric. The PowerShell runner already emits real JSON
 * numbers; stringifying them here would make every ratio KPI evaluate to null
 * because the expression engine treats the text as a non-numeric operand.
 */
function normalizeCell(cell) {
  if (cell === null || cell === undefined) return null
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell : null
  if (typeof cell === 'boolean') return cell
  return String(cell)
}

function normalizeResult(raw) {
  if (raw === null || typeof raw !== 'object' || raw.ok === false) {
    return { ok: false, error: String(raw?.error ?? '查询失败') }
  }
  const rawColumns = Array.isArray(raw.columns) ? raw.columns : raw.columns === undefined ? [] : [raw.columns]
  const rawRows = Array.isArray(raw.rows) ? raw.rows : raw.rows === undefined ? [] : [raw.rows]
  const columns = rawColumns.map((column) => ({
    name: String(column?.name ?? ''),
    type: String(column?.type ?? ''),
  }))
  const rows = rawRows.map((row) => {
    if (!Array.isArray(row)) return []
    return row.map((cell) => normalizeCell(cell))
  })
  return {
    ok: true,
    columns,
    rows,
    rowCount: Number.isFinite(Number(raw.rowCount)) ? Number(raw.rowCount) : rows.length,
    truncated: raw.truncated === true,
    elapsedMs: Number.isFinite(Number(raw.elapsedMs)) ? Number(raw.elapsedMs) : 0,
    serverVersion: String(raw.serverVersion ?? ''),
    database: String(raw.database ?? ''),
  }
}

/**
 * A set of live child processes, so the 停止 button can kill them.
 * Each entry: { id, child, arch, startedAt, sql }
 */
export class RunRegistry {
  constructor() {
    this.runs = new Map()
  }

  add(entry) {
    this.runs.set(entry.id, entry)
  }

  remove(id) {
    this.runs.delete(id)
  }

  /** Kill every live run whose caller matches. Returns the killed ids. */
  cancelAll(predicate = () => true) {
    const killed = []
    for (const entry of this.runs.values()) {
      if (!predicate(entry)) continue
      const ok = killTree(entry.child)
      if (ok) killed.push(entry.id)
    }
    return killed
  }

  cancel(id) {
    const entry = this.runs.get(id)
    if (entry === undefined) return false
    return killTree(entry.child)
  }

  list() {
    return [...this.runs.values()].map((entry) => ({
      id: entry.id,
      arch: entry.arch,
      startedAt: entry.startedAt,
      label: entry.label,
    }))
  }
}

/**
 * Kill a child and, on Windows, its whole tree (powershell may spawn nothing,
 * but taskkill /T is the reliable way to be sure the ODBC handle is released).
 */
function killTree(child) {
  if (child === null || child === undefined) return false
  try {
    if (process.platform === 'win32' && child.pid !== undefined) {
      const killer = spawn(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' },
      )
      killer.on('error', () => {})
    }
  } catch {
    // Fall through to the plain kill below.
  }
  try {
    child.kill('SIGKILL')
    return true
  } catch {
    try {
      child.kill()
      return true
    } catch {
      return false
    }
  }
}

async function runOnce(exe, request, timeoutMs, registry, meta) {
  const dir = path.join(TEMP_ROOT, randomUUID())
  const requestPath = path.join(dir, 'request.json')
  const responsePath = path.join(dir, 'response.json')
  const runId = randomUUID()
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(requestPath, JSON.stringify(request), 'utf8')
    const started = Date.now()
    let timedOut = false

    const outcome = await new Promise((resolve) => {
      let settled = false
      const settle = (value) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      let child
      try {
        child = spawn(
          exe,
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            RUNNER_PATH,
            '-RequestPath',
            requestPath,
            '-ResponsePath',
            responsePath,
          ],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        )
      } catch (error) {
        settle({ kind: 'spawn-error', error, stdout: '', stderr: '' })
        return
      }
      registry?.add({ id: runId, child, arch: meta.arch, startedAt: started, label: meta.label })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.length > 64 * 1024) stdout = stdout.slice(-64 * 1024)
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024)
      })
      child.on('error', (error) => settle({ kind: 'spawn-error', error, stdout, stderr }))
      child.on('close', (code, signal) => settle({ kind: 'close', code, signal, stdout, stderr }))
      const timer = setTimeout(() => {
        timedOut = true
        killTree(child)
      }, timeoutMs)
      timer.unref?.()
      child.on('close', () => clearTimeout(timer))
    })

    registry?.remove(runId)

    if (outcome.kind === 'spawn-error') {
      return {
        ok: false,
        error: `无法启动 PowerShell（${meta.arch}）：${String(outcome.error?.message ?? outcome.error)}`,
      }
    }

    let raw = ''
    try {
      raw = await readFile(responsePath, 'utf8')
    } catch {
      raw = ''
    }
    if (raw !== '') {
      try {
        const parsed = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
          const normalized = normalizeResult(parsed)
          if (!normalized.ok && timedOut) normalized.timeout = true
          return normalized
        }
      } catch {
        // Fall through to a diagnostic error below.
      }
    }

    const elapsed = Date.now() - started
    if (timedOut) {
      return { ok: false, error: `查询超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已终止`, timeout: true }
    }
    // signal === 'SIGKILL' means someone pressed 停止.
    if (outcome.signal !== undefined && outcome.signal !== null) {
      return { ok: false, cancelled: true, error: '查询已被用户停止' }
    }
    const detail = `${outcome.stderr ?? ''}`.trim() || `${outcome.stdout ?? ''}`.trim()
    return {
      ok: false,
      error:
        detail === ''
          ? `PowerShell 执行失败（${meta.arch}，退出码 ${outcome.code ?? 'unknown'}，耗时 ${elapsed}ms）`
          : `PowerShell 执行失败（${meta.arch}）：${detail.slice(0, 1200)}`,
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const bitnessCache = new Map()

/**
 * Execute one statement, trying 64-bit then falling back to 32-bit PowerShell
 * when the driver manager reports an architecture mismatch.
 */
export async function executeQuery(settings, options) {
  const { dsn, user, password, sql, maxRows, timeoutMs, registry, label } = options
  assertConnectionValue(dsn, '数据源名称')
  if (user !== undefined && user !== null && String(user).trim() !== '') assertConnectionValue(user, '用户名')
  if (password !== undefined && password !== null && String(password) !== '') {
    // Passwords legitimately contain punctuation; only the separators are fatal.
    if (/[;\r\n\t\u0000]/.test(String(password))) {
      throw new OdbcError('密码不能包含分号或换行', 'BAD_CONNECTION')
    }
  }

  const preferred = settings.bitness === 'x86' || settings.bitness === 'x64' ? settings.bitness : null
  const cached = bitnessCache.get(dsn)
  const candidates = preferred !== null ? [preferred] : ['x64', 'x86']
  if (preferred === null && cached !== undefined) {
    candidates.sort((a, b) => Number(b === cached) - Number(a === cached))
  }

  const failures = []
  for (const arch of candidates) {
    const exe = powerShellPath(arch)
    if (exe === null) {
      failures.push({ arch, error: `本机没有找到 ${arch} 版 Windows PowerShell` })
      continue
    }
    const request = {
      dsn,
      user: user ?? '',
      password: password ?? '',
      sql,
      maxRows,
      timeoutSec: Math.max(1, Math.ceil(timeoutMs / 1000)),
    }
    const result = await runOnce(exe, request, timeoutMs, registry, { arch, label: label ?? 'query' })
    if (result.ok) {
      bitnessCache.set(dsn, arch)
      return { ...result, bitness: arch }
    }
    if (result.cancelled === true) return result
    failures.push({ arch, error: result.error })
    if (preferred !== null) break
    const mismatch = looksLikeArchMismatch(result.error)
    if (mismatch && cached === arch) bitnessCache.delete(dsn)
    if (!mismatch) break
  }

  if (failures.length === 1) throw new OdbcError(failures[0].error, 'QUERY_FAILED')
  throw new OdbcError(
    `数据库连接失败：${failures.map((failure) => `${failure.arch} 位：${failure.error}`).join('；')}`,
    'QUERY_FAILED',
  )
}

/** Coerce a driver-returned string to a number, or null when it is not numeric. */
export function toNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}
