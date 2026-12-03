/**
 * xlsx.js — a minimal, dependency-free reader/writer for Excel .xlsx workbooks.
 *
 * Only Node built-ins are used: `node:zlib` (raw inflate/deflate), `node:buffer`,
 * `node:fs/promises`. No third-party packages, no native code.
 *
 * Public API
 *   readXlsxFile(filePath)        -> Promise<Workbook>
 *   readXlsxBuffer(buffer)        -> Promise<Workbook>   (async: it must inflate)
 *   writeXlsxFile(filePath, wb)   -> Promise<void>
 *   writeXlsxBuffer(workbook)     -> Promise<Uint8Array> (actually a Buffer)
 *
 * Workbook shape
 *   { sheets: [ { name, rows: Array<Array<string|number|boolean|null>> } ] }
 *
 * Additive (optional) per-sheet properties on the objects returned by the reader:
 *   hidden: true          the sheet is hidden (state="hidden"/"veryHidden")
 *   merges: string[]      merge ranges as written, e.g. ["A1:F1"] (title rows)
 *
 * Cell decoding (read)
 *   t="s"        shared string            -> string
 *   t="inlineStr" inline <is><t>          -> string
 *   t="str"      formula string result    -> string
 *   t="e"        error literal            -> string (e.g. "#DIV/0!")
 *   t="b"        boolean                  -> boolean (true/false)
 *   t="d"        ISO-8601 date            -> string (left verbatim)
 *   (no t)       numeric                  -> number, or the raw text if unparsable
 *   absent/blank cell                     -> null
 *
 * Deliberate limitations (documented rather than silently wrong)
 *   - Dates are NOT converted to JS Date: a date-formatted cell arrives as its
 *     numeric serial (e.g. 45678). No number formats are read or written.
 *   - Formulas are not preserved: a formula cell reads back as its cached value,
 *     and writing emits literal values only.
 *   - Reading a sheet trims trailing all-empty rows and fills interior/leading
 *     row gaps with blank rows so vertical positions stay faithful.
 *   - Strings are written as inline strings (t="inlineStr"), so no
 *     xl/sharedStrings.xml is produced; sharedStrings is still parsed on read.
 *   - xl/styles.xml is only emitted when some sheet asks for headerBold.
 */

