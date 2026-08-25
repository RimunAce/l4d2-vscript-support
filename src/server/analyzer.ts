/**
 * Scope and symbol analysis for a single Squirrel document.
 *
 * Produces the symbol table every language feature reads from, a lightweight
 * inferred type for each expression that can carry one, and the semantic
 * diagnostics that are not already reported by the parser.
 */

import type * as A from './ast';
import * as api from './api';
import { paramDocs, returnTypeFromDoc, type ParseDiagnostic, type ParseResult } from './parser';

export type SymbolKind =
  | 'local'
  | 'parameter'
  | 'function'
  | 'method'
  | 'class'
  | 'constant'
  | 'enum'
  | 'enumMember'
  | 'globalSlot'
  | 'tableSlot'
  | 'field'
  | 'catchParam'
  | 'loopVariable';

export interface Span {
  start: number;
  end: number;
}

export interface ParamInfo {
  name: string;
  type: string;
  optional: boolean;
  doc?: string;
}

export interface Sym {
  name: string;
  kind: SymbolKind;
  /** Range of the declared name. */
  selection: Span;
  /** Range of the whole declaration. */
  range: Span;
  type: string;
  /**
   * Key under which this symbol's own members are registered. Tables and
   * classes declared in the document get one so `x.` can be completed, while
   * `type` keeps the plain Squirrel type for display.
   */
  memberScope?: string;
  doc?: string;
  detail?: string;
  params?: ParamInfo[];
  returnType?: string;
  /** Dotted container path, e.g. `MyClass` for a method. */
  container?: string;
  children: Sym[];
  /** Places the symbol is read. Assignments are tracked in `writes`. */
  references: Span[];
  /** Places the symbol is assigned to. */
  writes: Span[];
  isGlobal: boolean;
  isDeprecated?: boolean;
  scope: Scope;
}

export type ScopeKind = 'file' | 'function' | 'block' | 'class' | 'loop' | 'table';

export interface Scope {
  kind: ScopeKind;
  range: Span;
  parent?: Scope;
  children: Scope[];
  symbols: Map<string, Sym>;
  /** For class and table scopes, the type name members belong to. */
  ownerType?: string;
}

export interface AnalysisSettings {
  unusedLocals: boolean;
  unreachableCode: boolean;
  undefinedGlobals: boolean;
  argumentCount: boolean;
  deprecatedAndBuggy: boolean;
}

export const DEFAULT_SETTINGS: AnalysisSettings = {
  unusedLocals: true,
  unreachableCode: true,
  undefinedGlobals: true,
  argumentCount: true,
  deprecatedAndBuggy: true,
};

export interface Reference {
  name: string;
  span: Span;
  /** Symbol the reference resolved to, when it resolved locally. */
  target?: Sym;
  /** Type of the object a member reference was read from. */
  objectType?: string;
  isMember: boolean;
  isWrite: boolean;
}

export interface Analysis {
  uri: string;
  parse: ParseResult;
  fileScope: Scope;
  /** Top-level symbols in declaration order, for the outline. */
  outline: Sym[];
  /** Every symbol declared in the document, flattened. */
  allSymbols: Sym[];
  /** Names this document publishes into the root table. */
  globalSymbols: Sym[];
  references: Reference[];
  diagnostics: ParseDiagnostic[];
  /** `IncludeScript("path")` targets with the span of the string literal. */
  includes: { path: string; span: Span }[];
  /** Inferred type per expression node, keyed by node start offset. */
  typeOf: Map<A.Node, string>;
}

/** Entity handles are documented as `handle`; member lookup uses the base class. */
const HANDLE_CLASS = 'CBaseEntity';

const INCLUDE_FUNCTIONS = new Set(['IncludeScript', 'DoIncludeScript']);

export interface Arity {
  min: number;
  max: number;
}

