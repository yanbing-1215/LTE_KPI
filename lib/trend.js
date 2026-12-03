/**
 * Trend analysis for a daily KPI series.
 *
 * A dashboard cannot answer "is this getting worse?" with a bare first/last
 * comparison: two endpoints of a noisy series can move in opposite directions
 * on consecutive days. This module therefore combines three pieces of evidence
 *
 *   1. the least-squares slope over time (direction + magnitude, per day),
 *   2. R² of that fit (how much of the movement the trend actually explains),
 *   3. the difference between the mean of the first and second half,
 *
 * and only calls a series 恶化 / 改善 when the slope clears a percentage
 * threshold and the second half agrees with it. Anything else is 基本平稳, and
 * the caller can still see the raw slope and R² for its own judgement.
 *
 * Direction semantics follow the KPI store: `direction === 'low'` means LOW is
 * the bad side (建立成功率, 覆盖类), `'high'` means HIGH is the bad side
 * (干扰, 掉话率, 拥塞). The verdict is always expressed as "bad side" movement,
 * so the caller never has to re-interpret it per KPI.
 */

/**
 * `flatPct`  — |slope| below this many percent of the mean per day is 平稳.
 * `minR2`    — below this the straight line explains too little to be trusted.
 * `strong*`  — what it takes to call the trend 明确 rather than 较明显.
 */
export const SENSITIVITY_PRESETS = {
  sensitive: { flatPct: 0.8, minR2: 0.15, strongR2: 0.5, strongPct: 2 },
  standard: { flatPct: 1.5, minR2: 0.25, strongR2: 0.6, strongPct: 3 },
  relaxed: { flatPct: 3, minR2: 0.4, strongR2: 0.7, strongPct: 5 },
};

export const DEFAULT_SENSITIVITY = 'standard';

export const VERDICT_LABELS = { worsening: '恶化', improving: '改善', flat: '平稳' };

export const CONFIDENCE_LABELS = { strong: '趋势明确', moderate: '趋势较明显', weak: '趋势不显著', none: '数据不足' };

export function normalizeSensitivity(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SENSITIVITY_PRESETS, key) ? key : DEFAULT_SENSITIVITY;
}