import { inflateRawSync, deflateRawSync } from 'node:zlib';
import { readFile, writeFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

/* ------------------------------------------------------------------------- *
 * Small helpers
 * ------------------------------------------------------------------------- */

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const REL_OFFICE_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const REL_WORKSHEET = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';
const REL_SHARED_STRINGS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings';
const REL_STYLES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';

/** Decode XML entities plus Excel's `_xHHHH_` character escapes in text. */
function decodeXml(value) {
  if (value.indexOf('&') === -1 && value.indexOf('_x') === -1) return value;
  let out = value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // `&amp;` must be last, otherwise "&amp;lt;" would become "<".
    .replace(/&amp;/g, '&');
  // Excel escapes a literal "_x0041_" as "_x005F_x0041_"; undoing in one pass
  // reproduces the original text exactly.
  out = out.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return out;
}

function safeFromCodePoint(code) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** Escape text for an XML text node (also applies Excel's `_x` escaping). */
function escapeXmlText(value) {
  return String(value)
    // XML 1.0 forbids most C0 control characters; dropping them is the only
    // lossless-enough option and keeps Excel from reporting a repair.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Escape a value placed inside a double-quoted attribute. */
function escapeXmlAttr(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 1-based column index -> "A", "Z", "AA", ... */
function columnLetters(index) {
  let n = Math.trunc(index);
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** "C12" -> 3 (1-based column). Returns 0 when the reference has no letters. */
function columnIndexFromRef(ref) {
  const m = /^([A-Za-z]+)/.exec(ref || '');
  if (!m) return 0;
  const letters = m[1].toUpperCase();
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n;
}

/** "C12" -> { row: 12, col: 3 }; row is 0 when absent. */
function parseCellRef(ref) {
  const m = /^([A-Za-z]+)(\d+)?$/.exec(String(ref || '').trim());
  if (!m) return { row: 0, col: 0 };
  return {
    col: columnIndexFromRef(m[1]),
    row: m[2] ? Number(m[2]) : 0,
  };
}

/**
 * Serialise a finite JS number for <v>. JS prints large/small magnitudes in
 * exponent form ("1e+21"); Excel expects plain decimal digits there, so expand.
 */
function numberToXml(value) {
  if (value === 0) return '0'; // also normalises -0
  const s = String(value);
  if (s.indexOf('e') === -1 && s.indexOf('E') === -1) return s;
  const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (!m) return s;
  const sign = m[1];
  const intPart = m[2];
  const fracPart = m[3] || '';
  const exp = Number(m[4]);
  const digits = intPart + fracPart;
  const point = intPart.length + exp; // decimal point position inside `digits`
  let out;
  if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return sign + out;
}

/** Excel 1900 date system serial for a JS Date (no rounding of sub-seconds). */
function dateToSerial(date) {
  const ms = date.getTime() - Date.UTC(1899, 11, 30);
  return ms / 86400000;
}

/* ------------------------------------------------------------------------- *
 * ZIP reading
 * ------------------------------------------------------------------------- */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new Error('readXlsxBuffer: expected a Buffer, Uint8Array or ArrayBuffer.');
}

function findEndOfCentralDirectory(buf) {
  // The EOCD record is 22 bytes plus an optional comment of up to 0xFFFF bytes.
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/**
 * Parse the central directory. Returns a lookup of entry name -> descriptor;
 * entry bytes are inflated lazily on first access.
 */
function openZip(buffer) {
  const buf = toBuffer(buffer);
  if (buf.length < 22) throw new Error('Not a valid .xlsx file: too small to be a ZIP archive.');
  if (buf.length < 4 || buf.readUInt32LE(0) !== SIG_LOCAL) {
    throw new Error(
      'Not a valid .xlsx file: missing the "PK\\x03\\x04" ZIP signature. ' +
        'The buffer is probably a plain XML/CSV/text file, or an old binary .xls renamed to .xlsx.',
    );
  }
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw new Error('Not a valid .xlsx file: ZIP end-of-central-directory record not found.');

  let entryCount = buf.readUInt16LE(eocd + 10);
  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);

  // ZIP64 fallback (archives with >65535 entries or offsets past 4 GiB).
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locPos = eocd - 20;
    if (locPos >= 0 && buf.readUInt32LE(locPos) === SIG_EOCD64_LOCATOR && locPos + 20 <= buf.length) {
      const z64Off = Number(buf.readBigUInt64LE(locPos + 8));
      if (z64Off + 56 <= buf.length && buf.readUInt32LE(z64Off) === SIG_EOCD64) {
        entryCount = Number(buf.readBigUInt64LE(z64Off + 32));
        cdSize = Number(buf.readBigUInt64LE(z64Off + 40));
        cdOffset = Number(buf.readBigUInt64LE(z64Off + 48));
      }
    }
  }

  if (cdOffset + cdSize > buf.length) {
    throw new Error('Not a valid .xlsx file: the ZIP central directory lies outside the buffer (truncated file?).');
  }

  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) {
      throw new Error('Not a valid .xlsx file: corrupt ZIP central directory entry.');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    let compSize = buf.readUInt32LE(p + 20);
    let uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);

    // ZIP64 extended information extra field (id 0x0001) holds the real values.
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      const extraStart = p + 46 + nameLen;
      let e = extraStart;
      const extraEnd = extraStart + extraLen;
      while (e + 4 <= extraEnd) {
        const headerId = buf.readUInt16LE(e);
        const dataSize = buf.readUInt16LE(e + 2);
        if (headerId === 0x0001) {
          let q = e + 4;
          if (uncompSize === 0xffffffff) { uncompSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (compSize === 0xffffffff) { compSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (localOffset === 0xffffffff) { localOffset = Number(buf.readBigUInt64LE(q)); q += 8; }
          break;
        }
        e += 4 + dataSize;
      }
    }

    entries.set(name, { name, flags, method, crc, compSize, uncompSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  function readEntry(entry) {
    const lh = entry.localOffset;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== SIG_LOCAL) {
      throw new Error(`Corrupt .xlsx: bad local header for zip entry "${entry.name}".`);
    }
    // Sizes come from the central directory: the local header may hold zeroes
    // when the entry used a data descriptor (flag bit 3).
    const nameLen = buf.readUInt16LE(lh + 26);
    const extraLen = buf.readUInt16LE(lh + 28);
    const start = lh + 30 + nameLen + extraLen;
    const end = start + entry.compSize;
    if (end > buf.length) throw new Error(`Corrupt .xlsx: zip entry "${entry.name}" is truncated.`);
    const raw = buf.subarray(start, end);
    if (entry.method === 0) return Buffer.from(raw);
    if (entry.method === 8) return inflateRawSync(raw);
    throw new Error(`Unsupported ZIP compression method ${entry.method} for entry "${entry.name}".`);
  }

  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    get(name) {
      const entry = entries.get(name);
      return entry ? readEntry(entry) : null;
    },
    getText(name) {
      const entry = entries.get(name);
      return entry ? readEntry(entry).toString('utf8') : null;
    },
  };
}

/* ------------------------------------------------------------------------- *
 * Tiny XML parser
 *
 * xlsx parts are machine generated and shallow, so a compact tokenizer that
 * builds a small tree is enough, keeps behaviour predictable and avoids any
 * dependency. Namespace prefixes are preserved; matching uses local names so
 * both `sheetData` and `x:sheetData` are found.
 * ------------------------------------------------------------------------- */

function parseXml(src) {
  const root = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  const len = src.length;
  let i = 0;

  const pushText = (raw, decode) => {
    if (!raw) return;
    stack[stack.length - 1].children.push({ name: '#text', text: decode ? decodeXml(raw) : raw });
  };

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      pushText(src.slice(i), true);
      break;
    }
    if (lt > i) pushText(src.slice(i, lt), true);

    // Comment
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    // CDATA (kept verbatim, entities are not decoded inside it)
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0) break;
      pushText(src.slice(lt + 9, end), false);
      i = end + 3;
      continue;
    }
    // Processing instruction / doctype
    if (src[lt + 1] === '?' || src[lt + 1] === '!') {
      const end = src.indexOf('>', lt);
      if (end < 0) break;
      i = end + 1;
      continue;
    }

    // Find the tag end, ignoring '>' inside quoted attribute values.
    let j = lt + 1;
    let quote = '';
    while (j < len) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len) break;

    const inner = src.slice(lt + 1, j);
    i = j + 1;

    if (inner[0] === '/') {
      const name = inner.slice(1).trim();
      // Pop until the matching element is found; tolerate stray closing tags.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameMatch = /^[^\s/>]+/.exec(body);
    if (!nameMatch) continue;
    const name = nameMatch[0];
    const attrs = parseAttrs(body.slice(name.length));
    const el = { name, attrs, children: [] };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }

  return root;
}