export function analyze(
  uri: string,
  parse: ParseResult,
  settings: AnalysisSettings = DEFAULT_SETTINGS,
  externalGlobals: ReadonlySet<string> = new Set(),
  externalFunctions: ReadonlyMap<string, Arity> = new Map(),
): Analysis {
  const diagnostics: ParseDiagnostic[] = [];
  const references: Reference[] = [];
  const includes: { path: string; span: Span }[] = [];
  const allSymbols: Sym[] = [];
  const globalSymbols: Sym[] = [];
  const typeOf = new Map<A.Node, string>();

  const fileScope: Scope = {
    kind: 'file',
    range: { start: 0, end: parse.program.end },
    children: [],
    symbols: new Map(),
  };

  let scope = fileScope;
  /** Class or table type currently being defined, for `this` resolution. */
  const typeStack: string[] = [];
  /** Function nesting depth, used to decide whether a declaration is global. */
  let functionDepth = 0;
  /**
   * Depth of functions whose runtime environment is a table we cannot model:
   * class methods, table slots, and `function Foo::bar()` definitions. Squirrel
   * resolves free identifiers inside them through that table, so reporting
   * unresolved names there would be wrong far more often than right.
   */
  let dynamicEnvironmentDepth = 0;

  function pushScope(kind: ScopeKind, range: Span, ownerType?: string): Scope {
    const child: Scope = { kind, range, parent: scope, children: [], symbols: new Map(), ownerType };
    scope.children.push(child);
    scope = child;
    return child;
  }

  function popScope() {
    if (scope.parent) scope = scope.parent;
  }

  function declare(sym: Sym, target: Scope = scope): Sym {
    const existing = target.symbols.get(sym.name);
    if (existing && (sym.kind === 'local' || sym.kind === 'parameter') && existing.kind === 'parameter') {
      report(sym.selection, `'${sym.name}' shadows a parameter of the same name.`, 'shadowed-parameter', 'warning');
    }
    target.symbols.set(sym.name, sym);
    allSymbols.push(sym);
    if (sym.isGlobal) globalSymbols.push(sym);
    return sym;
  }

  function report(span: Span, message: string, code: string, severity: 'error' | 'warning' = 'error') {
    diagnostics.push({ start: span.start, end: Math.max(span.end, span.start + 1), message, code, severity });
  }

  function makeSymbol(
    name: string,
    kind: SymbolKind,
    selection: Span,
    range: Span,
    extra: Partial<Sym> = {},
  ): Sym {
    return {
      name,
      kind,
      selection: { start: selection.start, end: selection.end },
      range: { start: range.start, end: range.end },
      type: 'any',
      children: [],
      references: [],
      writes: [],
      isGlobal: false,
      scope,
      ...extra,
    };
  }

  function lookup(name: string, from: Scope = scope): Sym | undefined {
    let current: Scope | undefined = from;
    while (current) {
      const found = current.symbols.get(name);
      if (found) return found;
      current = current.parent;
    }
    return undefined;
  }

  // --- Type inference -------------------------------------------------------

  function inferType(node: A.Expression | undefined): string {
    if (!node) return 'any';
    const cached = typeOf.get(node);
    if (cached) return cached;
    const result = computeType(node);
    typeOf.set(node, result);
    return result;
  }

  function computeType(node: A.Expression): string {
    switch (node.kind) {
      case 'Literal':
        switch (node.literalKind) {
          case 'integer':
          case 'char':
            return 'int';
          case 'float':
            return 'float';
          case 'string':
            return 'string';
          case 'boolean':
            return 'bool';
          default:
            return 'null';
        }
      case 'ArrayExpression':
        return 'array';
      case 'TableExpression':
        return 'table';
      case 'FunctionExpression':
        return 'function';
      case 'ClassExpression':
        return 'class';
      case 'ThisExpression':
        return typeStack[typeStack.length - 1] ?? 'table';
      case 'BaseExpression': {
        const own = typeStack[typeStack.length - 1];
        const cls = own ? api.classes.get(own) : undefined;
        return cls?.extends ?? 'table';
      }
      case 'Identifier': {
        if (!node.root) {
          const local = lookup(node.name);
          if (local) return local.memberScope ?? local.type;
        }
        const value = api.globalValues.get(node.name);
        if (value) return value.type;
        if (api.classes.has(node.name)) return 'class';
        if (api.enumMembers.has(node.name)) return 'int';
        return 'any';
      }
      case 'MemberExpression': {
        const objectType = resolveHandle(inferType(node.object));
        return memberType(objectType, node.property.name);
      }
      case 'IndexExpression': {
        const objectType = inferType(node.object);
        if (objectType === 'string') return 'string';
        return 'any';
      }
      case 'CallExpression':
        return callReturnType(node);
      case 'UnaryExpression':
        if (node.operator === '!') return 'bool';
        if (node.operator === 'typeof') return 'string';
        if (node.operator === 'clone') return inferType(node.argument);
        if (node.operator === '-' || node.operator === '~') return inferType(node.argument);
        return 'any';
      case 'UpdateExpression':
        return inferType(node.argument);
      case 'LogicalExpression':
        return 'bool';
      case 'BinaryExpression': {
        if (['==', '!=', '<', '<=', '>', '>=', 'in', 'instanceof'].includes(node.operator)) return 'bool';
        if (node.operator === '<=>') return 'int';
        const left = inferType(node.left);
        const right = inferType(node.right);
        if (node.operator === '+' && (left === 'string' || right === 'string')) return 'string';
        if (left === right) return left;
        if ((left === 'float' && right === 'int') || (left === 'int' && right === 'float')) return 'float';
        if (left === 'Vector' || right === 'Vector') return 'Vector';
        return 'any';
      }
      case 'AssignmentExpression':
        return inferType(node.right);
      case 'TernaryExpression': {
        const a = inferType(node.consequent);
        const b = inferType(node.alternate);
        return a === b ? a : 'any';
      }
      case 'SequenceExpression':
        return inferType(node.expressions[node.expressions.length - 1]);
      default:
        return 'any';
    }
  }

  function callReturnType(node: A.CallExpression): string {
    const callee = node.callee;

    if (callee.kind === 'Identifier') {
      // `Vector(x, y, z)` and friends construct a value of that class.
      if (api.classes.has(callee.name)) return callee.name;
      const local = lookup(callee.name);
      // Calling a user class produces an instance of it.
      if (local?.kind === 'class' && local.memberScope) return local.memberScope;
      if (local?.returnType) return local.returnType;
      const global = api.globals.get(callee.name);
      if (global) return global.returnType;
      return 'any';
    }

    if (callee.kind === 'MemberExpression') {
      const objectType = resolveHandle(inferType(callee.object));
      const found = api.findMethod(objectType, callee.property.name);
      if (found) return found.fn.returnType;
      const delegate = api.delegateForType(objectType)?.get(callee.property.name);
      if (delegate) return delegate.returnType;
      const localMember = memberSymbol(objectType, callee.property.name);
      if (localMember?.returnType) return localMember.returnType;
      return 'any';
    }

    return 'any';
  }

  function memberType(objectType: string, memberName: string): string {
    const method = api.findMethod(objectType, memberName);
    if (method) return 'function';
    const member = api.findMember(objectType, memberName);
    if (member) return member.value.type;
    if (api.delegateForType(objectType)?.has(memberName)) return 'function';
    const local = memberSymbol(objectType, memberName);
    if (local) return local.type;
    if (objectType === 'DirectorScript' && api.enumMembers.has(memberName)) return 'int';
    return 'any';
  }

  /** Members of user-declared classes and tables, tracked by declared type name. */
  const userTypes = new Map<string, Map<string, Sym>>();

  function memberSymbol(typeName: string, memberName: string): Sym | undefined {
    return userTypes.get(typeName)?.get(memberName);
  }

  function registerUserType(typeName: string, member: Sym) {
    let table = userTypes.get(typeName);
    if (!table) {
      table = new Map();
      userTypes.set(typeName, table);
    }
    table.set(member.name, member);
  }

  function resolveHandle(type: string): string {
    return type === 'handle' || type === 'instance' ? HANDLE_CLASS : type;
  }

  // --- Declaration collection ----------------------------------------------

  function functionSymbol(
    name: string,
    selection: Span,
    range: Span,
    params: A.Param[],
    doc: string | undefined,
    kind: SymbolKind,
    container?: string,
  ): Sym {
    const docParams = doc ? paramDocs(doc) : new Map();
    const paramInfos: ParamInfo[] = params.map((p) => {
      const fromDoc = docParams.get(p.id.name);
      return {
        name: p.id.name,
        type: p.declaredType ?? fromDoc?.type ?? 'any',
        optional: Boolean(p.init) || Boolean(p.variadic),
        doc: fromDoc?.description || undefined,
      };
    });
    const returnType = doc ? returnTypeFromDoc(doc) : undefined;
    const sym = makeSymbol(name, kind, selection, range, {
      type: 'function',
      doc,
      params: paramInfos,
      returnType,
      container,
      detail: `${returnType ?? 'function'} ${name}(${paramInfos
        .map((p) => (p.type === 'any' ? p.name : `${p.type} ${p.name}`) + (p.optional ? '?' : ''))
        .join(', ')})`,
    });
    return sym;
  }

  function visitParams(params: A.Param[], doc?: string) {
    const seen = new Set<string>();
    const docParams = doc ? paramDocs(doc) : new Map();
    for (const p of params) {
      if (!p.id.name) continue;
      if (seen.has(p.id.name)) {
        report(p.id, `Duplicate parameter name '${p.id.name}'.`, 'duplicate-parameter');
      }
      seen.add(p.id.name);
      const fromDoc = docParams.get(p.id.name);
      const declaredType = p.declaredType ?? fromDoc?.type;
      declare(
        makeSymbol(p.id.name, 'parameter', p.id, p, {
          type: declaredType ?? (p.init ? inferType(p.init) : 'any'),
          doc: fromDoc?.description,
        }),
      );
      if (p.init) visitExpression(p.init);
    }
  }

  function visitFunctionBody(
    params: A.Param[],
    body: A.BlockStatement | undefined,
    lambdaBody: A.Expression | undefined,
    range: Span,
    doc?: string,
    dynamicEnvironment = false,
    functionName?: string,
  ) {
    pushScope('function', range);
    functionDepth++;
    if (dynamicEnvironment) dynamicEnvironmentDepth++;
    visitParams(params, doc);
    if (body) visitStatements(body.body);
    if (lambdaBody) visitExpression(lambdaBody);
    if (dynamicEnvironment) dynamicEnvironmentDepth--;
    functionDepth--;
    // A hook's parameter list is dictated by the engine, so an unused
    // parameter there is not something the author can act on.
    checkUnused(scope, functionName ? !isEngineHook(functionName) : true);
    popScope();
  }

  function checkUnused(current: Scope, reportParameters = true) {
    if (!settings.unusedLocals) return;
    for (const sym of current.symbols.values()) {
      if (sym.references.length > 0) continue;
      if (sym.name.startsWith('_')) continue;
      if (sym.kind === 'parameter') {
        if (!reportParameters) continue;
        report(sym.selection, `Parameter '${sym.name}' is never read.`, 'unused-parameter', 'warning');
      } else if (sym.kind === 'local' || sym.kind === 'loopVariable' || sym.kind === 'catchParam') {
        report(sym.selection, `'${sym.name}' is declared but never read.`, 'unused-local', 'warning');
      }
    }
  }

  // --- Statements -----------------------------------------------------------

  function visitStatements(statements: A.Statement[]) {
    let terminatedAt: A.Statement | undefined;
    for (const statement of statements) {
      // A `break` after a `return` inside a switch case is a common defensive
      // idiom, so it is not worth flagging.
      const worthReporting = !isDeclarationOnly(statement) && statement.kind !== 'BreakStatement';
      if (terminatedAt && settings.unreachableCode && worthReporting) {
        report(statement, 'This code is unreachable.', 'unreachable-code', 'warning');
        terminatedAt = undefined; // report once per run
      }
      visitStatement(statement);
      if (!terminatedAt && terminatesFlow(statement)) terminatedAt = statement;
    }
  }

  function isDeclarationOnly(statement: A.Statement): boolean {
    return statement.kind === 'FunctionDeclaration' || statement.kind === 'ClassDeclaration' || statement.kind === 'EnumDeclaration';
  }

  function terminatesFlow(statement: A.Statement): boolean {
    switch (statement.kind) {
      case 'ReturnStatement':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'ThrowStatement':
        return true;
      case 'BlockStatement':
        return statement.body.some(terminatesFlow);
      case 'IfStatement':
        return Boolean(
          statement.consequent && statement.alternate && terminatesFlow(statement.consequent) && terminatesFlow(statement.alternate),
        );
      default:
        return false;
    }
  }

  function visitStatement(statement: A.Statement) {
    switch (statement.kind) {
      case 'BlockStatement': {
        pushScope('block', statement);
        visitStatements(statement.body);
        checkUnused(scope);
        popScope();
        return;
      }

      case 'LocalDeclaration': {
        for (const declarator of statement.declarations) {
          if (declarator.init) visitExpression(declarator.init);
          if (!declarator.id.name) continue;
          const type = declarator.declaredType ?? inferType(declarator.init);
          const sym = declare(
            makeSymbol(declarator.id.name, 'local', declarator.id, declarator, {
              type,
              doc: declarator.doc,
              detail: type === 'any' ? undefined : type,
            }),
          );
          if (declarator.init?.kind === 'FunctionExpression') {
            sym.type = 'function';
            sym.params = declarator.init.params.map((p) => ({
              name: p.id.name,
              type: p.declaredType ?? 'any',
              optional: Boolean(p.init) || Boolean(p.variadic),
            }));
          }
          if (declarator.init?.kind === 'ClassExpression') {
            registerClassMembers(declarator.id.name, declarator.init.members, sym);
          }
          if (declarator.init?.kind === 'TableExpression') {
            registerTableMembers(declarator.id.name, declarator.init, sym);
          }
        }
        return;
      }

      case 'ConstDeclaration': {
        if (statement.init) visitExpression(statement.init);
        if (statement.id.name) {
          declare(
            makeSymbol(statement.id.name, 'constant', statement.id, statement, {
              type: inferType(statement.init),
              doc: statement.doc,
              isGlobal: functionDepth === 0,
              detail: statement.init?.kind === 'Literal' ? String(statement.init.raw) : undefined,
            }),
          );
        }
        return;
      }

      case 'EnumDeclaration': {
        if (!statement.id.name) return;
        const enumSym = declare(
          makeSymbol(statement.id.name, 'enum', statement.id, statement, {
            type: 'table',
            doc: statement.doc,
            isGlobal: functionDepth === 0,
          }),
        );
        for (const member of statement.members) {
          if (member.init) visitExpression(member.init);
          if (!member.id.name) continue;
          const memberSym = makeSymbol(member.id.name, 'enumMember', member.id, member, {
            type: member.init ? inferType(member.init) : 'int',
            doc: member.doc,
            container: statement.id.name,
            detail: member.init?.kind === 'Literal' ? String(member.init.raw) : undefined,
          });
          enumSym.children.push(memberSym);
          allSymbols.push(memberSym);
          registerUserType(statement.id.name, memberSym);
        }
        return;
      }

      case 'FunctionDeclaration': {
        const name = statement.id?.name;
        if (!name) {
          visitFunctionBody(statement.params, statement.body, undefined, statement, statement.doc);
          return;
        }
        const containerPath = statement.path.map((p) => p.name).filter(Boolean);
        const container = containerPath.length ? containerPath.join('.') : undefined;

        // `function Foo::bar()` extends an existing table rather than declaring a new global.
        for (const segment of statement.path) recordReference(segment, false);

        const sym = functionSymbol(
          name,
          statement.id!,
          statement,
          statement.params,
          statement.doc,
          container ? 'method' : 'function',
          container,
        );
        sym.isGlobal = functionDepth === 0 && !container;
        if (container) {
          registerUserType(containerPath[containerPath.length - 1], sym);
          allSymbols.push(sym);
          const owner = lookup(containerPath[0]);
          owner?.children.push(sym);
        } else {
          declare(sym);
        }
        typeStack.push(container ?? '');
        visitFunctionBody(
          statement.params,
          statement.body,
          undefined,
          statement,
          statement.doc,
          Boolean(container),
          name,
        );
        typeStack.pop();
        return;
      }

      case 'ClassDeclaration': {
        const name = statement.id?.name;
        if (statement.superClass) visitExpression(statement.superClass);
        if (!name) return;
        const sym = declare(
          makeSymbol(name, 'class', statement.id!, statement, {
            type: 'class',
            doc: statement.doc,
            isGlobal: functionDepth === 0,
            detail: statement.superClass ? `class ${name} extends ${describeExpression(statement.superClass)}` : `class ${name}`,
          }),
        );
        registerClassMembers(name, statement.members, sym);
        return;
      }

      case 'IfStatement': {
        if (statement.test) visitExpression(statement.test);
        if (statement.consequent) visitStatement(statement.consequent);
        if (statement.alternate) visitStatement(statement.alternate);
        return;
      }

      case 'WhileStatement':
      case 'DoWhileStatement': {
        if (statement.test) visitExpression(statement.test);
        if (statement.body) visitStatement(statement.body);
        return;
      }

      case 'ForStatement': {
        pushScope('loop', statement);
        if (statement.init) {
          if ('kind' in statement.init && statement.init.kind === 'LocalDeclaration') visitStatement(statement.init);
          else visitExpression(statement.init as A.Expression);
        }
        if (statement.test) visitExpression(statement.test);
        if (statement.update) visitExpression(statement.update);
        if (statement.body) visitStatement(statement.body);
        checkUnused(scope);
        popScope();
        return;
      }

      case 'ForEachStatement': {
        if (statement.right) visitExpression(statement.right);
        pushScope('loop', statement);
        const containerType = inferType(statement.right);
        if (statement.index?.name) {
          declare(
            makeSymbol(statement.index.name, 'loopVariable', statement.index, statement.index, {
              type: containerType === 'array' ? 'int' : 'any',
            }),
          );
        }
        if (statement.value?.name) {
          declare(makeSymbol(statement.value.name, 'loopVariable', statement.value, statement.value, { type: 'any' }));
        }
        if (statement.body) visitStatement(statement.body);
        checkUnused(scope);
        popScope();
        return;
      }

      case 'SwitchStatement': {
        if (statement.discriminant) visitExpression(statement.discriminant);
        pushScope('block', statement);
        const seenCases = new Map<string, Span>();
        for (const switchCase of statement.cases) {
          if (switchCase.test) {
            visitExpression(switchCase.test);
            if (switchCase.test.kind === 'Literal') {
              const key = `${switchCase.test.literalKind}:${String(switchCase.test.value)}`;
              if (seenCases.has(key)) {
                report(switchCase.test, `Duplicate case label ${switchCase.test.raw}.`, 'duplicate-case', 'warning');
              } else {
                seenCases.set(key, switchCase.test);
              }
            }
          }
          visitStatements(switchCase.body);
        }
        checkUnused(scope);
        popScope();
        return;
      }

      case 'ReturnStatement':
      case 'YieldStatement':
      case 'ThrowStatement': {
        if (statement.argument) visitExpression(statement.argument);
        return;
      }

      case 'TryStatement': {
        if (statement.block) visitStatement(statement.block);
        pushScope('block', statement);
        if (statement.param?.name) {
          declare(makeSymbol(statement.param.name, 'catchParam', statement.param, statement.param, { type: 'any' }));
        }
        if (statement.handler) visitStatement(statement.handler);
        checkUnused(scope);
        popScope();
        return;
      }

      case 'ExpressionStatement': {
        visitTopLevelExpression(statement.expression, statement.doc);
        return;
      }

      default:
        return;
    }
  }

  /**
   * Statement-position expressions get extra treatment because `Foo <- value`
   * at the top level is how L4D2 scripts publish globals.
   */
  function visitTopLevelExpression(expression: A.Expression, doc?: string) {
    if (expression.kind === 'AssignmentExpression' && expression.operator === '<-') {
      const target = expression.left;
      if (target.kind === 'Identifier' && expression.right) visitExpression(expression.right);

      if (target.kind === 'Identifier') {
        const type = inferType(expression.right);
        const sym = declare(
          makeSymbol(target.name, 'globalSlot', target, expression, {
            type,
            doc,
            isGlobal: true,
            detail: type === 'any' ? undefined : type,
          }),
          fileScope,
        );
        if (expression.right?.kind === 'TableExpression') registerTableMembers(target.name, expression.right, sym);
        if (expression.right?.kind === 'ClassExpression') registerClassMembers(target.name, expression.right.members, sym);
        if (expression.right?.kind === 'FunctionExpression') {
          sym.params = expression.right.params.map((p) => ({
            name: p.id.name,
            type: p.declaredType ?? 'any',
            optional: Boolean(p.init) || Boolean(p.variadic),
          }));
        }
        return;
      }

      if (target.kind === 'MemberExpression') {
        visitExpression(target.object);
        if (expression.right?.kind === 'FunctionExpression') {
          const fn = expression.right;
          visitFunctionBody(fn.params, fn.body, fn.lambdaBody, fn, doc, true);
        } else if (expression.right) {
          visitExpression(expression.right);
        }
        const ownerType = resolveHandle(inferType(target.object));
        const sym = makeSymbol(target.property.name, 'field', target.property, expression, {
          type: inferType(expression.right),
          doc,
          container: describeExpression(target.object),
        });
        allSymbols.push(sym);
        registerUserType(ownerType, sym);
        const ownerName = rootIdentifierName(target.object);
        if (ownerName) {
          registerUserType(ownerName, sym);
          lookup(ownerName)?.children.push(sym);
        }
        return;
      }
    }

    visitExpression(expression);
  }

  function registerClassMembers(typeName: string, members: A.ClassMember[], owner: Sym) {
    typeStack.push(typeName);
    pushScope('class', owner.range, typeName);
    for (const member of members) {
      if (!member.name) {
        if (member.value) visitExpression(member.value);
        continue;
      }
      const isFunction = member.isFunction || member.value?.kind === 'FunctionExpression';
      const fn = member.value?.kind === 'FunctionExpression' ? member.value : undefined;
      const sym = isFunction && fn
        ? functionSymbol(member.name, member.key, member, fn.params, member.doc, 'method', typeName)
        : makeSymbol(member.name, 'field', member.key, member, {
            type: member.value ? inferType(member.value) : 'any',
            doc: member.doc,
            container: typeName,
            detail: member.value?.kind === 'Literal' ? member.value.raw : undefined,
          });
      owner.children.push(sym);
      allSymbols.push(sym);
      registerUserType(typeName, sym);
      if (fn) {
        visitFunctionBody(fn.params, fn.body, fn.lambdaBody, member, member.doc, true, member.name);
      } else if (member.value) {
        visitExpression(member.value);
      }
    }
    popScope();
    typeStack.pop();
    owner.memberScope = typeName;
  }

  function registerTableMembers(typeName: string, table: A.TableExpression, owner: Sym) {
    typeStack.push(typeName);
    for (const slot of table.slots) {
      if (slot.computed && slot.key) visitExpression(slot.key);
      if (!slot.name) {
        if (slot.value) visitExpression(slot.value);
        continue;
      }
      const fn = slot.value?.kind === 'FunctionExpression' ? slot.value : undefined;
      const sym = fn
        ? functionSymbol(slot.name, slot.key, slot, fn.params, slot.doc, 'method', typeName)
        : makeSymbol(slot.name, 'tableSlot', slot.key, slot, {
            type: slot.value ? inferType(slot.value) : 'any',
            doc: slot.doc,
            container: typeName,
            detail: slot.value?.kind === 'Literal' ? slot.value.raw : undefined,
          });
      owner.children.push(sym);
      allSymbols.push(sym);
      registerUserType(typeName, sym);
      if (fn) visitFunctionBody(fn.params, fn.body, fn.lambdaBody, slot, slot.doc, true, slot.name);
      else if (slot.value) visitExpression(slot.value);
    }
    typeStack.pop();
    owner.memberScope = typeName;
  }

  // --- Expressions ----------------------------------------------------------

  function visitExpression(node: A.Expression | undefined, isWrite = false) {
    if (!node) return;
    switch (node.kind) {
      case 'Identifier':
        recordReference(node, isWrite);
        return;

      case 'MemberExpression': {
        visitExpression(node.object);
        const objectType = resolveHandle(inferType(node.object));
        references.push({
          name: node.property.name,
          span: node.property,
          objectType,
          isMember: true,
          isWrite,
        });
        const local = memberSymbol(objectType, node.property.name);
        if (local) local.references.push(node.property);
        const missing = MISSING_MEMBERS.get(node.property.name);
        if (settings.deprecatedAndBuggy && missing) {
          report(node.property, missing, 'not-in-l4d2', 'warning');
        }
        return;
      }

      case 'IndexExpression':
        visitExpression(node.object);
        visitExpression(node.index);
        return;

      case 'CallExpression': {
        visitExpression(node.callee);
        for (const arg of node.args) visitExpression(arg);
        if (node.trailing) visitExpression(node.trailing);
        checkCall(node);
        collectInclude(node);
        return;
      }

      case 'ArrayExpression':
        for (const element of node.elements) visitExpression(element);
        return;

      case 'TableExpression': {
        pushScope('table', node);
        for (const slot of node.slots) {
          if (slot.computed) visitExpression(slot.key);
          if (slot.value?.kind === 'FunctionExpression') {
            const fn = slot.value;
            visitFunctionBody(fn.params, fn.body, fn.lambdaBody, slot, slot.doc, true, slot.name);
          } else {
            visitExpression(slot.value);
          }
        }
        popScope();
        return;
      }

      case 'FunctionExpression':
        visitFunctionBody(node.params, node.body, node.lambdaBody, node, node.doc);
        return;

      case 'ClassExpression': {
        if (node.superClass) visitExpression(node.superClass);
        const anonymous = makeSymbol('', 'class', node, node, { type: 'class' });
        registerClassMembers(`class@${node.start}`, node.members, anonymous);
        return;
      }

      case 'UnaryExpression':
        visitExpression(node.argument, node.operator === 'delete');
        return;

      case 'UpdateExpression':
        visitExpression(node.argument, true);
        return;

      case 'BinaryExpression':
      case 'LogicalExpression':
        visitExpression(node.left);
        visitExpression(node.right);
        return;

      case 'AssignmentExpression': {
        visitExpression(node.left, true);
        // A closure stored on a table runs with that table as its environment.
        if (node.right?.kind === 'FunctionExpression' && node.left.kind !== 'Identifier') {
          const fn = node.right;
          visitFunctionBody(fn.params, fn.body, fn.lambdaBody, fn, fn.doc, true);
        } else {
          visitExpression(node.right);
        }
        if (node.operator === '<-' && node.left.kind === 'MemberExpression') {
          const ownerType = resolveHandle(inferType(node.left.object));
          registerUserType(
            ownerType,
            makeSymbol(node.left.property.name, 'field', node.left.property, node, {
              type: inferType(node.right),
              container: describeExpression(node.left.object),
            }),
          );
        }
        return;
      }

      case 'TernaryExpression':
        visitExpression(node.test);
        visitExpression(node.consequent);
        visitExpression(node.alternate);
        return;

      case 'SequenceExpression':
        for (const expression of node.expressions) visitExpression(expression);
        return;

      default:
        return;
    }
  }

  function recordReference(identifier: A.Identifier, isWrite: boolean) {
    if (!identifier.name) return;
    const target = identifier.root ? fileScope.symbols.get(identifier.name) : lookup(identifier.name);
    references.push({ name: identifier.name, span: identifier, target, isMember: false, isWrite });
    if (target) {
      // Only reads count towards "is this ever used"; writes are tracked
      // separately so highlight and rename still see them.
      if (isWrite) target.writes.push(identifier);
      else target.references.push(identifier);
      return;
    }
    // These are wrong everywhere, including inside a closure owned by a table,
    // because no L4D2 scope defines them.
    const unavailable = NOT_IN_L4D2.get(identifier.name);
    if (settings.deprecatedAndBuggy && unavailable) {
      report(identifier, unavailable, 'not-in-l4d2', 'warning');
      return;
    }

    if (!settings.undefinedGlobals) return;
    // Inside a closure owned by a table, Squirrel resolves free names through
    // that table at run time, so we have no basis to call anything undefined.
    if (dynamicEnvironmentDepth > 0) return;
    if (typeStack.some(Boolean)) return;
    if (api.isKnownGlobal(identifier.name)) return;
    if (externalGlobals.has(identifier.name)) return;
    if (RUNTIME_PROVIDED.has(identifier.name)) return;
    if (userTypes.size && [...userTypes.values()].some((members) => members.has(identifier.name))) return;
    report(
      identifier,
      `'${identifier.name}' is not defined in this file, the workspace, or the L4D2 script API.`,
      'undefined-symbol',
      'warning',
    );
  }

  /**
   * Arity is only enforced against declarations we can see, because the wiki
   * signatures do not mark optional parameters and are occasionally incomplete.
   * Engine functions still get their broken/deprecated flags reported.
   */
  function checkCall(node: A.CallExpression) {
    const callee = node.callee;
    let name: string | undefined;
    let params: Arity | undefined;
    let flagged: api.ApiFunction | undefined;

    if (callee.kind === 'Identifier') {
      name = callee.name;
      const local = lookup(name);
      if (local?.params) params = arityOfSymbol(local);
      else if (externalFunctions.has(name)) params = externalFunctions.get(name);
      flagged = api.globals.get(name);
    } else if (callee.kind === 'MemberExpression') {
      name = callee.property.name;
      const objectType = resolveHandle(inferType(callee.object));
      const method = api.findMethod(objectType, name);
      if (method) {
        flagged = method.fn;
      } else {
        const delegate = api.delegateForType(objectType)?.get(name);
        if (delegate) params = api.arity(delegate);
        const userMethod = memberSymbol(objectType, name);
        if (userMethod?.params) params = arityOfSymbol(userMethod);
      }
    }

    if (settings.deprecatedAndBuggy && flagged && name) {
      if (flagged.broken) {
        report(
          callee,
          `'${name}' is documented as non-functional in Left 4 Dead 2.`,
          'broken-engine-function',
          'warning',
        );
      } else if (flagged.deprecated) {
        report(callee, `'${name}' is deprecated.`, 'deprecated-engine-function', 'warning');
      }
    }

    if (!settings.argumentCount || !params || !name) return;
    const count = node.args.length;
    if (count < params.min || count > params.max) {
      const expected =
        params.max === Infinity
          ? `at least ${params.min}`
          : params.min === params.max
            ? `${params.min}`
            : `${params.min} to ${params.max}`;
      report(
        { start: node.open, end: node.close + 1 },
        `'${name}' expects ${expected} argument${expected === '1' ? '' : 's'} but received ${count}.`,
        'argument-count',
        'warning',
      );
    }
  }

  function arityOfSymbol(symbol: Sym): Arity {
    const params = symbol.params ?? [];
    return {
      min: params.filter((p) => !p.optional).length,
      max: params.some((p) => p.name === 'vargv') ? Infinity : params.length,
    };
  }

  function collectInclude(node: A.CallExpression) {
    if (node.callee.kind !== 'Identifier' || !INCLUDE_FUNCTIONS.has(node.callee.name)) return;
    const first = node.args[0];
    if (first?.kind === 'Literal' && first.literalKind === 'string' && typeof first.value === 'string') {
      includes.push({ path: first.value, span: { start: first.start + 1, end: first.end - 1 } });
    }
  }

  // --- Run ------------------------------------------------------------------

  // Hoist top-level declarations so forward references resolve.
  hoist(parse.program.body, fileScope);

  visitStatements(parse.program.body);
  checkUnused(fileScope);

  const outline = collectOutline(parse.program.body, allSymbols);

  return {
    uri,
    parse,
    fileScope,
    outline,
    allSymbols,
    globalSymbols,
    references,
    diagnostics: [...parse.diagnostics, ...diagnostics],
    includes,
    typeOf,
  };

  function hoist(statements: A.Statement[], target: Scope) {
    for (const statement of statements) {
      switch (statement.kind) {
        case 'FunctionDeclaration':
          if (statement.id?.name && statement.path.length === 0 && !target.symbols.has(statement.id.name)) {
            const sym = functionSymbol(
              statement.id.name,
              statement.id,
              statement,
              statement.params,
              statement.doc,
              'function',
            );
            sym.isGlobal = true;
            target.symbols.set(statement.id.name, sym);
          }
          break;
        case 'ClassDeclaration':
          if (statement.id?.name && !target.symbols.has(statement.id.name)) {
            target.symbols.set(
              statement.id.name,
              makeSymbol(statement.id.name, 'class', statement.id, statement, { type: 'class', isGlobal: true }),
            );
          }
          break;
        case 'ExpressionStatement':
          if (
            statement.expression.kind === 'AssignmentExpression' &&
            statement.expression.operator === '<-' &&
            statement.expression.left.kind === 'Identifier' &&
            !target.symbols.has(statement.expression.left.name)
          ) {
            target.symbols.set(
              statement.expression.left.name,
              makeSymbol(statement.expression.left.name, 'globalSlot', statement.expression.left, statement, {
                type: 'any',
                isGlobal: true,
              }),
            );
          }
          break;
        default:
          break;
      }
    }
    // Re-declaring during the main pass replaces these placeholders with the real symbols.
    for (const sym of target.symbols.values()) sym.references.length = 0;
  }
}

