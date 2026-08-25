/**
 * Error-tolerant recursive-descent parser for Squirrel 3.0.4.
 *
 * Every `parseX` returns a node even when the input is malformed; problems are
 * recorded as diagnostics and the parser resynchronizes at statement
 * boundaries. That keeps editor features working while the user types.
 */

import type * as A from './ast';
import { KEYWORDS, TokenKind, tokenize, type LexDiagnostic, type Token } from './lexer';

export interface ParseDiagnostic extends LexDiagnostic {
  severity: 'error' | 'warning';
}

export interface ParseResult {
  program: A.Program;
  diagnostics: ParseDiagnostic[];
  comments: Token[];
  lineStarts: number[];
  /** Doc comments keyed by the offset of the token they precede. */
  docs: Map<number, string>;
}

/** Assignment operators, including Squirrel's `<-` new-slot operator. */
const ASSIGN_OPS = new Set(['=', '<-', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']);

/** Binary operator precedence; higher binds tighter. */
const BINARY_PRECEDENCE: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '|': 3,
  '^': 4,
  '&': 5,
  '==': 6,
  '!=': 6,
  '<=>': 6,
  '<': 7,
  '<=': 7,
  '>': 7,
  '>=': 7,
  in: 7,
  instanceof: 7,
  '<<': 8,
  '>>': 8,
  '>>>': 8,
  '+': 9,
  '-': 9,
  '*': 10,
  '/': 10,
  '%': 10,
};

const STATEMENT_STARTERS = new Set([
  'if',
  'while',
  'do',
  'for',
  'foreach',
  'switch',
  'local',
  'const',
  'enum',
  'function',
  'class',
  'return',
  'yield',
  'break',
  'continue',
  'throw',
  'try',
]);

export function parse(source: string): ParseResult {
  const lex = tokenize(source);
  const tokens = lex.tokens;
  const diagnostics: ParseDiagnostic[] = lex.diagnostics.map((d) => ({ ...d, severity: d.severity ?? 'error' }));

  // Map each doc comment to the offset of the first token after it.
  const docs = new Map<number, string>();
  {
    let ti = 0;
    for (const comment of lex.comments) {
      if (comment.kind !== TokenKind.DocComment) continue;
      while (ti < tokens.length && tokens[ti].start < comment.end) ti++;
      if (ti < tokens.length) docs.set(tokens[ti].start, cleanDocComment(comment.text));
    }
  }

  let i = 0;
  /** Guards against pathological inputs looping forever. */
  let errorBudget = 500;

  const peek = (offset = 0): Token => tokens[Math.min(i + offset, tokens.length - 1)];
  const at = (text: string, offset = 0): boolean => {
    const t = peek(offset);
    return (t.kind === TokenKind.Punctuation || t.kind === TokenKind.Keyword) && t.text === text;
  };
  const atIdentifier = (offset = 0): boolean => peek(offset).kind === TokenKind.Identifier;
  const atEnd = (): boolean => peek().kind === TokenKind.EOF;
  const next = (): Token => tokens[Math.min(i++, tokens.length - 1)];

  function error(message: string, code: string, token: Token = peek(), severity: 'error' | 'warning' = 'error') {
    if (errorBudget-- <= 0) return;
    const last = diagnostics[diagnostics.length - 1];
    if (last && last.start === token.start && last.code === code) return;
    diagnostics.push({ start: token.start, end: Math.max(token.end, token.start + 1), message, code, severity });
  }

  function eat(text: string): boolean {
    if (at(text)) {
      i++;
      return true;
    }
    return false;
  }

  function expect(text: string, context: string): Token | undefined {
    if (at(text)) return next();
    error(`Expected '${text}'${context ? ` ${context}` : ''}.`, 'expected-token');
    return undefined;
  }

  function expectIdentifier(context: string): A.Identifier {
    const t = peek();
    if (t.kind === TokenKind.Identifier) {
      i++;
      return { kind: 'Identifier', name: t.text, start: t.start, end: t.end };
    }
    // Keywords used as slot names are common in table literals; accept with a note.
    if (t.kind === TokenKind.Keyword && !STATEMENT_STARTERS.has(t.text)) {
      i++;
      return { kind: 'Identifier', name: t.text, start: t.start, end: t.end };
    }
    error(`Expected an identifier ${context}.`, 'expected-identifier');
    return { kind: 'Identifier', name: '', start: t.start, end: t.start };
  }

  /** Skip tokens until something that plausibly starts a new statement. */
  function synchronize() {
    const startIndex = i;
    let depth = 0;
    while (!atEnd()) {
      const t = peek();
      if (t.kind === TokenKind.Punctuation) {
        if (t.text === '{' || t.text === '(' || t.text === '[') depth++;
        else if (t.text === '}' || t.text === ')' || t.text === ']') {
          if (depth === 0) return;
          depth--;
        } else if (t.text === ';' && depth === 0) {
          i++;
          return;
        }
      }
      if (depth === 0 && t.kind === TokenKind.Keyword && STATEMENT_STARTERS.has(t.text) && i > startIndex) return;
      i++;
    }
  }

  // --- Statements -----------------------------------------------------------

  function parseProgram(): A.Program {
    const body: A.Statement[] = [];
    while (!atEnd()) {
      const before = i;
      const stmt = parseStatement();
      if (stmt) body.push(stmt);
      if (i === before) {
        error(`Unexpected token '${peek().text || '<end of file>'}'.`, 'unexpected-token');
        i++;
      }
    }
    return { kind: 'Program', body, start: 0, end: source.length };
  }

  function parseStatement(): A.Statement | undefined {
    const token = peek();
    const doc = docs.get(token.start);

    const attach = <T extends A.Statement>(node: T): T => {
      if (doc) node.doc = doc;
      return node;
    };

    if (token.kind === TokenKind.Punctuation) {
      switch (token.text) {
        case '{':
          return parseBlock();
        case ';':
          i++;
          return { kind: 'EmptyStatement', start: token.start, end: token.end };
      }
    }

    if (token.kind === TokenKind.Keyword) {
      switch (token.text) {
        case 'if':
          return parseIf();
        case 'while':
          return parseWhile();
        case 'do':
          return parseDoWhile();
        case 'for':
          return parseFor();
        case 'foreach':
          return parseForEach();
        case 'switch':
          return parseSwitch();
        case 'local':
          return attach(parseLocal());
        case 'const':
          return attach(parseConst());
        case 'enum':
          return attach(parseEnum());
        case 'function':
          return attach(parseFunctionDeclaration());
        case 'class':
          // `class` can also start an expression statement (`local x = class {}`),
          // but at statement level a named class is by far the common case.
          if (atIdentifier(1) || at('::', 1)) return attach(parseClassDeclaration());
          break;
        case 'return':
        case 'yield': {
          i++;
          const isReturn = token.text === 'return';
          let argument: A.Expression | undefined;
          if (!at(';') && !at('}') && !atEnd() && peek().newlinesBefore === 0) argument = parseExpression();
          eat(';');
          const end = argument?.end ?? token.end;
          return isReturn
            ? { kind: 'ReturnStatement', argument, start: token.start, end }
            : { kind: 'YieldStatement', argument, start: token.start, end };
        }
        case 'break':
        case 'continue': {
          i++;
          eat(';');
          return token.text === 'break'
            ? { kind: 'BreakStatement', start: token.start, end: token.end }
            : { kind: 'ContinueStatement', start: token.start, end: token.end };
        }
        case 'throw': {
          i++;
          const argument = at(';') ? undefined : parseExpression();
          eat(';');
          return { kind: 'ThrowStatement', argument, start: token.start, end: argument?.end ?? token.end };
        }
        case 'try':
          return parseTry();
        case 'static':
          // `static` only makes sense inside a class body; tolerate it anywhere.
          i++;
          return parseStatement();
      }
    }

    // Squirrel 2 `delegate parent : child;`, still present in pre-TLS scripts.
    if (token.kind === TokenKind.Identifier && token.text === 'delegate' && isDelegateStatement()) {
      i++;
      const parent = parseTernary();
      expect(':', "in a 'delegate' statement");
      const child = parseAssignment();
      eat(';');
      error(
        "'delegate' was removed in Squirrel 3; use 'setdelegate' instead.",
        'squirrel2-delegate',
        token,
        'warning',
      );
      return {
        kind: 'ExpressionStatement',
        expression: { kind: 'BinaryExpression', operator: 'delegate', left: parent, right: child, start: token.start, end: child.end },
        start: token.start,
        end: child.end,
      };
    }

    const expression = parseExpression();
    eat(';');
    return attach({ kind: 'ExpressionStatement', expression, start: expression.start, end: expression.end });
  }

  /** Distinguish `delegate a : b;` from an ordinary expression starting with the identifier `delegate`. */
  function isDelegateStatement(): boolean {
    for (let k = 1; k < 12; k++) {
      const t = peek(k);
      if (t.kind === TokenKind.EOF) return false;
      if (t.kind === TokenKind.Punctuation) {
        if (t.text === ':') return true;
        if (t.text !== '.' && t.text !== '::') return false;
      } else if (t.kind !== TokenKind.Identifier && t.text !== 'this') {
        return false;
      }
    }
    return false;
  }

  function parseBlock(): A.BlockStatement {
    const open = peek();
    expect('{', 'to start a block');
    const body: A.Statement[] = [];
    while (!atEnd() && !at('}')) {
      const before = i;
      const stmt = parseStatement();
      if (stmt) body.push(stmt);
      if (i === before) {
        error(`Unexpected token '${peek().text}' in block.`, 'unexpected-token');
        synchronize();
        if (i === before) i++;
      }
    }
    const close = peek();
    expect('}', 'to close the block');
    return { kind: 'BlockStatement', body, start: open.start, end: close.end };
  }

  /** A statement body that may be a single statement or a block. */
  function parseBody(): A.Statement | undefined {
    if (atEnd()) return undefined;
    return parseStatement();
  }

  function parseIf(): A.IfStatement {
    const start = next().start;
    expect('(', "after 'if'");
    const test = at(')') ? undefined : parseExpression();
    expect(')', "to close the 'if' condition");
    const consequent = parseBody();
    let alternate: A.Statement | undefined;
    if (eat('else')) alternate = parseBody();
    return { kind: 'IfStatement', test, consequent, alternate, start, end: (alternate ?? consequent)?.end ?? start };
  }

  function parseWhile(): A.WhileStatement {
    const start = next().start;
    expect('(', "after 'while'");
    const test = at(')') ? undefined : parseExpression();
    expect(')', "to close the 'while' condition");
    const body = parseBody();
    return { kind: 'WhileStatement', test, body, start, end: body?.end ?? start };
  }

  function parseDoWhile(): A.DoWhileStatement {
    const start = next().start;
    const body = parseBody();
    expect('while', "after the body of a 'do' statement");
    expect('(', "after 'while'");
    const test = at(')') ? undefined : parseExpression();
    const close = peek();
    expect(')', "to close the 'while' condition");
    eat(';');
    return { kind: 'DoWhileStatement', body, test, start, end: close.end };
  }

  function parseFor(): A.ForStatement {
    const start = next().start;
    expect('(', "after 'for'");
    let init: A.Statement | A.Expression | undefined;
    if (!at(';')) {
      init = at('local') ? parseLocal(false) : parseExpression();
    }
    expect(';', "after the 'for' initializer");
    const test = at(';') ? undefined : parseExpression();
    expect(';', "after the 'for' condition");
    const update = at(')') ? undefined : parseExpression();
    expect(')', "to close the 'for' header");
    const body = parseBody();
    return { kind: 'ForStatement', init, test, update, body, start, end: body?.end ?? start };
  }

  function parseForEach(): A.ForEachStatement {
    const start = next().start;
    expect('(', "after 'foreach'");
    let index: A.Identifier | undefined;
    let value = expectIdentifier("as the 'foreach' variable");
    if (eat(',')) {
      index = value;
      value = expectIdentifier("as the 'foreach' value variable");
    }
    expect('in', "in the 'foreach' header");
    const right = at(')') ? undefined : parseExpression();
    expect(')', "to close the 'foreach' header");
    const body = parseBody();
    return { kind: 'ForEachStatement', index, value, right, body, start, end: body?.end ?? start };
  }

  function parseSwitch(): A.SwitchStatement {
    const start = next().start;
    expect('(', "after 'switch'");
    const discriminant = at(')') ? undefined : parseExpression();
    expect(')', "to close the 'switch' subject");
    expect('{', "to start the 'switch' body");
    const cases: A.SwitchCase[] = [];
    while (!atEnd() && !at('}')) {
      const caseToken = peek();
      let test: A.Expression | undefined;
      if (eat('case')) {
        test = parseExpression();
        expect(':', "after a 'case' label");
      } else if (eat('default')) {
        expect(':', "after the 'default' label");
      } else {
        error(`Expected 'case' or 'default' inside a switch body.`, 'expected-case');
        synchronize();
        if (peek() === caseToken) i++;
        continue;
      }
      const body: A.Statement[] = [];
      while (!atEnd() && !at('case') && !at('default') && !at('}')) {
        const before = i;
        const stmt = parseStatement();
        if (stmt) body.push(stmt);
        if (i === before) i++;
      }
      const end = body.length ? body[body.length - 1].end : peek().start;
      cases.push({ kind: 'SwitchCase', test, body, start: caseToken.start, end });
    }
    const close = peek();
    expect('}', "to close the 'switch' body");
    return { kind: 'SwitchStatement', discriminant, cases, start, end: close.end };
  }

  function parseLocal(consumeSemicolon = true): A.LocalDeclaration {
    // A doc comment sits in front of `local`, but it describes the first
    // declarator, so carry it across.
    const leadingDoc = docs.get(peek().start);
    const start = next().start;

    // `local function name(...) { ... }` binds a closure to a local slot.
    if (at('function')) {
      const fnToken = next();
      const id = expectIdentifier('as a function name');
      const params = parseParams();
      const body = at('{') ? parseBlock() : undefined;
      if (!body) error('A function declaration requires a body.', 'missing-function-body');
      const fn: A.FunctionExpression = {
        kind: 'FunctionExpression',
        id,
        params,
        body,
        start: fnToken.start,
        end: body?.end ?? id.end,
      };
      const declarator: A.VarDeclarator = { kind: 'VarDeclarator', id, init: fn, start: id.start, end: fn.end };
      eat(';');
      return { kind: 'LocalDeclaration', declarations: [declarator], start, end: fn.end };
    }

    const declarations: A.VarDeclarator[] = [];
    do {
      const doc = docs.get(peek().start) ?? (declarations.length === 0 ? leadingDoc : undefined);
      const id = expectIdentifier('after \'local\'');
      let init: A.Expression | undefined;
      if (eat('=')) init = parseAssignment();
      else if (at('<-')) {
        error("Use '=' to initialize a local; '<-' creates a slot in the enclosing table.", 'local-newslot');
        i++;
        init = parseAssignment();
      }
      const declarator: A.VarDeclarator = { kind: 'VarDeclarator', id, init, start: id.start, end: init?.end ?? id.end };
      const declaredType = doc && typeFromDoc(doc);
      if (declaredType) declarator.declaredType = declaredType;
      if (doc) declarator.doc = doc;
      declarations.push(declarator);
    } while (eat(','));
    const end = declarations.length ? declarations[declarations.length - 1].end : start;
    if (consumeSemicolon) eat(';');
    return { kind: 'LocalDeclaration', declarations, start, end };
  }

  function parseConst(): A.ConstDeclaration {
    const start = next().start;
    const id = expectIdentifier("after 'const'");
    let init: A.Expression | undefined;
    if (eat('=')) init = parseAssignment();
    else error("A 'const' declaration requires an initializer.", 'const-without-value');
    eat(';');
    return { kind: 'ConstDeclaration', id, init, start, end: init?.end ?? id.end };
  }

  function parseEnum(): A.EnumDeclaration {
    const start = next().start;
    const id = expectIdentifier("after 'enum'");
    expect('{', 'to start an enum body');
    const members: A.EnumMember[] = [];
    while (!atEnd() && !at('}')) {
      const memberDoc = docs.get(peek().start);
      const memberId = expectIdentifier('as an enum member name');
      let init: A.Expression | undefined;
      if (eat('=')) init = parseAssignment();
      const member: A.EnumMember = {
        kind: 'EnumMember',
        id: memberId,
        init,
        start: memberId.start,
        end: init?.end ?? memberId.end,
      };
      if (memberDoc) member.doc = memberDoc;
      members.push(member);
      if (!eat(',') && !at('}') && peek().newlinesBefore === 0) {
        error("Enum members must be separated by ',' or a newline.", 'enum-separator');
      }
      if (memberId.name === '' && !at('}')) i++;
    }
    const close = peek();
    expect('}', 'to close the enum body');
    return { kind: 'EnumDeclaration', id, members, start, end: close.end };
  }

  function parseFunctionDeclaration(): A.FunctionDeclaration {
    const start = next().start;
    const path: A.Identifier[] = [];
    const isRoot = eat('::');
    let id = expectIdentifier('as a function name');
    if (isRoot) id.root = true;
    while (at('::') || (at('.') && atIdentifier(1))) {
      i++;
      path.push(id);
      id = expectIdentifier('as a function name');
    }
    const params = parseParams();
    const body = at('{') ? parseBlock() : undefined;
    if (!body) error('A function declaration requires a body.', 'missing-function-body');
    return { kind: 'FunctionDeclaration', path, id, params, body, start, end: body?.end ?? params.at(-1)?.end ?? id.end };
  }

  function parseParams(): A.Param[] {
    const params: A.Param[] = [];
    if (!expect('(', 'to start a parameter list')) return params;
    while (!atEnd() && !at(')')) {
      const doc = docs.get(peek().start);
      if (at('...')) {
        const t = next();
        params.push({
          kind: 'Param',
          id: { kind: 'Identifier', name: 'vargv', start: t.start, end: t.end },
          variadic: true,
          start: t.start,
          end: t.end,
        });
        break;
      }
      const id = expectIdentifier('as a parameter name');
      let init: A.Expression | undefined;
      if (eat('=')) init = parseAssignment();
      const param: A.Param = { kind: 'Param', id, init, start: id.start, end: init?.end ?? id.end };
      if (doc) {
        param.doc = doc;
        const t = typeFromDoc(doc);
        if (t) param.declaredType = t;
      }
      params.push(param);
      if (!eat(',')) break;
    }
    expect(')', 'to close the parameter list');
    return params;
  }

  function parseClassDeclaration(): A.ClassDeclaration {
    const start = next().start;
    const path: A.Identifier[] = [];
    // `class ::Namespace.Name` declares into the root table.
    const isRoot = eat('::');
    let id = expectIdentifier('as a class name');
    if (isRoot) id.root = true;
    while (at('::') || (at('.') && atIdentifier(1))) {
      i++;
      path.push(id);
      id = expectIdentifier('as a class name');
    }
    let superClass: A.Expression | undefined;
    if (eat('extends')) superClass = parseUnary();
    const members = parseClassBody();
    const end = members.length ? members[members.length - 1].end : id.end;
    return { kind: 'ClassDeclaration', path, id, superClass, members, start, end };
  }

  function parseClassBody(): A.ClassMember[] {
    const members: A.ClassMember[] = [];
    if (!expect('{', 'to start a class body')) return members;
    while (!atEnd() && !at('}')) {
      const before = i;
      const doc = docs.get(peek().start);

      // Squirrel attributes: `</ key = value />`
      if (at('</')) {
        i++;
        while (!atEnd() && !at('/>')) i++;
        eat('/>');
        continue;
      }
      if (eat(';') || eat(',')) continue;

      const memberStart = peek().start;
      const isStatic = eat('static');

      if (at('constructor')) {
        const ctorToken = next();
        const params = parseParams();
        const body = at('{') ? parseBlock() : undefined;
        const fn: A.FunctionExpression = {
          kind: 'FunctionExpression',
          params,
          body,
          start: ctorToken.start,
          end: body?.end ?? ctorToken.end,
        };
        members.push({
          kind: 'ClassMember',
          key: { kind: 'Identifier', name: 'constructor', start: ctorToken.start, end: ctorToken.end },
          name: 'constructor',
          value: fn,
          isConstructor: true,
          isFunction: true,
          isStatic,
          doc,
          start: memberStart,
          end: fn.end,
        });
        continue;
      }

      if (at('function')) {
        const fnToken = next();
        const name = expectIdentifier('as a method name');
        const params = parseParams();
        const body = at('{') ? parseBlock() : undefined;
        const fn: A.FunctionExpression = {
          kind: 'FunctionExpression',
          id: name,
          params,
          body,
          start: fnToken.start,
          end: body?.end ?? name.end,
        };
        if (doc) {
          const rt = returnTypeFromDoc(doc);
          if (rt) fn.returnType = rt;
        }
        members.push({
          kind: 'ClassMember',
          key: name,
          name: name.name,
          value: fn,
          isFunction: true,
          isStatic,
          doc,
          start: memberStart,
          end: fn.end,
        });
        continue;
      }

      const { key, name } = parseSlotKey();
      let value: A.Expression | undefined;
      if (eat('=') || eat('<-')) value = parseAssignment();
      members.push({
        kind: 'ClassMember',
        key,
        name,
        value,
        isStatic,
        doc,
        start: memberStart,
        end: value?.end ?? key.end,
      });

      if (i === before) {
        error(`Unexpected token '${peek().text}' in class body.`, 'unexpected-token');
        i++;
      }
    }
    expect('}', 'to close the class body');
    return members;
  }

  function parseSlotKey(): { key: A.Expression; name?: string; computed?: boolean } {
    if (at('[')) {
      i++;
      const key = parseExpression();
      expect(']', 'to close a computed slot key');
      return { key, computed: true };
    }
    const t = peek();
    if (t.kind === TokenKind.String || t.kind === TokenKind.VerbatimString) {
      i++;
      const key: A.Literal = {
        kind: 'Literal',
        literalKind: 'string',
        value: String(t.value ?? ''),
        raw: t.text,
        start: t.start,
        end: t.end,
      };
      return { key, name: String(t.value ?? '') };
    }
    const id = expectIdentifier('as a slot name');
    return { key: id, name: id.name || undefined };
  }

  function parseTry(): A.TryStatement {
    const start = next().start;
    const block = parseBody();
    let param: A.Identifier | undefined;
    let handler: A.Statement | undefined;
    if (eat('catch')) {
      expect('(', "after 'catch'");
      param = expectIdentifier('as the caught exception name');
      expect(')', "to close the 'catch' parameter");
      handler = parseBody();
    } else {
      error("A 'try' statement requires a 'catch' clause.", 'try-without-catch');
    }
    return { kind: 'TryStatement', block, param, handler, start, end: (handler ?? block)?.end ?? start };
  }

  // --- Expressions ----------------------------------------------------------

  function parseExpression(): A.Expression {
    const first = parseAssignment();
    if (!at(',')) return first;
    const expressions = [first];
    while (eat(',')) {
      if (at(')') || at(']') || at('}') || atEnd()) break;
      expressions.push(parseAssignment());
    }
    return {
      kind: 'SequenceExpression',
      expressions,
      start: first.start,
      end: expressions[expressions.length - 1].end,
    };
  }

  function parseAssignment(): A.Expression {
    const left = parseTernary();
    const t = peek();
    if (t.kind === TokenKind.Punctuation && ASSIGN_OPS.has(t.text)) {
      i++;
      const right = parseAssignment();
      if (!isAssignable(left)) {
        error('The left-hand side of an assignment must be a variable, property, or index.', 'invalid-assignment-target', {
          ...t,
          start: left.start,
          end: left.end,
        });
      }
      return { kind: 'AssignmentExpression', operator: t.text, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseTernary(): A.Expression {
    const test = parseBinary(0);
    if (!at('?')) return test;
    i++;
    const consequent = parseAssignment();
    expect(':', 'in a conditional expression');
    const alternate = parseAssignment();
    return {
      kind: 'TernaryExpression',
      test,
      consequent,
      alternate,
      start: test.start,
      end: alternate.end,
    };
  }

  function parseBinary(minPrecedence: number): A.Expression {
    let left = parseUnary();
    for (;;) {
      const t = peek();
      const isOperator =
        (t.kind === TokenKind.Punctuation && t.text in BINARY_PRECEDENCE) ||
        (t.kind === TokenKind.Keyword && (t.text === 'in' || t.text === 'instanceof'));
      if (!isOperator) break;
      const precedence = BINARY_PRECEDENCE[t.text];
      if (precedence === undefined || precedence <= minPrecedence) break;
      i++;
      const right = parseBinary(precedence);
      left =
        t.text === '&&' || t.text === '||'
          ? { kind: 'LogicalExpression', operator: t.text, left, right, start: left.start, end: right.end }
          : { kind: 'BinaryExpression', operator: t.text, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  function parseUnary(): A.Expression {
    const t = peek();
    if (t.kind === TokenKind.Punctuation && (t.text === '-' || t.text === '!' || t.text === '~')) {
      i++;
      const argument = parseUnary();
      return { kind: 'UnaryExpression', operator: t.text, argument, start: t.start, end: argument.end };
    }
    if (t.kind === TokenKind.Punctuation && (t.text === '++' || t.text === '--')) {
      i++;
      const argument = parseUnary();
      return { kind: 'UpdateExpression', operator: t.text as '++' | '--', argument, prefix: true, start: t.start, end: argument.end };
    }
    if (t.kind === TokenKind.Keyword && (t.text === 'typeof' || t.text === 'clone' || t.text === 'resume' || t.text === 'delete')) {
      i++;
      const argument = parseUnary();
      return { kind: 'UnaryExpression', operator: t.text, argument, start: t.start, end: argument.end };
    }
    return parsePostfix(parsePrimary());
  }

  function parsePostfix(expr: A.Expression): A.Expression {
    for (;;) {
      if (at('.')) {
        i++;
        const property = expectIdentifier('after \'.\'');
        expr = { kind: 'MemberExpression', object: expr, property, operator: '.', start: expr.start, end: property.end };
        continue;
      }
      if (at('[')) {
        i++;
        const index = at(']') ? undefined : parseExpression();
        const close = peek();
        expect(']', 'to close an index expression');
        expr = { kind: 'IndexExpression', object: expr, index, start: expr.start, end: close.end };
        continue;
      }
      if (at('(')) {
        const open = next();
        const args: A.Expression[] = [];
        const commas: number[] = [];
        // Squirrel treats the comma between arguments as optional: the compiler
        // keeps reading expressions until it sees the closing parenthesis.
        while (!atEnd() && !at(')')) {
          const before = i;
          args.push(parseAssignment());
          if (at(',')) {
            commas.push(peek().start);
            i++;
          }
          if (i === before) {
            i++;
            if (atEnd()) break;
          }
        }
        const close = peek();
        expect(')', 'to close the argument list');
        const call: A.CallExpression = {
          kind: 'CallExpression',
          callee: expr,
          args,
          open: open.start,
          close: close.start,
          commas,
          start: expr.start,
          end: close.end,
        };
        // `f(args) { key = value }` assigns slots on the returned object.
        if (at('{') && peek().newlinesBefore === 0) {
          call.trailing = parseTableExpression();
          call.end = call.trailing.end;
        }
        expr = call;
        continue;
      }
      if ((at('++') || at('--')) && peek().newlinesBefore === 0) {
        const t = next();
        expr = {
          kind: 'UpdateExpression',
          operator: t.text as '++' | '--',
          argument: expr,
          prefix: false,
          start: expr.start,
          end: t.end,
        };
        continue;
      }
      return expr;
    }
  }

  function parsePrimary(): A.Expression {
    const t = peek();

    switch (t.kind) {
      case TokenKind.Integer:
        i++;
        return { kind: 'Literal', literalKind: 'integer', value: t.value as number, raw: t.text, start: t.start, end: t.end };
      case TokenKind.Float:
        i++;
        return { kind: 'Literal', literalKind: 'float', value: t.value as number, raw: t.text, start: t.start, end: t.end };
      case TokenKind.String:
      case TokenKind.VerbatimString:
        i++;
        return { kind: 'Literal', literalKind: 'string', value: String(t.value ?? ''), raw: t.text, start: t.start, end: t.end };
      case TokenKind.Char:
        i++;
        return { kind: 'Literal', literalKind: 'char', value: t.value as number, raw: t.text, start: t.start, end: t.end };
      case TokenKind.Identifier:
        i++;
        return { kind: 'Identifier', name: t.text, start: t.start, end: t.end };
      default:
        break;
    }

    if (t.kind === TokenKind.Keyword) {
      switch (t.text) {
        case 'true':
        case 'false':
          i++;
          return { kind: 'Literal', literalKind: 'boolean', value: t.text === 'true', raw: t.text, start: t.start, end: t.end };
        case 'null':
          i++;
          return { kind: 'Literal', literalKind: 'null', value: null, raw: t.text, start: t.start, end: t.end };
        case '__LINE__':
          i++;
          return { kind: 'Literal', literalKind: 'integer', value: 0, raw: t.text, start: t.start, end: t.end };
        case '__FILE__':
          i++;
          return { kind: 'Literal', literalKind: 'string', value: '', raw: t.text, start: t.start, end: t.end };
        case 'this':
          i++;
          return { kind: 'ThisExpression', start: t.start, end: t.end };
        case 'base':
          i++;
          return { kind: 'BaseExpression', start: t.start, end: t.end };
        case 'function': {
          i++;
          const id = atIdentifier() ? expectIdentifier('as a function name') : undefined;
          const params = parseParams();
          const body = at('{') ? parseBlock() : undefined;
          if (!body) error('A function expression requires a body.', 'missing-function-body');
          return { kind: 'FunctionExpression', id, params, body, start: t.start, end: body?.end ?? t.end };
        }
        case 'class': {
          i++;
          let superClass: A.Expression | undefined;
          if (eat('extends')) superClass = parseUnary();
          const members = parseClassBody();
          return { kind: 'ClassExpression', superClass, members, start: t.start, end: members.at(-1)?.end ?? t.end };
        }
        case 'constructor':
          i++;
          return { kind: 'Identifier', name: 'constructor', start: t.start, end: t.end };
        default:
          break;
      }
    }

    if (t.kind === TokenKind.Punctuation) {
      switch (t.text) {
        case '(': {
          i++;
          const inner = at(')') ? undefined : parseExpression();
          const close = peek();
          expect(')', 'to close a parenthesized expression');
          if (!inner) return { kind: 'ErrorExpression', start: t.start, end: close.end };
          return { ...inner, start: t.start, end: close.end };
        }
        case '[': {
          i++;
          const elements: A.Expression[] = [];
          while (!atEnd() && !at(']')) {
            const before = i;
            elements.push(parseAssignment());
            eat(',');
            if (i === before) break;
          }
          const close = peek();
          expect(']', 'to close an array literal');
          return { kind: 'ArrayExpression', elements, start: t.start, end: close.end };
        }
        case '{':
          return parseTableExpression();
        case '::': {
          i++;
          const id = expectIdentifier("after '::'");
          return { kind: 'Identifier', name: id.name, root: true, start: t.start, end: id.end };
        }
        case '@': {
          // Lambda shorthand: `@(a, b) a + b`
          i++;
          const params = parseParams();
          const lambdaBody = parseAssignment();
          return {
            kind: 'FunctionExpression',
            params,
            isLambda: true,
            lambdaBody,
            start: t.start,
            end: lambdaBody.end,
          };
        }
        default:
          break;
      }
    }

    error(`Expected an expression but found '${t.text || '<end of file>'}'.`, 'expected-expression');
    return { kind: 'ErrorExpression', start: t.start, end: t.start };
  }

  function parseTableExpression(): A.TableExpression {
    const open = next();
    const slots: A.TableSlot[] = [];
    while (!atEnd() && !at('}')) {
      const before = i;
      if (eat(',') || eat(';')) continue;
      const doc = docs.get(peek().start);
      const slotStart = peek().start;

      if (at('function')) {
        const fnToken = next();
        const name = expectIdentifier('as a slot name');
        const params = parseParams();
        const body = at('{') ? parseBlock() : undefined;
        const fn: A.FunctionExpression = {
          kind: 'FunctionExpression',
          id: name,
          params,
          body,
          start: fnToken.start,
          end: body?.end ?? name.end,
        };
        slots.push({ kind: 'TableSlot', key: name, name: name.name, value: fn, isFunction: true, doc, start: slotStart, end: fn.end });
        continue;
      }

      const { key, name, computed } = parseSlotKey();
      let value: A.Expression | undefined;
      if (eat('=') || eat(':')) value = parseAssignment();
      else if (at('<-')) {
        error("Inside a table constructor, use '=' instead of '<-'.", 'table-newslot');
        i++;
        value = parseAssignment();
      }
      slots.push({
        kind: 'TableSlot',
        key,
        name,
        value,
        computed,
        isFunction: value?.kind === 'FunctionExpression',
        doc,
        start: slotStart,
        end: value?.end ?? key.end,
      });

      if (i === before) {
        error(`Unexpected token '${peek().text}' in table constructor.`, 'unexpected-token');
        i++;
      }
    }
    const close = peek();
    expect('}', 'to close the table constructor');
    return { kind: 'TableExpression', slots, start: open.start, end: close.end };
  }

  const program = parseProgram();
  return { program, diagnostics, comments: lex.comments, lineStarts: lex.lineStarts, docs };
}

function isAssignable(node: A.Expression): boolean {
  switch (node.kind) {
    case 'Identifier':
    case 'MemberExpression':
    case 'IndexExpression':
    case 'ErrorExpression':
      return true;
    default:
      return false;
  }
}

/** Normalize a `/** ... *\/` block into plain markdown. */
export function cleanDocComment(raw: string): string {
  return raw
    .replace(/^\/\*\*+/, '')
    .replace(/\*+\/$/, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*ial?\s?/, '').replace(/^\s*\*\s?/, '').trimEnd())
    .join('\n')
    .trim();
}

export function typeFromDoc(doc: string): string | undefined {
  const m = /@(?:type|var)\s*\{([^}]+)\}/.exec(doc) ?? /@param\s*\{([^}]+)\}/.exec(doc);
  return m ? m[1].trim() : undefined;
}

export function returnTypeFromDoc(doc: string): string | undefined {
  const m = /@returns?\s*\{([^}]+)\}/.exec(doc);
  return m ? m[1].trim() : undefined;
}

/** Extract `@param {T} name description` entries from a doc comment. */
export function paramDocs(doc: string): Map<string, { type?: string; description: string }> {
  const out = new Map<string, { type?: string; description: string }>();
  for (const m of doc.matchAll(/@(?:param|arg|argument)\s*(?:\{([^}]*)\}\s*)?([A-Za-z_]\w*)\s*-?\s*([^\n@]*)/g)) {
    out.set(m[2], { type: m[1]?.trim(), description: m[3].trim() });
  }
  return out;
}

export { KEYWORDS };
