/**
 * expr.js — safe expression engine for user-authored telecom KPI formulas.
 *
 * ZERO third-party dependencies. No eval / new Function / dynamic code generation:
 * the source is hand-tokenized and compiled to a plain-object AST which is then
 * interpreted. Untrusted formula text can never execute JavaScript.
 *
 * Grammar (recursive descent, precedence climbing, lowest → highest):
 *
 *   or           := and ( OR and )*
 *   and          := not ( AND not )*
 *   not          := NOT not | comparison            // NOT sits above comparison, like SQL
 *   comparison   := additive ( ( = == <> != < > <= >= ) additive )*   // left-associative
 *   additive     := multiplicative ( ( + | - ) multiplicative )*
 *   multiplicative := unary ( ( * | / ) unary )*
 *   unary        := ( + | - ) unary | primary
 *   primary      := number | identifier | NULL | call | ( or ) | case
 *   call         := identifier '(' [ DISTINCT ] [ or ( ',' or )* ] ')'
 *   case         := CASE ( WHEN or THEN or )+ [ ELSE or ] END
 *
 * Public API
 *   tokenize(source) -> Token[]                        throws ParseError
 *   parse(source) -> AstNode                           throws ParseError
 *   extractIdentifiers(astOrSource) -> string[]        throws ParseError if source is malformed
 *   evaluate(astOrSource, scope) -> number|null        throws ParseError if source is malformed
 *   evaluateAst(ast, scope) -> number|null             fast path, no parsing
 *   validate(source) -> { ok, error?, position?, identifiers }   never throws
 *   clearCache() -> void
 *   ParseError
 *
 * Token: { type: 'num'|'ident'|'op'|'eof', text: string, value: string|number, position: number }
 * position is always a 0-based index into the original source string, so a UI
 * can highlight source[position].
 *
 * VALUE MODEL — the important rule
 * ---------------------------------
 * Every sub-expression evaluates to either a finite `number` or `null`.
 * `null` means "no data" and poisons the whole expression: any operand that is
 * null makes the enclosing operator return null. Nothing ever degrades to 0,
 * NaN, Infinity or undefined, so "no data" can never be mistaken for a real 0.
 * `null` is also returned for: division by zero, overflow (non-finite result),
 * SQRT of a negative number, a missing scope identifier, and a scope value that
 * is null/undefined/NaN/Infinity/a non-number.
 */

/** Maximum number of parsed formulas kept in the memo cache. */
const CACHE_LIMIT = 512;

/** source string -> frozen AST. Insertion order doubles as the LRU order. */
const astCache = new Map();

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class ParseError extends Error {
  /**
   * @param {string} message   short, user-facing message (Chinese by default)
   * @param {number} position  0-based character index in the source
   * @param {string} [source]  the source that failed to parse
   */
  constructor(message, position = 0, source = '') {
    super(message);
    this.name = 'ParseError';
    this.position = position;
    this.source = source;
  }
}

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                 */
/* -------------------------------------------------------------------------- */

/** Words that are never identifiers, even though they lex like one. */
const RESERVED_WORDS = new Set([
  'case', 'when', 'then', 'else', 'end',
  'and', 'or', 'not',
  'sum', 'avg', 'count', 'distinct', 'null',
]);

/**
 * Function whitelist. `min`/`max` are the accepted argument counts (max may be
 * Infinity). Names here are also excluded from extractIdentifiers().
 * @type {Map<string, { name: string, min: number, max: number }>}
 */
const FUNCTIONS = new Map();
for (const [name, min, max] of [
  ['ABS', 1, 1],
  ['ROUND', 1, 2],
  ['MIN', 1, Infinity],
  ['MAX', 1, Infinity],
  ['NULLIF', 2, 2],
  ['COALESCE', 1, Infinity],
  ['CEIL', 1, 1],
  ['FLOOR', 1, 1],
  ['SQRT', 1, 1],
  ['POWER', 2, 2],
  ['LEAST', 1, Infinity],
  ['GREATEST', 1, Infinity],
  ['IFNULL', 2, 2],
  // Extra scalar helpers so a formula pasted from a SQL worksheet keeps working.
  ['MOD', 2, 2],
  ['TRUNC', 1, 2],
  ['SIGN', 1, 1],
  ['EXP', 1, 1],
  ['LN', 1, 1],
  ['LOG10', 1, 1],
  ['PI', 0, 0],
  // Aggregate-looking pass-throughs: identity functions in a per-row context.
  // They exist only so users can paste SQL-flavoured formulas verbatim.
  ['SUM', 1, 1],
  ['AVG', 1, 1],
  ['COUNT', 1, 1],
]) {
  FUNCTIONS.set(name.toLowerCase(), { name, min, max });
}