const ATTR_RE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(chunk) {
  const attrs = {};
  if (!chunk) return attrs;
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(chunk)) !== null) {
    attrs[m[1]] = decodeXml(m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : '');
  }
  return attrs;
}

function localName(el) {
  const i = el.name.indexOf(':');
  return i < 0 ? el.name : el.name.slice(i + 1);
}

/**
 * parseXml wraps everything in a '#root' pseudo element (so stray top-level
 * text/comments are representable). Excel parts have exactly one document
 * element; unwrap it before walking, otherwise every lookup misses by one level.
 */
function rootElement(doc) {
  for (const child of doc.children) {
    if (child.name !== '#text') return child;
  }
  return doc;
}

function findChild(el, local) {
  for (const child of el.children) if (localName(child) === local) return child;
  return null;
}

function findAll(el, local) {
  const out = [];
  for (const child of el.children) if (localName(child) === local) out.push(child);
  return out;
}

/** Concatenate every text node below `el`. */
function textContent(el) {
  let out = '';
  for (const child of el.children) {
    if (child.name === '#text') out += child.text;
    else out += textContent(child);
  }
  return out;
}

/**
 * Text of a shared string / inline string item. `<si>`/`<is>` may hold either a
 * single `<t>` or several rich-text runs `<r><t>…</t></r>` that must be joined.
 * `<rPh>` phonetic (furigana) runs also contain `<t>` and MUST be skipped.
 */
function richTextOf(el) {
  let out = '';
  for (const child of el.children) {
    const name = localName(child);
    if (name === 't') {
      out += textContent(child);
    } else if (name === 'r') {
      for (const runChild of child.children) {
        if (localName(runChild) === 't') out += textContent(runChild);
      }
    }
    // rPh / phoneticPr / rPr are intentionally ignored.
  }
  return out;
}

