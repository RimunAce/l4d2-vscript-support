/** Resolves what the cursor is pointing at, shared by hover, completion and navigation. */

import type * as A from './ast';
import { nodePath } from './ast';
import type { Analysis, Sym } from './analyzer';
import * as api from './api';

export interface CallContext {
  call: A.CallExpression;
  /** Zero-based index of the argument the cursor sits in. */
  argumentIndex: number;
  /** Dotted callee name, e.g. `NetProps.GetPropInt`. */
  calleeName: string;
  /** Bare function or method name. */
  memberName: string;
  /** Type of the receiver for a method call. */
  receiverType?: string;
}

export interface CursorContext {
  offset: number;
  path: A.Node[];
  /** Identifier or property name directly under the cursor. */
  identifier?: A.Identifier;
  /** For `foo.bar`, the resolved type of `foo`. */
  memberOwnerType?: string;
  /** True when the cursor is inside a string literal. */
  string?: { node: A.Literal; contentStart: number; contentEnd: number };
  /** Innermost call whose argument list contains the cursor. */
  call?: CallContext;
  /** Innermost table constructor containing the cursor. */
  table?: A.TableExpression;
  /** Name the innermost table constructor is being assigned to, if any. */
  tableTarget?: string;
  /** Enclosing function or method symbol name chain. */
  containerName?: string;
}

const HANDLE_CLASS = 'CBaseEntity';

export function resolveHandleType(type: string): string {
  return type === 'handle' || type === 'instance' ? HANDLE_CLASS : type;
}

export function contextAt(analysis: Analysis, offset: number): CursorContext {
  const path = nodePath(analysis.parse.program, offset);
  const context: CursorContext = { offset, path };

  for (const node of path) {
    if (!context.string && node.kind === 'Literal' && (node as A.Literal).literalKind === 'string') {
      const literal = node as A.Literal;
      const contentStart = literal.raw.startsWith('@') ? literal.start + 2 : literal.start + 1;
      const contentEnd = Math.max(contentStart, literal.end - 1);
      if (offset >= contentStart && offset <= contentEnd) {
        context.string = { node: literal, contentStart, contentEnd };
      }
    }

    if (!context.identifier && node.kind === 'Identifier') {
      const id = node as A.Identifier;
      if (offset >= id.start && offset <= id.end) context.identifier = id;
    }

    if (!context.table && node.kind === 'TableExpression') context.table = node as A.TableExpression;

    if (!context.call && node.kind === 'CallExpression') {
      const call = node as A.CallExpression;
      if (offset > call.open && offset <= (call.close || call.end)) {
        context.call = describeCall(analysis, call, offset);
      }
    }
  }

  if (context.identifier) {
    const parent = path[path.indexOf(context.identifier) + 1];
    if (parent?.kind === 'MemberExpression') {
      const member = parent as A.MemberExpression;
      if (member.property === context.identifier) {
        context.memberOwnerType = resolveHandleType(typeOf(analysis, member.object));
      }
    }
  }

  if (context.table) {
    context.tableTarget = tableTargetName(path, context.table);
  }

  context.containerName = enclosingContainer(path);
  return context;
}

function describeCall(analysis: Analysis, call: A.CallExpression, offset: number): CallContext {
  let argumentIndex = 0;
  for (const comma of call.commas) {
    if (offset > comma) argumentIndex++;
  }
  const callee = call.callee;
  let calleeName = '';
  let memberName = '';
  let receiverType: string | undefined;

  if (callee.kind === 'Identifier') {
    calleeName = callee.name;
    memberName = callee.name;
  } else if (callee.kind === 'MemberExpression') {
    memberName = callee.property.name;
    receiverType = resolveHandleType(typeOf(analysis, callee.object));
    calleeName = `${describe(callee.object)}.${memberName}`;
  }

  return { call, argumentIndex, calleeName, memberName, receiverType };
}

export function typeOf(analysis: Analysis, node: A.Expression): string {
  return analysis.typeOf.get(node) ?? 'any';
}

function describe(node: A.Expression): string {
  switch (node.kind) {
    case 'Identifier':
      return node.name;
    case 'MemberExpression':
      return `${describe(node.object)}.${node.property.name}`;
    case 'ThisExpression':
      return 'this';
    default:
      return '';
  }
}

/** `SessionOptions <- { ... }` or `DirectorOptions = { ... }` -> the target name. */
function tableTargetName(path: A.Node[], table: A.TableExpression): string | undefined {
  const index = path.indexOf(table);
  for (let i = index + 1; i < path.length; i++) {
    const node = path[i];
    if (node.kind === 'AssignmentExpression') {
      const left = (node as A.AssignmentExpression).left;
      if (left.kind === 'Identifier') return left.name;
      if (left.kind === 'MemberExpression') return left.property.name;
      return undefined;
    }
    if (node.kind === 'VarDeclarator') return (node as A.VarDeclarator).id.name;
    if (node.kind === 'TableSlot') return (node as A.TableSlot).name;
    if (node.kind === 'FunctionDeclaration' || node.kind === 'ClassDeclaration') return undefined;
  }
  return undefined;
}

function enclosingContainer(path: A.Node[]): string | undefined {
  for (const node of path) {
    if (node.kind === 'FunctionDeclaration') {
      const fn = node as A.FunctionDeclaration;
      const segments = [...fn.path.map((p) => p.name), fn.id?.name].filter(Boolean);
      if (segments.length) return segments.join('.');
    }
    if (node.kind === 'ClassDeclaration') {
      const cls = node as A.ClassDeclaration;
      if (cls.id?.name) return cls.id.name;
    }
  }
  return undefined;
}

/** Find the symbol a reference at `offset` points to, if it is a local one. */
export function symbolAt(analysis: Analysis, offset: number): Sym | undefined {
  for (const reference of analysis.references) {
    if (offset >= reference.span.start && offset <= reference.span.end && reference.target) return reference.target;
  }
  for (const symbol of analysis.allSymbols) {
    if (offset >= symbol.selection.start && offset <= symbol.selection.end) return symbol;
  }
  return undefined;
}

/** All engine members reachable on a value of `type`, for member completion. */
export function membersOfType(type: string): {
  methods: api.ApiFunction[];
  members: api.ApiValue[];
  delegate?: Map<string, api.ApiFunction>;
} {
  const resolved = resolveHandleType(type);
  const cls = api.classes.get(resolved);
  if (cls) {
    const all = api.allClassMembers(resolved);
    return { ...all, delegate: api.delegateForType('table') };
  }
  const delegate = api.delegateForType(resolved);
  return { methods: delegate ? [...delegate.values()] : [], members: [], delegate };
}