/** Functions that accept the SQL `DISTINCT` modifier (ignored). */
const DISTINCT_OK = new Set(['sum', 'avg', 'count']);

/**
 * Dimension columns a formula may normalise a total by, e.g.
 *
 *   sum(pmRadioRecInterferencePwrPrb1) / count(DISTINCT EUtranCellFDD)
 *
 * They are NOT counters: no dictionary row describes them, and the value is not
 * a column of the fact table select but a `count(DISTINCT ...)` the SQL generator
 * adds to every group. Recognising them here is what keeps
 * `count(DISTINCT hour_id)` from being mistaken for an unregistered counter.
 */
export const DIMENSION_NAMES = new Set([
  'date_id', 'hour_id', 'min_id',
  'eutrancellfdd', 'erbs', 'sn',
  'dim_city', 'dim_subnet', 'dim_cell', 'dim_erbs',
]);

/**
 * Scope key that carries `count([DISTINCT] dim)` for one result group. The
 * evaluator and the scope builder must agree on it, so both use this function.
 * @param {string} key lower-cased dimension name
 * @param {boolean} distinct
 */
export function dimensionScopeKey(key, distinct) {
  return `${distinct ? '__cd_' : '__cn_'}${key}`;
}

/* -------------------------------------------------------------------------- */
/* Tokenizer                                                                  */
/* -------------------------------------------------------------------------- */

const NUM_RE = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const TWO_CHAR_OPS = new Set(['<=', '>=', '<>', '!=', '==']);
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '%', '(', ')', ',', '=', '<', '>']);
const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\f', '\v', '\u00a0', '\ufeff']);

/**
 * Split formula source into tokens. Skips whitespace, "--" line comments and
 * C-style block comments. Throws ParseError on an unknown character.
 * @param {string} source
 * @returns {Array<{ type: 'num'|'ident'|'op'|'eof', text: string, value: string|number, position: number }>}
 */
export function tokenize(source) {
  if (typeof source !== 'string') {
    throw new ParseError('表达式必须为字符串', 0, String(source));
  }

  /** @type {Array<{ type: string, text: string, value: string|number, position: number }>} */
  const tokens = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];

    if (WHITESPACE.has(ch)) {
      i += 1;
      continue;
    }

    // -- line comment
    if (ch === '-' && source[i + 1] === '-') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }

    // /* block comment */
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close === -1) {
        throw new ParseError('块注释 /* 没有闭合的 */', i, source);
      }
      i = close + 2;
      continue;
    }

    // number: 123 | 1.5 | .5 | 1.5e3
    const isDigit = ch >= '0' && ch <= '9';
    const isLeadingDot = ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9';
    if (isDigit || isLeadingDot) {
      const text = NUM_RE.exec(source.slice(i))[0];
      const value = Number(text);
      if (!Number.isFinite(value)) {
        throw new ParseError(`无效的数字 "${text}"`, i, source);
      }
      tokens.push({ type: 'num', text, value, position: i });
      i += text.length;
      continue;
    }

    // identifier / keyword / function name
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const text = IDENT_RE.exec(source.slice(i))[0];
      tokens.push({ type: 'ident', text, value: text, position: i });
      i += text.length;
      continue;
    }

    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ type: 'op', text: two, value: two, position: i });
      i += 2;
      continue;
    }

    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ type: 'op', text: ch, value: ch, position: i });
      i += 1;
      continue;
    }

    if (ch === '!') {
      throw new ParseError('不支持的符号 "!"，判断不等请用 <> 或 !=', i, source);
    }
    throw new ParseError(`无法识别的字符 "${ch}"`, i, source);
  }

  tokens.push({ type: 'eof', text: '', value: '', position: n });
  return tokens;
}