/* ------------------------------------------------------------------------- *
 * Package path helpers
 * ------------------------------------------------------------------------- */

/** Resolve a relationship target relative to the part that declared it. */
function resolvePartPath(baseDir, target) {
  if (!target) return '';
  const cleaned = String(target).replace(/\\/g, '/');
  if (cleaned.startsWith('/')) {
    return normalizePath(cleaned.slice(1));
  }
  const parts = (baseDir ? baseDir.split('/') : []).concat(cleaned.split('/'));
  return normalizePath(parts.join('/'));
}

function normalizePath(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

function dirName(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function baseName(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

/** Parse a .rels part into [{ id, type, target, mode }]. */
function parseRels(zip, relsPath) {
  const xml = zip.getText(relsPath);
  if (!xml) return [];
  const root = rootElement(parseXml(xml));
  const rels = [];
  const walk = (el) => {
    for (const child of el.children) {
      if (child.name === '#text') continue;
      if (localName(child) === 'Relationship') {
        rels.push({
          id: child.attrs.Id || '',
          type: child.attrs.Type || '',
          target: child.attrs.Target || '',
          mode: child.attrs.TargetMode || '',
        });
      }
      walk(child);
    }
  };
  walk(root);
  return rels;
}

/* ------------------------------------------------------------------------- *
 * Reading
 * ------------------------------------------------------------------------- */

/** Decode one `<c>` element into a cell value. */
function readCellValue(cellEl, sharedStrings) {
  const type = cellEl.attrs.t;

  if (type === 'inlineStr') {
    const is = findChild(cellEl, 'is');
    return is ? richTextOf(is) : '';
  }

  const vEl = findChild(cellEl, 'v');
  if (!vEl) return null;
  // <v> holds plain text, but may be nested in an unexpected wrapper.
  const raw = textContent(vEl);
  if (raw === '') return null;

  switch (type) {
    case 's': {
      const index = Number(raw);
      if (!Number.isInteger(index) || index < 0 || index >= sharedStrings.length) return null;
      return sharedStrings[index];
    }
    case 'str': // formula result that is a string
    case 'e': // error literal, e.g. "#N/A" — expose it as text
    case 'd': // ISO-8601 date literal (Strict OOXML)
      return raw;
    case 'b':
      return raw === '1' || raw.toLowerCase() === 'true';
    default: {
      const num = Number(raw);
      return Number.isFinite(num) ? num : raw;
    }
  }
}

/**
 * Parse a worksheet part into an array of rows. `r` attributes are honoured so
 * skipped/blank cells do not shift data left, and row gaps are preserved.
 */
function parseWorksheet(xml, sharedStrings) {
  const root = rootElement(parseXml(xml));
  const worksheet = findChild(root, 'worksheet') || root;
  const sheetData = findChild(worksheet, 'sheetData');

  const rowsByIndex = new Map(); // 1-based row number -> array (trailing nulls trimmed)
  let maxRowWithContent = 0;
  let merges = [];

  if (sheetData) {
    let autoRow = 1;
    for (const rowEl of sheetData.children) {
      if (localName(rowEl) !== 'row') continue;

      let rowIndex = rowEl.attrs.r ? Number(rowEl.attrs.r) : autoRow;
      if (!Number.isInteger(rowIndex) || rowIndex < 1) rowIndex = autoRow;
      autoRow = rowIndex + 1;

      const cells = [];
      let autoCol = 1;
      for (const cellEl of rowEl.children) {
        if (localName(cellEl) !== 'c') continue;
        const ref = cellEl.attrs.r;
        const col = ref ? columnIndexFromRef(ref) || autoCol : autoCol;
        autoCol = col + 1;
        const value = readCellValue(cellEl, sharedStrings);
        if (value !== null) cells[col - 1] = value;
        else if (cells.length < col) cells.length = col; // keep the column slot
      }

      // Sparse array -> dense with null, then drop trailing blanks so a
      // style-only cell far to the right does not fabricate columns.
      const dense = new Array(cells.length).fill(null);
      for (let k = 0; k < cells.length; k++) dense[k] = cells[k] === undefined ? null : cells[k];
      while (dense.length > 0 && dense[dense.length - 1] === null) dense.pop();

      rowsByIndex.set(rowIndex, dense);
      if (dense.length > 0 && rowIndex > maxRowWithContent) maxRowWithContent = rowIndex;
    }
  }

  const mergeEl = findChild(worksheet, 'mergeCells');
  if (mergeEl) merges = findAll(mergeEl, 'mergeCell').map((m) => m.attrs.ref).filter(Boolean);

  if (maxRowWithContent > 1048576) {
    throw new Error(`Worksheet exceeds Excel's 1,048,576 row limit (last row ${maxRowWithContent}).`);
  }

  const rows = [];
  let width = 0;
  for (let r = 1; r <= maxRowWithContent; r++) {
    const row = rowsByIndex.get(r) || [];
    if (row.length > width) width = row.length;
    rows.push(row);
  }
  // Pad every row to the sheet width so callers can index cells directly.
  for (const row of rows) {
    while (row.length < width) row.push(null);
  }

  return { rows, merges };
}

async function readWorkbookFromBuffer(buffer) {
  const zip = openZip(buffer);

  // The workbook part is found through the package relationships; fall back to
  // the conventional location when that part is missing or unusual.
  let workbookPath = 'xl/workbook.xml';
  const pkgRels = parseRels(zip, '_rels/.rels');
  const officeDoc = pkgRels.find((rel) => rel.type === REL_OFFICE_DOC);
  if (officeDoc && officeDoc.target) {
    const candidate = resolvePartPath('', officeDoc.target);
    if (zip.has(candidate)) workbookPath = candidate;
  }
  if (!zip.has(workbookPath)) {
    throw new Error(
      `Not a valid .xlsx workbook: "${workbookPath}" is missing from the archive. ` +
        'If this file was created by an older Excel version, save it as .xlsx first.',
    );
  }

  const workbookXml = zip.getText(workbookPath);
  const workbookRoot = rootElement(parseXml(workbookXml));
  const workbookDir = dirName(workbookPath);
  const relsPath = `${workbookDir ? `${workbookDir}/` : ''}_rels/${baseName(workbookPath)}.rels`;
  const rels = parseRels(zip, relsPath);
  const relById = new Map(rels.map((rel) => [rel.id, rel]));

  // Shared strings (optional: workbooks using only inline strings omit it).
  let sharedStrings = [];
  const ssRel = rels.find((rel) => rel.type === REL_SHARED_STRINGS);
  const ssPath = ssRel ? resolvePartPath(workbookDir, ssRel.target) : `${workbookDir}/sharedStrings.xml`;
  const ssXml = zip.getText(ssPath);
  if (ssXml) {
    const ssRoot = rootElement(parseXml(ssXml));
    const sst = findChild(ssRoot, 'sst') || ssRoot;
    sharedStrings = findAll(sst, 'si').map(richTextOf);
  }

  const sheetEls = findAll(findChild(workbookRoot, 'sheets') || workbookRoot, 'sheet');
  if (sheetEls.length === 0) throw new Error('Invalid .xlsx workbook: no <sheet> entries found in xl/workbook.xml.');

  // Fall back to relationship order for writers that omit r:id on <sheet>.
  const worksheetRels = rels.filter((rel) => rel.type === REL_WORKSHEET);
  let fallbackIndex = 0;

  const sheets = [];
  for (const sheetEl of sheetEls) {
    const name = sheetEl.attrs.name || `Sheet${sheets.length + 1}`;
    const rId = sheetEl.attrs['r:id'] || sheetEl.attrs['relationships:id'] || '';
    let rel = rId ? relById.get(rId) : undefined;
    if (!rel) rel = worksheetRels[fallbackIndex];
    fallbackIndex++;

    if (!rel || !rel.target) {
      throw new Error(`Invalid .xlsx workbook: sheet "${name}" has no resolvable worksheet relationship.`);
    }
    const partPath = resolvePartPath(workbookDir, rel.target);
    const sheetXml = zip.getText(partPath);
    if (!sheetXml) {
      throw new Error(`Invalid .xlsx workbook: worksheet part "${partPath}" (sheet "${name}") is missing.`);
    }

    const { rows, merges } = parseWorksheet(sheetXml, sharedStrings);
    /** @type {{name: string, rows: any[][], hidden?: true, merges?: string[]}} */
    const sheet = { name, rows };
    const state = sheetEl.attrs.state;
    if (state === 'hidden' || state === 'veryHidden') sheet.hidden = true;
    if (merges.length > 0) sheet.merges = merges;
    sheets.push(sheet);
  }

  return { sheets };
}

/**
 * Read a workbook from disk.
 * @param {string} filePath
 * @returns {Promise<{sheets: Array<{name: string, rows: Array<Array<string|number|boolean|null>>}>}>}
 */
export async function readXlsxFile(filePath) {
  const buffer = await readFile(filePath);
  return readWorkbookFromBuffer(buffer);
}

/**
 * Read a workbook from an in-memory zip buffer. Async because entries must be
 * inflated, and because it mirrors readXlsxFile's promise-based contract.
 * @param {Buffer|Uint8Array|ArrayBuffer} buffer
 */
export async function readXlsxBuffer(buffer) {
  return readWorkbookFromBuffer(buffer);
}

/* ------------------------------------------------------------------------- *
 * ZIP writing
 * ------------------------------------------------------------------------- */

let CRC_TABLE = null;

function crc32Table() {
  if (CRC_TABLE) return CRC_TABLE;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  CRC_TABLE = table;
  return table;
}

function crc32(buf) {
  const table = crc32Table();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1; // 1980-01-01, fixed for reproducible output
const DOS_TIME = 0;

/**
 * Build a ZIP archive (deflate) from [{ name, data }].
 * @returns {Buffer}
 */
function buildZip(parts) {
  const chunks = [];
  const centralHeaders = [];
  let offset = 0;

  for (const part of parts) {
    const nameBuf = Buffer.from(part.name, 'utf8');
    const raw = Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, 'utf8');
    const crc = crc32(raw);
    const compressed = deflateRawSync(raw, { level: 6 });

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4); // version needed to extract
    local.writeUInt16LE(0x0800, 6); // general purpose flag: file names are UTF-8
    local.writeUInt16LE(8, 8); // compression method: deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra field length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    chunks.push(local, compressed);
    centralHeaders.push(central);
    offset += local.length + compressed.length;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const header of centralHeaders) {
    chunks.push(header);
    centralSize += header.length;
  }

  if (piecesTooLarge(centralStart + centralSize, centralHeaders.length)) {
    throw new Error('Workbook is too large for the built-in ZIP writer (4 GiB / 65535 entries limit).');
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(centralHeaders.length, 8);
  eocd.writeUInt16LE(centralHeaders.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20); // comment length
  chunks.push(eocd);

  return Buffer.concat(chunks);
}

function piecesTooLarge(totalSize, entryCount) {
  return totalSize > 0xffffffff || entryCount > 0xfffe;
}

/* ------------------------------------------------------------------------- *
 * Writing
 * ------------------------------------------------------------------------- */

function normalizeSheetName(raw, index, used) {
  // Excel forbids \ / ? * [ ] : in sheet names, caps them at 31 chars and
  // rejects empty names and names wrapped in apostrophes.
  let name = String(raw == null ? '' : raw)
    .replace(/[\\/?*[\]:]/g, '_')
    .replace(/^'+|'+$/g, '')
    .trim();
  if (!name) name = `Sheet${index + 1}`;
  if (name.length > 31) name = name.slice(0, 31);
  let candidate = name;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${n++})`;
    candidate = name.slice(0, Math.max(0, 31 - suffix.length)) + suffix;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Type of t element: strings with surrounding whitespace need xml:space. */
function tElement(text) {
  const needsPreserve = /^\s|\s$/.test(text);
  return needsPreserve
    ? `<t xml:space="preserve">${escapeXmlText(text)}</t>`
    : `<t>${escapeXmlText(text)}</t>`;
}

function cellXml(ref, value, styleIndex) {
  const s = styleIndex ? ` s="${styleIndex}"` : '';
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return ''; // NaN / Infinity cannot be stored
    return `<c r="${ref}"${s}><v>${numberToXml(value)}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}"${s} t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  if (typeof value === 'bigint') {
    return `<c r="${ref}"${s}><v>${value.toString()}</v></c>`;
  }
  if (value instanceof Date) {
    // Written as an Excel serial; no date number format is emitted.
    return `<c r="${ref}"${s}><v>${numberToXml(dateToSerial(value))}</v></c>`;
  }
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  return `<c r="${ref}"${s} t="inlineStr"><is>${tElement(text)}</is></c>`;
}