function collectOutline(statements: A.Statement[], allSymbols: Sym[]): Sym[] {
  const byRange = new Map<string, Sym>();
  for (const sym of allSymbols) byRange.set(`${sym.selection.start}:${sym.selection.end}`, sym);
  const out: Sym[] = [];
  const seen = new Set<Sym>();
  for (const statement of statements) {
    let key: string | undefined;
    if (statement.kind === 'FunctionDeclaration' && statement.id) key = `${statement.id.start}:${statement.id.end}`;
    else if (statement.kind === 'ClassDeclaration' && statement.id) key = `${statement.id.start}:${statement.id.end}`;
    else if (statement.kind === 'EnumDeclaration') key = `${statement.id.start}:${statement.id.end}`;
    else if (statement.kind === 'ConstDeclaration') key = `${statement.id.start}:${statement.id.end}`;
    else if (statement.kind === 'LocalDeclaration') {
      for (const declarator of statement.declarations) {
        const sym = byRange.get(`${declarator.id.start}:${declarator.id.end}`);
        if (sym && !seen.has(sym)) {
          seen.add(sym);
          out.push(sym);
        }
      }
      continue;
    } else if (
      statement.kind === 'ExpressionStatement' &&
      statement.expression.kind === 'AssignmentExpression' &&
      statement.expression.left.kind === 'Identifier'
    ) {
      key = `${statement.expression.left.start}:${statement.expression.left.end}`;
    }
    if (!key) continue;
    const sym = byRange.get(key);
    if (sym && !seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
    }
  }
  return out;
}

