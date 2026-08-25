import {
  DocumentHighlightKind,
  FoldingRangeKind,
  SymbolKind,
  type DocumentHighlight,
  type DocumentSymbol,
  type FoldingRange,
  type InlayHint,
  type Location,
  type Position,
  type Range,
  type SelectionRange,
  type WorkspaceEdit,
} from 'vscode-languageserver';
import { InlayHintKind } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import * as api from '../api';
import type { Analysis, Sym } from '../analyzer';
import { nodePath, walk } from '../ast';
import type * as A from '../ast';
import { contextAt, resolveHandleType, type CursorContext } from '../context';

const toRange = (document: TextDocument, span: { start: number; end: number }): Range => ({
  start: document.positionAt(span.start),
  end: document.positionAt(span.end),
});

// --- Document symbols -------------------------------------------------------

export function documentSymbols(document: TextDocument, analysis: Analysis): DocumentSymbol[] {
  const build = (symbol: Sym): DocumentSymbol => ({
    name: symbol.name || '(anonymous)',
    detail: symbol.detail ?? (symbol.type !== 'any' ? symbol.type : undefined),
    kind: symbolKindFor(symbol),
    range: toRange(document, symbol.range),
    selectionRange: toRange(document, symbol.selection),
    children: symbol.children.filter((c) => c.name).map(build),
  });
  return analysis.outline.filter((s) => s.name).map(build);
}

export function symbolKindFor(symbol: Sym): SymbolKind {
  switch (symbol.kind) {
    case 'function':
      return SymbolKind.Function;
    case 'method':
      return SymbolKind.Method;
    case 'class':
      return SymbolKind.Class;
    case 'enum':
      return SymbolKind.Enum;
    case 'enumMember':
      return SymbolKind.EnumMember;
    case 'constant':
      return SymbolKind.Constant;
    case 'parameter':
      return SymbolKind.Variable;
    case 'field':
    case 'tableSlot':
      return SymbolKind.Field;
    case 'globalSlot':
      return SymbolKind.Variable;
    default:
      return SymbolKind.Variable;
  }
}

// --- Definition, references, rename -----------------------------------------

export interface ResolvedTarget {
  local?: Sym;
  /** Name to look up in the workspace index when it is not local. */
  globalName?: string;
  /** Member name plus owner type, for user-declared class and table members. */
  member?: { name: string; ownerType: string };
  span: { start: number; end: number };
}

export function resolveTarget(analysis: Analysis, offset: number): ResolvedTarget | undefined {
  const context = contextAt(analysis, offset);
  const identifier = context.identifier;
  if (!identifier?.name) return undefined;

  const reference = analysis.references.find(
    (r) => offset >= r.span.start && offset <= r.span.end && r.name === identifier.name,
  );

  if (reference?.target) return { local: reference.target, span: identifier };

  if (reference?.isMember && reference.objectType) {
    const ownerType = resolveHandleType(reference.objectType);
    const userMember = analysis.allSymbols.find((s) => s.container === ownerType && s.name === identifier.name);
    if (userMember) return { local: userMember, span: identifier };
    return { member: { name: identifier.name, ownerType }, span: identifier };
  }

  const declaration = analysis.allSymbols.find(
    (s) => s.selection.start === identifier.start && s.selection.end === identifier.end,
  );
  if (declaration) return { local: declaration, span: identifier };

  return { globalName: identifier.name, span: identifier };
}

export function definitionLocations(document: TextDocument, analysis: Analysis, position: Position): Location[] {
  const target = resolveTarget(analysis, document.offsetAt(position));
  if (!target?.local) return [];
  return [{ uri: analysis.uri, range: toRange(document, target.local.selection) }];
}

