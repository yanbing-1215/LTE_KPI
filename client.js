window.__ModuleLoader__.load({
  id: '@local/dsh-kpi-query',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const PANEL_ID = 'kpi-query';
    const ROUTE_BASE = '/plugins/dsh-kpi-query';
    const COPY_NS = 'panel.kpiQuery';
    const CSS_ID = '@local/dsh-kpi-query/sheet.css';
    const NOOP_DISPOSER = () => {};
    const PAGE_SIZE = 500;
    const MAX_CELLS = 2000;

    const COPY = {
      zh: { nav: 'KPI 查询', title: 'KPI 查询', subtitle: '爱立信 LTE 无线网络指标查询与分析' },
      en: { nav: 'KPI Query', title: 'KPI Query', subtitle: 'Ericsson LTE radio KPI query and analysis' },
    };

    const TABS = [
      { id: 'query', label: '查询' },
      { id: 'template', label: '模板' },
      { id: 'kpi', label: '指标' },
      { id: 'counter', label: '计数器' },
      { id: 'analysis', label: '分析' },
      { id: 'dashboard', label: '看板' },
      { id: 'sql', label: 'SQL' },
    ];

    // `keys` mirrors the server's GROUP BY, so a grain whose keys are coarser
    // than the data it reads performs a roll-up (多个小时汇聚).
    const GRAINS = [
      { id: 'day', label: '天', maxDays: 366, raw: false },
      { id: 'hourSpan', label: '多小时汇总', maxDays: 31, raw: true, needs: 'hours' },
      { id: 'hour', label: '小时', maxDays: 31, raw: true },
      { id: 'quarterSpan', label: '15分钟汇总', maxDays: 7, raw: true, needs: 'quarters' },
      { id: 'quarter', label: '15分钟', maxDays: 7, raw: true },
    ];
    const DIMENSIONS = [
      { id: 'cell', label: '小区' },
      { id: 'erbs', label: '基站' },
      { id: 'city', label: '地市' },
    ];
    const DOMAIN_LABELS = {
      access: '接入',
      drop: '掉线',
      call: '掉话',
      handover: '切换',
      load: '负荷',
      interference: '干扰',
      other: '其他',
    };
    const FAMILY_LABELS = {
      plain: '普通',
      vector: '向量型',
      relation: '邻区型',
      events: '事件',
      eventsVector: '事件向量',
      enodebFunction: '基站级',
      ueMeas: '测量控制',
    };
    // What the store does when it rolls this counter up. A MAX counter must never
    // be summed, or a city-level peak becomes the sum of 17k cell peaks.
    const AGG_LABELS = { sum: '求和 SUM', max: '取最大 MAX', min: '取最小 MIN' };
    const KEY_LABELS = {
      DATE_ID: '日期',
      HOUR_ID: '小时',
      MIN_ID: '15分钟',
      DIM_CITY: '地市',
      DIM_SUBNET: '子网',
      DIM_CELL: '小区',
      DIM_ERBS: '基站',
    };
    const QUARTERS = [0, 15, 30, 45];
    const HOURS = Array.from({ length: 24 }, (_, index) => index);

    function pad2(value) {
      return String(value).padStart(2, '0');
    }

    function isoDate(date) {
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    }

    function daysAgo(count) {
      const date = new Date();
      date.setDate(date.getDate() - count);
      return isoDate(date);
    }

    function defaultDraft() {
      return {
        grain: 'day',
        dimension: 'city',
        from: daysAgo(6),
        to: daysAgo(0),
        cities: [],
        subnets: [],
        cells: [],
        bands: [],
        hours: [],
        quarters: [],
        kpiIds: [],
        templateName: '',
      };
    }

    function keyLabel(key) {
      return KEY_LABELS[key] ?? key;
    }

    /**
     * Splits a pasted cell list. Users copy cell names out of Excel or a mail, so
     * the separator may be a half or full width comma, a semicolon, a tab or a
     * newline; any run of those counts as one separator and blanks are dropped.
     */
    function splitCellList(text) {
      return String(text ?? '')
        .split(/[\s,;，；、]+/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    }

    function fmtNumber(value, kpi) {
      if (value === null || value === undefined || value === '') return '';
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) return '';
      if (kpi && String(kpi.unit ?? '').trim() === '%') return (Math.round(num * 1e8) / 1e6).toFixed(3);
      if (Math.abs(num) >= 1e6) return String(Math.round(num));
      if (Number.isInteger(num)) return String(num);
      return (Math.round(num * 1e6) / 1e6).toString();
    }

    /* ------------------------------------------------------------------ http */

    async function requestJson(pathname, init) {
      const options = { credentials: 'same-origin', ...(init || {}) };
      const response = await fetch(`${ROUTE_BASE}${pathname}`, options);
      const text = await response.text();
      let payload = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      if (!response.ok) {
        const message = (payload && (payload.error || payload.message)) || `HTTP ${response.status}`;
        const error = new Error(String(message));
        error.status = response.status;
        error.code = payload && payload.code;
        throw error;
      }
      return payload ?? {};
    }

    function postJson(pathname, body) {
      return requestJson(pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    }

    function filenameFrom(response, fallback) {
      const header = response.headers.get('x-filename');
      if (!header) return fallback;
      try {
        return decodeURIComponent(header);
      } catch {
        return header;
      }
    }

    function saveBlob(blob, filename) {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      window.setTimeout(() => {
        URL.revokeObjectURL(url);
        anchor.remove();
      }, 2000);
    }

    async function downloadBinary(pathname, fallbackName, init) {
      const response = await fetch(`${ROUTE_BASE}${pathname}`, { credentials: 'same-origin', ...(init || {}) });
      if (!response.ok) {
        const text = await response.text();
        let message = `HTTP ${response.status}`;
        try {
          message = JSON.parse(text).error || message;
        } catch {
          /* keep the status text */
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      saveBlob(blob, filenameFrom(response, fallbackName));
    }

    /** POST that returns either a binary attachment or a background-job receipt. */
    async function downloadPost(pathname, body, fallbackName, onJob) {
      const response = await fetch(`${ROUTE_BASE}${pathname}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const type = response.headers.get('content-type') || '';
      if (!response.ok) {
        const text = await response.text();
        let message = `HTTP ${response.status}`;
        try {
          message = JSON.parse(text).error || message;
        } catch {
          /* keep the status text */
        }
        throw new Error(message);
      }
      if (type.indexOf('application/json') !== -1) {
        const payload = await response.json();
        if (payload && payload.job) {
          if (onJob) onJob(payload);
          return { job: payload };
        }
        if (payload && payload.error) throw new Error(payload.error);
        return { payload };
      }
      const blob = await response.blob();
      saveBlob(blob, filenameFrom(response, fallbackName));
      return { downloaded: true };
    }

    async function readFilePayload(file) {
      const name = file.name || 'upload';
      const lower = name.toLowerCase();
      if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
        const buffer = await file.arrayBuffer();
        let binary = '';
        const bytes = new Uint8Array(buffer);
        const chunk = 0x8000;
        for (let index = 0; index < bytes.length; index += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
        }
        return { format: 'xlsx', data: btoa(binary), name };
      }
      const text = await file.text();
      if (lower.endsWith('.json')) return { format: 'json', data: text, name };
      return { format: lower.endsWith('.tsv') ? 'tsv' : 'csv', data: text, name };
    }

    function stamp() {
      const now = new Date();
      return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    }

    /* ----------------------------------------------------- free-form SQL tab */

    const SQL_MAX_RENDER_ROWS = 2000;
    const SQL_DSN_STORAGE_KEY = 'dsh-kpi-query:sql-dsn';
    const SQL_DEFAULT_TEXT = [
      'select top 100 DATE_ID, HOUR_ID, ERBS, EUtranCellFDD, pmRrcConnEstabAtt, pmRrcConnEstabSucc',
      'from dc.dc_e_erbs_eutrancellfdd_raw',
      "where DATE_ID = '20261120' and HOUR_ID = 9 and ROWSTATUS in ('LOADED','AGGREGATED')",
    ].join('\n');

    /**
     * One CSV cell. A leading `= + - @` (and tab / CR) would make Excel treat the
     * text as a formula, so those get a single quote — the same guard the old
     * standalone SQL plugin used.
     */
    function csvCell(value) {
      if (value === null || value === undefined) return '';
      const text = String(value);
      const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
      return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
    }

    function buildCsv(columns, rows) {
      const header = columns.map((column) => csvCell(column.name)).join(',');
      const body = rows.map((row) => row.map((cell) => csvCell(cell)).join(','));
      return `\ufeff${[header, ...body].join('\r\n')}\r\n`;
    }

    function buildTsv(columns, rows) {
      const flatten = (cell) => (cell === null || cell === undefined ? '' : String(cell).replace(/[\t\r\n]+/g, ' '));
      const header = columns.map((column) => flatten(column.name)).join('\t');
      const body = rows.map((row) => row.map((cell) => flatten(cell)).join('\t'));
      return [header, ...body].join('\r\n');
    }

    function buildJsonText(columns, rows) {
      const payload = rows.map((row) => {
        const object = {};
        columns.forEach((column, index) => {
          object[column.name] = row[index] === undefined ? null : row[index];
        });
        return object;
      });
      return JSON.stringify(payload, null, 2);
    }

    function downloadText(filename, text, mime) {
      const type = mime || 'text/plain;charset=utf-8';
      saveBlob(new Blob([text], { type }), filename);
    }

    /** Clipboard with a textarea fallback for non-secure (plain http) contexts. */
    async function copyText(text) {
      try {
        if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        /* fall through to the textarea path */
      }
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
      } catch {
        return false;
      }
    }

    function readStoredDsn() {
      try {
        return String(window.localStorage.getItem(SQL_DSN_STORAGE_KEY) || '');
      } catch {
        return '';
      }
    }

    function storeDsn(value) {
      try {
        if (String(value || '').trim() === '') window.localStorage.removeItem(SQL_DSN_STORAGE_KEY);
        else window.localStorage.setItem(SQL_DSN_STORAGE_KEY, String(value).trim());
      } catch {
        /* private mode: the DSN just does not persist */
      }
    }

    /* -------------------------------------------------------------- injectCss */

    function injectCss(id, css) {
      if (typeof document === 'undefined') return NOOP_DISPOSER;
      if (document.querySelector(`style[data-plugin-css="${id}"]`)) return NOOP_DISPOSER;
      const style = document.createElement('style');
      style.setAttribute('data-plugin', '');
      style.setAttribute('data-plugin-css', id);
      style.textContent = css;
      document.head.appendChild(style);
      return () => style.remove();
    }

    /* -------------------------------------------------------------------- css */

    const CSS = `
/* ============================================================
   KPI 查询 · 编辑海报风格（impeccable）
   奶油纸底 + 焦橙分块 + 琥珀品牌色。所有表面色都由 color-mix
   从宿主主题令牌派生，因此浅色 / 深色主题都能维持 WCAG AA 对比度。
   ============================================================ */
.dshkpiq-root {
  --kpiq-ink: var(--dsw-alias-label-primary);
  --kpiq-amber: #CC8800;
  --kpiq-rust: #B84A1D;
  --kpiq-rust-ink: #FFF3E6;
  --kpiq-amber-ink: #1A1206;
  --kpiq-paper: color-mix(in srgb, #F5E9D7 9%, var(--dsw-alias-bg-layer-1));
  --kpiq-paper-deep: color-mix(in srgb, #F5E9D7 14%, var(--dsw-alias-bg-layer-2));
  /* 次级文字由主文字色派生，保证在奶油底上仍有 7:1 以上对比度 */
  --kpiq-muted: color-mix(in srgb, var(--kpiq-ink) 72%, var(--kpiq-paper));
  /* 强调文字（eyebrow / 危险按钮）：与主文字色混合，浅深两个主题都 ≥4.5:1 */
  --kpiq-accent: color-mix(in srgb, var(--kpiq-rust) 70%, var(--kpiq-ink));
  --kpiq-bad: color-mix(in srgb, var(--dsw-alias-state-error-primary) 70%, var(--kpiq-ink));
  --kpiq-good: color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--kpiq-ink));
  --kpiq-line: var(--dsw-alias-border-l1);
  --kpiq-line2: var(--dsw-alias-border-l2);
  --kpiq-hover: color-mix(in srgb, var(--kpiq-ink) 8%, transparent);
  --kpiq-tint: color-mix(in srgb, var(--kpiq-amber) 15%, transparent);
  --kpiq-ring: 0 0 0 3px color-mix(in srgb, var(--kpiq-amber) 38%, transparent);
  --kpiq-shadow: 0 1px 2px rgba(17, 24, 39, 0.06);
  --kpiq-shadow-pop: 0 14px 36px rgba(17, 24, 39, 0.18), 0 2px 8px rgba(17, 24, 39, 0.08);
  /* 一个地市一种颜色：柱状图靠颜色区分地市，图例逐一列出「色块 → 地市」。
     每个色相**再与主文字色混合 28%**（与 --kpiq-bad/--kpiq-good 同一手法），
     于是深色主题下柱子自动变亮、浅色主题下自动加深。纯字面色值在深色底上
     有几档几乎看不见（实测最差只有 3.76:1），混合后浅色主题最差 5.50:1、
     深色主题最差 4.19:1，都过 WCAG AA 的非文本对比要求。
     排列顺序也按「相邻色差最大」挑过：同一天里相邻两根柱子最小色差 dE 38.9，
     不会看成同一种颜色；十色离琥珀均值柱（#CC8800）最少 dE 36，不会被误读成均值。
     地市多于 10 个时循环使用，图例里的名字仍然唯一。 */
  --kpiq-city-1: color-mix(in srgb, #2F6FB0 72%, var(--kpiq-ink)); /* 蓝 */
  --kpiq-city-2: color-mix(in srgb, #2F855A 72%, var(--kpiq-ink)); /* 绿 */
  --kpiq-city-3: color-mix(in srgb, #DB2777 72%, var(--kpiq-ink)); /* 洋红 */
  --kpiq-city-4: color-mix(in srgb, #7E3AF2 72%, var(--kpiq-ink)); /* 紫 */
  --kpiq-city-5: color-mix(in srgb, #0891B2 72%, var(--kpiq-ink)); /* 青 */
  --kpiq-city-6: color-mix(in srgb, #4D7C0F 72%, var(--kpiq-ink)); /* 橄榄 */
  --kpiq-city-7: color-mix(in srgb, #C05621 72%, var(--kpiq-ink)); /* 焦橙 */
  --kpiq-city-8: color-mix(in srgb, #4A5568 72%, var(--kpiq-ink)); /* 石板灰 */
  --kpiq-city-9: color-mix(in srgb, #9B2C2C 72%, var(--kpiq-ink)); /* 砖红 */
  --kpiq-city-10: color-mix(in srgb, #1D4ED8 72%, var(--kpiq-ink)); /* 靛蓝 */
  --kpiq-radius: 12px;
  --kpiq-radius-sm: 8px;
  --kpiq-font: "Chakra Petch", "Bahnschrift", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  --kpiq-mono: "JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, SFMono-Regular, monospace;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--kpiq-ink);
  font-family: var(--kpiq-font);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}

/* ---------------------------------------------------------------- 报头 */
.dshkpiq-head {
  position: relative;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  padding: 24px 24px 16px;
  background: var(--kpiq-paper);
  border-bottom: 1px solid var(--kpiq-line);
}
.dshkpiq-head::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 4px;
  background: linear-gradient(90deg, var(--kpiq-amber) 0 34%, var(--kpiq-rust) 34% 100%);
}
.dshkpiq-eyebrow {
  font-family: var(--kpiq-mono);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: var(--kpiq-accent);
  margin-bottom: 4px;
}
.dshkpiq-title {
  font-size: 20px;
  font-weight: 600;
  letter-spacing: 0.01em;
  line-height: 1.2;
}
.dshkpiq-subtitle {
  font-family: var(--kpiq-mono);
  font-size: 12px;
  color: var(--kpiq-muted);
  margin-top: 8px;
  letter-spacing: 0.01em;
  word-break: break-all;
}
.dshkpiq-headActions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* ---------------------------------------------------------------- 标签页 */
.dshkpiq-tabs {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  padding: 8px 24px 0;
  background: var(--kpiq-paper);
  border-bottom: 1px solid var(--kpiq-line);
}
.dshkpiq-tab {
  appearance: none;
  border: 1px solid transparent;
  border-bottom: 0;
  border-radius: 8px 8px 0 0;
  background: transparent;
  color: var(--kpiq-muted);
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  letter-spacing: 0.02em;
  padding: 8px 16px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}
.dshkpiq-tab:hover {
  color: var(--kpiq-ink);
  background: var(--kpiq-hover);
}
.dshkpiq-tabActive,
.dshkpiq-tabActive:hover {
  background: var(--kpiq-rust);
  border-color: var(--kpiq-rust);
  color: var(--kpiq-rust-ink);
  font-weight: 700;
}

/* ---------------------------------------------------------------- 主体 */
.dshkpiq-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 24px 32px;
  scrollbar-gutter: stable;
}
.dshkpiq-pane {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* ---------------------------------------------------------------- 纸卡 */
.dshkpiq-panel {
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius);
  background: var(--kpiq-paper);
  box-shadow: var(--kpiq-shadow);
}
.dshkpiq-panelHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius) var(--kpiq-radius) 0 0;
  background: var(--kpiq-paper-deep);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--kpiq-muted);
}
.dshkpiq-panelHead > span:first-child {
  position: relative;
  padding-left: 12px;
}
.dshkpiq-panelHead > span:first-child::before {
  content: "";
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 4px;
  height: 14px;
  border-radius: 2px;
  background: var(--kpiq-rust);
}
.dshkpiq-panelBody {
  padding: 16px;
}

/* ---------------------------------------------------------------- 字段 */
.dshkpiq-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 16px;
  align-items: flex-end;
}
.dshkpiq-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 136px;
}
.dshkpiq-fieldWide {
  min-width: 232px;
}
.dshkpiq-label {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--kpiq-muted);
}
.dshkpiq-input,
.dshkpiq-select,
.dshkpiq-textarea {
  font: inherit;
  font-size: 14px;
  color: var(--kpiq-ink);
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius-sm);
  padding: 8px 8px;
  outline: none;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}
.dshkpiq-input:hover,
.dshkpiq-select:hover,
.dshkpiq-textarea:hover {
  border-color: var(--kpiq-line2);
}
.dshkpiq-input:focus,
.dshkpiq-select:focus,
.dshkpiq-textarea:focus {
  border-color: var(--kpiq-amber);
  box-shadow: var(--kpiq-ring);
}
.dshkpiq-textarea {
  font-family: var(--kpiq-mono);
  font-size: 12px;
  line-height: 1.6;
  resize: vertical;
  min-height: 96px;
  width: 100%;
  box-sizing: border-box;
}

/* ---------------------------------------------------------------- 按钮 */
.dshkpiq-btn {
  appearance: none;
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  letter-spacing: 0.01em;
  padding: 8px 16px;
  border-radius: 999px;
  border: 1px solid var(--kpiq-line2);
  background: transparent;
  color: var(--kpiq-ink);
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, transform 0.06s ease;
}
.dshkpiq-btn:hover:not(:disabled) {
  background: var(--kpiq-hover);
  border-color: var(--kpiq-ink);
}
.dshkpiq-btn:active:not(:disabled) {
  transform: translateY(1px);
}
.dshkpiq-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.dshkpiq-btnPrimary {
  background: var(--kpiq-amber);
  border-color: var(--kpiq-amber);
  color: var(--kpiq-amber-ink);
  font-weight: 700;
}
.dshkpiq-btnPrimary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--kpiq-amber) 86%, #000);
  border-color: color-mix(in srgb, var(--kpiq-amber) 86%, #000);
  color: var(--kpiq-amber-ink);
}
.dshkpiq-btnDanger {
  color: var(--kpiq-bad);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
}
.dshkpiq-btnDanger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  border-color: var(--dsw-alias-state-error-primary);
}
.dshkpiq-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* ---------------------------------------------------------------- 焦点 */
.dshkpiq-tab:focus-visible,
.dshkpiq-btn:focus-visible,
.dshkpiq-input:focus-visible,
.dshkpiq-select:focus-visible,
.dshkpiq-textarea:focus-visible,
.dshkpiq-msControl:focus-visible,
.dshkpiq-msOpt:focus-visible,
.dshkpiq-msBulkBtn:focus-visible,
.dshkpiq-railItem:focus-visible,
.dshkpiq-listRow:focus-visible {
  outline: 2px solid var(--kpiq-amber);
  outline-offset: 2px;
}

/* ---------------------------------------------------------------- 横幅 */
.dshkpiq-banner {
  position: relative;
  padding: 8px 12px 8px 16px;
  border-radius: var(--kpiq-radius-sm);
  border: 1px solid transparent;
  font-size: 12px;
  line-height: 1.55;
}
/* 横幅正文一律用主文字色（对比度 ≥ 15:1，跨主题成立）；
   状态靠左侧 4px 色条 + 底色 tint 表达，避免浅色状态文字在奶油底上掉到 AA 以下。 */
.dshkpiq-error {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, var(--kpiq-paper));
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-left: 4px solid var(--dsw-alias-state-error-primary);
  color: var(--kpiq-ink);
}
.dshkpiq-notice {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, var(--kpiq-paper));
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 26%, transparent);
  border-left: 4px solid var(--dsw-alias-state-success-primary);
  color: var(--kpiq-ink);
}
.dshkpiq-warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 11%, var(--kpiq-paper));
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  border-left: 4px solid var(--dsw-alias-state-warn-primary);
  color: var(--kpiq-ink);
}

/* ---------------------------------------------------------------- 表格 */
.dshkpiq-tableWrap {
  overflow: auto;
  max-height: 58vh;
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius);
  background: var(--dsw-alias-bg-base);
}
.dshkpiq-table {
  border-collapse: separate;
  border-spacing: 0;
  width: max-content;
  min-width: 100%;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.dshkpiq-table th,
.dshkpiq-table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--kpiq-line);
  white-space: nowrap;
  text-align: right;
}
.dshkpiq-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--kpiq-paper-deep);
  color: var(--kpiq-muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.06em;
}
.dshkpiq-table td.dshkpiq-key,
.dshkpiq-table th.dshkpiq-key {
  text-align: left;
  font-family: var(--kpiq-mono);
  font-size: 12px;
}
.dshkpiq-table tbody tr:nth-child(even) td {
  background: color-mix(in srgb, #F5E9D7 7%, transparent);
}
.dshkpiq-table tbody tr:hover td {
  background: var(--kpiq-tint);
}
/* 异常单元格：底色 tint + 左侧 3px 色条表达状态，数字保持主文字色，
   这样在浅色与深色主题下都不会出现低对比的彩色数字。 */
.dshkpiq-table tbody tr td.dshkpiq-crit {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent);
  box-shadow: inset 3px 0 0 var(--dsw-alias-state-error-primary);
  color: var(--kpiq-ink);
  font-weight: 700;
}
.dshkpiq-table tbody tr td.dshkpiq-warnCell {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 15%, transparent);
  box-shadow: inset 3px 0 0 var(--dsw-alias-state-warn-primary);
  color: var(--kpiq-ink);
  font-weight: 700;
}