function isEngineHook(name: string): boolean {
  return api.hooks.has(name) || /^(?:OnGameEvent|OnScriptEvent|ScriptMode_)_?/.test(name);
}

function describeExpression(node: A.Expression): string {
  switch (node.kind) {
    case 'Identifier':
      return node.root ? `::${node.name}` : node.name;
    case 'MemberExpression':
      return `${describeExpression(node.object)}.${node.property.name}`;
    case 'ThisExpression':
      return 'this';
    case 'BaseExpression':
      return 'base';
    case 'CallExpression':
      return `${describeExpression(node.callee)}()`;
    case 'IndexExpression':
      return `${describeExpression(node.object)}[]`;
    default:
      return '';
  }
}

function rootIdentifierName(node: A.Expression): string | undefined {
  if (node.kind === 'Identifier') return node.name;
  if (node.kind === 'MemberExpression') return node.property.name;
  return undefined;
}

/**
 * Symbols that exist in other Source VScript branches but not in L4D2. Porting
 * a TF2 or Portal 2 snippet across is the usual way these show up, and the
 * failure in game is a slot-not-found abort with no useful message.
 */
const NOT_IN_L4D2 = new Map<string, string>([
  [
    'EntFireByHandle',
    "'EntFireByHandle' exists in the TF2 VScript branch but was never added to Left 4 Dead 2. Use DoEntFire(\"!activator\", action, value, delay, activator, caller) instead.",
  ],
  [
    'Constants',
    "Left 4 Dead 2 has no nested 'Constants' table; its enumerations are flat slots on DirectorScript (for example DirectorScript.ZOMBIE_TANK). The 'Constants.*' namespace is TF2-only.",
  ],
  [
    'vargc',
    "'vargc' was removed in Squirrel 3; Left 4 Dead 2 runs 3.0.4, where the variadic parameter 'vargv' is a real array. Use vargv.len().",
  ],
]);