/* -------------------------------------------------------------------------- */
/* Parser                                                                     */
/* -------------------------------------------------------------------------- */

class Parser {
  constructor(source) {
    this.source = source;
    this.tokens = tokenize(source);
    this.index = 0;
    /** Open-paren depth, used to give a better message when input ends early. */
    this.parenDepth = 0;
  }

  peek(offset = 0) {
    return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)];
  }

  next() {
    const token = this.tokens[this.index];
    if (this.index < this.tokens.length - 1) this.index += 1;
    return token;
  }

  /** True when the current token is the given identifier keyword (case-insensitive). */
  atKeyword(word) {
    const token = this.peek();
    return token.type === 'ident' && token.text.toLowerCase() === word;
  }

  atOp(text) {
    const token = this.peek();
    return token.type === 'op' && token.text === text;
  }

  eatOp(text) {
    if (this.atOp(text)) {
      this.next();
      return true;
    }
    return false;
  }

  error(message, position) {
    return new ParseError(message, position, this.source);
  }

  /** A whole expression; also the top-level entry point. */
  parseProgram() {
    if (this.peek().type === 'eof') {
      throw this.error('表达式为空', 0);
    }
    const node = this.parseOr();
    const token = this.peek();
    if (token.type !== 'eof') {
      if (token.type === 'op' && token.text === ')') {
        throw this.error('括号不匹配，缺少左括号 "("', token.position);
      }
      throw this.error(`表达式在 "${token.text}" 处有多余内容`, token.position);
    }
    return node;
  }

  parseOr() {
    let left = this.parseAnd();
    while (this.atKeyword('or')) {
      this.next();
      left = { type: 'binary', op: 'or', left, right: this.parseAnd() };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseNot();
    while (this.atKeyword('and')) {
      this.next();
      left = { type: 'binary', op: 'and', left, right: this.parseNot() };
    }
    return left;
  }

  parseNot() {
    if (this.atKeyword('not')) {
      const token = this.next();
      return { type: 'unary', op: 'not', operand: this.parseNot(), position: token.position };
    }
    return this.parseComparison();
  }

  parseComparison() {
    let left = this.parseAdditive();
    for (;;) {
      const token = this.peek();
      if (token.type !== 'op') break;
      if (token.text !== '=' && token.text !== '==' && token.text !== '<>' && token.text !== '!='
        && token.text !== '<' && token.text !== '>' && token.text !== '<=' && token.text !== '>=') {
        break;
      }
      this.next();
      left = {
        type: 'binary',
        op: token.text,
        left,
        right: this.parseAdditive(),
        position: token.position,
      };
    }
    return left;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    for (;;) {
      const token = this.peek();
      if (token.type !== 'op' || (token.text !== '+' && token.text !== '-')) break;
      this.next();
      left = {
        type: 'binary',
        op: token.text,
        left,
        right: this.parseMultiplicative(),
        position: token.position,
      };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    for (;;) {
      const token = this.peek();
      if (token.type !== 'op' || (token.text !== '*' && token.text !== '/' && token.text !== '%')) break;
      this.next();
      left = {
        type: 'binary',
        op: token.text,
        left,
        right: this.parseUnary(),
        position: token.position,
      };
    }
    return left;
  }

  parseUnary() {
    const token = this.peek();
    if (token.type === 'op' && (token.text === '+' || token.text === '-')) {
      this.next();
      return { type: 'unary', op: token.text, operand: this.parseUnary(), position: token.position };
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const token = this.peek();

    if (token.type === 'num') {
      this.next();
      return { type: 'number', value: token.value, position: token.position };
    }

    if (token.type === 'eof') {
      throw this.error(
        this.parenDepth > 0 ? '表达式意外结束，缺少右括号 ")"' : '表达式意外结束，缺少操作数',
        token.position,
      );
    }

    if (token.type === 'op') {
      if (token.text === '(') {
        this.next();
        this.parenDepth += 1;
        const inner = this.parseOr();
        this.parenDepth -= 1;
        if (!this.eatOp(')')) {
          const next = this.peek();
          throw this.error(
            next.type === 'eof' ? '表达式意外结束，缺少右括号 ")"' : `缺少右括号 ")"，实际遇到 "${next.text}"`,
            next.position,
          );
        }
        return inner;
      }
      if (token.text === ')') {
        throw this.error('意外的右括号 ")"', token.position);
      }
      throw this.error(`意外的符号 "${token.text}"，此处需要数值、变量名或函数`, token.position);
    }

    // identifier: keyword, function call, NULL literal or column reference
    const word = token.text.toLowerCase();

    if (word === 'case') return this.parseCase();
    if (word === 'when' || word === 'then' || word === 'else' || word === 'end') {
      throw this.error(`"${token.text}" 只能出现在 CASE 表达式中`, token.position);
    }
    if (word === 'and' || word === 'or' || word === 'not') {
      throw this.error(`意外的关键字 "${token.text}"，此处需要操作数`, token.position);
    }
    if (word === 'null') {
      this.next();
      return { type: 'literal', value: null, position: token.position };
    }

    if (this.peek(1).type === 'op' && this.peek(1).text === '(') {
      return this.parseCall();
    }

    this.next();
    return { type: 'identifier', name: token.text, key: word, position: token.position };
  }

  parseCall() {
    const nameToken = this.next(); // function name
    const key = nameToken.text.toLowerCase();
    const spec = FUNCTIONS.get(key);
    if (!spec) {
      throw this.error(`未知函数 ${nameToken.text}`, nameToken.position);
    }

    this.next(); // '('
    this.parenDepth += 1;

    let distinct = false;
    if (this.atKeyword('distinct')) {
      if (!DISTINCT_OK.has(key)) {
        throw this.error(`函数 ${spec.name} 不支持 DISTINCT`, this.peek().position);
      }
      distinct = true;
      this.next();
    }
    void distinct; // intentionally ignored: aggregates are identity in row context

    const args = [];
    if (!this.atOp(')')) {
      // `count(*)` is accepted so a pasted SQL formula keeps working: with
      // per-row identity semantics `*` contributes a constant 1.
      if (this.atOp('*') && (key === 'count' || key === 'sum' || key === 'avg')) {
        const star = this.next();
        args.push({ type: 'number', value: 1, position: star.position });
      } else {
        args.push(this.parseOr());
      }
      while (this.eatOp(',')) {
        args.push(this.parseOr());
      }
    }

    if (!this.eatOp(')')) {
      const next = this.peek();
      throw this.error(
        next.type === 'eof'
          ? '表达式意外结束，缺少右括号 ")"'
          : `函数 ${spec.name} 缺少右括号 ")"，实际遇到 "${next.text}"`,
        next.position,
      );
    }
    this.parenDepth -= 1;

    if (args.length < spec.min || args.length > spec.max) {
      throw this.error(arityMessage(spec), nameToken.position);
    }

    const node = { type: 'call', name: spec.name, key, args, position: nameToken.position };
    if (distinct) node.distinct = true;
    return node;
  }

  parseCase() {
    const caseToken = this.next(); // CASE
    const whens = [];

    while (this.atKeyword('when')) {
      this.next();
      const test = this.parseOr();
      if (!this.atKeyword('then')) {
        const next = this.peek();
        throw this.error(
          next.type === 'eof' ? 'CASE 表达式意外结束，缺少 THEN' : `CASE 缺少 THEN，实际遇到 "${next.text}"`,
          next.position,
        );
      }
      this.next(); // THEN
      const value = this.parseOr();
      whens.push({ when: test, then: value });
    }

    if (whens.length === 0) {
      const next = this.peek();
      throw this.error(
        next.type === 'eof' ? 'CASE 表达式意外结束，缺少 WHEN' : `CASE 缺少 WHEN 条件，实际遇到 "${next.text}"`,
        next.position,
      );
    }

    let otherwise = null;
    if (this.atKeyword('else')) {
      this.next();
      otherwise = this.parseOr();
    }

    if (!this.atKeyword('end')) {
      const next = this.peek();
      throw this.error(
        next.type === 'eof' ? 'CASE 表达式意外结束，缺少 END' : `CASE 缺少 END，实际遇到 "${next.text}"`,
        next.position,
      );
    }
    this.next(); // END

    return { type: 'case', whens, else: otherwise, position: caseToken.position };
  }
}

/** Build the user-facing arity error, e.g. `函数 ROUND 需要 1~2 个参数`. */
function arityMessage(spec) {
  if (spec.min === spec.max) {
    return `函数 ${spec.name} 需要 ${spec.min} 个参数`;
  }
  if (spec.max === Infinity) {
    return `函数 ${spec.name} 需要 ${spec.min} 个及以上参数`;
  }
  return `函数 ${spec.name} 需要 ${spec.min}~${spec.max} 个参数`;
}

/* -------------------------------------------------------------------------- */
/* Public parsing entry points                                                */
/* -------------------------------------------------------------------------- */

/**
 * Parse source into an AST. Always returns a fresh tree (no cache), so callers
 * may mutate or tag it freely.
 * @param {string} source
 * @returns {object} AstNode
 * @throws {ParseError}
 */
export function parse(source) {
  return new Parser(source).parseProgram();
}

/** Recursively freeze an AST so the shared cached copies cannot be mutated. */
function freezeTree(node) {
  if (!node || typeof node !== 'object' || Object.isFrozen(node)) return node;
  Object.freeze(node);
  if (node.type === 'binary') {
    freezeTree(node.left);
    freezeTree(node.right);
  } else if (node.type === 'unary') {
    freezeTree(node.operand);
  } else if (node.type === 'call') {
    for (const arg of node.args) freezeTree(arg);
  } else if (node.type === 'case') {
    for (const branch of node.whens) {
      freezeTree(branch.when);
      freezeTree(branch.then);
    }
    freezeTree(node.else);
  }
  return node;
}

/**
 * Parse with the memo cache (LRU, CACHE_LIMIT entries). Used by evaluate(),
 * validate() and extractIdentifiers() so a formula typed as a string is only
 * compiled once even when it runs for tens of thousands of rows.
 */
function cachedParse(source) {
  const hit = astCache.get(source);
  if (hit !== undefined) {
    // Refresh LRU position: delete + re-insert moves the key to the end.
    if (astCache.size > 1) {
      astCache.delete(source);
      astCache.set(source, hit);
    }
    return hit;
  }
  const ast = freezeTree(parse(source));
  if (astCache.size >= CACHE_LIMIT) {
    const oldest = astCache.keys().next().value;
    if (oldest !== undefined) astCache.delete(oldest);
  }
  astCache.set(source, ast);
  return ast;
}

/** Drop every cached AST. Useful for tests and long-lived hosts. */
export function clearCache() {
  astCache.clear();
}

/* -------------------------------------------------------------------------- */
/* Evaluation                                                                 */
/* -------------------------------------------------------------------------- */

/** Coerce anything to a finite number, or null ("no data"). */
function toNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Keep arithmetic results inside the value model (null on overflow). */
function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

/**
 * Build the case-insensitive lookup index once per evaluate() call.
 * Later keys win when two scope keys differ only by case.
 * @param {Record<string, unknown>|Map<string, unknown>|null|undefined} scope
 * @returns {Map<string, unknown>}
 */
function buildLookup(scope) {
  const lookup = new Map();
  if (!scope) return lookup;
  if (scope instanceof Map) {
    for (const [key, value] of scope) {
      lookup.set(String(key).toLowerCase(), value);
    }
    return lookup;
  }
  if (typeof scope === 'object') {
    for (const key of Object.keys(scope)) {
      lookup.set(key.toLowerCase(), scope[key]);
    }
  }
  return lookup;
}

/** SQL-like rounding: halves go away from zero (Math.round rounds toward +∞). */
function roundHalfAwayFromZero(value) {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

/**
 * Interpret a node. `lookup` is the lower-cased Map built by buildLookup().
 * @returns {number|null}
 */
function evalNode(node, lookup) {
  switch (node.type) {
    case 'number':
      return node.value;

    case 'literal':
      return node.value === null ? null : toNumberOrNull(node.value);

    case 'identifier':
      return toNumberOrNull(lookup.get(node.key));

    case 'unary': {
      if (node.op === 'not') {
        const value = evalNode(node.operand, lookup);
        if (value === null) return null;
        return value === 0 ? 1 : 0;
      }
      const value = evalNode(node.operand, lookup);
      if (value === null) return null;
      // Unary '+' is a no-op, unary '-' negates. Both stay finite for finite input.
      return node.op === '-' ? -value : value;
    }

    case 'binary':
      return evalBinary(node, lookup);

    case 'call':
      return evalCall(node, lookup);

    case 'case': {
      for (const branch of node.whens) {
        const test = evalNode(branch.when, lookup);
        // A null test means "unknown", which SQL treats as not matched: skip the
        // branch instead of poisoning the whole CASE.
        if (test !== null && test !== 0) {
          return evalNode(branch.then, lookup);
        }
      }
      return node.else === null ? null : evalNode(node.else, lookup);
    }

    default:
      throw new TypeError(`expr: 未知的 AST 节点类型 "${node.type}"`);
  }
}

function evalBinary(node, lookup) {
  const op = node.op;

  if (op === 'and' || op === 'or') {
    const left = evalNode(node.left, lookup);
    const right = evalNode(node.right, lookup);
    if (left === null || right === null) return null;
    // Truthiness follows SQL: 0 is false, every other number is true.
    return op === 'and'
      ? (left !== 0 && right !== 0 ? 1 : 0)
      : (left !== 0 || right !== 0 ? 1 : 0);
  }

  const left = evalNode(node.left, lookup);
  if (left === null) return null;
  const right = evalNode(node.right, lookup);
  if (right === null) return null;

  switch (op) {
    case '+':
      return finiteOrNull(left + right);
    case '-':
      return finiteOrNull(left - right);
    case '*':
      return finiteOrNull(left * right);
    case '/':
      // Division by zero has no meaning for a KPI: null, never Infinity/NaN.
      if (right === 0) return null;
      return finiteOrNull(left / right);
    case '%':
      // Same rule as MOD: no meaning when the divisor is 0.
      if (right === 0) return null;
      return finiteOrNull(left % right);
    case '=':
    case '==':
      return left === right ? 1 : 0;
    case '<>':
    case '!=':
      return left !== right ? 1 : 0;
    case '<':
      return left < right ? 1 : 0;
    case '>':
      return left > right ? 1 : 0;
    case '<=':
      return left <= right ? 1 : 0;
    case '>=':
      return left >= right ? 1 : 0;
    default:
      throw new TypeError(`expr: 未知的运算符 "${op}"`);
  }
}

function evalArgs(node, lookup) {
  const values = [];
  for (const arg of node.args) values.push(evalNode(arg, lookup));
  return values;
}

/**
 * `count(dim)` / `count(DISTINCT dim)`: the SQL generator pre-computes these per
 * group and exposes them under a reserved scope key, so the evaluator only has
 * to fetch the number. Returns undefined when the call is not a dimension count
 * (the caller then falls back to the row-context identity rule).
 */
function evalDimensionCount(node, lookup) {
  if (node.key !== 'count' && node.key !== 'sum') return undefined;
  const arg = node.args.length === 1 ? node.args[0] : null;
  if (!arg || arg.type !== 'identifier') return undefined;
  if (!DIMENSION_NAMES.has(arg.key)) return undefined;
  return toNumberOrNull(lookup.get(dimensionScopeKey(arg.key, node.distinct === true)));
}

function evalCall(node, lookup) {
  switch (node.key) {
    /* ---- pass-through aggregates (identity in row context) ---------------- */
    case 'sum':
    case 'avg':
    case 'count': {
      // `count(DISTINCT EUtranCellFDD)` is a real per-group distinct count, not a
      // row value: resolve it from the pre-aggregated scope key first.
      const counted = evalDimensionCount(node, lookup);
      if (counted !== undefined) return counted;
      // `COUNT(*)` is one row's worth of rows; a plain counter aggregate is the
      // identity (the SQL layer already summed it over the group).
      const arg = node.args[0];
      if (arg && arg.type === 'number' && node.key === 'count') return arg.value;
      // `SUM(DISTINCT x)` is accepted for SQL compatibility; DISTINCT is ignored
      // and the single argument is returned unchanged.
      return evalNode(node.args[0], lookup);
    }

    /* ---- null-propagating min/max family -------------------------------- */
    case 'min':
    case 'least':
    case 'max':
    case 'greatest': {
      const wantMin = node.key === 'min' || node.key === 'least';
      let best = null;
      for (const arg of node.args) {
        const value = evalNode(arg, lookup);
        if (value === null) return null; // propagate, never skip
        if (best === null) best = value;
        else if (wantMin ? value < best : value > best) best = value;
      }
      return best;
    }

    /* ---- first non-null -------------------------------------------------- */
    case 'coalesce':
    case 'ifnull': {
      for (const arg of node.args) {
        const value = evalNode(arg, lookup);
        if (value !== null) return value;
      }
      return null;
    }

    /* ---- NULLIF(a,b): null when a = b ----------------------------------- */
    case 'nullif': {
      const a = evalNode(node.args[0], lookup);
      if (a === null) return null;
      const b = evalNode(node.args[1], lookup);
      // `a = NULL` is unknown, so the comparison cannot match: return a.
      if (b === null) return a;
      return a === b ? null : a;
    }

    /* ---- unary math ------------------------------------------------------ */
    case 'abs': {
      const x = evalNode(node.args[0], lookup);
      return x === null ? null : Math.abs(x);
    }
    case 'ceil': {
      const x = evalNode(node.args[0], lookup);
      return x === null ? null : Math.ceil(x);
    }
    case 'floor': {
      const x = evalNode(node.args[0], lookup);
      return x === null ? null : Math.floor(x);
    }
    case 'sqrt': {
      const x = evalNode(node.args[0], lookup);
      if (x === null) return null;
      return x < 0 ? null : Math.sqrt(x); // no complex numbers
    }
    case 'power': {
      const x = evalNode(node.args[0], lookup);
      if (x === null) return null;
      const y = evalNode(node.args[1], lookup);
      if (y === null) return null;
      return finiteOrNull(Math.pow(x, y)); // 0**-1 and (-8)**0.5 -> null
    }

    /* ---- ROUND(x[,d]) ---------------------------------------------------- */
    case 'round': {
      const x = evalNode(node.args[0], lookup);
      if (x === null) return null;
      let digits = 0;
      if (node.args.length > 1) {
        const d = evalNode(node.args[1], lookup);
        if (d === null) return null;
        if (!Number.isInteger(d)) {
          // Truncate towards zero, like CAST(d AS int); absurd d is clamped.
          digits = Math.trunc(d);
        } else {
          digits = d;
        }
      }
      if (!Number.isFinite(digits)) return null;
      if (digits > 15) digits = 15;
      if (digits < -15) digits = -15;

      if (digits === 0) return roundHalfAwayFromZero(x);

      const factor = Math.pow(10, digits);
      const scaled = x * factor;
      if (!Number.isFinite(scaled)) return x; // already beyond rounding precision
      const rounded = roundHalfAwayFromZero(scaled);
      return finiteOrNull(rounded / factor);
    }

    /* ---- SQL scalar helpers ---------------------------------------------- */
    case 'mod': {
      const x = evalNode(node.args[0], lookup);
      if (x === null) return null;
      const y = evalNode(node.args[1], lookup);
      if (y === null) return null;
      // SQL MOD follows the sign of the dividend and has no meaning when y = 0.
      if (y === 0) return null;
      return finiteOrNull(x % y);
    }
    case 'trunc': {
      const x = evalNode(node.args[0], lookup);
      if (x === null) return null;
      let digits = 0;
      if (node.args.length > 1) {
        const d = evalNode(node.args[1], lookup);
        if (d === null) return null;
        digits = Math.trunc(d);
      }
      if (!Number.isFinite(digits)) return null;
      if (digits > 15) return x;
      if (digits < -15) return 0;
      const factor = Math.pow(10, digits);
      // Math.trunc keeps the digit-toward-zero behaviour, unlike ROUND.
      const scaled = x * factor;
      if (!Number.isFinite(scaled)) return x;
      return finiteOrNull(Math.trunc(scaled) / factor);
    }
    case 'sign': {
      const x = evalNode(node.args[0], lookup);
      if (x === null) return null;
      return x === 0 ? 0 : x > 0 ? 1 : -1;
    }
    case 'exp': {
      const x = evalNode(node.args[0], lookup);
      return x === null ? null : finiteOrNull(Math.exp(x));
    }
    case 'ln': {
      const x = evalNode(node.args[0], lookup);
      if (x === null || x <= 0) return null; // logs of non-positives have no meaning
      return finiteOrNull(Math.log(x));
    }
    case 'log10': {
      const x = evalNode(node.args[0], lookup);
      if (x === null || x <= 0) return null;
      return finiteOrNull(Math.log10(x));
    }
    case 'pi':
      return Math.PI;

    default:
      // Unreachable: the parser rejects unknown functions.
      throw new TypeError(`expr: 未知函数 "${node.name}"`);
  }
}

/**
 * Evaluate an already-parsed AST. Builds a fresh case-insensitive lookup index
 * per call, which is the cheapest correct option for a flat scope object.
 * @param {object} ast
 * @param {Record<string, unknown>|Map<string, unknown>|null|undefined} scope
 * @returns {number|null}
 */
export function evaluateAst(ast, scope) {
  if (!ast || typeof ast !== 'object' || typeof ast.type !== 'string') {
    throw new TypeError('evaluateAst: 需要 parse() 返回的 AST 节点');
  }
  return evalNode(ast, buildLookup(scope));
}

/**
 * Evaluate an AST or a formula string. Strings are parsed once and memoized, so
 * calling this per row is cheap.
 * @param {object|string} astOrSource
 * @param {Record<string, unknown>|Map<string, unknown>|null|undefined} scope
 * @returns {number|null}
 * @throws {ParseError} when a string does not parse
 */
export function evaluate(astOrSource, scope) {
  const ast = typeof astOrSource === 'string' ? cachedParse(astOrSource) : astOrSource;
  return evaluateAst(ast, scope);
}

/* -------------------------------------------------------------------------- */
/* Introspection                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Collect the column/counter names referenced by an expression, in first-seen
 * order, de-duplicated case-insensitively (the first spelling wins). Reserved
 * words and whitelisted function names are excluded.
 * @param {object|string} astOrSource
 * @returns {string[]}
 * @throws {ParseError} when a string does not parse
 */
export function extractIdentifiers(astOrSource) {
  const ast = typeof astOrSource === 'string' ? cachedParse(astOrSource) : astOrSource;
  if (!ast || typeof ast !== 'object' || typeof ast.type !== 'string') {
    throw new TypeError('extractIdentifiers: 需要表达式字符串或 parse() 返回的 AST 节点');
  }
  /** @type {string[]} */
  const out = [];
  const seen = new Set();

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'identifier':
        if (!seen.has(node.key)) {
          seen.add(node.key);
          out.push(node.name);
        }
        return;
      case 'unary':
        visit(node.operand);
        return;
      case 'binary':
        visit(node.left);
        visit(node.right);
        return;
      case 'call':
        for (const arg of node.args) visit(arg);
        return;
      case 'case':
        for (const branch of node.whens) {
          visit(branch.when);
          visit(branch.then);
        }
        if (node.else) visit(node.else);
        return;
      default:
        return;
    }
  };

  visit(ast);
  return out;
}

/* -------------------------------------------------------------------------- */
/* validate                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Parse-only validation for a UI. Never throws: on failure it reports a short
 * message plus the 0-based character index of the offending character.
 * @param {string} source
 * @returns {{ ok: boolean, error?: string, position?: number, identifiers: string[] }}
 */
export function validate(source) {
  /** @type {string[]} */
  const identifiers = [];
  if (typeof source !== 'string' || source.trim() === '') {
    return { ok: false, error: '表达式为空', position: 0, identifiers };
  }
  try {
    const ast = cachedParse(source);
    return { ok: true, identifiers: extractIdentifiers(ast) };
  } catch (err) {
    if (err instanceof ParseError) {
      return { ok: false, error: err.message, position: err.position, identifiers };
    }
    // Defensive: validate() must never throw, whatever happens.
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    return { ok: false, error: `解析失败：${message}`, position: 0, identifiers };
  }
}