/* ---------------------------------------------------------------- 空态 / 分页 */
.dshkpiq-empty {
  margin: 8px 0;
  padding: 32px 16px;
  text-align: center;
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
  letter-spacing: 0.06em;
  border: 1px dashed var(--kpiq-line2);
  border-radius: var(--kpiq-radius);
  background: color-mix(in srgb, #F5E9D7 5%, transparent);
}
.dshkpiq-pager {
  display: flex;
  align-items: center;
  gap: 12px;
  font-family: var(--kpiq-mono);
  font-size: 12px;
  color: var(--kpiq-muted);
}

/* ---------------------------------------------------------------- 多选 */
.dshkpiq-ms {
  position: relative;
  min-width: 176px;
}
.dshkpiq-msControl {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 34px;
  padding: 4px 8px;
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius-sm);
  background: var(--dsw-alias-bg-base);
  cursor: pointer;
  flex-wrap: wrap;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}
.dshkpiq-msControl:hover {
  border-color: var(--kpiq-line2);
}
.dshkpiq-msControl[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary);
}
.dshkpiq-msDisabled .dshkpiq-msControl {
  cursor: not-allowed;
  opacity: 0.5;
  background: color-mix(in srgb, var(--kpiq-ink) 4%, transparent);
}
.dshkpiq-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 168px;
  padding: 4px 4px 4px 8px;
  font-size: 12px;
  border-radius: 999px;
  background: var(--kpiq-paper-deep);
  border: 1px solid var(--kpiq-line2);
}
.dshkpiq-chipText {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshkpiq-chipX {
  cursor: pointer;
  padding: 0 4px;
  border-radius: 999px;
  color: var(--kpiq-muted);
  line-height: 1;
}
.dshkpiq-chipX:hover {
  color: var(--kpiq-bad);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent);
}
.dshkpiq-msPlaceholder {
  font-size: 12px;
  color: var(--kpiq-muted);
  padding-left: 4px;
}
.dshkpiq-msPop {
  position: absolute;
  z-index: 40;
  top: calc(100% + 8px);
  left: 0;
  width: 300px;
  max-height: 320px;
  overflow: auto;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--kpiq-line2);
  border-radius: var(--kpiq-radius);
  box-shadow: var(--kpiq-shadow-pop);
  padding: 8px;
}
.dshkpiq-msOpt {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: var(--kpiq-radius-sm);
  font-size: 12px;
  cursor: pointer;
}
.dshkpiq-msOpt:hover {
  background: var(--kpiq-tint);
}
.dshkpiq-msOptText {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshkpiq-msHint {
  font-size: 12px;
  color: var(--kpiq-muted);
  padding: 8px;
  font-family: var(--kpiq-mono);
}
.dshkpiq-msBulk {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 4px 8px;
  margin-bottom: 4px;
  border-bottom: 1px solid var(--kpiq-line);
}
.dshkpiq-msBulkBtn {
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  padding: 4px 8px;
  border-radius: 999px;
  border: 1px solid var(--kpiq-line2);
  background: transparent;
  color: var(--kpiq-muted);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}
.dshkpiq-msBulkBtn:hover {
  color: var(--kpiq-ink);
  border-color: var(--kpiq-ink);
  background: var(--kpiq-hover);
}

/* ---------------------------------------------------------------- 上传 */
.dshkpiq-drop {
  position: relative;
  overflow: hidden;
  display: inline-flex;
}
.dshkpiq-drop input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}

/* ---------------------------------------------------------------- 左右分栏 */
.dshkpiq-split {
  display: grid;
  grid-template-columns: minmax(220px, 272px) 1fr;
  gap: 0;
  min-height: 440px;
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius);
  overflow: hidden;
  background: var(--kpiq-paper);
}
.dshkpiq-rail {
  border-right: 1px solid var(--kpiq-line);
  background: var(--kpiq-paper-deep);
  padding: 12px;
  overflow: auto;
}
.dshkpiq-railGroup {
  margin-bottom: 12px;
}
.dshkpiq-railHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 4px 8px;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--kpiq-muted);
}
.dshkpiq-railItem {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: var(--kpiq-radius-sm);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}
.dshkpiq-railItem:hover {
  background: var(--kpiq-hover);
}
.dshkpiq-railItemActive,
.dshkpiq-railItemActive:hover {
  background: var(--kpiq-rust);
  color: var(--kpiq-rust-ink);
  font-weight: 700;
}
.dshkpiq-main {
  padding: 16px 16px;
  overflow: auto;
  min-height: 0;
}
.dshkpiq-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius);
  background: var(--dsw-alias-bg-base);
  box-shadow: var(--kpiq-shadow);
}
.dshkpiq-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  font-family: var(--kpiq-mono);
  font-size: 12px;
  color: var(--kpiq-muted);
}

/* ---------------------------------------------------------------- 列表 */
.dshkpiq-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dshkpiq-listRow {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius-sm);
  background: var(--dsw-alias-bg-base);
  font-size: 12px;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.dshkpiq-listRow:hover {
  background: var(--kpiq-hover);
}
.dshkpiq-listRowActive {
  border-color: var(--kpiq-rust);
  box-shadow: inset 3px 0 0 var(--kpiq-rust);
  background: color-mix(in srgb, var(--kpiq-rust) 8%, transparent);
}
.dshkpiq-grow {
  flex: 1;
  min-width: 0;
}
.dshkpiq-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshkpiq-dim {
  font-family: var(--kpiq-mono);
  font-size: 12px;
  color: var(--kpiq-muted);
}
.dshkpiq-hint {
  font-size: 12px;
  line-height: 1.6;
  color: var(--kpiq-muted);
}
.dshkpiq-railEmpty {
  margin: 8px 0;
  padding: 12px 8px;
  border: 1px dashed var(--kpiq-line2);
  border-radius: var(--kpiq-radius-sm);
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
  word-break: break-all;
}
.dshkpiq-tag {
  padding: 4px 8px;
  border-radius: 999px;
  border: 1px solid var(--kpiq-line2);
  background: var(--kpiq-paper-deep);
  font-family: var(--kpiq-mono);
  font-size: 12px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--kpiq-muted);
}
.dshkpiq-off {
  opacity: 0.5;
}
.dshkpiq-grid2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
}
.dshkpiq-mono {
  font-family: var(--kpiq-mono);
  font-size: 12px;
}
.dshkpiq-pre {
  margin: 0;
  padding: 12px;
  background: color-mix(in srgb, #F5E9D7 6%, var(--dsw-alias-bg-base));
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius-sm);
  font-family: var(--kpiq-mono);
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 46vh;
  overflow: auto;
}

/* ---------------------------------------------------------------- 弹窗 */
.dshkpiq-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(17, 24, 39, 0.55);
  backdrop-filter: blur(2px);
}
.dshkpiq-modal {
  width: min(780px, 100%);
  max-height: 86vh;
  overflow: auto;
  background: var(--kpiq-paper);
  border: 1px solid var(--kpiq-line2);
  border-radius: 16px;
  box-shadow: var(--kpiq-shadow-pop);
}
.dshkpiq-modalHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--kpiq-rust);
  color: var(--kpiq-rust-ink);
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.06em;
}
.dshkpiq-modalHead .dshkpiq-btn {
  border-color: color-mix(in srgb, var(--kpiq-rust-ink) 45%, transparent);
  color: var(--kpiq-rust-ink);
}
.dshkpiq-modalHead .dshkpiq-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--kpiq-rust-ink) 16%, transparent);
  border-color: var(--kpiq-rust-ink);
}
.dshkpiq-modalBody {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 16px;
}
.dshkpiq-modalFoot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--kpiq-line);
  background: var(--kpiq-paper-deep);
}
.dshkpiq-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.dshkpiq-check input[type="checkbox"] {
  accent-color: var(--kpiq-amber);
  width: 14px;
  height: 14px;
  cursor: pointer;
}

/* ---------------------------------------------------------------- SQL 控制台 */
.dshkpiq-sqlBar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}
.dshkpiq-sqlBar .dshkpiq-field {
  min-width: 168px;
}
.dshkpiq-sqlDsn {
  font-family: var(--kpiq-mono);
}
.dshkpiq-sqlMeta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
}
.dshkpiq-sqlEditor {
  margin-top: 12px;
}
.dshkpiq-sqlEditor .dshkpiq-textarea {
  min-height: 168px;
  tab-size: 2;
}
.dshkpiq-sqlResultHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin: 16px 0 8px;
}
.dshkpiq-sqlResultTitle {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--kpiq-muted);
}
/* 行号列与空值在等宽下才能对齐，所以单独给它们一条规则。 */
.dshkpiq-table td.dshkpiq-sqlNum,
.dshkpiq-table th.dshkpiq-sqlNum {
  width: 1%;
  color: var(--kpiq-muted);
  text-align: right;
  font-family: var(--kpiq-mono);
}
.dshkpiq-table td.dshkpiq-sqlNull {
  color: var(--kpiq-muted);
  font-style: italic;
}

