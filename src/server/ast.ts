/** AST node definitions for Squirrel 3.0.4. */

export interface Span {
  start: number;
  end: number;
}

export interface NodeBase extends Span {
  kind: string;
  /** Leading `/** ... *\/` documentation comment, if one is attached. */
  doc?: string;
}

export type Node = Statement | Expression | Program | Param | TableSlot | ClassMember | EnumMember | SwitchCase | VarDeclarator;

export interface Program extends NodeBase {
  kind: 'Program';
  body: Statement[];
}

// --- Statements -------------------------------------------------------------

export type Statement =
  | BlockStatement
  | LocalDeclaration
  | ConstDeclaration
  | EnumDeclaration
  | FunctionDeclaration
  | ClassDeclaration
  | IfStatement
  | WhileStatement
  | DoWhileStatement
  | ForStatement
  | ForEachStatement
  | SwitchStatement
  | ReturnStatement
  | YieldStatement
  | BreakStatement
  | ContinueStatement
  | ThrowStatement
  | TryStatement
  | ExpressionStatement
  | EmptyStatement;

export interface BlockStatement extends NodeBase {
  kind: 'BlockStatement';
  body: Statement[];
}

export interface VarDeclarator extends NodeBase {
  kind: 'VarDeclarator';
  id: Identifier;
  init?: Expression;
  /** Type annotation harvested from a `/** @type {T} *\/` comment. */
  declaredType?: string;
}

export interface LocalDeclaration extends NodeBase {
  kind: 'LocalDeclaration';
  declarations: VarDeclarator[];
}

export interface ConstDeclaration extends NodeBase {
  kind: 'ConstDeclaration';
  id: Identifier;
  init?: Expression;
}

export interface EnumMember extends NodeBase {
  kind: 'EnumMember';
  id: Identifier;
  init?: Expression;
}

export interface EnumDeclaration extends NodeBase {
  kind: 'EnumDeclaration';
  id: Identifier;
  members: EnumMember[];
}

export interface Param extends NodeBase {
  kind: 'Param';
  id: Identifier;
  init?: Expression;
  variadic?: boolean;
  declaredType?: string;
}

export interface FunctionDeclaration extends NodeBase {
  kind: 'FunctionDeclaration';
  /** `function Foo::Bar::baz()` -> path is [Foo, Bar], id is baz. */
  path: Identifier[];
  id?: Identifier;
  params: Param[];
  body?: BlockStatement;
  isStatic?: boolean;
  returnType?: string;
}

export interface ClassDeclaration extends NodeBase {
  kind: 'ClassDeclaration';
  /** `class Foo.Bar` keeps the dotted path; `id` is the last segment. */
  path: Identifier[];
  id?: Identifier;
  superClass?: Expression;
  members: ClassMember[];
}

export interface ClassMember extends NodeBase {
  kind: 'ClassMember';
  key: Expression;
  /** Simple name when the key is an identifier or string literal. */
  name?: string;
  value?: Expression;
  isStatic?: boolean;
  isConstructor?: boolean;
  isFunction?: boolean;
}

export interface IfStatement extends NodeBase {
  kind: 'IfStatement';
  test?: Expression;
  consequent?: Statement;
  alternate?: Statement;
}

export interface WhileStatement extends NodeBase {
  kind: 'WhileStatement';
  test?: Expression;
  body?: Statement;
}

export interface DoWhileStatement extends NodeBase {
  kind: 'DoWhileStatement';
  body?: Statement;
  test?: Expression;
}

export interface ForStatement extends NodeBase {
  kind: 'ForStatement';
  init?: Statement | Expression;
  test?: Expression;
  update?: Expression;
  body?: Statement;
}

export interface ForEachStatement extends NodeBase {
  kind: 'ForEachStatement';
  index?: Identifier;
  value?: Identifier;
  right?: Expression;
  body?: Statement;
}

export interface SwitchCase extends NodeBase {
  kind: 'SwitchCase';
  test?: Expression;
  body: Statement[];
}