export function referenceLocations(
  document: TextDocument,
  analysis: Analysis,
  position: Position,
  includeDeclaration: boolean,
): Location[] {
  const target = resolveTarget(analysis, document.offsetAt(position));
  if (!target) return [];
  const spans = collectSpans(analysis, target, includeDeclaration);
  return spans.map((span) => ({ uri: analysis.uri, range: toRange(document, span) }));
}

function collectSpans(
  analysis: Analysis,
  target: ResolvedTarget,
  includeDeclaration: boolean,
): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  const seen = new Set<string>();
  const add = (span: { start: number; end: number }) => {
    const key = `${span.start}:${span.end}`;
    if (seen.has(key)) return;
    seen.add(key);
    spans.push(span);
  };

  if (target.local) {
    if (includeDeclaration) add(target.local.selection);
    for (const span of target.local.references) add(span);
    for (const span of target.local.writes) add(span);
    // References recorded against members of the same container.
    if (target.local.container) {
      for (const reference of analysis.references) {
        if (reference.name !== target.local.name) continue;
        if (reference.isMember && resolveHandleType(reference.objectType ?? '') === target.local.container) add(reference.span);
      }
    }
    return spans.sort((a, b) => a.start - b.start);
  }

  const name = target.globalName ?? target.member?.name;
  if (!name) return spans;
  for (const reference of analysis.references) {
    if (reference.name !== name) continue;
    if (target.member && resolveHandleType(reference.objectType ?? '') !== target.member.ownerType) continue;
    add(reference.span);
  }
  for (const symbol of analysis.allSymbols) {
    if (symbol.name === name && includeDeclaration) add(symbol.selection);
  }
  return spans.sort((a, b) => a.start - b.start);
}

export function prepareRename(document: TextDocument, analysis: Analysis, position: Position): Range | null {
  const target = resolveTarget(analysis, document.offsetAt(position));
  if (!target) return null;
  if (!target.local) {
    // Renaming an engine symbol would break the script.
    const name = target.globalName;
    if (name && api.isKnownGlobal(name)) return null;
  }
  return toRange(document, target.span);
}

export function renameEdits(
  document: TextDocument,
  analysis: Analysis,
  position: Position,
  newName: string,
): WorkspaceEdit | null {
  if (!/^[A-Za-z_]\w*$/.test(newName)) return null;
  const target = resolveTarget(analysis, document.offsetAt(position));
  if (!target) return null;
  const spans = collectSpans(analysis, target, true);
  if (!spans.length) return null;
  return {
    changes: {
      [analysis.uri]: spans.map((span) => ({ range: toRange(document, span), newText: newName })),
    },
  };
}

export function documentHighlights(
  document: TextDocument,
  analysis: Analysis,
  position: Position,
): DocumentHighlight[] {
  const target = resolveTarget(analysis, document.offsetAt(position));
  if (!target) return [];
  const writes = new Set(
    analysis.references.filter((r) => r.isWrite).map((r) => `${r.span.start}:${r.span.end}`),
  );
  return collectSpans(analysis, target, true).map((span) => ({
    range: toRange(document, span),
    kind: writes.has(`${span.start}:${span.end}`) ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
  }));
}

// --- Inlay hints ------------------------------------------------------------

export interface InlayHintOptions {
  parameterNames: boolean;
  parameterTypes: boolean;
}

export function inlayHints(
  document: TextDocument,
  analysis: Analysis,
  range: Range,
  options: InlayHintOptions,
): InlayHint[] {
  if (!options.parameterNames && !options.parameterTypes) return [];
  const from = document.offsetAt(range.start);
  const to = document.offsetAt(range.end);
  const hints: InlayHint[] = [];

  walk(analysis.parse.program, (node) => {
    if (node.kind !== 'CallExpression') return;
    const call = node as A.CallExpression;
    if (call.end < from || call.start > to) return;

    const params = parametersForCall(analysis, call);
    if (!params) return;

    call.args.forEach((arg, index) => {
      const param = params[index] ?? (params[params.length - 1]?.variadic ? params[params.length - 1] : undefined);
      if (!param || param.variadic) return;
      // A hint that just repeats the argument text is noise.
      if (arg.kind === 'Identifier' && arg.name.toLowerCase() === param.name.toLowerCase()) return;
      const label = options.parameterTypes ? param.type : param.name;
      if (!label || label === 'any') return;
      hints.push({
        position: document.positionAt(arg.start),
        label: `${label}:`,
        kind: InlayHintKind.Parameter,
        paddingRight: true,
      });
    });
  });

  return hints;
}

