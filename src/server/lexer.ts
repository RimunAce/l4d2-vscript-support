/**
 * Tokenizer for Squirrel 3.0.4 as shipped in Left 4 Dead 2.
 *
 * The lexer never throws: anything it cannot classify becomes an `Unknown`
 * token carrying a diagnostic, so the parser can keep making progress on a
 * half-typed document.
 */

export const enum TokenKind {
  EOF,
  Identifier,
  Keyword,
  Integer,
  Float,
  String,
  VerbatimString,
  Char,
  Punctuation,
  LineComment,
  BlockComment,
  DocComment,
  Unknown,
}

export interface Token {
  kind: TokenKind;
  /** Raw source slice. */
  text: string;
  /** For strings and chars, the decoded value. */
  value?: string | number;
  start: number;
  end: number;
  /** Number of line terminators between the previous token and this one. */
  newlinesBefore: number;
}

export interface LexDiagnostic {
  start: number;
  end: number;
  message: string;
  code: string;
  severity?: 'error' | 'warning';
}

export const KEYWORDS = new Set([
  'base',
  'break',
  'case',
  'catch',
  'class',
  'clone',
  'continue',
  'const',
  'constructor',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'extends',
  'false',
  'for',
  'foreach',
  'function',
  'if',
  'in',
  'instanceof',
  'local',
  'null',
  'resume',
  'return',
  'static',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'while',
  'yield',
  // `rawcall` is deliberately absent: it is not a reserved word in the 3.0.4
  // build L4D2 ships, so treating it as an identifier is the safe reading.
  '__LINE__',
  '__FILE__',
]);

/** Multi-character operators, longest first so greedy matching works. */
const PUNCTUATION = [
  '>>>=',
  '<=>',
  '>>>',
  '...',
  '<<=',
  '>>=',
  '&&=',
  '||=',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '<-',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '++',
  '--',
  '<<',
  '>>',
  '::',
  '</',
  '/>',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ';',
  ',',
  '.',
  ':',
  '?',
  '+',
  '-',
  '*',
  '/',
  '%',
  '=',
  '<',
  '>',
  '!',
  '~',
  '&',
  '|',
  '^',
  '@',
];

export interface LexResult {
  tokens: Token[];
  comments: Token[];
  diagnostics: LexDiagnostic[];
  /** Offset of the first character of each line, for fast position mapping. */
  lineStarts: number[];
}

const isDigit = (c: number) => c >= 48 && c <= 57;
const isHexDigit = (c: number) => isDigit(c) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
const isIdentStart = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c > 127;
const isIdentPart = (c: number) => isIdentStart(c) || isDigit(c);