export interface SwitchStatement extends NodeBase {
  kind: 'SwitchStatement';
  discriminant?: Expression;
  cases: SwitchCase[];
}

export interface ReturnStatement extends NodeBase {
  kind: 'ReturnStatement';
  argument?: Expression;
}

export interface YieldStatement extends NodeBase {
  kind: 'YieldStatement';
  argument?: Expression;
}

export interface BreakStatement extends NodeBase {
  kind: 'BreakStatement';
}

export interface ContinueStatement extends NodeBase {
  kind: 'ContinueStatement';
}

export interface ThrowStatement extends NodeBase {
  kind: 'ThrowStatement';
  argument?: Expression;
}

export interface TryStatement extends NodeBase {
  kind: 'TryStatement';
  block?: Statement;
  param?: Identifier;
  handler?: Statement;
}

export interface ExpressionStatement extends NodeBase {
  kind: 'ExpressionStatement';
  expression: Expression;
}

export interface EmptyStatement extends NodeBase {
  kind: 'EmptyStatement';
}

// --- Expressions ------------------------------------------------------------

export type Expression =
  | Identifier
  | Literal
  | ArrayExpression
  | TableExpression
  | FunctionExpression
  | ClassExpression
  | MemberExpression
  | IndexExpression
  | CallExpression
  | UnaryExpression
  | UpdateExpression
  | BinaryExpression
  | LogicalExpression
  | AssignmentExpression
  | TernaryExpression
  | ThisExpression
  | BaseExpression
  | SequenceExpression
  | ErrorExpression;

export interface Identifier extends NodeBase {
  kind: 'Identifier';
  name: string;
  /** True for `::name`, which reads from the root table. */
  root?: boolean;
}

export type LiteralKind = 'integer' | 'float' | 'string' | 'char' | 'boolean' | 'null';

export interface Literal extends NodeBase {
  kind: 'Literal';
  literalKind: LiteralKind;
  value: string | number | boolean | null;
  raw: string;
}

export interface ArrayExpression extends NodeBase {
  kind: 'ArrayExpression';
  elements: Expression[];
}

export interface TableSlot extends NodeBase {
  kind: 'TableSlot';
  key: Expression;
  /** Simple name when the key is an identifier or a plain string literal. */
  name?: string;
  value?: Expression;
  computed?: boolean;
  isFunction?: boolean;
}

export interface TableExpression extends NodeBase {
  kind: 'TableExpression';
  slots: TableSlot[];
}

export interface FunctionExpression extends NodeBase {
  kind: 'FunctionExpression';
  id?: Identifier;
  params: Param[];
  body?: BlockStatement;
  /** `@(a, b) a + b` lambda shorthand. */
  isLambda?: boolean;
  lambdaBody?: Expression;
  returnType?: string;
}

export interface ClassExpression extends NodeBase {
  kind: 'ClassExpression';
  superClass?: Expression;
  members: ClassMember[];
}

export interface MemberExpression extends NodeBase {
  kind: 'MemberExpression';
  object: Expression;
  property: Identifier;
  /** `?.`-style null-safe access does not exist in Squirrel; kept for clarity. */
  operator: '.';
}

export interface IndexExpression extends NodeBase {
  kind: 'IndexExpression';
  object: Expression;
  index?: Expression;
}

export interface CallExpression extends NodeBase {
  kind: 'CallExpression';
  callee: Expression;
  args: Expression[];
  /** Offsets of the `(` and `)` tokens, used for signature help. */
  open: number;
  close: number;
  /** Offsets of the argument-separating commas. */
  commas: number[];
  /** `f(args) { key = value }` — slots assigned on the returned object. */
  trailing?: TableExpression;
}

export interface UnaryExpression extends NodeBase {
  kind: 'UnaryExpression';
  operator: string;
  argument?: Expression;
}

export interface UpdateExpression extends NodeBase {
  kind: 'UpdateExpression';
  operator: '++' | '--';
  argument?: Expression;
  prefix: boolean;
}

export interface BinaryExpression extends NodeBase {
  kind: 'BinaryExpression';
  operator: string;
  left: Expression;
  right?: Expression;
}