function sheetXml(sheet, index, opts) {
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const needsStyles = opts.usesStyles;
  const boldRow = opts.headerBold ? 1 : 0;

  let maxCol = 0;
  let maxRow = rows.length;
  for (const row of rows) {
    if (Array.isArray(row) && row.length > maxCol) maxCol = row.length;
  }
  // Ignore trailing empty rows: they would inflate <dimension> and autoFilter.
  while (maxRow > 0 && (!Array.isArray(rows[maxRow - 1]) || rows[maxRow - 1].every(isEmptyCell))) maxRow--;
  if (maxRow === 0) maxCol = 0;

  const lastRef = maxCol > 0 && maxRow > 0 ? `${columnLetters(maxCol)}${maxRow}` : 'A1';
  const dimensionRef = maxCol > 0 && maxRow > 0 ? `A1:${lastRef}` : 'A1';

  let parts = [XML_DECL];
  parts.push(`<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`);
  parts.push(`<dimension ref="${dimensionRef}"/>`);

  // sheetView: freeze row 1 when requested; select the first (visible) sheet.
  const selected = index === 0 ? ' tabSelected="1"' : '';
  if (opts.freezeHeader) {
    parts.push(
      `<sheetViews><sheetView${selected} workbookViewId="0">` +
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
        '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' +
        '</sheetView></sheetViews>',
    );
  } else {
    parts.push(`<sheetViews><sheetView${selected} workbookViewId="0"/></sheetViews>`);
  }
  parts.push('<sheetFormatPr defaultRowHeight="15"/>');

  const widths = Array.isArray(sheet.widths) ? sheet.widths : null;
  if (widths && widths.length > 0) {
    const cols = [];
    for (let i = 0; i < widths.length; i++) {
      const width = Number(widths[i]);
      if (!Number.isFinite(width) || width <= 0) continue;
      // Excel's maximum column width is 255.
      cols.push(`<col min="${i + 1}" max="${i + 1}" width="${Math.min(255, width)}" customWidth="1"/>`);
    }
    if (cols.length > 0) parts.push(`<cols>${cols.join('')}</cols>`);
  }

  parts.push('<sheetData>');
  for (let r = 0; r < maxRow; r++) {
    const row = Array.isArray(rows[r]) ? rows[r] : [];
    // Skip rows with no storable cells, but keep the absolute row number r+1.
    const hasContent = row.some((cell) => !isEmptyCell(cell));
    if (!hasContent) continue;
    const rowNumber = r + 1;
    const cells = [];
    for (let c = 0; c < row.length; c++) {
      const value = row[c];
      if (isEmptyCell(value)) continue;
      // headerBold applies to row 1 only; style index 1 is the bold xf.
      const style = needsStyles && boldRow === rowNumber ? 1 : 0;
      cells.push(cellXml(`${columnLetters(c + 1)}${rowNumber}`, value, style));
    }
    // `spans` may be narrower than the sheet width; Excel uses it as a hint
    // about the contiguous block this row actually occupies.
    const attrs = [`r="${rowNumber}"`];
    if (row.length > 0) attrs.push(`spans="1:${row.length}"`);
    parts.push(`<row ${attrs.join(' ')}>${cells.join('')}</row>`);
  }
  parts.push('</sheetData>');

  // Schema order matters: autoFilter comes right after sheetData.
  if (opts.autoFilter && maxCol > 0 && maxRow > 0) {
    parts.push(`<autoFilter ref="A1:${lastRef}"/>`);
  }
  parts.push('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>');
  parts.push('</worksheet>');
  return parts.join('');
}