/* ---------------------------------------------------------------- 指标看板 */
.dshkpiq-boardFilters {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}
.dshkpiq-boardFilters .dshkpiq-field {
  min-width: 168px;
}
.dshkpiq-sens {
  display: inline-flex;
  gap: 4px;
  padding: 2px;
  border: 1px solid var(--kpiq-line);
  border-radius: 999px;
  background: var(--dsw-alias-bg-base);
}
.dshkpiq-sensBtn {
  border: 0;
  background: transparent;
  color: var(--kpiq-muted);
  font: inherit;
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 999px;
  cursor: pointer;
}
.dshkpiq-sensBtn:hover {
  background: var(--kpiq-hover);
  color: var(--kpiq-ink);
}
.dshkpiq-sensBtn:focus-visible {
  outline: 2px solid var(--kpiq-amber);
  outline-offset: 2px;
}
.dshkpiq-sensBtnActive {
  background: var(--kpiq-amber);
  color: var(--kpiq-amber-ink);
  font-weight: 700;
}
.dshkpiq-boardGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
  margin-top: 16px;
}
.dshkpiq-board {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px;
  border: 1px solid var(--kpiq-line);
  border-radius: var(--kpiq-radius);
  background: var(--dsw-alias-bg-base);
  box-shadow: var(--kpiq-shadow);
}
/* 状态靠左侧色条表达，文字仍是主文字色，避免把低对比的绿/红当正文。 */
.dshkpiq-boardWorsening {
  border-left: 3px solid var(--kpiq-bad);
}
.dshkpiq-boardImproving {
  border-left: 3px solid var(--kpiq-good);
}
.dshkpiq-boardHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.dshkpiq-boardTitle {
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
}
.dshkpiq-boardUnit {
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
  font-weight: 400;
}
.dshkpiq-verdict {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 1px solid var(--kpiq-line2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}
.dshkpiq-verdictWorsening {
  color: var(--kpiq-bad);
  border-color: color-mix(in srgb, var(--kpiq-bad) 42%, transparent);
  background: color-mix(in srgb, var(--kpiq-bad) 12%, transparent);
}
.dshkpiq-verdictImproving {
  color: var(--kpiq-good);
  border-color: color-mix(in srgb, var(--kpiq-good) 42%, transparent);
  background: color-mix(in srgb, var(--kpiq-good) 12%, transparent);
}
.dshkpiq-verdictFlat {
  color: var(--kpiq-muted);
}
.dshkpiq-chart {
  position: relative;
  width: 100%;
}
.dshkpiq-chart svg {
  display: block;
  width: 100%;
  height: auto;
}
.dshkpiq-chartGrid line {
  stroke: var(--kpiq-line);
  stroke-width: 1;
}
.dshkpiq-chartGrid text {
  fill: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 11px;
}
/* 地市柱的颜色由图表内联给出（每个地市一种，见 CITY_COLOR_SLOTS），
   这里只控制不透明度：实心柱太抢眼，叠在同一天的组里会糊成一片。 */
.dshkpiq-bar {
  opacity: 0.82;
}
.dshkpiq-barWorst {
  opacity: 1;
  stroke: var(--kpiq-bad);
  stroke-width: 1.5px;
}
.dshkpiq-barBest {
  opacity: 1;
  stroke: var(--kpiq-good);
  stroke-width: 1.5px;
}
.dshkpiq-barOverall {
  fill: var(--kpiq-amber);
  opacity: 0.95;
}
.dshkpiq-barLabel {
  fill: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 9.5px;
}
.dshkpiq-barLabelStrong {
  fill: var(--kpiq-ink);
  font-weight: 600;
}
.dshkpiq-chartEmpty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  border: 1px dashed var(--kpiq-line2);
  border-radius: var(--kpiq-radius-sm);
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
}
.dshkpiq-legend {
  display: flex;
  align-items: center;
  gap: 4px 12px;
  flex-wrap: wrap;
  color: var(--kpiq-muted);
  font-size: 12px;
}
.dshkpiq-legendItem {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
/* 图例的引导词，压低存在感，只用来点明「下面的色块是地市」 */
.dshkpiq-legendLabel {
  font-family: var(--kpiq-mono);
  font-size: 11px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--kpiq-muted);
  opacity: 0.75;
}
.dshkpiq-swatch {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 2px;
  background: currentColor;
}
/* 地市图例色块：实心方块，颜色直接来自柱子的 fill */
.dshkpiq-legendSwatch {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 2px;
  flex: 0 0 auto;
}
.dshkpiq-boardSummary {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dshkpiq-pill {
  padding: 2px 8px;
  border: 1px solid var(--kpiq-line);
  border-radius: 999px;
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
}
.dshkpiq-pillBad {
  color: var(--kpiq-bad);
  border-color: color-mix(in srgb, var(--kpiq-bad) 42%, transparent);
}
.dshkpiq-pillGood {
  color: var(--kpiq-good);
  border-color: color-mix(in srgb, var(--kpiq-good) 42%, transparent);
}
.dshkpiq-boardFoot {
  color: var(--kpiq-muted);
  font-family: var(--kpiq-mono);
  font-size: 12px;
  line-height: 1.6;
}
.dshkpiq-dirBtn {
  margin-top: 4px;
  display: inline-block;
  background: none;
  cursor: pointer;
  font-family: var(--kpiq-mono);
  font-size: 12px;
}
.dshkpiq-dirBtn:hover {
  background: var(--kpiq-hover);
  color: var(--kpiq-ink);
}
.dshkpiq-dirBtn:focus-visible {
  outline: 2px solid var(--kpiq-amber);
  outline-offset: 2px;
}

/* ---------------------------------------------------------------- 动效偏好 */
@media (prefers-reduced-motion: reduce) {
  .dshkpiq-root * {
    transition: none !important;
    animation: none !important;
  }
}

/* ---------------------------------------------------------------- 窄屏 */
@media (max-width: 860px) {
  .dshkpiq-head {
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
  }
  .dshkpiq-body,
  .dshkpiq-head,
  .dshkpiq-tabs {
    padding-left: 12px;
    padding-right: 12px;
  }
  .dshkpiq-split {
    grid-template-columns: 1fr;
  }
  .dshkpiq-rail {
    border-right: 0;
    border-bottom: 1px solid var(--kpiq-line);
  }
}

`;

    /* ------------------------------------------------------------- components */

    function Spinner() {
      return h('span', { className: 'dshkpiq-dim' }, '查询中…');
    }

    function Banner({ kind, children, onClose }) {
      if (!children) return null;
      const className = kind === 'error' ? 'dshkpiq-error' : kind === 'warn' ? 'dshkpiq-warn' : 'dshkpiq-notice';
      return h(
        'div',
        { className: `dshkpiq-banner ${className}`, role: kind === 'error' ? 'alert' : 'status' },
        h('span', null, children),
        onClose
          ? h('span', { className: 'dshkpiq-chipX', style: { marginLeft: 10 }, onClick: onClose }, '✕')
          : null,
      );
    }

    function MultiSelect(props) {
      const {
        label,
        options,
        value,
        onChange,
        placeholder,
        searchable,
        onSearch,
        searching,
        hint,
        bulk,
        bulkInput,
        onBulkAdd,
        disabled,
      } = props;
      const [open, setOpen] = useState(false);
      const [term, setTerm] = useState('');
      const [bulkText, setBulkText] = useState('');
      const boxRef = useRef(null);

      useEffect(() => {
        if (!open) return undefined;
        const handler = (event) => {
          if (boxRef.current && !boxRef.current.contains(event.target)) setOpen(false);
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
      }, [open]);

      const items = Array.isArray(options) ? options : [];
      const visible = searchable && onSearch
        ? items
        : items.filter((item) => !term || String(item).toLowerCase().indexOf(term.toLowerCase()) !== -1);
      const selected = Array.isArray(value) ? value : [];

      const toggle = (item) => {
        const exists = selected.some((entry) => String(entry) === String(item));
        onChange(exists ? selected.filter((entry) => String(entry) !== String(item)) : selected.concat([item]));
      };

      const chips = selected.slice(0, 2).map((item) =>
        h(
          'span',
          { className: 'dshkpiq-chip', key: `chip-${item}` },
          h('span', { className: 'dshkpiq-chipText', title: String(item) }, String(item)),
          h(
            'span',
            {
              className: 'dshkpiq-chipX',
              onClick: (event) => {
                event.stopPropagation();
                onChange(selected.filter((entry) => String(entry) !== String(item)));
              },
            },
            '✕',
          ),
        ),
      );
      if (selected.length > 2) chips.push(h('span', { className: 'dshkpiq-chip', key: 'more' }, `+${selected.length - 2}`));

      return h(
        'div',
        { className: 'dshkpiq-field dshkpiq-fieldWide' },
        h('span', { className: 'dshkpiq-label' }, label),
        h(
          'div',
          { className: `dshkpiq-ms${disabled ? ' dshkpiq-msDisabled' : ''}`, ref: boxRef },
          h(
            'div',
            { className: 'dshkpiq-msControl', onClick: () => (disabled ? undefined : setOpen((value_) => !value_)) },
            chips.length ? chips : h('span', { className: 'dshkpiq-msPlaceholder' }, placeholder || '不限'),
          ),
          open && !disabled
            ? h(
                'div',
                { className: 'dshkpiq-msPop' },
                searchable
                  ? h('input', {
                      className: 'dshkpiq-input',
                      style: { width: '100%', boxSizing: 'border-box', marginBottom: 6 },
                      placeholder: hint || '输入以搜索',
                      value: term,
                      onChange: (event) => {
                        setTerm(event.target.value);
                        if (onSearch) onSearch(event.target.value);
                      },
                      onClick: (event) => event.stopPropagation(),
                    })
                  : null,
                bulkInput
                  ? h(
                      'div',
                      { className: 'dshkpiq-msBulk' },
                      h('input', {
                        className: 'dshkpiq-input',
                        style: { flex: '1 1 auto', minWidth: 0 },
                        placeholder: '粘贴小区名，用逗号分隔',
                        value: bulkText,
                        onChange: (event) => setBulkText(event.target.value),
                        onClick: (event) => event.stopPropagation(),
                        onKeyDown: (event) => {
                          if (event.key !== 'Enter') return;
                          event.preventDefault();
                          const names = splitCellList(bulkText);
                          if (!names.length) return;
                          if (onBulkAdd) onBulkAdd(names);
                          else onChange(selected.concat(names.filter((n) => !selected.some((e) => String(e) === n))));
                          setBulkText('');
                        },
                      }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshkpiq-msBulkBtn',
                          onClick: () => {
                            const names = splitCellList(bulkText);
                            if (!names.length) return;
                            if (onBulkAdd) onBulkAdd(names);
                            else onChange(selected.concat(names.filter((n) => !selected.some((e) => String(e) === n))));
                            setBulkText('');
                          },
                        },
                        '添加',
                      ),
                    )
                  : null,
                searching ? h('div', { className: 'dshkpiq-msHint' }, '搜索中…') : null,
                bulk
                  ? h(
                      'div',
                      { className: 'dshkpiq-msBulk' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshkpiq-msBulkBtn',
                          onClick: () => {
                            // 全选只作用于当前可见项：搜索时不会把看不见的项也一起选上
                            const merged = selected.slice();
                            for (const item of visible) {
                              if (!merged.some((entry) => String(entry) === String(item))) merged.push(item);
                            }
                            onChange(merged);
                          },
                        },
                        `全选${term ? `（当前 ${visible.length} 项）` : ''}`,
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshkpiq-msBulkBtn',
                          onClick: () => {
                            // 反选 = 可见项取反，可见范围之外的已选项原样保留
                            const scope = new Set(visible.map((item) => String(item)));
                            const inverted = visible.filter((item) => !selected.some((entry) => String(entry) === String(item)));
                            const kept = selected.filter((entry) => !scope.has(String(entry)));
                            onChange(kept.concat(inverted));
                          },
                        },
                        '反选',
                      ),
                      h('span', { className: 'dshkpiq-grow' }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshkpiq-msBulkBtn',
                          onClick: () => {
                            const scope = new Set(visible.map((item) => String(item)));
                            onChange(selected.filter((entry) => !scope.has(String(entry))));
                          },
                        },
                        '清空',
                      ),
                    )
                  : null,
                visible.length
                  ? visible.map((item) =>
                      h(
                        'label',
                        { className: 'dshkpiq-msOpt', key: `opt-${item}` },
                        h('input', {
                          type: 'checkbox',
                          checked: selected.some((entry) => String(entry) === String(item)),
                          onChange: () => toggle(item),
                        }),
                        h('span', { className: 'dshkpiq-msOptText', title: String(item) }, String(item)),
                      ),
                    )
                  : h('div', { className: 'dshkpiq-msHint' }, searchable && !term ? (hint || '输入至少 2 个字符') : '无匹配项'),
                selected.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-msHint', style: { borderTop: '1px solid var(--dsw-alias-border-l1)', marginTop: 4 } },
                      h('span', { className: 'dshkpiq-chipX', onClick: () => onChange([]) }, '清空已选'),
                    )
                  : null,
              )
            : null,
        ),
      );
    }

    function Modal({ title, onClose, children, footer }) {
      useEffect(() => {
        const handler = (event) => {
          if (event.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
      }, [onClose]);
      return h(
        'div',
        { className: 'dshkpiq-mask', onClick: onClose },
        h(
          'div',
          { className: 'dshkpiq-modal', onClick: (event) => event.stopPropagation() },
          h(
            'div',
            { className: 'dshkpiq-modalHead' },
            h('span', null, title),
            h('span', { className: 'dshkpiq-chipX', onClick: onClose }, '✕'),
          ),
          h('div', { className: 'dshkpiq-modalBody' }, children),
          footer ? h('div', { className: 'dshkpiq-modalFoot' }, footer) : null,
        ),
      );
    }

    /* --------------------------------------------------------- query controls */

    function FiltersRow(props) {
      const { draft, setDraft, meta, cities, subnets, cellOptions, cellSearching, onCellSearch } = props;

      const setField = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
      const grainInfo = GRAINS.find((grain) => grain.id === draft.grain) || GRAINS[0];
      // Which filters the chosen grain can actually apply. Both roll-up grains read
      // RAW detail rows, so hours stay usable; only the coarse day grain ignores them.
      const supportsHours = grainInfo.id !== 'day';
      const supportsQuarters = grainInfo.id === 'quarter' || grainInfo.id === 'quarterSpan';

      return h(
        'div',
        { className: 'dshkpiq-pane' },
        h(
          'div',
          { className: 'dshkpiq-row' },
          h(MultiSelect, {
            label: '地市',
            options: cities,
            value: draft.cities,
            onChange: (value) => setField('cities', value),
            placeholder: '全部地市',
            searchable: false,
          }),
          h(MultiSelect, {
            label: '子网',
            options: subnets,
            value: draft.subnets,
            onChange: (value) => setField('subnets', value),
            placeholder: '全部子网',
            searchable: false,
          }),
          h(MultiSelect, {
            label: `小区（最多 ${MAX_CELLS} 个）`,
            options: cellOptions,
            value: draft.cells,
            onChange: (value) => setField('cells', value.slice(0, MAX_CELLS)),
            placeholder: '全部小区',
            searchable: true,
            onSearch: onCellSearch,
            searching: cellSearching,
            hint: '如 WXEAFL33',
            // Pasting a comma-separated list is the fastest way to query a known
            // set of cells; the browser-side search only finds prefixes.
            bulkInput: true,
            onBulkAdd: (names) => {
              const merged = draft.cells.slice();
              for (const name of names) {
                if (!merged.some((entry) => String(entry).toUpperCase() === name.toUpperCase())) merged.push(name);
              }
              setField('cells', merged.slice(0, MAX_CELLS));
            },
          }),
          h(MultiSelect, {
            label: '频段',
            options: (meta && meta.bands) || ['L1800', 'L900', 'L2100'],
            value: draft.bands,
            onChange: (value) => setField('bands', value),
            placeholder: '全部频段',
            searchable: false,
          }),
        ),
        h(
          'div',
          { className: 'dshkpiq-row' },
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '时间维度'),
            h(
              'select',
              {
                className: 'dshkpiq-select',
                value: draft.grain,
                onChange: (event) => {
                  const next = event.target.value;
                  const nextInfo = GRAINS.find((grain) => grain.id === next) || GRAINS[0];
                  const nextQuarters = nextInfo.id === 'quarter' || nextInfo.id === 'quarterSpan';
                  const nextHours = nextInfo.id !== 'day';
                  setDraft((current) => ({
                    ...current,
                    grain: next,
                    // Keep whatever selections remain valid for the new grain so
                    // switching between 小时 / 多小时汇总 does not wipe the hours.
                    hours: nextHours ? current.hours : [],
                    quarters: nextQuarters ? current.quarters : [],
                  }));
                },
              },
              GRAINS.map((grain) => h('option', { key: grain.id, value: grain.id }, grain.label)),
            ),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '开始日期'),
            h('input', {
              className: 'dshkpiq-input',
              type: 'date',
              value: draft.from,
              onChange: (event) => setField('from', event.target.value),
            }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '结束日期'),
            h('input', {
              className: 'dshkpiq-input',
              type: 'date',
              value: draft.to,
              onChange: (event) => setField('to', event.target.value),
            }),
          ),
          h(MultiSelect, {
            label: '小时（可多选）',
            options: HOURS.map((hour) => `${pad2(hour)} 时`),
            value: draft.hours.map((hour) => `${pad2(hour)} 时`),
            onChange: (labels) =>
              setField(
                'hours',
                labels
                  .map((text) => Number(String(text).replace(/[^0-9]/g, '')))
                  .filter((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23)
                  .sort((a, b) => a - b),
              ),
            placeholder: supportsHours ? '全部小时' : '仅天维度可用',
            searchable: false,
            bulk: true,
            disabled: !supportsHours,
          }),
          h(MultiSelect, {
            label: '15分钟（可多选）',
            options: QUARTERS.map((quarter) => `:${pad2(quarter)}`),
            value: draft.quarters.map((quarter) => `:${pad2(quarter)}`),
            onChange: (labels) =>
              setField(
                'quarters',
                labels
                  .map((text) => Number(String(text).replace(/[^0-9]/g, '')))
                  .filter((quarter) => [0, 15, 30, 45].includes(quarter))
                  .sort((a, b) => a - b),
              ),
            placeholder: supportsQuarters ? '全部时段' : '仅15分钟维度可用',
            searchable: false,
            bulk: true,
            disabled: !supportsQuarters,
          }),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '统计维度'),
            h(
              'select',
              {
                className: 'dshkpiq-select',
                value: draft.dimension,
                onChange: (event) => setField('dimension', event.target.value),
              },
              DIMENSIONS.map((dimension) => h('option', { key: dimension.id, value: dimension.id }, dimension.label)),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-dim', style: { fontSize: 11 } },
          `当前维度最多可查 ${grainInfo.maxDays} 天；` +
            (grainInfo.id === 'day'
              ? '天维度用 _DAY 汇总表。'
              : grainInfo.id === 'hourSpan'
                ? '多小时汇总会把所选小时合并成每天一行，读 _RAW 明细表。'
                : grainInfo.id === 'quarterSpan'
                  ? '15分钟汇总会把所选时段合并成每小时一行，读 _RAW 明细表。'
                  : '小时与 15 分钟读 _RAW 明细表。'),
        ),
      );
    }

    function ResultTable({ result }) {
      if (!result) return null;
      const keys = Array.isArray(result.keys) ? result.keys : [];
      const kpis = Array.isArray(result.kpis) ? result.kpis : [];
      const rows = Array.isArray(result.rows) ? result.rows : [];
      const keyColumns = keys.length
        ? keys
        : ['DATE_ID', 'HOUR_ID', 'MIN_ID', 'DIM_CITY', 'DIM_SUBNET', 'DIM_CELL', 'DIM_ERBS'].filter(
            (column) => rows.length && Object.prototype.hasOwnProperty.call(rows[0], column),
          );
      if (!rows.length) {
        return h('div', { className: 'dshkpiq-empty' }, '暂无数据');
      }
      return h(
        'div',
        { className: 'dshkpiq-tableWrap' },
        h(
          'table',
          { className: 'dshkpiq-table' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              keyColumns.map((column) =>
                h('th', { key: `k-${column}`, className: 'dshkpiq-key' }, keyLabel(column)),
              ),
              kpis.map((kpi) =>
                h('th', { key: `v-${kpi.name}`, title: kpi.expression || '' }, kpi.unit ? `${kpi.name}(${kpi.unit})` : kpi.name),
              ),
            ),
          ),
          h(
            'tbody',
            null,
            rows.map((row, index) =>
              h(
                'tr',
                { key: `row-${index}` },
                keyColumns.map((column) => h('td', { key: `${column}-${index}`, className: 'dshkpiq-key' }, String(row[column] ?? ''))),
                kpis.map((kpi) => {
                  const value = row[kpi.name];
                  return h(
                    'td',
                    { key: `${kpi.name}-${index}`, title: value === null ? '无数据' : String(value) },
                    fmtNumber(value, kpi),
                  );
                }),
              ),
            ),
          ),
        ),
      );
    }

    /* ------------------------------------------------------------- query tab */

    function QueryTab(props) {
      const { draft, setDraft, meta, kpis, onNotice, onError } = props;
      const [cities, setCities] = useState([]);
      const [subnets, setSubnets] = useState([]);
      const [cellOptions, setCellOptions] = useState([]);
      const [cellSearching, setCellSearching] = useState(false);
      const [result, setResult] = useState(null);
      const [offset, setOffset] = useState(0);
      const [busy, setBusy] = useState(false);
      const [preview, setPreview] = useState(null);
      const [availability, setAvailability] = useState(null);
      const [jobs, setJobs] = useState([]);
      const cellTimer = useRef(null);
      const mounted = useRef(true);

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          if (cellTimer.current) window.clearTimeout(cellTimer.current);
        };
      }, []);

      const loadDimensions = useCallback(async () => {
        try {
          const query = `?from=${encodeURIComponent(draft.from)}&to=${encodeURIComponent(draft.to)}`;
          const [cityPayload, subnetPayload] = await Promise.all([
            requestJson(`/cities${query}`),
            requestJson(`/subnets${query}`),
          ]);
          if (!mounted.current) return;
          setCities(cityPayload.cities || []);
          setSubnets(subnetPayload.subnets || []);
        } catch (error) {
          if (mounted.current) onError(error.message);
        }
      }, [draft.from, draft.to, onError]);

      useEffect(() => {
        loadDimensions();
      }, [loadDimensions]);

      useEffect(() => {
        let cancelled = false;
        (async () => {
          try {
            const payload = await requestJson(
              `/availability?from=${encodeURIComponent(draft.from)}&to=${encodeURIComponent(draft.to)}`,
            );
            if (!cancelled) setAvailability(payload.families || []);
          } catch {
            if (!cancelled) setAvailability(null);
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [draft.from, draft.to]);

      const refreshJobs = useCallback(async () => {
        try {
          const payload = await requestJson('/jobs');
          if (mounted.current) setJobs(payload.jobs || []);
        } catch {
          /* a missing job list is not worth an error banner */
        }
      }, []);

      useEffect(() => {
        refreshJobs();
      }, [refreshJobs]);

      const searchCells = useCallback((term) => {
        if (cellTimer.current) window.clearTimeout(cellTimer.current);
        if (!term || term.length < 2) {
          setCellOptions([]);
          return;
        }
        setCellSearching(true);
        cellTimer.current = window.setTimeout(async () => {
          try {
            const band = draft.bands.length === 1 ? `&band=${encodeURIComponent(draft.bands[0])}` : '';
            const payload = await requestJson(`/cells?prefix=${encodeURIComponent(term)}&limit=200${band}`);
            if (mounted.current) setCellOptions(payload.cells || []);
          } catch (error) {
            if (mounted.current) onError(error.message);
          } finally {
            if (mounted.current) setCellSearching(false);
          }
        }, 300);
      }, [draft.bands, onError]);

      const buildBody = useCallback(
        (extra) => ({
          grain: draft.grain,
          dimension: draft.dimension,
          filters: {
            from: draft.from,
            to: draft.to,
            cities: draft.cities,
            subnets: draft.subnets,
            cells: draft.cells,
            bands: draft.bands,
            hours: draft.hours,
            quarters: draft.quarters,
          },
          kpiIds: draft.kpiIds,
          ...(extra || {}),
        }),
        [draft],
      );

      const runQuery = useCallback(
        async (nextOffset) => {
          if (!draft.kpiIds.length) {
            onError('请至少选择一个指标');
            return;
          }
          setBusy(true);
          onError(null);
          try {
            const body = buildBody({ page: { offset: nextOffset || 0, limit: PAGE_SIZE } });
            const payload = await postJson('/query', body);
            if (!mounted.current) return;
            setResult(payload);
            setOffset(nextOffset || 0);
          } catch (error) {
            if (mounted.current) {
              setResult(null);
              onError(error.message);
            }
          } finally {
            if (mounted.current) setBusy(false);
          }
        },
        [buildBody, draft.kpiIds.length, onError],
      );

      const cancelQuery = useCallback(async () => {
        try {
          const payload = await postJson('/cancel', {});
          onNotice(payload.killed ? '已终止数据库会话' : '当前没有正在执行的查询');
        } catch (error) {
          onError(error.message);
        }
      }, [onError, onNotice]);

      const showPreview = useCallback(async () => {
        try {
          const payload = await postJson('/preview', buildBody());
          setPreview(payload);
        } catch (error) {
          onError(error.message);
        }
      }, [buildBody, onError]);

      const exportResult = useCallback(
        async (format) => {
          try {
            const payload = await downloadPost(
              '/export',
              buildBody({ format }),
              `KPI查询_${draft.from}_${draft.to}_${stamp()}.${format}`,
              (job) => {
                onNotice(`导出任务已排队（${job.rows} 行），完成后可在下方“导出任务”中下载`);
                refreshJobs();
              },
            );
            if (payload.downloaded) onNotice('导出完成');
          } catch (error) {
            onError(error.message);
          }
        },
        [buildBody, draft.from, draft.to, onError, onNotice, refreshJobs],
      );

      const activeKpis = kpis.filter((kpi) => kpi.enabled);
      const total = result ? Number(result.total || 0) : 0;
      const pageCount = total ? Math.ceil(total / PAGE_SIZE) : 1;
      const pageIndex = Math.floor(offset / PAGE_SIZE) + 1;

      return h(
        'div',
        { className: 'dshkpiq-pane' },
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h('div', { className: 'dshkpiq-panelHead' }, h('span', null, '查询条件')),
          h(
            'div',
            { className: 'dshkpiq-panelBody' },
            h(FiltersRow, {
              draft,
              setDraft,
              meta,
              cities,
              subnets,
              cellOptions,
              cellSearching,
              onCellSearch: searchCells,
            }),
            h(
              'div',
              { style: { marginTop: 12 } },
              h(MultiSelect, {
                label: `指标（已选 ${draft.kpiIds.length} / 共 ${activeKpis.length}）`,
                options: activeKpis.map((kpi) => kpi.name),
                value: draft.kpiIds
                  .map((id) => (kpis.find((kpi) => kpi.id === id) || {}).name)
                  .filter(Boolean),
                onChange: (names) => {
                  const byName = new Map(activeKpis.map((kpi) => [kpi.name, kpi.id]));
                  setDraft((current) => ({
                    ...current,
                    kpiIds: names.map((name) => byName.get(name)).filter((id) => id !== undefined),
                  }));
                },
                placeholder: '选择一个或多个指标',
                searchable: true,
                hint: '输入指标名筛选',
                bulk: true,
              }),
            ),
            h(
              'div',
              { className: 'dshkpiq-actions', style: { marginTop: 12 } },
              h(
                'button',
                { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: () => runQuery(0), disabled: busy },
                busy ? '查询中…' : '查询',
              ),
              h('button', { className: 'dshkpiq-btn', onClick: cancelQuery }, '停止'),
              h(
                'button',
                { className: 'dshkpiq-btn', onClick: () => exportResult('xlsx'), disabled: busy || !result },
                '导出 XLSX',
              ),
              h(
                'button',
                { className: 'dshkpiq-btn', onClick: () => exportResult('csv'), disabled: busy || !result },
                '导出 CSV',
              ),
              h('button', { className: 'dshkpiq-btn', onClick: showPreview }, '查看 SQL'),
              availability && availability.length
                ? h(
                    'span',
                    { className: 'dshkpiq-dim' },
                    `最早可用：${availability.map((item) => `${item.table}=${item.min || '—'}`).join('，')}`,
                  )
                : null,
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h(
            'div',
            { className: 'dshkpiq-panelHead' },
            h(
              'span',
              null,
              result
                ? `查询结果（共 ${total} 行，耗时 ${result.elapsedMs ?? 0} ms${result.truncated ? '，已截断' : ''}）`
                : '查询结果',
            ),
            result && total
              ? h(
                  'div',
                  { className: 'dshkpiq-pager' },
                  h(
                    'button',
                    {
                      className: 'dshkpiq-btn',
                      disabled: offset <= 0 || busy,
                      onClick: () => runQuery(Math.max(0, offset - PAGE_SIZE)),
                    },
                    '上一页',
                  ),
                  h('span', null, `${pageIndex} / ${pageCount}`),
                  h(
                    'button',
                    {
                      className: 'dshkpiq-btn',
                      disabled: offset + PAGE_SIZE >= total || busy,
                      onClick: () => runQuery(offset + PAGE_SIZE),
                    },
                    '下一页',
                  ),
                )
              : null,
          ),
          h('div', { className: 'dshkpiq-panelBody' }, h(ResultTable, { result })),
        ),
        jobs.length
          ? h(
              'div',
              { className: 'dshkpiq-panel' },
              h('div', { className: 'dshkpiq-panelHead' }, h('span', null, '导出任务')),
              h(
                'div',
                { className: 'dshkpiq-panelBody dshkpiq-list' },
                jobs.map((job) =>
                  h(
                    'div',
                    { className: 'dshkpiq-listRow', key: job.id },
                    h('span', { className: 'dshkpiq-grow' }, `${job.filename}（${job.rows} 行）`),
                    h(
                      'button',
                      {
                        className: 'dshkpiq-btn',
                        onClick: () => downloadBinary(`/download/${encodeURIComponent(job.id)}`, job.filename).catch((error) => onError(error.message)),
                      },
                      '下载',
                    ),
                  ),
                ),
              ),
            )
          : null,
        preview
          ? h(
              Modal,
              { title: '生成的 SQL', onClose: () => setPreview(null) },
              h('div', { className: 'dshkpiq-meta' }, h('span', null, `计数器：${(preview.counters || []).map((c) => c.name).join('、')}`),
                h('span', null, `所属表族：${(preview.families || []).join(' + ')}`)),
              h('pre', { className: 'dshkpiq-pre' }, preview.sql || ''),
              h('pre', { className: 'dshkpiq-pre' }, preview.countSql || ''),
            )
          : null,
      );
    }

    /* ---------------------------------------------------------- template tab */

    function TemplateTab(props) {
      const { groups, templates, reload, draft, setDraft, kpis, onNotice, onError, onApply } = props;
      const [selected, setSelected] = useState(null);
      const [name, setName] = useState('');
      const [groupId, setGroupId] = useState(null);
      const [newGroup, setNewGroup] = useState('');
      const [busy, setBusy] = useState(false);
      // null = 跟随当前模板（或查询页草稿）；数组 = 用户在本页手工编辑过的指标集合
      const [kpiSel, setKpiSel] = useState(null);

      const activeGroups = Array.isArray(groups) ? groups : [];
      const activeTemplates = Array.isArray(templates) ? templates : [];
      const current = activeTemplates.find((template) => template.id === selected) || null;

      useEffect(() => {
        if (groupId === null && activeGroups.length) setGroupId(activeGroups[0].id);
      }, [activeGroups, groupId]);

      const kpiNames = (ids) =>
        (ids || [])
          .map((id) => (kpis.find((kpi) => kpi.id === id) || {}).name)
          .filter(Boolean);

      // 模板页自己的指标集合：手工编辑过就用 kpiSel，否则沿用所选模板 / 查询页草稿
      const kpiIds = Array.isArray(kpiSel)
        ? kpiSel
        : ((current ? current.kpiIds : draft.kpiIds) || []).filter((id) => kpis.some((kpi) => kpi.id === id));
      const kpiOptions = kpis.map((kpi) => kpi.name);
      const kpiValue = kpiNames(kpiIds);
      const setKpiByNames = (names) => {
        const byName = new Map(kpis.map((kpi) => [kpi.name, kpi.id]));
        setKpiSel(names.map((entry) => byName.get(entry)).filter((id) => id !== undefined));
      };

      const save = async () => {
        if (!name.trim()) {
          onError('请填写模板名称');
          return;
        }
        if (!kpiIds.length) {
          onError('请至少选择一个指标');
          return;
        }
        setBusy(true);
        onError(null);
        try {
          const saved = await postJson('/template/save', {
            id: current ? current.id : undefined,
            groupId: groupId ?? (activeGroups[0] || {}).id ?? null,
            name: name.trim(),
            dimension: draft.dimension,
            filters: {
              from: draft.from,
              to: draft.to,
              cities: draft.cities,
              subnets: draft.subnets,
              cells: draft.cells,
              bands: draft.bands,
              hours: draft.hours,
              quarters: draft.quarters,
            },
            time: { grain: draft.grain },
            kpiIds,
            kpiNames: kpiNames(kpiIds),
          });
          onNotice(current ? '模板已更新' : '模板已保存');
          setName('');
          setKpiSel(null);
          if (saved && saved.template && saved.template.id !== undefined) setSelected(saved.template.id);
          await reload();
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      const remove = async (template) => {
        if (!window.confirm(`确定删除模板「${template.name}」？`)) return;
        try {
          await postJson('/template/delete', { id: template.id });
          onNotice('模板已删除');
          if (selected === template.id) setSelected(null);
          await reload();
        } catch (error) {
          onError(error.message);
        }
      };

      const addGroup = async () => {
        if (!newGroup.trim()) return;
        try {
          await postJson('/group/save', { name: newGroup.trim() });
          onNotice('分组已创建');
          setNewGroup('');
          await reload();
        } catch (error) {
          onError(error.message);
        }
      };

      const removeGroup = async (group) => {
        if (!window.confirm(`确定删除分组「${group.name}」及其下模板？`)) return;
        try {
          await postJson('/group/delete', { id: group.id });
          onNotice('分组已删除');
          await reload();
        } catch (error) {
          onError(error.message);
        }
      };

      const exportAll = async () => {
        try {
          const payload = await requestJson('/template/export');
          const text = JSON.stringify(payload.payload ?? payload, null, 2);
          saveBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), `KPI模板_${stamp()}.json`);
          onNotice('模板已导出');
        } catch (error) {
          onError(error.message);
        }
      };

      const importAll = async (file) => {
        try {
          const payload = await readFilePayload(file);
          if (payload.format !== 'json') {
            onError('模板导入仅支持 JSON 文件');
            return;
          }
          const parsed = JSON.parse(payload.data);
          const response = await postJson('/template/import', { payload: parsed, replace: false });
          onNotice(`模板导入完成：${response.imported ?? 0} 个`);
          await reload();
        } catch (error) {
          onError(error.message);
        }
      };

      const applyToQuery = (template) => {
        const filters = template.filters || {};
        const time = template.time || {};
        setDraft((currentDraft) => ({
          ...currentDraft,
          grain: time.grain || currentDraft.grain,
          dimension: template.dimension || currentDraft.dimension,
          from: filters.from || currentDraft.from,
          to: filters.to || currentDraft.to,
          cities: filters.cities || [],
          subnets: filters.subnets || [],
          cells: filters.cells || [],
          bands: filters.bands || [],
          hours: filters.hours || [],
          quarters: filters.quarters || [],
          kpiIds: template.kpiIds || [],
        }));
        onApply();
        onNotice(`已套用模板「${template.name}」`);
      };

      return h(
        'div',
        { className: 'dshkpiq-split' },
        h(
          'div',
          { className: 'dshkpiq-rail' },
          h(
            'div',
            { className: 'dshkpiq-actions', style: { marginBottom: 10 } },
            h('input', {
              className: 'dshkpiq-input',
              style: { flex: 1, minWidth: 0 },
              placeholder: '新分组名',
              value: newGroup,
              onChange: (event) => setNewGroup(event.target.value),
            }),
            h('button', { className: 'dshkpiq-btn', onClick: addGroup }, '新建'),
          ),
          activeGroups.length
            ? activeGroups.map((group) =>
                h(
                  'div',
                  { className: 'dshkpiq-railGroup', key: group.id },
                  h(
                    'div',
                    { className: 'dshkpiq-railHead' },
                    h('span', null, group.name),
                    h('span', { className: 'dshkpiq-chipX', onClick: () => removeGroup(group) }, '✕'),
                  ),
                  activeTemplates.filter((template) => template.groupId === group.id).length
                    ? activeTemplates
                        .filter((template) => template.groupId === group.id)
                        .map((template) =>
                          h(
                            'div',
                            {
                              key: template.id,
                              className: `dshkpiq-railItem ${selected === template.id ? 'dshkpiq-railItemActive' : ''}`,
                              onClick: () => {
                                setSelected(template.id);
                                setName(template.name);
                                setKpiSel(null);
                              },
                              onDoubleClick: () => applyToQuery(template),
                            },
                            h('span', { className: 'dshkpiq-grow dshkpiq-name' }, template.name),
                          ),
                        )
                    : h('div', { className: 'dshkpiq-msHint' }, '（空）'),
                ),
              )
            : h('div', { className: 'dshkpiq-msHint' }, '还没有分组'),
          activeTemplates.filter((template) => !activeGroups.some((group) => group.id === template.groupId)).length
            ? h(
                'div',
                { className: 'dshkpiq-railGroup' },
                h('div', { className: 'dshkpiq-railHead' }, h('span', null, '未分组')),
                activeTemplates
                  .filter((template) => !activeGroups.some((group) => group.id === template.groupId))
                  .map((template) =>
                    h(
                      'div',
                      {
                        key: template.id,
                        className: `dshkpiq-railItem ${selected === template.id ? 'dshkpiq-railItemActive' : ''}`,
                        onClick: () => {
                          setSelected(template.id);
                          setName(template.name);
                        },
                      },
                      h('span', { className: 'dshkpiq-grow dshkpiq-name' }, template.name),
                    ),
                  ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'dshkpiq-main dshkpiq-pane' },
          h(
            'div',
            { className: 'dshkpiq-card' },
            h('div', { className: 'dshkpiq-name' }, current ? current.name : '新建模板'),
            h(
              'div',
              { className: 'dshkpiq-meta' },
              h('span', null, `维度：${(DIMENSIONS.find((item) => item.id === (current ? current.dimension : draft.dimension)) || {}).label || '—'}`),
              h('span', null, `时间：${(GRAINS.find((item) => item.id === ((current && current.time) || {}).grain) || {}).label || '—'}`),
              h('span', null, `指标：${kpiValue.join('、') || '—'}`),
            ),
            h(
              'div',
              { className: 'dshkpiq-field' },
              h(MultiSelect, {
                label: `指标（已选 ${kpiIds.length} / 共 ${kpiOptions.length}）`,
                options: kpiOptions,
                value: kpiValue,
                onChange: setKpiByNames,
                searchable: true,
                hint: '输入指标名筛选',
                bulk: true,
                placeholder: '选择要保存进模板的指标',
              }),
            ),
            h(
              'div',
              { className: 'dshkpiq-grid2' },
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '模板名称'),
                h('input', {
                  className: 'dshkpiq-input',
                  value: name,
                  placeholder: current ? current.name : '如 FDD接入_TZ',
                  onChange: (event) => setName(event.target.value),
                }),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '所属分组'),
                h(
                  'select',
                  {
                    className: 'dshkpiq-select',
                    value: groupId ?? '',
                    onChange: (event) => setGroupId(Number(event.target.value)),
                  },
                  activeGroups.map((group) => h('option', { key: group.id, value: group.id }, group.name)),
                ),
              ),
            ),
            h(
              'div',
              { className: 'dshkpiq-actions' },
              h('button', { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: save, disabled: busy }, current ? '更新模板' : '保存当前查询为模板'),
              current ? h('button', { className: 'dshkpiq-btn', onClick: () => applyToQuery(current) }, '套用到查询页') : null,
              current ? h('button', { className: 'dshkpiq-btn dshkpiq-btnDanger', onClick: () => remove(current) }, '删除') : null,
              h('button', { className: 'dshkpiq-btn', onClick: exportAll }, '导出全部'),
              h(
                'label',
                { className: 'dshkpiq-btn dshkpiq-drop' },
                '导入 JSON',
                h('input', {
                  type: 'file',
                  accept: '.json,application/json',
                  onChange: (event) => {
                    const file = event.target.files && event.target.files[0];
                    if (file) importAll(file);
                    event.target.value = '';
                  },
                }),
              ),
            ),
            h(
              'div',
              { className: 'dshkpiq-dim' },
              '模板保存的是一组“指标 + 维度 + 筛选 + 时间窗口”的默认值，套用后仍可在查询页自由修改。',
            ),
          ),
        ),
      );
    }

    /* --------------------------------------------------------------- KPI tab */

    function blankKpi() {
      return {
        name: '',
        unit: '%',
        expression: '',
        deps: [],
        family: 'plain',
        direction: 'high',
        warnValue: '',
        critValue: '',
        enabled: true,
        domain: 'access',
      };
    }

    function KpiTab(props) {
      const { kpis, domains, reload, onNotice, onError } = props;
      const [selected, setSelected] = useState(null);
      const [form, setForm] = useState(blankKpi);
      const [validation, setValidation] = useState(null);
      const [busy, setBusy] = useState(false);
      const [term, setTerm] = useState('');

      const current = kpis.find((kpi) => kpi.id === selected) || null;

      // 查找：名称、表达式、业务域、单位任意一项命中即可，直接在前端过滤，
      // 指标总量是几十到几百条，不需要再绕一次服务端。
      const query = term.trim().toLowerCase();
      const visibleKpis = !query
        ? kpis
        : kpis.filter((kpi) =>
            [kpi.name, kpi.expression, kpi.unit, DOMAIN_LABELS[kpi.domain] || kpi.domain]
              .filter(Boolean)
              .some((field) => String(field).toLowerCase().includes(query)),
          );

      const select = (kpi) => {
        setSelected(kpi ? kpi.id : null);
        setValidation(null);
        setForm(
          kpi
            ? {
                name: kpi.name,
                unit: kpi.unit || '',
                expression: kpi.expression || '',
                deps: kpi.deps || [],
                family: kpi.family || 'plain',
                direction: kpi.direction || 'high',
                warnValue: kpi.warnValue === null ? '' : String(kpi.warnValue),
                critValue: kpi.critValue === null ? '' : String(kpi.critValue),
                enabled: kpi.enabled !== false,
                domain: kpi.domain || 'access',
              }
            : blankKpi(),
        );
      };

      const validate = async () => {
        setBusy(true);
        setValidation(null);
        onError(null);
        try {
          const payload = await postJson('/kpi/validate', { name: form.name || '（未命名）', expression: form.expression });
          setValidation(payload);
          if (payload.valid) onNotice('表达式校验通过');
          else onError(payload.error || '表达式校验失败');
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      const save = async () => {
        setBusy(true);
        onError(null);
        try {
          await postJson('/kpi/save', {
            id: current ? current.id : undefined,
            name: form.name.trim(),
            unit: form.unit.trim(),
            expression: form.expression,
            deps: validation && validation.valid ? (validation.counters || []).map((item) => item.name) : form.deps,
            family: validation && validation.valid && (validation.families || []).length === 1 ? validation.families[0] : form.family,
            direction: form.direction,
            warnValue: form.warnValue === '' ? null : Number(form.warnValue),
            critValue: form.critValue === '' ? null : Number(form.critValue),
            enabled: form.enabled,
            domain: form.domain,
          });
          onNotice(current ? '指标已更新' : '指标已创建');
          await reload();
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      const remove = async () => {
        if (!current) return;
        if (!window.confirm(`确定删除指标「${current.name}」？`)) return;
        try {
          await postJson('/kpi/delete', { id: current.id });
          onNotice('指标已删除');
          select(null);
          await reload();
        } catch (error) {
          onError(error.message);
        }
      };

      const exportAll = async (format) => {
        try {
          await downloadBinary(`/kpi/export?format=${format}`, `KPI指标_${stamp()}.${format}`);
          onNotice('指标已导出');
        } catch (error) {
          onError(error.message);
        }
      };

      const importFile = async (file) => {
        setBusy(true);
        onError(null);
        try {
          const payload = await readFilePayload(file);
          const response = await postJson('/kpi/import', { file: payload });
          onNotice(`导入完成：新增 ${response.imported ?? 0}，跳过 ${response.rejected ?? 0}`);
          await reload();
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      return h(
        'div',
        { className: 'dshkpiq-split' },
        h(
          'div',
          { className: 'dshkpiq-rail' },
          h(
            'div',
            { className: 'dshkpiq-actions', style: { marginBottom: 10 } },
            h('button', { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: () => select(null) }, '新建指标'),
          ),
          h(
            'div',
            { className: 'dshkpiq-field', style: { marginBottom: 10 } },
            h('span', { className: 'dshkpiq-label' }, '查找指标'),
            h('input', {
              className: 'dshkpiq-input',
              type: 'search',
              placeholder: '名称 / 表达式 / 业务域',
              value: term,
              onChange: (event) => setTerm(event.target.value),
              'aria-label': '查找指标',
            }),
          ),
          query
            ? h(
                'div',
                { className: 'dshkpiq-hint', style: { marginBottom: 8 } },
                `匹配 ${visibleKpis.length} / ${kpis.length} 个指标`,
              )
            : null,
          query && !visibleKpis.length
            ? h('div', { className: 'dshkpiq-railEmpty' }, `没有匹配「${term.trim()}」的指标`)
            : null,
          visibleKpis.map((kpi) =>
            h(
              'div',
              {
                key: kpi.id,
                className: `dshkpiq-railItem ${selected === kpi.id ? 'dshkpiq-railItemActive' : ''} ${kpi.enabled ? '' : 'dshkpiq-off'}`,
                onClick: () => select(kpi),
                title: kpi.expression,
              },
              h('span', { className: 'dshkpiq-grow dshkpiq-name' }, kpi.name),
              h('span', { className: 'dshkpiq-tag' }, DOMAIN_LABELS[kpi.domain] || kpi.domain),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-main dshkpiq-pane' },
          h(
            'div',
            { className: 'dshkpiq-card' },
            h('div', { className: 'dshkpiq-name' }, current ? current.name : '新建指标'),
            h(
              'div',
              { className: 'dshkpiq-grid2' },
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '指标名称'),
                h('input', {
                  className: 'dshkpiq-input',
                  value: form.name,
                  onChange: (event) => setForm({ ...form, name: event.target.value }),
                }),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '单位'),
                h('input', {
                  className: 'dshkpiq-input',
                  placeholder: '% / 次 / Erl',
                  value: form.unit,
                  onChange: (event) => setForm({ ...form, unit: event.target.value }),
                }),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '业务域'),
                h(
                  'select',
                  {
                    className: 'dshkpiq-select',
                    value: form.domain,
                    onChange: (event) => setForm({ ...form, domain: event.target.value }),
                  },
                  (domains || Object.keys(DOMAIN_LABELS)).map((id) =>
                    h('option', { key: id, value: id.id || id }, DOMAIN_LABELS[id.id || id] || id.label || id),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '告警方向'),
                h(
                  'select',
                  {
                    className: 'dshkpiq-select',
                    value: form.direction,
                    onChange: (event) => setForm({ ...form, direction: event.target.value }),
                  },
                  h('option', { value: 'high' }, '越高越差'),
                  h('option', { value: 'low' }, '越低越差'),
                ),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '预警阈值'),
                h('input', {
                  className: 'dshkpiq-input',
                  type: 'number',
                  step: 'any',
                  value: form.warnValue,
                  onChange: (event) => setForm({ ...form, warnValue: event.target.value }),
                }),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '严重阈值'),
                h('input', {
                  className: 'dshkpiq-input',
                  type: 'number',
                  step: 'any',
                  value: form.critValue,
                  onChange: (event) => setForm({ ...form, critValue: event.target.value }),
                }),
              ),
            ),
            h(
              'div',
              { className: 'dshkpiq-field' },
              h('span', { className: 'dshkpiq-label' }, '表达式（SQL 风格，可直接粘贴网管口径公式）'),
              h(
                'span',
                { className: 'dshkpiq-hint' },
                '支持 + - * / % 与括号、比较运算、and/or/not、case when ... then ... else ... end；函数 sum / avg / count / max / min / round / abs / ceil / floor / sqrt / power / least / greatest / coalesce / nullif / ifnull / mod / trunc / sign / exp / ln / log10 / pi。计数器名直接写在公式里（如 sum(pmRrcConnEstabSucc)/sum(pmRrcConnEstabAtt)），表达式里的 sum()/max()/min() 会决定该计数器在库内的聚合方式。分组列也可参与运算：count(DISTINCT EUtranCellFDD)、count(DISTINCT hour_id)、count(DISTINCT min_id)、count(DISTINCT ERBS) 等，用于分母按小区数/小时数取平均（这类指标会自动改用明细表统计，耗时略高）。',
              ),
              h('textarea', {
                className: 'dshkpiq-textarea',
                value: form.expression,
                onChange: (event) => setForm({ ...form, expression: event.target.value }),
                spellCheck: false,
                placeholder: 'sum(pmRrcConnEstabSucc)/(sum(pmRrcConnEstabAtt)-sum(pmRrcConnEstabAttReatt))',
              }),
            ),
            validation
              ? h(
                  'div',
                  { className: `dshkpiq-banner ${validation.valid ? 'dshkpiq-notice' : 'dshkpiq-error'}` },
                  h(
                    'div',
                    null,
                    validation.valid
                      ? `校验通过：依赖计数器 ${(validation.counters || []).map((item) => `${item.name}(${(item.agg || 'sum').toUpperCase()})`).join('、') || '—'}；表族 ${(validation.families || []).join(' + ')}${(validation.bins || []).length ? `；向量序号 ${validation.bins.join(',')}` : ''}${(validation.dimensions || []).length ? `；分组列去重计数 ${validation.dimensions.map((item) => `count(${item.distinct ? 'DISTINCT ' : ''}${item.name})`).join('、')}` : ''}`
                      : `校验失败：${validation.error}`,
                  ),
                  (validation.warnings || []).length
                    ? h(
                        'div',
                        { className: 'dshkpiq-dim' },
                        `注意：${validation.warnings.join('；')}`,
                      )
                    : null,
                )
              : null,
            h(
              'div',
              { className: 'dshkpiq-actions' },
              h('button', { className: 'dshkpiq-btn', onClick: validate, disabled: busy }, '校验表达式'),
              h('button', { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: save, disabled: busy }, current ? '保存修改' : '创建指标'),
              current ? h('button', { className: 'dshkpiq-btn dshkpiq-btnDanger', onClick: remove }, '删除') : null,
              h(
                'label',
                { className: 'dshkpiq-check' },
                h('input', {
                  type: 'checkbox',
                  checked: form.enabled,
                  onChange: (event) => setForm({ ...form, enabled: event.target.checked }),
                }),
                '启用',
              ),
              h('button', { className: 'dshkpiq-btn', onClick: () => exportAll('xlsx') }, '导出 XLSX'),
              h('button', { className: 'dshkpiq-btn', onClick: () => exportAll('csv') }, '导出 CSV'),
              h(
                'label',
                { className: 'dshkpiq-btn dshkpiq-drop' },
                '导入',
                h('input', {
                  type: 'file',
                  accept: '.xlsx,.csv,.tsv',
                  onChange: (event) => {
                    const file = event.target.files && event.target.files[0];
                    if (file) importFile(file);
                    event.target.value = '';
                  },
                }),
              ),
            ),
          ),
        ),
      );
    }

    /* ----------------------------------------------------------- counter tab */

    /**
     * Manual counter entry. Everything the KPI engine needs to resolve a name is
     * one row: name + physical family (which picks the table) + aggregation.
     * The form deliberately does not expose 表名: the family already decides the
     * DAY/RAW tables, and a free-text table name is the one field that could
     * point the row at a table that does not hold the column.
     */
    function CounterFormModal({ familyOptions, onClose, onSaved, onError }) {
      const [form, setForm] = useState({
        name: '',
        cnLabel: '',
        family: (familyOptions[0] && familyOptions[0].id) || 'plain',
        dataType: '',
        agg: 'sum',
        isVector: false,
        enabled: true,
        note: '',
      });
      const [busy, setBusy] = useState(false);
      const [localError, setLocalError] = useState(null);

      const selectedFamily = familyOptions.find((entry) => entry.id === form.family) || {};
      const vectorFamily = selectedFamily.vector === true;

      const save = async () => {
        const name = form.name.trim();
        if (!name) {
          setLocalError('计数器名称不能为空');
          return;
        }
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
          setLocalError('名称只能用字母开头的字母、数字与下划线，例如 pmRrcConnEstabAtt');
          return;
        }
        setBusy(true);
        setLocalError(null);
        onError(null);
        try {
          const payload = await postJson('/counter/save', {
            name,
            cnLabel: form.cnLabel.trim(),
            family: form.family,
            dataType: form.dataType.trim(),
            agg: form.agg,
            isVector: form.isVector || vectorFamily,
            enabled: form.enabled,
            note: form.note.trim(),
          });
          onSaved(payload);
        } catch (error) {
          setLocalError(error.message);
        } finally {
          setBusy(false);
        }
      };

      return h(
        Modal,
        {
          title: '新增计数器',
          onClose,
          footer: [
            h('button', { key: 'cancel', className: 'dshkpiq-btn', onClick: onClose }, '取消'),
            h('button', { key: 'save', className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: save, disabled: busy }, busy ? '保存中…' : '新增计数器'),
          ],
        },
        localError ? h('div', { className: 'dshkpiq-banner dshkpiq-error' }, localError) : null,
        h(
          'div',
          { className: 'dshkpiq-grid2' },
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '计数器名称'),
            h('input', {
              className: 'dshkpiq-input',
              placeholder: 'pmRrcConnEstabAtt',
              spellCheck: false,
              value: form.name,
              onChange: (event) => setForm({ ...form, name: event.target.value }),
            }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '中文说明'),
            h('input', {
              className: 'dshkpiq-input',
              placeholder: 'RRC连接建立请求次数',
              value: form.cnLabel,
              onChange: (event) => setForm({ ...form, cnLabel: event.target.value }),
            }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '表族'),
            h(
              'select',
              { className: 'dshkpiq-select', value: form.family, onChange: (event) => setForm({ ...form, family: event.target.value }) },
              ...familyOptions.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)),
            ),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '聚合方式'),
            h(
              'select',
              { className: 'dshkpiq-select', value: form.agg, onChange: (event) => setForm({ ...form, agg: event.target.value }) },
              h('option', { value: 'sum' }, '求和 SUM'),
              h('option', { value: 'max' }, '取最大 MAX'),
              h('option', { value: 'min' }, '取最小 MIN'),
            ),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '数据类型'),
            h('input', {
              className: 'dshkpiq-input',
              placeholder: 'INTEGER / DECIMAL',
              value: form.dataType,
              onChange: (event) => setForm({ ...form, dataType: event.target.value }),
            }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '备注'),
            h('input', {
              className: 'dshkpiq-input',
              placeholder: '选填',
              value: form.note,
              onChange: (event) => setForm({ ...form, note: event.target.value }),
            }),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-hint', style: { marginTop: 12 } },
          vectorFamily
            ? '该表族的计数器按 DCVECTOR_INDEX 分桶存储，已自动标记为「向量型」：表达式里可以用 DCVECTOR_INDEX 条件挑选桶。'
            : '聚合方式决定 SQL 里用 sum、max 还是 min 汇总这一天的小区值。峰值类（如最大连接用户数）必须选 MAX，否则汇总出的数字没有物理意义。',
          selectedFamily.cell === false
            ? h(
                'div',
                null,
                '「基站级」表没有小区列，该计数器只能按地市或基站统计，也不能用小区或频段筛选。',
              )
            : null,
        ),
        h(
          'div',
          { className: 'dshkpiq-actions', style: { marginTop: 12 } },
          h(
            'label',
            { className: 'dshkpiq-check' },
            h('input', {
              type: 'checkbox',
              checked: form.isVector || vectorFamily,
              disabled: vectorFamily,
              onChange: (event) => setForm({ ...form, isVector: event.target.checked }),
            }),
            h('span', null, '向量型（按 DCVECTOR_INDEX 分桶）'),
          ),
          h(
            'label',
            { className: 'dshkpiq-check' },
            h('input', {
              type: 'checkbox',
              checked: form.enabled,
              onChange: (event) => setForm({ ...form, enabled: event.target.checked }),
            }),
            h('span', null, '启用'),
          ),
        ),
      );
    }

    function CounterTab(props) {
      const { meta, onNotice, onError } = props;
      const [rows, setRows] = useState([]);
      const [total, setTotal] = useState(0);
      const [offset, setOffset] = useState(0);
      const [term, setTerm] = useState('');
      const [family, setFamily] = useState('');
      const [enabled, setEnabled] = useState('');
      const [busy, setBusy] = useState(false);
      const [scan, setScan] = useState(null);
      const [addOpen, setAddOpen] = useState(false);
      const limit = 200;
      // The family list comes from /meta so a new physical table family appears
      // here without a client change; the label fallback keeps an older host
      // (which only reports three families) working.
      const familyOptions = (meta && Array.isArray(meta.families) && meta.families.length
        ? meta.families.map((entry) => ({
            id: entry.id,
            label: FAMILY_LABELS[entry.id] || entry.label || entry.id,
            vector: entry.vector === true,
            cell: entry.cell !== false,
          }))
        : Object.keys(FAMILY_LABELS).map((id) => ({ id, label: FAMILY_LABELS[id], vector: false, cell: true })));

      const load = useCallback(async () => {
        setBusy(true);
        try {
          const params = new URLSearchParams();
          if (term.trim()) params.set('q', term.trim());
          if (family) params.set('family', family);
          if (enabled) params.set('enabled', enabled);
          params.set('offset', String(offset));
          params.set('limit', String(limit));
          const payload = await requestJson(`/counters?${params.toString()}`);
          setRows(payload.counters || []);
          setTotal(payload.total || 0);
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      }, [enabled, family, offset, onError, term]);

      useEffect(() => {
        load();
      }, [load]);

      const toggle = async (row) => {
        try {
          await postJson('/counter/toggle', { id: row.id, enabled: !row.enabled });
          await load();
        } catch (error) {
          onError(error.message);
        }
      };

      const scanColumns = async () => {
        try {
          const payload = await postJson('/counter/scan', { family: family || 'plain' });
          setScan(payload);
          onNotice(`扫描到 ${payload.total} 个候选列（尚未入库）`);
        } catch (error) {
          onError(error.message);
        }
      };

      const exportAll = async (format) => {
        try {
          await downloadBinary(`/counter/export?format=${format}`, `计数器字典_${stamp()}.${format}`);
          onNotice('计数器已导出');
        } catch (error) {
          onError(error.message);
        }
      };

      const importFile = async (file) => {
        try {
          const payload = await readFilePayload(file);
          const response = await postJson('/counter/import', { file: payload });
          onNotice(`导入完成：新增 ${response.added ?? 0}，更新 ${response.updated ?? 0}`);
          await load();
        } catch (error) {
          onError(error.message);
        }
      };

      const createCounter = async (payload) => {
        const counter = (payload && payload.counter) || {};
        setAddOpen(false);
        onNotice(
          payload && payload.created
            ? `已新增计数器 ${counter.name || ''}`
            : `计数器 ${counter.name || ''} 已存在，已更新它的说明与设置`,
        );
        // A new row lands on the last page at best, so search for it instead of
        // leaving the user on page 1 wondering where it went.
        setTerm(counter.name || '');
        setFamily('');
        setEnabled('');
        setOffset(0);
        await load();
      };

      const removeCounter = async (row) => {
        if (!window.confirm(`确定删除计数器 ${row.name}？引用它的指标公式会变成未登记计数器。`)) return;
        try {
          const payload = await postJson('/counter/delete', { id: row.id });
          onNotice(`已删除计数器 ${row.name}，剩余 ${payload.counters ?? 0} 个`);
          await load();
        } catch (error) {
          onError(error.message);
        }
      };

      return h(
        'div',
        { className: 'dshkpiq-pane' },
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h('div', { className: 'dshkpiq-panelHead' }, h('span', null, `计数器字典（共 ${total}）`)),
          h(
            'div',
            { className: 'dshkpiq-panelBody' },
            h(
              'div',
              { className: 'dshkpiq-row' },
              h(
                'div',
                { className: 'dshkpiq-field dshkpiq-fieldWide' },
                h('span', { className: 'dshkpiq-label' }, '搜索'),
                h('input', {
                  className: 'dshkpiq-input',
                  placeholder: '计数器名称或中文说明',
                  value: term,
                  onChange: (event) => {
                    setTerm(event.target.value);
                    setOffset(0);
                  },
                }),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '表族'),
                h(
                  'select',
                  {
                    className: 'dshkpiq-select',
                    value: family,
                    onChange: (event) => {
                      setFamily(event.target.value);
                      setOffset(0);
                    },
                  },
                  h('option', { value: '' }, '全部'),
                  ...familyOptions.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)),
                ),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '启用状态'),
                h(
                  'select',
                  {
                    className: 'dshkpiq-select',
                    value: enabled,
                    onChange: (event) => {
                      setEnabled(event.target.value);
                      setOffset(0);
                    },
                  },
                  h('option', { value: '' }, '全部'),
                  h('option', { value: '1' }, '已启用'),
                  h('option', { value: '0' }, '未启用'),
                ),
              ),
              h(
                'div',
                { className: 'dshkpiq-actions' },
                h('button', { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: () => setAddOpen(true) }, '新增计数器'),
                h('button', { className: 'dshkpiq-btn', onClick: scanColumns }, '扫描库表列'),
                h('button', { className: 'dshkpiq-btn', onClick: () => exportAll('xlsx') }, '导出 XLSX'),
                h('button', { className: 'dshkpiq-btn', onClick: () => exportAll('csv') }, '导出 CSV'),
                h(
                  'label',
                  { className: 'dshkpiq-btn dshkpiq-drop' },
                  '导入',
                  h('input', {
                    type: 'file',
                    accept: '.xlsx,.csv,.tsv',
                    onChange: (event) => {
                      const file = event.target.files && event.target.files[0];
                      if (file) importFile(file);
                      event.target.value = '';
                    },
                  }),
                ),
              ),
            ),
            scan
              ? h(
                  'div',
                  { className: 'dshkpiq-banner dshkpiq-warn', style: { marginTop: 10 } },
                  `库表 ${scan.family || ''} 中还有 ${scan.total} 个未登记的列，可在“计数器”里逐个添加：${(scan.candidates || [])
                    .slice(0, 12)
                    .map((item) => item.name)
                    .join('、')}${(scan.candidates || []).length > 12 ? ' …' : ''}`,
                )
              : null,
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h(
            'div',
            { className: 'dshkpiq-panelHead' },
            h('span', null, `第 ${Math.floor(offset / limit) + 1} / ${Math.max(1, Math.ceil(total / limit))} 页`),
            h(
              'div',
              { className: 'dshkpiq-pager' },
              h('button', { className: 'dshkpiq-btn', disabled: offset <= 0 || busy, onClick: () => setOffset(Math.max(0, offset - limit)) }, '上一页'),
              h('button', { className: 'dshkpiq-btn', disabled: offset + limit >= total || busy, onClick: () => setOffset(offset + limit) }, '下一页'),
            ),
          ),
          h(
            'div',
            { className: 'dshkpiq-panelBody' },
            rows.length
              ? h(
                  'div',
                  { className: 'dshkpiq-tableWrap' },
                  h(
                    'table',
                    { className: 'dshkpiq-table' },
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h('th', { className: 'dshkpiq-key' }, '启用'),
                        h('th', { className: 'dshkpiq-key' }, '计数器'),
                        h('th', { className: 'dshkpiq-key' }, '中文说明'),
                        h('th', { className: 'dshkpiq-key' }, '表族'),
                        h('th', { className: 'dshkpiq-key' }, '类型'),
                        h('th', { className: 'dshkpiq-key' }, '聚合'),
                        h('th', { className: 'dshkpiq-key' }, '向量'),
                        h('th', { className: 'dshkpiq-key' }, ''),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      rows.map((row) =>
                        h(
                          'tr',
                          { key: row.id },
                          h(
                            'td',
                            { className: 'dshkpiq-key' },
                            h('input', { type: 'checkbox', checked: row.enabled, onChange: () => toggle(row) }),
                          ),
                          h('td', { className: 'dshkpiq-key dshkpiq-mono' }, row.name),
                          h('td', { className: 'dshkpiq-key' }, row.cnLabel || ''),
                          h('td', { className: 'dshkpiq-key' }, FAMILY_LABELS[row.family] || row.family),
                          h('td', { className: 'dshkpiq-key' }, row.dataType || ''),
                          h(
                            'td',
                            { className: 'dshkpiq-key', title: '计数器在库内的聚合方式（来自 Counter.xlsx 的 Time Aggregation）' },
                            AGG_LABELS[row.agg || 'sum'] || row.agg,
                          ),
                          h('td', { className: 'dshkpiq-key' }, row.isVector ? '是' : ''),
                          h(
                            'td',
                            { className: 'dshkpiq-key' },
                            h(
                              'button',
                              {
                                className: 'dshkpiq-btn dshkpiq-btnDanger',
                                title: '删除这个计数器',
                                onClick: () => removeCounter(row),
                              },
                              '删除',
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                )
              : h('div', { className: 'dshkpiq-empty' }, busy ? '加载中…' : '没有匹配的计数器'),
          ),
        ),
        addOpen
          ? h(CounterFormModal, {
              familyOptions,
              onClose: () => setAddOpen(false),
              onSaved: createCounter,
              onError,
            })
          : null,
      );
    }

    /* ----------------------------------------------------------- dashboard tab */

    const SENSITIVITY_OPTIONS = [
      { id: 'sensitive', label: '敏感' },
      { id: 'standard', label: '标准' },
      { id: 'relaxed', label: '保守' },
    ];
    const VERDICT_TEXT = { worsening: '恶化', improving: '改善', flat: '平稳' };
    const VERDICT_CLASS = { worsening: 'dshkpiq-verdictWorsening', improving: 'dshkpiq-verdictImproving', flat: 'dshkpiq-verdictFlat' };
    const BOARD_CLASS = { worsening: 'dshkpiq-boardWorsening', improving: 'dshkpiq-boardImproving', flat: '' };
    const CONFIDENCE_TEXT = { strong: '趋势明确', moderate: '趋势较明显', weak: '趋势不显著', none: '数据不足' };

    /**
     * The six KPIs the board opens with. Matched by name (the dictionary is
     * user-editable, so ids move between installs); a name that is missing or
     * disabled is skipped instead of failing the whole default selection.
     */
    const DASHBOARD_DEFAULT_KPIS = ['数据业务流量_GB', '小区级切换成功率', '异频切换准备成功率', '同频切换准备成功率', 'VOLTE语音话务量', 'E-RAB掉线率'];

    /**
     * Dashboard state lives outside the component because switching tabs unmounts
     * it: the user expects to leave the board and come back to the same filters,
     * sensitivity and charts without paying for the query again.
     */
    const DASHBOARD_STATE = { draft: null, sensitivity: 'standard', result: null, flipped: {}, expanded: {}, autoRan: false };

    /**
     * Compact axis/label format. A bar label has to survive ~14 px of width, so
     * percentages keep two decimals and large counts collapse to `k`; the exact
     * value is always available in the per-city table.
     */
    /**
     * Ten distinguishable hues for the city bars. The chart gives every city its
     * own colour and the legend under it names them, so a reader can tell two
     * cities apart without hovering. Beyond ten cities the palette wraps; the
     * legend text still names each series, and the whole set is one order of
     * magnitude smaller than any realistic LTE city count.
     */
    const CITY_COLOR_SLOTS = 10;

    function cityColorAt(index) {
      const slot = (((index % CITY_COLOR_SLOTS) + CITY_COLOR_SLOTS) % CITY_COLOR_SLOTS) + 1;
      return `var(--kpiq-city-${slot})`;
    }

    function fmtCompact(value, kpi) {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) return '';
      const unit = String((kpi && kpi.unit) || '').trim();
      if (unit === '%') return (Math.round(num * 1e4) / 1e2).toFixed(2);
      const abs = Math.abs(num);
      if (abs >= 10000) return `${(num / 1000).toFixed(abs >= 100000 ? 0 : 1)}k`;
      if (abs >= 1000) return String(Math.round(num));
      if (abs >= 10) return (Math.round(num * 10) / 10).toString();
      if (abs >= 0.1) return (Math.round(num * 100) / 100).toString();
      return (Math.round(num * 1000) / 1000).toString();
    }

    function TrendChart(props) {
      const { board, values, cityColorOf } = props;
      const padLeft = 56;
      const padRight = 12;
      const padTop = 26;
      const padBottom = 26;

      const dates = board.dates || [];
      const series = values;
      const flat = series.reduce((all, city) => all.concat(city.values), []).concat(board.overall ? board.overall.values : []);
      const numbers = flat.filter((value) => typeof value === 'number' && Number.isFinite(value));
      const worstCity = board.summary && board.summary.worst ? board.summary.worst.city : null;
      const bestCity = board.summary && board.summary.best ? board.summary.best.city : null;

      if (!numbers.length) {
        return h('div', { className: 'dshkpiq-chart', style: { height: 120 } }, h('div', { className: 'dshkpiq-chartEmpty' }, '所选区间内没有数据'));
      }

      // One group of bars per day: one bar per city plus the city average. Both
      // the group width and the bar width follow the number of series, so the
      // value label above a bar keeps enough room to stay legible.
      const barCount = series.length + (board.overall ? 1 : 0);
      const groupWidth = Math.round(Math.min(190, Math.max(96, barCount * 34)));
      const width = Math.max(640, padLeft + padRight + dates.length * groupWidth);
      const height = 208;
      const gap = 5;
      const barWidth = Math.max(3, (groupWidth - gap * (barCount + 1)) / barCount);
      // Below ~20 px a five-character label collides with its neighbour, so only
      // the emphasised bars keep their label; every bar keeps a tooltip.
      const showAllLabels = barWidth >= 20;

      let low = numbers[0];
      let high = numbers[0];
      for (const value of numbers) {
        if (value < low) low = value;
        if (value > high) high = value;
      }
      if (low === high) {
        const pad = Math.abs(low) > 0 ? Math.abs(low) * 0.05 : 1;
        low -= pad;
        high += pad;
      } else {
        const pad = (high - low) * 0.12;
        low -= pad;
        high += pad * 0.5;
      }
      // Bars read better when the axis does not start far below the data; the
      // grid labels still state the real bounds, so nothing is implied to be zero.
      if (low > 0 && low - (high - low) > 0) low = Math.max(0, low - (high - low));

      const innerWidth = width - padLeft - padRight;
      const innerHeight = height - padTop - padBottom;
      const groupStep = dates.length ? innerWidth / dates.length : 0;
      const yOf = (value) => padTop + innerHeight - ((value - low) / (high - low)) * innerHeight;

      const gridLines = [0, 0.25, 0.5, 0.75, 1].map((fraction) => {
        const y = padTop + innerHeight * fraction;
        const value = high - (high - low) * fraction;
        return h(
          'g',
          { key: `grid-${fraction}` },
          h('line', { x1: padLeft, y1: y, x2: width - padRight, y2: y }),
          h('text', { x: padLeft - 6, y: y + 3.5, textAnchor: 'end' }, fmtCompact(value, board)),
        );
      });

      const barList = [];
      const labelList = [];
      dates.forEach((date, dayIndex) => {
        const groupX = padLeft + dayIndex * groupStep;
        const rows = series.map((city, cityIndex) => ({
          label: city.city,
          value: city.values[dayIndex],
          // Each city keeps one colour across every day and every chart, so the
          // legend under the chart is enough to read the whole picture.
          color: cityColorOf ? cityColorOf(city.city) : cityColorAt(cityIndex),
          className: city.city === worstCity ? 'dshkpiq-barWorst' : city.city === bestCity ? 'dshkpiq-barBest' : 'dshkpiq-bar',
          emphasis: city.city === worstCity || city.city === bestCity,
        }));
        if (board.overall) {
          rows.push({
            label: board.overall.label || '均值',
            value: board.overall.values[dayIndex],
            color: 'var(--kpiq-amber)',
            className: 'dshkpiq-barOverall',
            emphasis: true,
          });
        }
        rows.forEach((row, barIndex) => {
          if (typeof row.value !== 'number' || !Number.isFinite(row.value)) return;
          const x = groupX + gap + barIndex * (barWidth + gap);
          const y = yOf(row.value);
          const barHeight = Math.max(1, padTop + innerHeight - y);
          barList.push(
            h(
              'rect',
              {
                key: `b-${dayIndex}-${row.label}`,
                className: row.className,
                fill: row.color,
                x: x.toFixed(1),
                y: y.toFixed(1),
                width: barWidth.toFixed(1),
                height: barHeight.toFixed(1),
                rx: 1.5,
              },
              h('title', null, `${date} · ${row.label}：${fmtNumber(row.value, board)}${board.unit ? ` ${board.unit}` : ''}`),
            ),
          );
          if (showAllLabels || row.emphasis) {
            labelList.push(
              h(
                'text',
                {
                  key: `l-${dayIndex}-${row.label}`,
                  className: `dshkpiq-barLabel${row.emphasis ? ' dshkpiq-barLabelStrong' : ''}`,
                  x: (x + barWidth / 2).toFixed(1),
                  y: (y - 3).toFixed(1),
                  textAnchor: 'middle',
                },
                fmtCompact(row.value, board),
              ),
            );
          }
        });
      });

      // Every tick is labelled when they fit; otherwise fall back to first,
      // middle and last so the axis never turns into a smear of text.
      const tickEvery = groupStep >= 58 ? 1 : Math.ceil(58 / Math.max(1, groupStep));
      const ticks = dates
        .map((date, index) => ({ date, index }))
        .filter((item) => item.index % tickEvery === 0 || item.index === dates.length - 1)
        .map((item) =>
          h(
            'text',
            {
              key: `x-${item.index}`,
              x: (padLeft + item.index * groupStep + groupWidth / 2).toFixed(1),
              y: height - 8,
              textAnchor: 'middle',
            },
            String(item.date).slice(5),
          ),
        );

      return h(
        'div',
        { className: 'dshkpiq-chart' },
        h(
          'svg',
          { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${board.name} 每日趋势柱状图` },
          h('g', { className: 'dshkpiq-chartGrid' }, gridLines),
          h('g', null, barList),
          h('g', { className: 'dshkpiq-chartGrid' }, labelList, ticks),
        ),
      );
    }

    /**
     * Re-reads a board under the opposite direction without re-querying. The KPI
     * dictionary's `direction` cannot be trusted for ratio KPIs (RRC建立成功率 is
     * stored as 'high', so a fall reads as an improvement), so the user has to be
     * able to correct it. The server sends both readings per series — `trend` and
     * `trend.flip` — which makes flipping arithmetic on data already in hand; a
     * re-query would cost another full date-range scan.
     */
    function flipBoard(board) {
      const direction = board.direction === 'low' ? 'high' : 'low';
      const swap = (trend) => {
        // `flip` is always present on a fresh response; falling back to the trend
        // itself keeps a board loaded from an older payload renderable instead of
        // crashing on the first click.
        const target = trend.flip || trend;
        return {
          ...trend,
          verdict: target.verdict,
          confidence: target.confidence,
          note: target.note,
          flip: { verdict: trend.verdict, confidence: trend.confidence, note: trend.note },
        };
      };
      const cities = board.cities.map((city) => ({ ...city, trend: swap(city.trend) }));
      const badSign = direction === 'low' ? -1 : 1;
      const scored = cities
        .filter((city) => typeof city.trend.slopePct === 'number')
        .map((city) => ({ city: city.city, score: city.trend.slopePct * badSign, verdict: city.trend.verdict }))
        .sort((left, right) => right.score - left.score);
      const worst = scored.length && scored[0].score > 0 && scored[0].verdict === 'worsening'
        ? { city: scored[0].city, slopePct: scored[0].score }
        : null;
      const best = scored.length && scored[scored.length - 1].score < 0 && scored[scored.length - 1].verdict === 'improving'
        ? { city: scored[scored.length - 1].city, slopePct: scored[scored.length - 1].score }
        : null;
      let worsening = 0;
      let improving = 0;
      let flat = 0;
      let none = 0;
      for (const city of cities) {
        if (city.trend.verdict === 'worsening') worsening += 1;
        else if (city.trend.verdict === 'improving') improving += 1;
        else if (city.trend.confidence === 'none') none += 1;
        else flat += 1;
      }
      return {
        ...board,
        direction,
        overall: { ...board.overall, trend: swap(board.overall.trend) },
        cities,
        summary: { cities: cities.length, worsening, improving, flat, none, worst, best },
      };
    }

    function DashboardTab(props) {
      const { meta, kpis, onNotice, onError } = props;
      const [draft, setDraftState] = useState(() => DASHBOARD_STATE.draft || { ...defaultDraft(), dimension: 'city', grain: 'day' });
      const [sensitivity, setSensitivityState] = useState(DASHBOARD_STATE.sensitivity);
      const [result, setResultState] = useState(DASHBOARD_STATE.result);
      const [busy, setBusy] = useState(false);
      const [cities, setCities] = useState([]);
      const [expanded, setExpandedState] = useState(DASHBOARD_STATE.expanded);
      const [flipped, setFlippedState] = useState(DASHBOARD_STATE.flipped);
      const mounted = useRef(true);

      // Every setter mirrors into the module-level cache so a tab switch keeps the
      // filters and the rendered charts exactly as they were.
      const setDraft = (next) =>
        setDraftState((current) => {
          const value = typeof next === 'function' ? next(current) : next;
          DASHBOARD_STATE.draft = value;
          return value;
        });
      const setSensitivity = (value) => {
        DASHBOARD_STATE.sensitivity = value;
        setSensitivityState(value);
      };
      const setResult = (value) => {
        DASHBOARD_STATE.result = value;
        setResultState(value);
      };
      const setExpanded = (next) =>
        setExpandedState((current) => {
          const value = typeof next === 'function' ? next(current) : next;
          DASHBOARD_STATE.expanded = value;
          return value;
        });
      const setFlipped = (next) =>
        setFlippedState((current) => {
          const value = typeof next === 'function' ? next(current) : next;
          DASHBOARD_STATE.flipped = value;
          return value;
        });

      const setField = (key, value) => setDraft((current) => ({ ...current, [key]: value }));

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
        };
      }, []);

      // Seed the six board defaults by name. This runs before the auto-build
      // effect below so the first visit charts those KPIs instead of an arbitrary
      // slice of the dictionary.
      useEffect(() => {
        const enabled = (kpis || []).filter((kpi) => kpi.enabled);
        if (!enabled.length) return;
        const byName = new Map(enabled.map((kpi) => [kpi.name, kpi.id]));
        const seeded = DASHBOARD_DEFAULT_KPIS.map((name) => byName.get(name)).filter((id) => id !== undefined);
        setDraft((current) => {
          if (current.kpiIds.length) return current;
          const ids = seeded.length ? seeded : enabled.slice(0, 4).map((kpi) => kpi.id);
          return { ...current, kpiIds: ids };
        });
      }, [kpis]);

      useEffect(() => {
        let cancelled = false;
        (async () => {
          try {
            const query = `?from=${encodeURIComponent(draft.from)}&to=${encodeURIComponent(draft.to)}`;
            const payload = await requestJson(`/cities${query}`);
            if (!cancelled) setCities(payload.cities || []);
          } catch (error) {
            if (!cancelled) onError(error.message);
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [draft.from, draft.to, onError]);

      const run = async (override) => {
        const source = override || draft;
        if (!source.kpiIds.length) {
          onError('请至少选择一个指标');
          return;
        }
        setBusy(true);
        onError(null);
        try {
          const payload = await postJson('/dashboard', {
            filters: {
              from: source.from,
              to: source.to,
              cities: source.cities,
              subnets: source.subnets,
              cells: source.cells,
              bands: source.bands,
            },
            kpiIds: source.kpiIds,
            sensitivity,
          });
          // Cache even when the tab was left mid-query: a 30 s board must not be
          // thrown away because the user peeked at another tab while it ran.
          DASHBOARD_STATE.result = payload;
          if (mounted.current) {
            setResultState(payload);
            // A fresh result carries the dictionary direction again, so any manual
            // flip from the previous run must not leak into it.
            setFlipped({});
          }
        } catch (error) {
          if (mounted.current) {
            setResult(null);
            onError(error.message);
          }
        } finally {
          if (mounted.current) setBusy(false);
        }
      };

      // First visit builds the board on its own: the whole point of a dashboard is
      // that it is already there. It runs once per session, and only when no cached
      // result exists, so returning to the tab never re-queries.
      useEffect(() => {
        if (DASHBOARD_STATE.autoRan || DASHBOARD_STATE.result) return;
        const enabled = (kpis || []).filter((kpi) => kpi.enabled);
        if (!enabled.length || !draft.kpiIds.length) return;
        DASHBOARD_STATE.autoRan = true;
        run();
        // Intentionally keyed on the seeded selection and the dictionary only.
      }, [kpis, draft.kpiIds.length]);

      const activeKpis = (kpis || []).filter((kpi) => kpi.enabled);
      // Direction overrides are applied here, not on the server, so toggling one
      // costs nothing: the flip leg of every trend is already in the response.
      const boards = (result ? result.boards || [] : []).map((board) => (flipped[board.id] ? flipBoard(board) : board));
      // A city must keep the same colour on every chart of the whole board, not
      // just within one chart, otherwise reading three cities across six charts
      // means re-learning the palette six times. The union of every board's city
      // list, stably sorted, gives one global slot per city.
      const citySlots = new Map();
      for (const board of boards) {
        for (const city of board.cities || []) {
          if (!citySlots.has(city.city)) citySlots.set(city.city, citySlots.size);
        }
      }
      const cityColorOf = (city) => cityColorAt(citySlots.has(city) ? citySlots.get(city) : 0);
      const totals = boards.reduce(
        (sum, board) => ({
          worsening: sum.worsening + board.summary.worsening,
          improving: sum.improving + board.summary.improving,
          flat: sum.flat + board.summary.flat,
          none: sum.none + board.summary.none,
        }),
        { worsening: 0, improving: 0, flat: 0, none: 0 },
      );

      return h(
        'div',
        { className: 'dshkpiq-pane' },
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h('div', { className: 'dshkpiq-panelHead' }, h('span', null, '趋势看板范围')),
          h(
            'div',
            { className: 'dshkpiq-panelBody' },
            h(
              'div',
              { className: 'dshkpiq-boardFilters' },
              h(MultiSelect, {
                label: '地市',
                options: cities,
                value: draft.cities,
                onChange: (value) => setField('cities', value),
                placeholder: '全部地市',
                searchable: true,
                hint: '输入地市名筛选',
                bulk: true,
              }),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '开始日期'),
                h('input', { className: 'dshkpiq-input', type: 'date', value: draft.from, onChange: (event) => setField('from', event.target.value) }),
              ),
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '结束日期'),
                h('input', { className: 'dshkpiq-input', type: 'date', value: draft.to, onChange: (event) => setField('to', event.target.value) }),
              ),
            ),
            h(
              'div',
              { style: { marginTop: 12 } },
              h(MultiSelect, {
                label: `指标（已选 ${draft.kpiIds.length} / 共 ${activeKpis.length}）`,
                options: activeKpis.map((kpi) => kpi.name),
                value: draft.kpiIds.map((id) => (kpis.find((kpi) => kpi.id === id) || {}).name).filter(Boolean),
                onChange: (names) => {
                  const byName = new Map(activeKpis.map((kpi) => [kpi.name, kpi.id]));
                  setField('kpiIds', names.map((name) => byName.get(name)).filter((id) => id !== undefined));
                },
                placeholder: '选择一个或多个指标',
                searchable: true,
                hint: '输入指标名筛选',
                bulk: true,
              }),
            ),
            h(
              'div',
              { className: 'dshkpiq-actions', style: { marginTop: 12 } },
              h(
                'div',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '趋势敏感度'),
                h(
                  'div',
                  { className: 'dshkpiq-sens', role: 'group', 'aria-label': '趋势敏感度' },
                  SENSITIVITY_OPTIONS.map((option) =>
                    h(
                      'button',
                      {
                        key: option.id,
                        type: 'button',
                        className: `dshkpiq-sensBtn${sensitivity === option.id ? ' dshkpiq-sensBtnActive' : ''}`,
                        'aria-pressed': sensitivity === option.id ? 'true' : 'false',
                        onClick: () => setSensitivity(option.id),
                      },
                      option.label,
                    ),
                  ),
                ),
              ),
              h('button', { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: () => run(), disabled: busy }, busy ? '查询中…' : '生成看板'),
              h(
                'span',
                { className: 'dshkpiq-dim' },
                '每个指标一张图：每天一组柱子，每个地市一种颜色（颜色与地市的对应关系列在图下方），琥珀色是各地市均值，红框/绿框标出恶化最快与改善最好的地市，柱顶数字是当天指标值。按天读 _DAY 汇总表。',
              ),
            ),
          ),
        ),
        result
          ? h(
              'div',
              { className: 'dshkpiq-panel' },
              h(
                'div',
                { className: 'dshkpiq-panelHead' },
                h('span', null, `趋势看板（${boards.length} 个指标 · ${result.dates.length} 天 · 耗时 ${result.elapsedMs ?? 0} ms）`),
                h(
                  'div',
                  { className: 'dshkpiq-boardSummary' },
                  h('span', { className: 'dshkpiq-pill dshkpiq-pillBad' }, `恶化 ${totals.worsening}`),
                  h('span', { className: 'dshkpiq-pill dshkpiq-pillGood' }, `改善 ${totals.improving}`),
                  h('span', { className: 'dshkpiq-pill' }, `平稳 ${totals.flat}`),
                  totals.none ? h('span', { className: 'dshkpiq-pill' }, `数据不足 ${totals.none}`) : null,
                ),
              ),
              h(
                'div',
                { className: 'dshkpiq-panelBody' },
                boards.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-boardGrid' },
                      boards.map((board) =>
                        h(
                          'div',
                          {
                            key: `board-${board.id}`,
                            className: `dshkpiq-board ${BOARD_CLASS[board.overall.trend.verdict] || ''}`.trim(),
                          },
                          h(
                            'div',
                            { className: 'dshkpiq-boardHead' },
                            h(
                              'div',
                              null,
                              h(
                                'div',
                                { className: 'dshkpiq-boardTitle' },
                                board.name,
                                board.unit ? h('span', { className: 'dshkpiq-boardUnit' }, ` ${board.unit}`) : null,
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'dshkpiq-pill dshkpiq-dirBtn',
                                  title: '切换「好」的方向：字典里的方向可以按指标改正，改完立刻重算趋势，不需要重新查询数据库',
                                  'aria-pressed': board.direction === 'low' ? 'true' : 'false',
                                  onClick: () => setFlipped((current) => ({ ...current, [board.id]: !current[board.id] })),
                                },
                                board.direction === 'low' ? '越低越好' : '越高越差',
                                board.declaredDirection && board.declaredDirection !== board.direction ? ' · 已改' : '',
                              ),
                            ),
                            h(
                              'span',
                              { className: `dshkpiq-verdict ${VERDICT_CLASS[board.overall.trend.verdict] || ''}`.trim() },
                              VERDICT_TEXT[board.overall.trend.verdict],
                            ),
                          ),
                          h(TrendChart, { board, values: board.cities, cityColorOf }),
                          h(
                            'div',
                            { className: 'dshkpiq-legend' },
                            h('span', { className: 'dshkpiq-legendLabel' }, '图例'),
                            board.cities.map((city) =>
                              h(
                                'span',
                                { key: `legend-${city.city}`, className: 'dshkpiq-legendItem' },
                                h('span', { className: 'dshkpiq-legendSwatch', style: { background: cityColorOf(city.city) } }),
                                city.city,
                              ),
                            ),
                            h('span', { className: 'dshkpiq-legendItem' }, h('span', { className: 'dshkpiq-swatch', style: { color: 'var(--kpiq-amber)' } }), '各地市均值'),
                            board.summary.worst
                              ? h(
                                  'span',
                                  { className: 'dshkpiq-legendItem' },
                                  h('span', { className: 'dshkpiq-swatch', style: { color: 'var(--kpiq-bad)' } }),
                                  `红框 = 恶化最快：${board.summary.worst.city}`,
                                )
                              : null,
                            board.summary.best
                              ? h(
                                  'span',
                                  { className: 'dshkpiq-legendItem' },
                                  h('span', { className: 'dshkpiq-swatch', style: { color: 'var(--kpiq-good)' } }),
                                  `绿框 = 改善最好：${board.summary.best.city}`,
                                )
                              : null,
                          ),
                          h(
                            'div',
                            { className: 'dshkpiq-boardSummary' },
                            h('span', { className: 'dshkpiq-pill dshkpiq-pillBad' }, `恶化 ${board.summary.worsening}`),
                            h('span', { className: 'dshkpiq-pill dshkpiq-pillGood' }, `改善 ${board.summary.improving}`),
                            h('span', { className: 'dshkpiq-pill' }, `平稳 ${board.summary.flat}`),
                            h('span', { className: 'dshkpiq-pill' }, `地市 ${board.summary.cities}`),
                          ),
                          h('div', { className: 'dshkpiq-boardFoot' }, board.overall.trend.note),
                          h(
                            'button',
                            {
                              className: 'dshkpiq-btn',
                              type: 'button',
                              onClick: () => setExpanded((current) => ({ ...current, [board.id]: !current[board.id] })),
                            },
                            expanded[board.id] ? '收起地市明细' : '查看地市明细',
                          ),
                          expanded[board.id]
                            ? h(
                                'div',
                                { className: 'dshkpiq-tableWrap', style: { maxHeight: '32vh' } },
                                h(
                                  'table',
                                  { className: 'dshkpiq-table' },
                                  h(
                                    'thead',
                                    null,
                                    h(
                                      'tr',
                                      null,
                                      h('th', { className: 'dshkpiq-key' }, '地市'),
                                      h('th', null, '最新'),
                                      h('th', null, '首末变化'),
                                      h('th', null, '斜率/天'),
                                      h('th', { className: 'dshkpiq-key' }, '趋势'),
                                      h('th', { className: 'dshkpiq-key' }, '说明'),
                                    ),
                                  ),
                                  h(
                                    'tbody',
                                    null,
                                    board.cities.map((city) =>
                                      h(
                                        'tr',
                                        { key: `city-${board.id}-${city.city}` },
                                        h('td', { className: 'dshkpiq-key' }, city.city),
                                        h('td', null, city.trend.last ? fmtNumber(city.trend.last.value, board) : '—'),
                                        h('td', null, city.trend.totalPct === null ? '—' : `${city.trend.totalPct > 0 ? '+' : ''}${city.trend.totalPct.toFixed(2)}%`),
                                        h('td', null, city.trend.slopePct === null ? '—' : `${city.trend.slopePct > 0 ? '+' : ''}${city.trend.slopePct.toFixed(2)}%`),
                                        h('td', { className: 'dshkpiq-key' }, `${VERDICT_TEXT[city.trend.verdict]} · ${CONFIDENCE_TEXT[city.trend.confidence]}`),
                                        h('td', { className: 'dshkpiq-key', title: city.trend.note }, city.trend.note),
                                      ),
                                    ),
                                  ),
                                ),
                              )
                            : null,
                        ),
                      ),
                    )
                  : h('div', { className: 'dshkpiq-empty' }, '尚未生成看板。选择地市、日期与指标后点「生成看板」。'),
                result.warnings && result.warnings.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-dim', style: { marginTop: 12 } },
                      `提示：${result.warnings.join('；')}`,
                    )
                  : null,
                result.availability && result.availability.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-dim', style: { marginTop: 8 } },
                      `数据可用区间：${result.availability.map((item) => `${item.table} ${item.min || '—'} ~ ${item.max || '—'}`).join('；')}`,
                    )
                  : null,
              ),
            )
          : h(
              'div',
              { className: 'dshkpiq-panel' },
              h(
                'div',
                { className: 'dshkpiq-panelBody' },
                h('div', { className: 'dshkpiq-empty' }, '尚未生成看板。选择地市、日期与指标后点「生成看板」。'),
              ),
            ),
      );
    }

    /* ------------------------------------------------------------ analysis tab */

    function AnalysisTab(props) {
      const { meta, kpis, onNotice, onError } = props;
      const [draft, setDraft] = useState(() => {
        const base = defaultDraft();
        return { ...base, dimension: 'cell', grain: 'day' };
      });
      const [result, setResult] = useState(null);
      const [busy, setBusy] = useState(false);
      const [domain, setDomain] = useState('all');
      const [cities, setCities] = useState([]);
      const [subnets, setSubnets] = useState([]);
      const [cellOptions, setCellOptions] = useState([]);
      const [cellSearching, setCellSearching] = useState(false);
      const cellTimer = useRef(null);
      const mounted = useRef(true);

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          if (cellTimer.current) window.clearTimeout(cellTimer.current);
        };
      }, []);

      // The analysis tab owns its own draft, so it must seed its own KPI selection;
      // otherwise 开始分析 always fails with 请至少选择一个指标 on first use.
      useEffect(() => {
        const enabled = (kpis || []).filter((kpi) => kpi.enabled);
        if (!enabled.length) return;
        setDraft((current) =>
          current.kpiIds.length ? current : { ...current, kpiIds: enabled.slice(0, 8).map((kpi) => kpi.id) },
        );
      }, [kpis]);

      useEffect(() => {
        let cancelled = false;
        (async () => {
          try {
            const query = `?from=${encodeURIComponent(draft.from)}&to=${encodeURIComponent(draft.to)}`;
            const [cityPayload, subnetPayload] = await Promise.all([
              requestJson(`/cities${query}`),
              requestJson(`/subnets${query}`),
            ]);
            if (!cancelled) {
              setCities(cityPayload.cities || []);
              setSubnets(subnetPayload.subnets || []);
            }
          } catch (error) {
            if (!cancelled) onError(error.message);
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [draft.from, draft.to, onError]);

      const searchCells = (value) => {
        if (cellTimer.current) window.clearTimeout(cellTimer.current);
        if (!value || value.length < 2) {
          setCellOptions([]);
          return;
        }
        setCellSearching(true);
        cellTimer.current = window.setTimeout(async () => {
          try {
            const payload = await requestJson(`/cells?prefix=${encodeURIComponent(value)}&limit=200`);
            if (mounted.current) setCellOptions(payload.cells || []);
          } catch (error) {
            if (mounted.current) onError(error.message);
          } finally {
            if (mounted.current) setCellSearching(false);
          }
        }, 300);
      };

      const run = async () => {
        if (!draft.kpiIds.length) {
          onError('请至少选择一个指标');
          return;
        }
        setBusy(true);
        onError(null);
        try {
          const payload = await postJson('/analysis', {
            grain: 'day',
            dimension: draft.dimension,
            filters: {
              from: draft.from,
              to: draft.to,
              cities: draft.cities,
              subnets: draft.subnets,
              cells: draft.cells,
              bands: draft.bands,
            },
            kpiIds: draft.kpiIds,
          });
          if (mounted.current) setResult(payload);
        } catch (error) {
          if (mounted.current) {
            setResult(null);
            onError(error.message);
          }
        } finally {
          if (mounted.current) setBusy(false);
        }
      };

      const activeKpis = kpis.filter((kpi) => kpi.enabled);
      const allKpis = result ? result.kpis || [] : [];
      const visibleKpis = domain === 'all' ? allKpis : allKpis.filter((kpi) => (kpi.domain || 'other') === domain);
      const rows = result ? result.rows || [] : [];
      const keys = result ? result.keys || [] : [];
      const domainList = [{ id: 'all', label: '全部' }].concat(
        (meta && meta.domains ? meta.domains : Object.keys(DOMAIN_LABELS).map((id) => ({ id, label: DOMAIN_LABELS[id] }))).filter(
          (item) => item.id !== 'other',
        ),
      );

      const cellClass = (severity) => (severity === 'crit' ? 'dshkpiq-crit' : severity === 'warn' ? 'dshkpiq-warnCell' : '');

      return h(
        'div',
        { className: 'dshkpiq-pane' },
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h('div', { className: 'dshkpiq-panelHead' }, h('span', null, '异常分析范围')),
          h(
            'div',
            { className: 'dshkpiq-panelBody' },
            h(FiltersRow, {
              draft,
              setDraft,
              meta,
              cities,
              subnets,
              cellOptions,
              cellSearching,
              onCellSearch: searchCells,
            }),
            h(
              'div',
              { style: { marginTop: 12 } },
              h(MultiSelect, {
                label: `指标（已选 ${draft.kpiIds.length} / 共 ${activeKpis.length}）`,
                options: activeKpis.map((kpi) => kpi.name),
                value: draft.kpiIds
                  .map((id) => (kpis.find((kpi) => kpi.id === id) || {}).name)
                  .filter(Boolean),
                onChange: (names) => {
                  const byName = new Map(activeKpis.map((kpi) => [kpi.name, kpi.id]));
                  setDraft((current) => ({
                    ...current,
                    kpiIds: names.map((name) => byName.get(name)).filter((id) => id !== undefined),
                  }));
                },
                placeholder: '选择一个或多个指标',
                searchable: true,
                hint: '输入指标名筛选',
                bulk: true,
              }),
            ),
            h(
              'div',
              { className: 'dshkpiq-actions', style: { marginTop: 12 } },
              h('button', { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: run, disabled: busy }, busy ? '分析中…' : '开始分析'),
              h(
                'span',
                { className: 'dshkpiq-dim' },
                '同时计算本期、环比（上一个等长窗口）与同比（去年同期）；无数据的窗口留空。',
              ),
            ),
          ),
        ),
        result
          ? h(
              'div',
              { className: 'dshkpiq-panel' },
              h(
                'div',
                { className: 'dshkpiq-panelHead' },
                h('span', null, `异常清单（${rows.length} 个${(DIMENSIONS.find((item) => item.id === result.dimension) || {}).label || ''}，耗时 ${result.elapsedMs ?? 0} ms）`),
                h(
                  'div',
                  { className: 'dshkpiq-actions' },
                  domainList.map((item) =>
                    h(
                      'button',
                      {
                        key: item.id,
                        className: `dshkpiq-btn ${domain === item.id ? 'dshkpiq-btnPrimary' : ''}`,
                        onClick: () => setDomain(item.id),
                      },
                      item.label,
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dshkpiq-panelBody' },
                h(
                  'div',
                  { className: 'dshkpiq-meta', style: { marginBottom: 8 } },
                  h('span', null, `本期：${result.windows && result.windows.current ? result.windows.current.from + ' ~ ' + result.windows.current.to : '—'}`),
                  h('span', null, `环比：${result.windows && result.windows.prev ? result.windows.prev.from + ' ~ ' + result.windows.prev.to : '—'}`),
                  h('span', null, `同比：${result.windows && result.windows.yoy ? result.windows.yoy.from + ' ~ ' + result.windows.yoy.to : '—'}`),
                ),
                rows.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-tableWrap' },
                      h(
                        'table',
                        { className: 'dshkpiq-table' },
                        h(
                          'thead',
                          null,
                          h(
                            'tr',
                            null,
                            keys.map((key) => h('th', { key: `h-${key}`, className: 'dshkpiq-key' }, keyLabel(key))),
                            visibleKpis.map((kpi) =>
                              h('th', { key: `hv-${kpi.name}`, title: kpi.expression || '' }, kpi.unit ? `${kpi.name}(${kpi.unit})` : kpi.name),
                            ),
                          ),
                        ),
                        h(
                          'tbody',
                          null,
                          rows.map((row, index) =>
                            h(
                              'tr',
                              { key: `ar-${index}` },
                              keys.map((key) => h('td', { key: `${key}-${index}`, className: 'dshkpiq-key' }, String((row.key || {})[key] ?? ''))),
                              visibleKpis.map((kpi) => {
                                const position = allKpis.indexOf(kpi);
                                const cell = (row.values || [])[position] || {};
                                return h(
                                  'td',
                                  { key: `${kpi.name}-${index}`, className: cellClass(cell.severity), title: `环比 ${cell.mom ?? '—'}，同比 ${cell.yoy ?? '—'}` },
                                  fmtNumber(cell.current, kpi),
                                );
                              }),
                            ),
                          ),
                        ),
                      ),
                    )
                  : h('div', { className: 'dshkpiq-empty' }, '所选范围内没有数据'),
                result.summary && result.summary.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-meta', style: { marginTop: 10 } },
                      (domain === 'all' ? result.summary : result.summary.filter((item) => (item.domain || 'other') === domain)).map((item) =>
                        h('span', { key: `sum-${item.name}` }, `${item.name}：超阈值 ${item.abnormal} 个`),
                      ),
                    )
                  : null,
                result.availability && result.availability.length
                  ? h(
                      'div',
                      { className: 'dshkpiq-dim', style: { marginTop: 8 } },
                      `数据可用区间：${result.availability.map((item) => `${item.table} ${item.min || '—'} ~ ${item.max || '—'}`).join('；')}`,
                    )
                  : null,
              ),
            )
          : null,
      );
    }

    /* -------------------------------------------------------------- settings */

    function SettingsModal({ config, onClose, onNotice, onError, reloadConfig }) {
      const [form, setForm] = useState({
        dsn: (config && config.dsn) || 'LTE_ENM',
        user: (config && config.user) || 'dcbo',
        password: '',
        bitness: (config && config.bitness) || 'auto',
      });
      const [testing, setTesting] = useState(false);
      const [testResult, setTestResult] = useState(null);
      const [busy, setBusy] = useState(false);
      const fileRef = useRef(null);

      const save = async () => {
        setBusy(true);
        onError(null);
        try {
          await postJson('/settings/save', {
            dsn: form.dsn.trim(),
            user: form.user.trim(),
            password: form.password,
            bitness: form.bitness,
          });
          onNotice('设置已保存');
          await reloadConfig();
          setForm((current) => ({ ...current, password: '' }));
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      const test = async () => {
        setTesting(true);
        setTestResult(null);
        try {
          const payload = await postJson('/test', { dsn: form.dsn.trim(), user: form.user.trim(), password: form.password });
          setTestResult(payload);
          if (payload.ok) onNotice(`连接成功（${payload.bitness === 'x86' ? '32 位' : '64 位'}），${payload.serverVersion || ''}`);
          else onError(payload.error || '连接失败');
        } catch (error) {
          onError(error.message);
        } finally {
          setTesting(false);
        }
      };

      const backup = async () => {
        try {
          await downloadBinary('/backup', `kpi-query-metadata-${stamp()}.db`);
          onNotice('已下载元数据备份');
        } catch (error) {
          onError(error.message);
        }
      };

      const restore = async (file) => {
        if (!window.confirm('还原会覆盖当前全部元数据，确定继续？')) return;
        setBusy(true);
        try {
          const buffer = await file.arrayBuffer();
          let binary = '';
          const bytes = new Uint8Array(buffer);
          const chunk = 0x8000;
          for (let index = 0; index < bytes.length; index += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
          }
          const payload = await postJson('/restore', { data: btoa(binary) });
          onNotice(`还原完成：${JSON.stringify(payload.counts || {})}`);
          await reloadConfig();
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      const reset = async () => {
        const first = window.confirm('清空会删除全部模板、指标与计数器配置，确定继续？');
        if (!first) return;
        const second = window.prompt('请输入 CLEAR 以确认清空');
        if (second !== 'CLEAR') {
          onNotice('已取消清空');
          return;
        }
        setBusy(true);
        try {
          const payload = await postJson('/reset', { confirm: 'CLEAR' });
          onNotice(`已清空并重新载入默认配置：${JSON.stringify(payload.counts || {})}`);
          await reloadConfig();
        } catch (error) {
          onError(error.message);
        } finally {
          setBusy(false);
        }
      };

      return h(
        Modal,
        {
          title: '数据源与元数据设置',
          onClose,
          footer: [
            h('button', { key: 'close', className: 'dshkpiq-btn', onClick: onClose }, '关闭'),
            h('button', { key: 'save', className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: save, disabled: busy }, '保存设置'),
          ],
        },
        h(
          'div',
          { className: 'dshkpiq-grid2' },
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, 'ODBC DSN'),
            h('input', { className: 'dshkpiq-input', value: form.dsn, onChange: (event) => setForm({ ...form, dsn: event.target.value }) }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '用户名'),
            h('input', { className: 'dshkpiq-input', value: form.user, onChange: (event) => setForm({ ...form, user: event.target.value }) }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, `密码${config && config.hasPassword ? '（已保存，留空则不修改）' : ''}`),
            h('input', {
              className: 'dshkpiq-input',
              type: 'password',
              autoComplete: 'new-password',
              placeholder: config && config.hasPassword ? '••••••••' : '留空则使用 DSN 中已保存的口令',
              value: form.password,
              onChange: (event) => setForm({ ...form, password: event.target.value }),
            }),
          ),
          h(
            'div',
            { className: 'dshkpiq-field' },
            h('span', { className: 'dshkpiq-label' }, '驱动位数'),
            h(
              'select',
              { className: 'dshkpiq-select', value: form.bitness, onChange: (event) => setForm({ ...form, bitness: event.target.value }) },
              h('option', { value: 'auto' }, '自动（推荐）'),
              h('option', { value: 'x86' }, '强制 32 位'),
              h('option', { value: 'x64' }, '强制 64 位'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-actions' },
          h('button', { className: 'dshkpiq-btn', onClick: test, disabled: testing }, testing ? '测试中…' : '测试连接'),
          testResult && testResult.ok
            ? h('span', { className: 'dshkpiq-dim' }, `OK ${testResult.bitness || ''} ${testResult.serverVersion || ''}`)
            : null,
        ),
        h('div', { className: 'dshkpiq-panel' }),
        h(
          'div',
          { className: 'dshkpiq-actions' },
          h('button', { className: 'dshkpiq-btn', onClick: backup }, '备份元数据'),
          h(
            'label',
            { className: 'dshkpiq-btn dshkpiq-drop' },
            '还原备份',
            h('input', {
              type: 'file',
              accept: '.db,.sqlite,.sqlite3',
              ref: fileRef,
              onChange: (event) => {
                const file = event.target.files && event.target.files[0];
                if (file) restore(file);
                event.target.value = '';
              },
            }),
          ),
          h('button', { className: 'dshkpiq-btn dshkpiq-btnDanger', onClick: reset, disabled: busy }, '清空元数据'),
        ),
        h(
          'div',
          { className: 'dshkpiq-dim' },
          '元数据保存在 %USERPROFILE%\\.dsh\\kpi-query\\metadata.db（SQLite）。清空后会自动重新载入内置的计数器与指标默认值。',
        ),
      );
    }

    /* --------------------------------------------------------------- sql tab */

    /**
     * Free-form SQL console.
     *
     * This is the one page that does not go through the KPI engine: the text goes
     * to `/sql/run`, the host checks it is a single read-only statement, and the
     * rows come back as `columns` + positional arrays (unnormalised numbers, so a
     * decimal keeps its precision). 停止 posts to the same `/cancel` the query tab
     * uses — both run through the host's RunRegistry, so it kills the PowerShell
     * child and the server-side session really dies.
     */
    function SqlTab(props) {
      const { onNotice, onError } = props;
      const [dsn, setDsn] = useState(() => readStoredDsn());
      const [dsns, setDsns] = useState([]);
      const [limits, setLimits] = useState({ maxRows: 1000, maxRowsLimit: 20000, timeoutMs: 120000, allowWrite: false });
      const [draftState, setDraftState] = useState({ maxRows: 1000 });
      const [text, setText] = useState(SQL_DEFAULT_TEXT);
      const [busy, setBusy] = useState(false);
      const [result, setResult] = useState(null);
      const [localError, setLocalError] = useState(null);
      const [notice, setNotice] = useState(null);
      const mounted = useRef(true);

      useEffect(
        () => () => {
          mounted.current = false;
        },
        [],
      );

      const loadDsns = useCallback(async () => {
        try {
          const payload = await requestJson('/sql/dsns');
          if (!mounted.current) return;
          const names = Array.isArray(payload.dsns) ? payload.dsns : [];
          setDsns(names);
          setLimits({
            maxRows: Number(payload.maxRows) || 1000,
            maxRowsLimit: Number(payload.maxRowsLimit) || 20000,
            timeoutMs: Number(payload.timeoutMs) || 120000,
            allowWrite: payload.allowWrite === true,
          });
          setDraftState({ maxRows: Number(payload.maxRows) || 1000 });
          setDsn((current) => {
            const initial = String(current || '').trim() !== '' ? current : String(payload.current || '');
            storeDsn(initial);
            return initial;
          });
        } catch (error) {
          if (mounted.current) onError(error.message);
        }
      }, [onError]);

      useEffect(() => {
        loadDsns();
      }, [loadDsns]);

      const run = useCallback(async () => {
        const sql = String(text || '').trim();
        if (sql === '') {
          setLocalError('请先输入 SQL 语句');
          return;
        }
        setBusy(true);
        setLocalError(null);
        setNotice(null);
        try {
          const payload = await postJson('/sql/run', {
            sql,
            dsn: String(dsn || '').trim(),
            maxRows: draftState.maxRows,
          });
          if (!mounted.current) return;
          setResult(payload);
          if (payload.dsn) storeDsn(payload.dsn);
          const rowLabel = `${payload.rowCount} 行`;
          const bit = payload.bitness ? ` · ${payload.bitness}` : '';
          const cost = Number.isFinite(Number(payload.elapsedMs))
            ? ` · ${(Number(payload.elapsedMs) / 1000).toFixed(1)} 秒`
            : '';
          setNotice(`查询完成：${rowLabel}${cost}${bit}${payload.truncated ? '（已达到行数上限）' : ''}`);
        } catch (error) {
          if (!mounted.current) return;
          setResult(null);
          // A stopped run is a normal outcome, not a failure: the separate 停止
          // button already explains it, so keep it out of the error banner.
          if (error.code === 'CANCELLED') setNotice(error.message);
          else setLocalError(error.message);
        } finally {
          if (mounted.current) setBusy(false);
        }
      }, [dsn, draftState.maxRows, text]);

      const test = useCallback(async () => {
        setBusy(true);
        setLocalError(null);
        setNotice(null);
        try {
          const payload = await postJson('/sql/test', { dsn: String(dsn || '').trim() });
          if (!mounted.current) return;
          if (payload.dsn) storeDsn(payload.dsn);
          const parts = [`连接正常${payload.bitness ? ` · ${payload.bitness}` : ''}`];
          if (payload.serverVersion) parts.push(`服务端 ${payload.serverVersion}`);
          if (payload.database) parts.push(`数据库 ${payload.database}`);
          if (Number.isFinite(Number(payload.elapsedMs))) {
            parts.push(`${(Number(payload.elapsedMs) / 1000).toFixed(2)} 秒`);
          }
          setNotice(parts.join(' · '));
        } catch (error) {
          if (mounted.current) setLocalError(error.message);
        } finally {
          if (mounted.current) setBusy(false);
        }
      }, [dsn]);

      const cancel = useCallback(async () => {
        try {
          const payload = await postJson('/cancel', {});
          if (!mounted.current) return;
          setNotice(payload.killed ? '已终止数据库会话' : '当前没有正在执行的查询');
        } catch (error) {
          if (mounted.current) setLocalError(error.message);
        }
      }, []);

      const columns = result && Array.isArray(result.columns) ? result.columns : [];
      const rows = result && Array.isArray(result.rows) ? result.rows : [];
      const shownRows = rows.slice(0, SQL_MAX_RENDER_ROWS);

      const exportAs = useCallback(
        (format) => {
          if (!result) return;
          const base = `SQL查询_${stamp()}`;
          if (format === 'csv') {
            downloadText(`${base}.csv`, buildCsv(columns, rows), 'text/csv;charset=utf-8');
            setNotice('已导出 CSV');
            return;
          }
          if (format === 'json') {
            downloadText(`${base}.json`, buildJsonText(columns, rows), 'application/json;charset=utf-8');
            setNotice('已导出 JSON');
          }
        },
        [columns, result, rows],
      );

      const copyTable = useCallback(async () => {
        if (!result) return;
        const ok = await copyText(buildTsv(columns, rows));
        if (ok) setNotice('已复制表格（制表符分隔，可直接粘贴到 Excel）');
        else setLocalError('复制失败：浏览器拒绝了剪贴板访问');
      }, [columns, result, rows]);

      const onKeyDown = useCallback(
        (event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            if (!busy) run();
          }
        },
        [busy, run],
      );

      return h(
        'div',
        { className: 'dshkpiq-pane' },
        h(
          'div',
          { className: 'dshkpiq-panel' },
          h('div', { className: 'dshkpiq-panelHead' }, h('span', null, '自由 SQL')),
          h(
            'div',
            { className: 'dshkpiq-panelBody' },
            h(Banner, { kind: 'error', children: localError, onClose: () => setLocalError(null) }),
            h(Banner, { kind: 'notice', children: notice, onClose: () => setNotice(null) }),
            h(
              'div',
              { className: 'dshkpiq-sqlBar' },
              h(
                'label',
                { className: 'dshkpiq-field dshkpiq-fieldWide' },
                h('span', { className: 'dshkpiq-label' }, '数据源 DSN'),
                h('input', {
                  className: 'dshkpiq-input dshkpiq-sqlDsn',
                  type: 'text',
                  list: 'kpiq-sql-dsn-options',
                  value: dsn,
                  placeholder: '默认使用插件设置里的 DSN',
                  onChange: (event) => {
                    setDsn(event.target.value);
                    storeDsn(event.target.value);
                  },
                }),
                h(
                  'datalist',
                  { id: 'kpiq-sql-dsn-options' },
                  dsns.map((name) => h('option', { key: name, value: name })),
                ),
              ),
              h(
                'label',
                { className: 'dshkpiq-field' },
                h('span', { className: 'dshkpiq-label' }, '最多返回行数'),
                h('input', {
                  className: 'dshkpiq-input',
                  type: 'number',
                  min: 1,
                  max: limits.maxRowsLimit,
                  value: draftState.maxRows,
                  onChange: (event) => {
                    const next = Number.parseInt(event.target.value, 10);
                    setDraftState({
                      maxRows: Number.isFinite(next) ? Math.min(limits.maxRowsLimit, Math.max(1, next)) : limits.maxRows,
                    });
                  },
                }),
              ),
              h(
                'div',
                { className: 'dshkpiq-actions' },
                h('button', { className: 'dshkpiq-btn', onClick: test, disabled: busy }, '测试连接'),
                h(
                  'button',
                  { className: 'dshkpiq-btn dshkpiq-btnPrimary', onClick: run, disabled: busy },
                  busy ? '执行中…' : '执行',
                ),
                h('button', { className: 'dshkpiq-btn', onClick: cancel }, '停止'),
                h(
                  'button',
                  { className: 'dshkpiq-btn', onClick: () => { setText(''); setResult(null); setLocalError(null); setNotice(null); } },
                  '清空',
                ),
              ),
            ),
            h(
              'div',
              { className: 'dshkpiq-sqlMeta' },
              h('span', null, `Ctrl + Enter 执行 · 单条语句 · 上限 ${limits.maxRowsLimit} 行`),
              limits.allowWrite
                ? h('span', { className: 'dshkpiq-tag' }, '写入已开启')
                : h('span', { className: 'dshkpiq-tag' }, '只读'),
            ),
            h(
              'div',
              { className: 'dshkpiq-sqlEditor' },
              h('textarea', {
                className: 'dshkpiq-textarea',
                value: text,
                spellCheck: false,
                placeholder: "select … from dc.dc_e_erbs_eutrancellfdd_raw where DATE_ID = '20261120'",
                'aria-label': 'SQL 语句',
                onKeyDown,
                onChange: (event) => setText(event.target.value),
              }),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-sqlResultHead' },
          h('span', { className: 'dshkpiq-sqlResultTitle' }, '结果'),
          h(
            'div',
            { className: 'dshkpiq-actions' },
            h('button', { className: 'dshkpiq-btn', onClick: () => exportAs('csv'), disabled: !result }, '导出 CSV'),
            h('button', { className: 'dshkpiq-btn', onClick: () => exportAs('json'), disabled: !result }, '导出 JSON'),
            h('button', { className: 'dshkpiq-btn', onClick: copyTable, disabled: !result }, '复制表格'),
          ),
        ),
        result === null
          ? h(
              'div',
              { className: 'dshkpiq-empty' },
              '尚未执行查询。支持 SELECT / WITH / SHOW / DESCRIBE / EXPLAIN，只允许单条语句。',
              h(
                'div',
                { className: 'dshkpiq-hint' },
                "日期列是 datetime：写成 DATE_ID = '20261120'（加引号），不要写 DATE_ID = 20261120。",
              ),
            )
          : rows.length === 0
            ? h('div', { className: 'dshkpiq-empty' }, '查询成功，但没有返回任何行。')
            : h(
                'div',
                null,
                h(
                  'div',
                  { className: 'dshkpiq-tableWrap' },
                  h(
                    'table',
                    { className: 'dshkpiq-table' },
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h('th', { className: 'dshkpiq-sqlNum' }, '#'),
                        columns.map((column) =>
                          h('th', { key: `c-${column.name}`, title: column.type || '' }, column.name),
                        ),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      shownRows.map((row, index) =>
                        h(
                          'tr',
                          { key: `r-${index}` },
                          h('td', { className: 'dshkpiq-sqlNum' }, String(index + 1)),
                          columns.map((column, columnIndex) => {
                            const cell = row[columnIndex];
                            if (cell === null || cell === undefined) {
                              return h('td', { key: `${column.name}-${index}`, className: 'dshkpiq-sqlNull' }, '(NULL)');
                            }
                            return h(
                              'td',
                              { key: `${column.name}-${index}`, title: String(cell) },
                              typeof cell === 'number' ? String(cell) : String(cell),
                            );
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
                rows.length > SQL_MAX_RENDER_ROWS
                  ? h(
                      'div',
                      { className: 'dshkpiq-hint', style: { marginTop: 8 } },
                      `表格只渲染前 ${SQL_MAX_RENDER_ROWS} 行；导出与复制包含全部 ${rows.length} 行。`,
                    )
                  : null,
              ),
      );
    }

    /* ------------------------------------------------------------ root panel */

    function KpiQueryPanel(props) {
      const [tab, setTab] = useState('query');
      const [config, setConfig] = useState(null);
      const [meta, setMeta] = useState(null);
      const [kpis, setKpis] = useState([]);
      const [domains, setDomains] = useState([]);
      const [groups, setGroups] = useState([]);
      const [templates, setTemplates] = useState([]);
      const [draft, setDraft] = useState(defaultDraft);
      const [error, setError] = useState(null);
      const [notice, setNotice] = useState(null);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [booted, setBooted] = useState(false);
      const mounted = useRef(true);
      const seededKpis = useRef(false);

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
        };
      }, []);

      const loadConfig = useCallback(async () => {
        const payload = await requestJson('/config');
        if (!mounted.current) return null;
        setConfig(payload.settings || null);
        return payload;
      }, []);

      const loadMeta = useCallback(async () => {
        const payload = await requestJson('/meta');
        if (mounted.current) setMeta(payload);
        return payload;
      }, []);

      const loadKpis = useCallback(async () => {
        const payload = await requestJson('/kpis');
        if (!mounted.current) return;
        setKpis(payload.kpis || []);
        setDomains(payload.domains || []);
        if (!seededKpis.current) {
          seededKpis.current = true;
          const enabled = (payload.kpis || []).filter((kpi) => kpi.enabled);
          if (enabled.length) {
            setDraft((current) =>
              current.kpiIds.length
                ? current
                : { ...current, kpiIds: enabled.slice(0, 5).map((kpi) => kpi.id) },
            );
          }
        }
      }, []);

      const loadLibrary = useCallback(async () => {
        try {
          const [groupPayload, templatePayload] = await Promise.all([requestJson('/groups'), requestJson('/templates')]);
          if (!mounted.current) return;
          setGroups(groupPayload.groups || []);
          setTemplates(templatePayload.templates || []);
        } catch (loadError) {
          if (mounted.current) setError(loadError.message);
        }
      }, []);

      const reload = useCallback(async () => {
        await Promise.all([loadKpis(), loadLibrary()]);
      }, [loadKpis, loadLibrary]);

      useEffect(() => {
        (async () => {
          try {
            await Promise.all([loadConfig(), loadMeta(), loadKpis(), loadLibrary()]);
          } catch (bootError) {
            if (mounted.current) setError(bootError.message);
          } finally {
            if (mounted.current) setBooted(true);
          }
        })();
      }, [loadConfig, loadLibrary, loadKpis, loadMeta]);

      const notify = useCallback((message) => {
        setNotice(message);
        setError(null);
      }, []);

      const fail = useCallback((message) => {
        if (message === null || message === undefined || message === '') return;
        setError(String(message));
        setNotice(null);
      }, []);

      return h(
        'div',
        { className: 'dshkpiq-root' },
        h(
          'div',
          { className: 'dshkpiq-head' },
          h(
            'div',
            null,
            h('div', { className: 'dshkpiq-eyebrow' }, 'Ericsson LTE · Radio KPI'),
            h('div', { className: 'dshkpiq-title' }, 'KPI 查询'),
            h(
              'div',
              { className: 'dshkpiq-subtitle' },
              config
                ? `数据源 ${config.dsn}@${config.user}${config.hasPassword ? '' : '（使用 DSN 口令）'} · 每页 ${config.pageSize} 行 · 元数据 ${config.dataFile || ''}`
                : '爱立信 LTE 无线网络指标查询与分析',
            ),
          ),
          h(
            'div',
            { className: 'dshkpiq-headActions' },
            h(
              'button',
              { className: 'dshkpiq-btn', onClick: () => setSettingsOpen(true) },
              '设置',
            ),
            props.close ? h('button', { className: 'dshkpiq-btn', onClick: props.close }, '关闭') : null,
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-tabs' },
          TABS.map((item) =>
            h(
              'button',
              {
                key: item.id,
                className: `dshkpiq-tab ${tab === item.id ? 'dshkpiq-tabActive' : ''}`,
                onClick: () => setTab(item.id),
              },
              item.label,
            ),
          ),
        ),
        h(
          'div',
          { className: 'dshkpiq-body' },
          h(Banner, { kind: 'error', children: error, onClose: () => setError(null) }),
          h(Banner, { kind: 'notice', children: notice, onClose: () => setNotice(null) }),
          !booted
            ? h('div', { className: 'dshkpiq-empty' }, '正在载入…')
            : tab === 'query'
              ? h(QueryTab, { draft, setDraft, meta, kpis, onNotice: notify, onError: fail })
              : tab === 'template'
                ? h(TemplateTab, {
                    groups,
                    templates,
                    reload,
                    draft,
                    setDraft,
                    kpis,
                    onNotice: notify,
                    onError: fail,
                    onApply: () => setTab('query'),
                  })
                : tab === 'kpi'
                  ? h(KpiTab, { kpis, domains, reload, onNotice: notify, onError: fail })
                  : tab === 'counter'
                    ? h(CounterTab, { meta, onNotice: notify, onError: fail })
                    : tab === 'dashboard'
                      ? h(DashboardTab, { meta, kpis, onNotice: notify, onError: fail })
                      : tab === 'sql'
                        ? h(SqlTab, { onNotice: notify, onError: fail })
                        : h(AnalysisTab, { meta, kpis, onNotice: notify, onError: fail }),
        ),
        settingsOpen
          ? h(SettingsModal, {
              config,
              onClose: () => setSettingsOpen(false),
              onNotice: notify,
              onError: fail,
              reloadConfig: loadConfig,
            })
          : null,
      );
    }

    /* ---------------------------------------------------------------- sidebar */

    function SidebarEntry(props) {
      const size = typeof props.size === 'number' ? props.size : 18;
      const colour = props.active ? 'var(--dsw-alias-brand-primary)' : 'currentColor';
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 20 20',
          fill: 'none',
          stroke: colour,
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('line', { x1: 3.5, y1: 16.5, x2: 16.5, y2: 16.5 }),
        h('rect', { x: 4.5, y: 10, width: 2.6, height: 5 }),
        h('rect', { x: 8.7, y: 6.5, width: 2.6, height: 8.5 }),
        h('rect', { x: 12.9, y: 8.5, width: 2.6, height: 6.5 }),
      );
    }

    /* ------------------------------------------------------------------ apply */

    function closePanel(ctx) {
      const layout = ctx.get('layout');
      if (layout === undefined || typeof layout.selectPanel !== 'function') return;
      try {
        layout.selectPanel(null);
      } catch {
        try {
          layout.selectPanel('conversation');
        } catch {
          /* the shell may not expose the conversation panel in this build */
        }
      }
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(COPY_NS, { zh: COPY.zh, en: COPY.en }), 'kpi-query: copy');
      const t = ctx.locale.bind(COPY_NS);
      ctx.effect(() => injectCss(CSS_ID, CSS), 'kpi-query: styles');

      ctx.slots.inject(
        'sidebar.panellist',
        () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              label: () => t('nav'),
              locale: COPY_NS,
            },
            SidebarEntry,
          ) ?? NOOP_DISPOSER,
      );

      ctx.slots.inject(
        'main',
        () =>
          ctx.slots.register(
            { name: 'main', key: PANEL_ID, locale: COPY_NS, inject: () => ({ close: () => closePanel(ctx) }) },
            KpiQueryPanel,
          ) ?? NOOP_DISPOSER,
      );
    }

    return { name: '@local/dsh-kpi-query', inject: ['slots', 'locale'], apply };
  },
});