function parametersForCall(analysis: Analysis, call: A.CallExpression): api.ApiParam[] | undefined {
  const callee = call.callee;
  if (callee.kind === 'Identifier') {
    const global = api.globals.get(callee.name);
    if (global) return global.params;
    const local = analysis.allSymbols.find((s) => s.name === callee.name && s.params);
    return local?.params?.map((p) => ({ name: p.name, type: p.type, optional: p.optional }));
  }
  if (callee.kind === 'MemberExpression') {
    const ownerType = resolveHandleType(analysis.typeOf.get(callee.object) ?? 'any');
    const method = api.findMethod(ownerType, callee.property.name);
    if (method) return method.fn.params;
    const delegate = api.delegateForType(ownerType)?.get(callee.property.name);
    if (delegate) return delegate.params;
    const local = analysis.allSymbols.find((s) => s.container === ownerType && s.name === callee.property.name && s.params);
    return local?.params?.map((p) => ({ name: p.name, type: p.type, optional: p.optional }));
  }
  return undefined;
}

// --- Folding and selection --------------------------------------------------

export function foldingRanges(document: TextDocument, analysis: Analysis): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  const addSpan = (span: { start: number; end: number }, kind?: FoldingRangeKind) => {
    const startLine = document.positionAt(span.start).line;
    const endLine = document.positionAt(span.end).line;
    if (endLine > startLine) ranges.push({ startLine, endLine: endLine - 1, kind });
  };

  walk(analysis.parse.program, (node) => {
    switch (node.kind) {
      case 'BlockStatement':
      case 'TableExpression':
      case 'ArrayExpression':
      case 'ClassDeclaration':
      case 'ClassExpression':
      case 'EnumDeclaration':
      case 'SwitchStatement':
        addSpan(node);
        break;
      default:
        break;
    }
  });

  for (const comment of analysis.parse.comments) {
    const startLine = document.positionAt(comment.start).line;
    const endLine = document.positionAt(comment.end).line;
    if (endLine > startLine) ranges.push({ startLine, endLine, kind: FoldingRangeKind.Comment });
  }

  // `// #region` / `// #endregion` markers.
  const text = document.getText();
  const stack: number[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (/^\s*\/\/\s*#?region\b/.test(line)) stack.push(index);
    else if (/^\s*\/\/\s*#?endregion\b/.test(line)) {
      const start = stack.pop();
      if (start !== undefined && index > start) ranges.push({ startLine: start, endLine: index, kind: FoldingRangeKind.Region });
    }
  });

  return ranges;
}

export function selectionRanges(document: TextDocument, analysis: Analysis, positions: Position[]): SelectionRange[] {
  return positions.map((position) => {
    const offset = document.offsetAt(position);
    // nodePath is innermost-first; build outermost-first so each range's
    // parent is the node that encloses it.
    const path = nodePath(analysis.parse.program, offset);
    let current: SelectionRange | undefined;
    for (let i = path.length - 1; i >= 0; i--) {
      current = { range: toRange(document, path[i]), parent: current };
    }
    return current ?? { range: { start: position, end: position } };
  });
}

// --- Document links ---------------------------------------------------------

export function includeSpans(document: TextDocument, analysis: Analysis): { range: Range; path: string }[] {
  return analysis.includes.map((include) => ({ range: toRange(document, include.span), path: include.path }));
}

export { contextAt, type CursorContext };