function isEmptyCell(value) {
  return value === null || value === undefined || value === '';
}

function stylesXml() {
  // Minimal stylesheet with two fonts (regular + bold). fills[0]/fills[1] are
  // the two mandatory entries Excel expects; cellXfs[1] is the bold style.
  return (
    XML_DECL +
    `<styleSheet xmlns="${NS_MAIN}">` +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
    '</fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
  );
}

function contentTypesXml(sheetCount, hasStyles) {
  const overrides = [
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`,
  ];
  for (let i = 1; i <= sheetCount; i++) {
    overrides.push(
      `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
  }
  if (hasStyles) {
    overrides.push(
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`,
    );
  }
  return (
    XML_DECL +
    `<Types xmlns="${NS_CONTENT_TYPES}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    overrides.join('') +
    '</Types>'
  );
}

function rootRelsXml() {
  return (
    XML_DECL +
    `<Relationships xmlns="${NS_PKG_REL}">` +
    `<Relationship Id="rId1" Type="${REL_OFFICE_DOC}" Target="xl/workbook.xml"/>` +
    '</Relationships>'
  );
}

function workbookXml(sheets) {
  const sheetEntries = sheets
    .map(({ name, hidden }, i) => {
      const state = hidden ? ' state="hidden"' : '';
      return `<sheet name="${escapeXmlAttr(name)}" sheetId="${i + 1}"${state} r:id="rId${i + 1}"/>`;
    })
    .join('');
  return (
    XML_DECL +
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
    '<bookViews><workbookView activeTab="0"/></bookViews>' +
    `<sheets>${sheetEntries}</sheets>` +
    '</workbook>'
  );
}

function workbookRelsXml(sheetCount, hasStyles) {
  const rels = [];
  for (let i = 1; i <= sheetCount; i++) {
    rels.push(`<Relationship Id="rId${i}" Type="${REL_WORKSHEET}" Target="worksheets/sheet${i}.xml"/>`);
  }
  if (hasStyles) {
    rels.push(`<Relationship Id="rId${sheetCount + 1}" Type="${REL_STYLES}" Target="styles.xml"/>`);
  }
  return XML_DECL + `<Relationships xmlns="${NS_PKG_REL}">` + rels.join('') + '</Relationships>';
}

/**
 * Serialise a workbook to .xlsx bytes.
 * @param {{sheets: Array<{name?: string, rows: any[][], widths?: number[],
 *   freezeHeader?: boolean, autoFilter?: boolean, headerBold?: boolean, hidden?: boolean}>}} workbook
 * @returns {Promise<Uint8Array>} (a Buffer, which is a Uint8Array)
 */
export async function writeXlsxBuffer(workbook) {
  if (!workbook || !Array.isArray(workbook.sheets) || workbook.sheets.length === 0) {
    throw new Error('writeXlsx: workbook.sheets must be a non-empty array of sheets.');
  }

  const used = new Set();
  const sheets = workbook.sheets.map((sheet, i) => {
    if (!sheet || typeof sheet !== 'object') throw new Error(`writeXlsx: sheet #${i + 1} is not an object.`);
    return {
      name: normalizeSheetName(sheet.name, i, used),
      rows: Array.isArray(sheet.rows) ? sheet.rows : [],
      widths: sheet.widths,
      freezeHeader: sheet.freezeHeader === true,
      autoFilter: sheet.autoFilter === true,
      headerBold: sheet.headerBold === true,
      hidden: sheet.hidden === true,
    };
  });

  // A styles part is only needed when something is actually bold.
  const usesStyles = sheets.some((sheet) => sheet.headerBold);

  const parts = [];
  parts.push({ name: '[Content_Types].xml', data: contentTypesXml(sheets.length, usesStyles) });
  parts.push({ name: '_rels/.rels', data: rootRelsXml() });
  parts.push({ name: 'xl/workbook.xml', data: workbookXml(sheets) });
  parts.push({ name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml(sheets.length, usesStyles) });

  sheets.forEach((sheet, i) => {
    const xml = sheetXml(sheet, i, {
      freezeHeader: sheet.freezeHeader,
      autoFilter: sheet.autoFilter,
      headerBold: sheet.headerBold,
      usesStyles,
    });
    parts.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: xml });
  });

  if (usesStyles) parts.push({ name: 'xl/styles.xml', data: stylesXml() });

  return buildZip(parts);
}

/**
 * Write a workbook to disk.
 * @param {string} filePath
 * @param {object} workbook
 */
export async function writeXlsxFile(filePath, workbook) {
  const bytes = await writeXlsxBuffer(workbook);
  await writeFile(filePath, bytes);
  return undefined;
}