export function tokenize(source: string): LexResult {
  const tokens: Token[] = [];
  const comments: Token[] = [];
  const diagnostics: LexDiagnostic[] = [];
  const lineStarts: number[] = [0];

  let pos = 0;
  let newlines = 0;
  const len = source.length;

  const error = (start: number, end: number, message: string, code: string, severity: 'error' | 'warning' = 'error') =>
    diagnostics.push({ start, end, message, code, severity });

  const push = (kind: TokenKind, start: number, value?: string | number) => {
    tokens.push({ kind, text: source.slice(start, pos), value, start, end: pos, newlinesBefore: newlines });
    newlines = 0;
  };

  while (pos < len) {
    const start = pos;
    const c = source.charCodeAt(pos);

    // Whitespace and line terminators.
    if (c === 10) {
      pos++;
      lineStarts.push(pos);
      newlines++;
      continue;
    }
    if (c === 13) {
      pos++;
      if (source.charCodeAt(pos) === 10) pos++;
      lineStarts.push(pos);
      newlines++;
      continue;
    }
    if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xfeff) {
      pos++;
      continue;
    }

    // Comments.
    if (c === 47 /* / */) {
      const next = source.charCodeAt(pos + 1);
      if (next === 47 /* / */) {
        while (pos < len && source.charCodeAt(pos) !== 10 && source.charCodeAt(pos) !== 13) pos++;
        comments.push({ kind: TokenKind.LineComment, text: source.slice(start, pos), start, end: pos, newlinesBefore: newlines });
        continue;
      }
      if (next === 42 /* * */) {
        const isDoc = source.charCodeAt(pos + 2) === 42 && source.charCodeAt(pos + 3) !== 47;
        pos += 2;
        let closed = false;
        while (pos < len) {
          const ch = source.charCodeAt(pos);
          if (ch === 10) lineStarts.push(pos + 1);
          if (ch === 42 && source.charCodeAt(pos + 1) === 47) {
            pos += 2;
            closed = true;
            break;
          }
          pos++;
        }
        if (!closed) error(start, pos, 'Unterminated block comment.', 'unterminated-comment');
        comments.push({
          kind: isDoc ? TokenKind.DocComment : TokenKind.BlockComment,
          text: source.slice(start, pos),
          start,
          end: pos,
          newlinesBefore: newlines,
        });
        continue;
      }
    }

    // `#` line comment (Squirrel shell-style comment).
    if (c === 35 /* # */) {
      while (pos < len && source.charCodeAt(pos) !== 10 && source.charCodeAt(pos) !== 13) pos++;
      comments.push({ kind: TokenKind.LineComment, text: source.slice(start, pos), start, end: pos, newlinesBefore: newlines });
      continue;
    }

    // Verbatim string: @"..." where "" is a literal quote and newlines are kept.
    if (c === 64 /* @ */ && source.charCodeAt(pos + 1) === 34 /* " */) {
      pos += 2;
      let value = '';
      let closed = false;
      while (pos < len) {
        const ch = source.charCodeAt(pos);
        if (ch === 34) {
          if (source.charCodeAt(pos + 1) === 34) {
            value += '"';
            pos += 2;
            continue;
          }
          pos++;
          closed = true;
          break;
        }
        if (ch === 10) lineStarts.push(pos + 1);
        value += source[pos];
        pos++;
      }
      if (!closed) error(start, pos, 'Unterminated verbatim string.', 'unterminated-string');
      push(TokenKind.VerbatimString, start, value);
      continue;
    }

    // Regular string.
    if (c === 34 /* " */) {
      pos++;
      const { value, closed } = scanEscaped(34);
      if (!closed) error(start, pos, 'Unterminated string literal.', 'unterminated-string');
      push(TokenKind.String, start, value);
      continue;
    }

    // Character literal.
    if (c === 39 /* ' */) {
      pos++;
      const { value, closed } = scanEscaped(39);
      if (!closed) error(start, pos, 'Unterminated character literal.', 'unterminated-char');
      else if (value.length !== 1) {
        error(start, pos, `A character literal must contain exactly one character, got ${value.length}.`, 'bad-char-literal');
      }
      push(TokenKind.Char, start, value.length ? value.charCodeAt(0) : 0);
      continue;
    }

    // Numbers.
    if (isDigit(c) || (c === 46 /* . */ && isDigit(source.charCodeAt(pos + 1)))) {
      scanNumber(start);
      continue;
    }

    // Identifiers and keywords.
    if (isIdentStart(c)) {
      pos++;
      while (pos < len && isIdentPart(source.charCodeAt(pos))) pos++;
      const text = source.slice(start, pos);
      push(KEYWORDS.has(text) ? TokenKind.Keyword : TokenKind.Identifier, start);
      continue;
    }

    // Operators and punctuation.
    let matched = '';
    for (const op of PUNCTUATION) {
      if (source.startsWith(op, pos)) {
        matched = op;
        break;
      }
    }
    if (matched) {
      pos += matched.length;
      push(TokenKind.Punctuation, start);
      continue;
    }

    pos++;
    error(start, pos, `Unexpected character ${JSON.stringify(source.slice(start, pos))}.`, 'unexpected-character');
    push(TokenKind.Unknown, start);
  }

  tokens.push({ kind: TokenKind.EOF, text: '', start: len, end: len, newlinesBefore: newlines });
  return { tokens, comments, diagnostics, lineStarts };

  function scanEscaped(quote: number): { value: string; closed: boolean } {
    let value = '';
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === quote) {
        pos++;
        return { value, closed: true };
      }
      if (ch === 10 || ch === 13) return { value, closed: false };
      if (ch === 92 /* \ */) {
        const escStart = pos;
        pos++;
        const esc = source[pos];
        pos++;
        switch (esc) {
          case 'a': value += '\x07'; break;
          case 'b': value += '\b'; break;
          case 'f': value += '\f'; break;
          case 'n': value += '\n'; break;
          case 'r': value += '\r'; break;
          case 't': value += '\t'; break;
          case 'v': value += '\v'; break;
          case '\\': value += '\\'; break;
          case '"': value += '"'; break;
          case "'": value += "'"; break;
          case '0': value += '\0'; break;
          case 'x':
          case 'u':
          case 'U': {
            if (esc !== 'x') {
              error(
                escStart,
                escStart + 2,
                `\\${esc} was added after Squirrel 3.0.4; Left 4 Dead 2 will read it as a literal '${esc}'. Use \\x instead.`,
                'unsupported-escape',
                'warning',
              );
            }
            const want = esc === 'x' ? 4 : esc === 'u' ? 4 : 8;
            let hex = '';
            while (hex.length < want && isHexDigit(source.charCodeAt(pos))) {
              hex += source[pos];
              pos++;
            }
            if (!hex) {
              error(escStart, pos, `Escape \\${esc} requires at least one hexadecimal digit.`, 'bad-escape');
              value += esc;
            } else {
              value += String.fromCodePoint(parseInt(hex, 16));
            }
            break;
          }
          default:
            error(escStart, pos, `Unrecognized escape sequence \\${esc ?? ''}.`, 'bad-escape');
            value += esc ?? '';
        }
        continue;
      }
      value += source[pos];
      pos++;
    }
    return { value, closed: false };
  }

  function scanNumber(start: number) {
    // Hexadecimal.
    if (source.charCodeAt(pos) === 48 && (source[pos + 1] === 'x' || source[pos + 1] === 'X')) {
      pos += 2;
      let digits = 0;
      while (pos < len && isHexDigit(source.charCodeAt(pos))) {
        pos++;
        digits++;
      }
      if (digits === 0) error(start, pos, 'Hexadecimal literal has no digits.', 'bad-number');
      if (digits > 8) error(start, pos, 'Hexadecimal literal exceeds 32 bits.', 'number-overflow');
      push(TokenKind.Integer, start, parseInt(source.slice(start + 2, pos), 16));
      return;
    }

    let isFloat = false;
    while (pos < len && isDigit(source.charCodeAt(pos))) pos++;
    if (source.charCodeAt(pos) === 46 /* . */ && source.charCodeAt(pos + 1) !== 46) {
      isFloat = true;
      pos++;
      while (pos < len && isDigit(source.charCodeAt(pos))) pos++;
    }
    const e = source.charCodeAt(pos);
    if (e === 101 || e === 69 /* e E */) {
      const save = pos;
      pos++;
      const sign = source.charCodeAt(pos);
      if (sign === 43 || sign === 45) pos++;
      if (isDigit(source.charCodeAt(pos))) {
        isFloat = true;
        while (pos < len && isDigit(source.charCodeAt(pos))) pos++;
      } else {
        pos = save;
      }
    }

    const text = source.slice(start, pos);
    if (!isFloat && /^0[0-7]+$/.test(text)) {
      push(TokenKind.Integer, start, parseInt(text, 8));
      return;
    }
    if (!isFloat && /^0[89]/.test(text)) {
      error(start, pos, `${text} looks like an octal literal but contains the digit 8 or 9.`, 'bad-number');
    }
    push(isFloat ? TokenKind.Float : TokenKind.Integer, start, isFloat ? parseFloat(text) : parseInt(text, 10));
  }
}

/** Binary-search an offset to a zero-based line number. */
export function lineAt(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