function round(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function badSignOf(direction) {
  // 'high' (higher is worse) keeps the sign; 'low' (lower is worse) flips it,
  // so a positive result always means "moving toward the dangerous side".
  return direction === 'low' ? -1 : 1;
}

/**
 * @param {Array<{date?:string, value:number|null}>} points ordered by date,
 *   nulls allowed (they are dropped from the maths but keep the x spacing).
 * @param {'high'|'low'} direction which side is bad
 * @param {keyof SENSITIVITY_PRESETS} sensitivity
 */
export function analyzeTrend(points, direction, sensitivity) {
  const preset = SENSITIVITY_PRESETS[normalizeSensitivity(sensitivity)];
  const rows = Array.isArray(points) ? points : [];

  const clean = [];
  for (let index = 0; index < rows.length; index += 1) {
    const point = rows[index];
    const value = point !== null && typeof point === 'object' ? point.value : point;
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    clean.push({ x: index, date: String((point && point.date) || ''), value });
  }

  const empty = {
    count: 0,
    first: null,
    last: null,
    mean: null,
    min: null,
    max: null,
    slope: null,
    slopePct: null,
    r2: null,
    totalPct: null,
    halfChangePct: null,
    verdict: 'flat',
    confidence: 'none',
    note: '区间内没有数据',
    // Every return shape carries `flip`, because the UI swaps verdicts in place
    // and must not have to special-case the short series.
    flip: { verdict: 'flat', confidence: 'none', note: '区间内没有数据' },
  };
  if (clean.length === 0) return empty;

  let total = 0;
  let lowest = clean[0];
  let highest = clean[0];
  for (let index = 0; index < clean.length; index += 1) {
    const item = clean[index];
    total += item.value;
    if (item.value < lowest.value) lowest = item;
    if (item.value > highest.value) highest = item;
  }
  const mean = total / clean.length;
  const first = clean[0];
  const last = clean[clean.length - 1];

  const base = {
    count: clean.length,
    first: { date: first.date, value: round(first.value, 6) },
    last: { date: last.date, value: round(last.value, 6) },
    mean: round(mean, 6),
    min: { date: lowest.date, value: round(lowest.value, 6) },
    max: { date: highest.date, value: round(highest.value, 6) },
  };

  if (clean.length < 3) {
    const note = `仅 ${clean.length} 天数据，不足以判断趋势`;
    return {
      ...base,
      slope: null,
      slopePct: null,
      r2: null,
      totalPct: null,
      halfChangePct: null,
      verdict: 'flat',
      confidence: 'none',
      note,
      flip: { verdict: 'flat', confidence: 'none', note },
    };
  }

  // Least squares on the real day offsets, so a gap in the middle (a day with no
  // data) stretches the line instead of being silently compressed.
  let sumX = 0;
  let sumY = 0;
  for (const item of clean) {
    sumX += item.x;
    sumY += item.value;
  }
  const meanX = sumX / clean.length;
  const meanY = sumY / clean.length;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const item of clean) {
    const dx = item.x - meanX;
    const dy = item.value - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }

  const slope = sxx === 0 ? 0 : sxy / sxx;
  const r2 = sxx === 0 || syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  const slopePct = mean === 0 ? null : (slope / Math.abs(mean)) * 100;
  const totalPct = first.value === 0 ? null : ((last.value - first.value) / Math.abs(first.value)) * 100;

  // First-half vs second-half means: a second, independent read on the
  // direction. Endpoint noise cannot fake it because every point votes.
  const half = Math.floor(clean.length / 2);
  const firstHalf = clean.slice(0, half);
  const secondHalf = clean.slice(clean.length - half);
  const avgOf = (list) => list.reduce((sum, item) => sum + item.value, 0) / list.length;
  const halfDiff = avgOf(secondHalf) - avgOf(firstHalf);
  const halfChangePct = mean === 0 ? null : (halfDiff / Math.abs(mean)) * 100;

  const magnitude = slopePct === null ? 0 : Math.abs(slopePct);
  const sign = slopePct === null ? 0 : Math.sign(slopePct);
  const halfSign = halfChangePct === null ? 0 : Math.sign(halfChangePct);

  const significant = magnitude >= preset.flatPct && r2 >= preset.minR2 && sign !== 0;
  // Disagreement between the fit and the halves means the movement is not a
  // trend but a step or a spike: report 平稳 and say so.
  const agreed = halfSign === 0 || sign === 0 ? true : sign === halfSign;

  const pctText = slopePct === null ? '—' : `${slopePct > 0 ? '+' : ''}${round(slopePct, 2)}%/天`;

  /**
   * The verdict for one reading of "which side is bad". The same statistics give
   * the opposite answer when the direction flips, and callers need both: KPI
   * dictionaries disagree about direction for ratio KPIs (a 成功率 is often
   * stored as 'high'), so the UI lets the user flip a board and must be able to
   * do it without re-querying the database.
   */
  const judge = (dir) => {
    if (!significant || !agreed) {
      const note = significant && !agreed
        ? `波动为主：拟合斜率 ${pctText}，但前后半段方向不一致`
        : `基本平稳：拟合斜率 ${pctText}，未达到判定阈值`;
      // 'none' is reserved for "not enough readings" (the early returns above).
      // A flat verdict on a real series is a weak reading, not missing data —
      // otherwise the board's 数据不足 counter would swallow every quiet KPI.
      return { verdict: 'flat', confidence: 'weak', note };
    }
    const verdict = sign * badSignOf(dir) > 0 ? 'worsening' : 'improving';
    // Two independent ways to be 明确: a large move on an acceptable fit, or an
    // excellent fit that already clears the flat gate. Requiring BOTH would
    // report a perfect straight line as merely 较明显 just because its slope is
    // modest, which undersells a trend with R² ≈ 1.
    const strongMagnitude = magnitude >= preset.strongPct && r2 >= preset.minR2;
    const strongFit = r2 >= preset.strongR2 && magnitude >= preset.flatPct;
    const confidence = strongMagnitude || strongFit ? 'strong' : magnitude >= preset.strongPct || r2 >= preset.strongR2 ? 'moderate' : 'weak';
    const note = `${verdict === 'worsening' ? '恶化' : '改善'}：拟合斜率 ${pctText}，${CONFIDENCE_LABELS[confidence]}`;
    return { verdict, confidence, note };
  };

  const primary = judge(direction);
  const opposite = judge(direction === 'low' ? 'high' : 'low');

  return {
    ...base,
    slope: round(slope, 6),
    slopePct: round(slopePct, 4),
    r2: round(r2, 4),
    totalPct: round(totalPct, 4),
    halfChangePct: round(halfChangePct, 4),
    verdict: primary.verdict,
    confidence: primary.confidence,
    note: primary.note,
    flip: { verdict: opposite.verdict, confidence: opposite.confidence, note: opposite.note },
  };
}

/** Ranks a verdict for "worst first" ordering in the UI. */
export function verdictRank(verdict) {
  if (verdict === 'worsening') return 2;
  if (verdict === 'improving') return 0;
  return 1;
}