export interface LogicalExpression extends NodeBase {
  kind: 'LogicalExpression';
  operator: '&&' | '||';
  left: Expression;
  right?: Expression;
}

export interface AssignmentExpression extends NodeBase {
  kind: 'AssignmentExpression';
  operator: string;
  left: Expression;
  right?: Expression;
}

export interface TernaryExpression extends NodeBase {
  kind: 'TernaryExpression';
  test: Expression;
  consequent?: Expression;
  alternate?: Expression;
}

export interface ThisExpression extends NodeBase {
  kind: 'ThisExpression';
}

export interface BaseExpression extends NodeBase {
  kind: 'BaseExpression';
}

export interface SequenceExpression extends NodeBase {
  kind: 'SequenceExpression';
  expressions: Expression[];
}

/** Placeholder emitted where the parser could not build a real node. */
export interface ErrorExpression extends NodeBase {
  kind: 'ErrorExpression';
}

// --- Traversal --------------------------------------------------------------

const CHILD_KEYS: Record<string, string[]> = {
  Program: ['body'],
  BlockStatement: ['body'],
  VarDeclarator: ['id', 'init'],
  LocalDeclaration: ['declarations'],
  ConstDeclaration: ['id', 'init'],
  EnumMember: ['id', 'init'],
  EnumDeclaration: ['id', 'members'],
  Param: ['id', 'init'],
  FunctionDeclaration: ['path', 'id', 'params', 'body'],
  ClassDeclaration: ['path', 'id', 'superClass', 'members'],
  ClassMember: ['key', 'value'],
  IfStatement: ['test', 'consequent', 'alternate'],
  WhileStatement: ['test', 'body'],
  DoWhileStatement: ['body', 'test'],
  ForStatement: ['init', 'test', 'update', 'body'],
  ForEachStatement: ['index', 'value', 'right', 'body'],
  SwitchCase: ['test', 'body'],
  SwitchStatement: ['discriminant', 'cases'],
  ReturnStatement: ['argument'],
  YieldStatement: ['argument'],
  ThrowStatement: ['argument'],
  TryStatement: ['block', 'param', 'handler'],
  ExpressionStatement: ['expression'],
  ArrayExpression: ['elements'],
  TableSlot: ['key', 'value'],
  TableExpression: ['slots'],
  FunctionExpression: ['id', 'params', 'body', 'lambdaBody'],
  ClassExpression: ['superClass', 'members'],
  MemberExpression: ['object', 'property'],
  IndexExpression: ['object', 'index'],
  CallExpression: ['callee', 'args', 'trailing'],
  UnaryExpression: ['argument'],
  UpdateExpression: ['argument'],
  BinaryExpression: ['left', 'right'],
  LogicalExpression: ['left', 'right'],
  AssignmentExpression: ['left', 'right'],
  TernaryExpression: ['test', 'consequent', 'alternate'],
  SequenceExpression: ['expressions'],
};

export function childrenOf(node: Node): Node[] {
  const keys = CHILD_KEYS[node.kind];
  if (!keys) return [];
  const out: Node[] = [];
  for (const key of keys) {
    const value = (node as unknown as Record<string, unknown>)[key];
    if (!value) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === 'object') out.push(item as Node);
    } else if (typeof value === 'object') {
      out.push(value as Node);
    }
  }
  return out;
}

export function walk(node: Node, visit: (node: Node, parent?: Node) => void | false, parent?: Node): void {
  if (visit(node, parent) === false) return;
  for (const child of childrenOf(node)) walk(child, visit, node);
}

/** Innermost-first chain of nodes containing `offset`. */
export function nodePath(root: Node, offset: number): Node[] {
  const path: Node[] = [];
  let current: Node | undefined = root;
  while (current) {
    path.push(current);
    let next: Node | undefined;
    for (const child of childrenOf(current)) {
      if (offset >= child.start && offset <= child.end) {
        next = child;
        break;
      }
    }
    current = next;
  }
  return path.reverse();
}