/** Methods documented as absent despite having siblings that do exist. */
const MISSING_MEMBERS = new Map<string, string>([
  [
    '__KeyValueFromFloat',
    "'__KeyValueFromFloat' does not exist, even though __KeyValueFromInt, __KeyValueFromString and __KeyValueFromVector do. Set the value through NetProps instead.",
  ],
]);

/**
 * Names the engine injects into a script's scope at run time. They do not
 * appear in the API tables but referencing them is legitimate.
 */
const RUNTIME_PROVIDED = new Set([
  'self',
  'activator',
  'caller',
  'vargv',
  'DirectorOptions',
  'SessionOptions',
  'MutationOptions',
  'MapOptions',
  'SessionState',
  'MutationState',
  'ScriptMode',
  'ScriptedMode',
  'Msg',
  'Time',
  'root',
  'getroottable',
  'getconsttable',
  'setroottable',
  'setconsttable',
  'getstackinfos',
  'suspend',
  'newthread',
  'enabledebuginfo',
  'setdebughook',
  'seterrorhandler',
  'LocalScript',
  'ChallengeScript',
  'MapScript',
  'ModeName',
  'MutationName',
  'EntityGroup',
  'EntitySpawns',
  'MapName',
  'ScriptedStageType',
  'DirectorScript',
  'SpawnTables',
  'Documentation',
  'developer',
]);

export { RUNTIME_PROVIDED };
