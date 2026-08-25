import {
  CompletionItem,
  CompletionItemKind,
  CompletionItemTag,
  InsertTextFormat,
  MarkupKind,
  type Position,
  type Range,
} from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import * as api from '../api';
import type { Analysis, Scope, Sym } from '../analyzer';
import { walk, type Node } from '../ast';
import type * as A from '../ast';
import { contextAt, membersOfType, resolveHandleType, type CursorContext } from '../context';
import {
  classMarkdown,
  delegateMarkdown,
  directorOptionMarkdown,
  engineFunctionMarkdown,
  engineValueMarkdown,
  entityMarkdown,
  enumMemberMarkdown,
  gameEventMarkdown,
  hookMarkdown,
  symbolMarkdown,
  truncate,
} from '../markdown';

export interface CompletionOptions {
  stringLiterals: boolean;
}

const KEYWORD_COMPLETIONS = [
  'base',
  'break',
  'case',
  'catch',
  'class',
  'clone',
  'const',
  'constructor',
  'continue',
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
];

/** Tables whose keys are DirectorOptions entries. */
const DIRECTOR_OPTION_TABLES = new Set([
  'DirectorOptions',
  'SessionOptions',
  'MutationOptions',
  'MapOptions',
  'BaseScriptedDOTable',
  'ScriptedDOTable',
]);

type LiteralKind = 'entityClass' | 'netProp' | 'gameEvent' | 'includePath' | 'model' | 'sound' | 'input' | 'weapon';

/**
 * Explicit overrides where the documented parameter name is not descriptive
 * enough. Keyed through a Map so a Squirrel method called `constructor` or
 * `toString` cannot pick up an Object.prototype member.
 */
const LITERAL_OVERRIDE_TABLE: Record<string, Record<number, LiteralKind>> = {
  FindByClassname: { 1: 'entityClass' },
  FindByClassnameNearest: { 0: 'entityClass' },
  FindByClassnameWithin: { 1: 'entityClass' },
  SpawnEntityFromTable: { 0: 'entityClass' },
  CreateProp: { 0: 'entityClass' },
  CreateByClassname: { 0: 'entityClass' },
  DropItem: { 0: 'weapon' },
  GiveItem: { 0: 'weapon' },
  GiveItemWithSkin: { 0: 'weapon' },
  HasItem: { 0: 'weapon' },
  IncludeScript: { 0: 'includePath' },
  DoIncludeScript: { 0: 'includePath' },
  DoEntFire: { 0: 'input', 1: 'input' },
  EntFire: { 0: 'input', 1: 'input' },
  SetModel: { 0: 'model' },
  PrecacheModel: { 0: 'model' },
  PrecacheSound: { 0: 'sound' },
  EmitSoundOn: { 0: 'sound' },
  EmitSoundOnClient: { 0: 'sound' },
  PlaySoundOn: { 0: 'sound' },
  StopSoundOn: { 0: 'sound' },
};

const LITERAL_OVERRIDES = new Map(Object.entries(LITERAL_OVERRIDE_TABLE));

const NETPROP_METHODS = new Set([
  'GetPropInt',
  'GetPropFloat',
  'GetPropString',
  'GetPropVector',
  'GetPropEntity',
  'GetPropBool',
  'SetPropInt',
  'SetPropFloat',
  'SetPropString',
  'SetPropVector',
  'SetPropEntity',
  'SetPropBool',
  'GetPropIntArray',
  'GetPropFloatArray',
  'GetPropStringArray',
  'GetPropVectorArray',
  'GetPropEntityArray',
  'SetPropIntArray',
  'SetPropFloatArray',
  'SetPropStringArray',
  'SetPropVectorArray',
  'SetPropEntityArray',
  'GetPropArraySize',
  'GetPropType',
  'HasProp',
]);

export function complete(
  document: TextDocument,
  analysis: Analysis,
  position: Position,
  options: CompletionOptions,
): CompletionItem[] {
  const offset = document.offsetAt(position);
  const text = document.getText();
  const context = contextAt(analysis, offset);
  const prefix = identifierPrefix(text, offset);
  const replaceRange: Range = {
    start: document.positionAt(offset - prefix.length),
    end: position,
  };

  if (context.string) {
    return options.stringLiterals ? stringLiteralCompletions(document, context) : [];
  }

  const memberTarget = memberAccessTarget(analysis, text, offset, prefix);
  if (memberTarget) return memberCompletions(memberTarget.type, memberTarget.isRoot, replaceRange);

  if (isDirectorOptionTable(context)) {
    return directorOptionCompletions(replaceRange);
  }

  return generalCompletions(analysis, offset, replaceRange, text);
}

// --- General scope completions ----------------------------------------------

function generalCompletions(analysis: Analysis, offset: number, range: Range, text: string): CompletionItem[] {
  const items: CompletionItem[] = [];
  const seen = new Set<string>();

  const add = (item: CompletionItem) => {
    const key = `${item.kind}:${item.label}`;
    if (seen.has(key)) return;
    seen.add(key);
    item.textEdit ??= { range, newText: item.insertText ?? item.label };
    items.push(item);
  };

  // Locals first, innermost scope wins.
  let order = 0;
  for (const scope of scopeChain(analysis.fileScope, offset)) {
    for (const symbol of scope.symbols.values()) {
      if (!symbol.name) continue;
      add(localCompletion(symbol, `0${order}`));
    }
    order++;
  }

  // Symbols published by other files in the workspace are handled by the caller
  // through `workspaceCompletions`, keeping this function pure.

  for (const [name, value] of api.globalValues) {
    add({
      label: name,
      kind: value.origin === 'constant' ? CompletionItemKind.Constant : CompletionItemKind.Variable,
      detail: `${value.type} · L4D2 ${value.origin}`,
      documentation: { kind: MarkupKind.Markdown, value: engineValueMarkdown(value) },
      sortText: `2${name}`,
    });
  }

  for (const [name, fn] of api.globals) {
    add(engineFunctionCompletion(name, fn, '3'));
  }

  for (const [name, cls] of api.classes) {
    add({
      label: name,
      kind: CompletionItemKind.Class,
      detail: cls.extends ? `class ${name} extends ${cls.extends}` : `class ${name}`,
      documentation: { kind: MarkupKind.Markdown, value: classMarkdown(cls) },
      sortText: `4${name}`,
    });
  }

  for (const [name, member] of api.enumMembers) {
    add({
      label: name,
      kind: CompletionItemKind.EnumMember,
      detail: `= ${member.value}`,
      documentation: { kind: MarkupKind.Markdown, value: enumMemberMarkdown(member) },
      sortText: `5${name}`,
    });
  }

  for (const key of api.hudKeys) {
    add({ label: key, kind: CompletionItemKind.Constant, detail: 'HUD constant', sortText: `5${key}` });
  }

  for (const keyword of KEYWORD_COMPLETIONS) {
    add({ label: keyword, kind: CompletionItemKind.Keyword, sortText: `6${keyword}` });
  }

  // `function OnGameEvent_<tab>` and bare hook names.
  if (isFunctionNamePosition(text, offset)) {
    for (const [name, event] of api.gameEvents) {
      add({
        label: `OnGameEvent_${name}`,
        kind: CompletionItemKind.Event,
        detail: `L4D2 game event · ${event.fields.length} field${event.fields.length === 1 ? '' : 's'}`,
        documentation: { kind: MarkupKind.Markdown, value: gameEventMarkdown(event) },
        insertText: `OnGameEvent_${name}(params)\n{\n\t$0\n}`,
        insertTextFormat: InsertTextFormat.Snippet,
        sortText: `1${name}`,
      });
    }
    for (const [name, hook] of api.hooks) {
      if (name.endsWith('_x')) continue;
      add({
        label: name,
        kind: CompletionItemKind.Event,
        detail: hook.signature,
        documentation: { kind: MarkupKind.Markdown, value: hookMarkdown(hook) },
        insertText: `${name}(${hook.params.map((p, i) => `\${${i + 1}:${p.name}}`).join(', ')})\n{\n\t$0\n}`,
        insertTextFormat: InsertTextFormat.Snippet,
        sortText: `1${name}`,
      });
    }
  }

  return items;
}

function localCompletion(symbol: Sym, sortPrefix: string): CompletionItem {
  return {
    label: symbol.name,
    kind: completionKindFor(symbol),
    detail: symbol.detail ?? (symbol.type !== 'any' ? symbol.type : undefined),
    documentation: { kind: MarkupKind.Markdown, value: symbolMarkdown(symbol) },
    sortText: `${sortPrefix}${symbol.name}`,
  };
}

export function completionKindFor(symbol: Sym): CompletionItemKind {
  switch (symbol.kind) {
    case 'function':
      return CompletionItemKind.Function;
    case 'method':
      return CompletionItemKind.Method;
    case 'class':
      return CompletionItemKind.Class;
    case 'constant':
      return CompletionItemKind.Constant;
    case 'enum':
      return CompletionItemKind.Enum;
    case 'enumMember':
      return CompletionItemKind.EnumMember;
    case 'parameter':
      return CompletionItemKind.Variable;
    case 'field':
    case 'tableSlot':
      return CompletionItemKind.Field;
    case 'globalSlot':
      return CompletionItemKind.Variable;
    default:
      return CompletionItemKind.Variable;
  }
}

function engineFunctionCompletion(name: string, fn: api.ApiFunction, sortPrefix: string): CompletionItem {
  const item: CompletionItem = {
    label: name,
    kind: CompletionItemKind.Function,
    detail: fn.signature,
    documentation: { kind: MarkupKind.Markdown, value: engineFunctionMarkdown(fn) },
    sortText: `${sortPrefix}${name}`,
  };
  if (fn.deprecated || fn.broken) item.tags = [CompletionItemTag.Deprecated];
  return item;
}

/** Completions contributed by other files in the workspace. */
export function workspaceCompletions(globals: { uri: string; symbol: Sym }[], currentUri: string): CompletionItem[] {
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  for (const { uri, symbol } of globals) {
    if (uri === currentUri || seen.has(symbol.name) || !symbol.name) continue;
    seen.add(symbol.name);
    items.push({
      label: symbol.name,
      kind: completionKindFor(symbol),
      detail: symbol.detail ?? `${symbol.type} · ${uri.split('/').pop()}`,
      documentation: { kind: MarkupKind.Markdown, value: symbolMarkdown(symbol) },
      sortText: `1${symbol.name}`,
    });
  }
  return items;
}

// --- Member completions -----------------------------------------------------

function memberCompletions(type: string, isRoot: boolean, range: Range): CompletionItem[] {
  const items: CompletionItem[] = [];
  const push = (item: CompletionItem) => {
    item.textEdit = { range, newText: item.insertText ?? item.label };
    items.push(item);
  };

  if (isRoot) {
    for (const [name, value] of api.globalValues) {
      push({
        label: name,
        kind: CompletionItemKind.Variable,
        detail: value.type,
        documentation: { kind: MarkupKind.Markdown, value: engineValueMarkdown(value) },
      });
    }
    for (const [name, fn] of api.globals) push(engineFunctionCompletion(name, fn, '1'));
    return items;
  }

  const resolved = resolveHandleType(type);

  if (resolved === 'DirectorScript' || resolved === 'Director') {
    for (const [name, member] of api.enumMembers) {
      push({
        label: name,
        kind: CompletionItemKind.EnumMember,
        detail: `= ${member.value}`,
        documentation: { kind: MarkupKind.Markdown, value: enumMemberMarkdown(member) },
      });
    }
  }

  const { methods, members } = membersOfType(resolved);
  for (const method of methods) {
    push({
      label: method.name,
      kind: CompletionItemKind.Method,
      detail: method.signature,
      documentation: { kind: MarkupKind.Markdown, value: engineFunctionMarkdown(method, resolved) },
      tags: method.broken || method.deprecated ? [CompletionItemTag.Deprecated] : undefined,
      sortText: `1${method.name}`,
    });
  }
  for (const member of members) {
    push({
      label: member.name,
      kind: CompletionItemKind.Field,
      detail: member.type,
      documentation: { kind: MarkupKind.Markdown, value: engineValueMarkdown(member, resolved) },
      sortText: `2${member.name}`,
    });
  }

  const delegate = api.delegateForType(resolved);
  if (delegate) {
    for (const fn of delegate.values()) {
      push({
        label: fn.name,
        kind: CompletionItemKind.Method,
        detail: fn.signature,
        documentation: { kind: MarkupKind.Markdown, value: delegateMarkdown(resolved, fn) },
        sortText: `3${fn.name}`,
      });
    }
  }

  const constantTable = api.constantTables.get(type);
  if (constantTable) {
    for (const field of constantTable) {
      push({ label: field.name, kind: CompletionItemKind.Constant, detail: `= ${field.value}`, sortText: `1${field.name}` });
    }
  }

  return items;
}

/** Members declared on user classes and tables inside the current document. */
export function userMemberCompletions(analysis: Analysis, type: string, range: Range): CompletionItem[] {
  const items: CompletionItem[] = [];
  for (const symbol of analysis.allSymbols) {
    if (symbol.container !== type) continue;
    items.push({
      label: symbol.name,
      kind: completionKindFor(symbol),
      detail: symbol.detail ?? symbol.type,
      documentation: { kind: MarkupKind.Markdown, value: symbolMarkdown(symbol) },
      textEdit: { range, newText: symbol.name },
      sortText: `0${symbol.name}`,
    });
  }
  return items;
}

// --- DirectorOptions --------------------------------------------------------

function isDirectorOptionTable(context: CursorContext): boolean {
  return Boolean(context.table && context.tableTarget && DIRECTOR_OPTION_TABLES.has(context.tableTarget));
}

function directorOptionCompletions(range: Range): CompletionItem[] {
  return [...api.directorOptions.values()].map((option) => ({
    label: option.name,
    kind: option.type === 'function' ? CompletionItemKind.Function : CompletionItemKind.Property,
    detail: `${option.type}${option.default ? ` = ${option.default}` : ''} · ${option.category}`,
    documentation: { kind: MarkupKind.Markdown, value: directorOptionMarkdown(option) },
    insertText: option.type === 'function' ? `${option.name} = function() {\n\t$0\n}` : `${option.name} = $0`,
    insertTextFormat: InsertTextFormat.Snippet,
    textEdit: {
      range,
      newText: option.type === 'function' ? `${option.name} = function() {\n\t$0\n}` : `${option.name} = $0`,
    },
    sortText: `${option.category === 'General' ? '0' : '1'}${option.name}`,
  }));
}

// --- String literal completions ---------------------------------------------

function stringLiteralCompletions(document: TextDocument, context: CursorContext): CompletionItem[] {
  const literal = context.string!;
  const range: Range = {
    start: document.positionAt(literal.contentStart),
    end: document.positionAt(literal.contentEnd),
  };

  const kind = literalKindFor(context);
  if (!kind) return [];

  const build = (
    label: string,
    detail: string,
    documentation?: string,
    itemKind: CompletionItemKind = CompletionItemKind.Value,
  ): CompletionItem => ({
    label,
    kind: itemKind,
    detail,
    documentation: documentation ? { kind: MarkupKind.Markdown, value: documentation } : undefined,
    textEdit: { range, newText: label },
    filterText: label,
  });

  switch (kind) {
    case 'entityClass':
      return [...api.entities.values()].map((entity) => build(entity.name, entity.section, entityMarkdown(entity), CompletionItemKind.Class));
    case 'weapon':
      return [...api.entities.values()]
        .filter((entity) => entity.name.startsWith('weapon_') || entity.name.startsWith('upgrade_'))
        .map((entity) => build(entity.name, entity.section, entityMarkdown(entity), CompletionItemKind.Class));
    case 'netProp':
      return api.netProps.map((prop) => build(prop, 'network property', undefined, CompletionItemKind.Property));
    case 'gameEvent':
      return [...api.gameEvents.values()].map((event) =>
        build(event.name, `${event.fields.length} fields`, gameEventMarkdown(event), CompletionItemKind.Event),
      );
    case 'includePath':
      // Script paths need the workspace index, so the server contributes them.
      return [];
    default:
      return [];
  }
}

function literalKindFor(context: CursorContext): LiteralKind | undefined {
  const call = context.call;
  if (!call) return undefined;

  if (NETPROP_METHODS.has(call.memberName) && call.argumentIndex === 1) return 'netProp';

  const override = LITERAL_OVERRIDES.get(call.memberName)?.[call.argumentIndex];
  if (override) return override;

  const fn = call.receiverType
    ? api.findMethod(call.receiverType, call.memberName)?.fn
    : api.globals.get(call.memberName);
  const param = fn?.params[call.argumentIndex];
  if (!param) return undefined;

  const name = param.name.toLowerCase();
  if (name.includes('classname')) return 'entityClass';
  if (name.includes('propertyname') || name === 'property' || name === 'netprop') return 'netProp';
  if (name.includes('eventname') || name === 'event') return 'gameEvent';
  if (name.includes('model')) return 'model';
  if (name.includes('sound')) return 'sound';
  if (name.includes('script') || name.includes('filename')) return 'includePath';
  return undefined;
}

/** Script paths for `IncludeScript`, resolved against the configured roots. */
export function scriptPathCompletions(uris: string[], roots: string[], range: Range): CompletionItem[] {
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  for (const uri of uris) {
    const path = uri.replace(/^file:\/\/\/?/, '').replace(/\\/g, '/');
    let relative: string | undefined;
    for (const root of roots) {
      const marker = `/${root.replace(/^\/+|\/+$/g, '')}/`;
      const index = path.toLowerCase().lastIndexOf(marker.toLowerCase());
      if (index !== -1) {
        relative = path.slice(index + marker.length);
        break;
      }
    }
    relative ??= path.split('/').pop();
    if (!relative) continue;
    const label = relative.replace(/\.(nut|gnut)$/i, '');
    if (seen.has(label)) continue;
    seen.add(label);
    items.push({
      label,
      kind: CompletionItemKind.File,
      detail: decodeURIComponent(path),
      textEdit: { range, newText: label },
      filterText: label,
    });
  }
  return items;
}

// --- Position helpers -------------------------------------------------------

export function identifierPrefix(text: string, offset: number): string {
  let start = offset;
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--;
  return text.slice(start, offset);
}

/**
 * Decide whether the cursor follows a `.` or `::` and, if so, what type the
 * left-hand side has. Works on partially typed input where the parser could
 * not build a complete member expression.
 */
export function memberAccessTarget(
  analysis: Analysis,
  text: string,
  offset: number,
  prefix: string,
): { type: string; isRoot: boolean } | undefined {
  let i = offset - prefix.length;
  while (i > 0 && /\s/.test(text[i - 1])) i--;
  if (i >= 2 && text[i - 1] === ':' && text[i - 2] === ':') return { type: 'root', isRoot: true };
  if (i === 0 || text[i - 1] !== '.') return undefined;
  // A float such as `1.` is not a member access.
  if (i >= 2 && /[0-9]/.test(text[i - 2]) && !/[A-Za-z_)\]]/.test(text[i - 2])) return undefined;

  const dotOffset = i - 1;
  let best: A.Expression | undefined;
  walk(analysis.parse.program, (node) => {
    if (node.end !== dotOffset) return;
    if (!isExpression(node)) return;
    if (!best || node.start > best.start) best = node as A.Expression;
  });
  if (!best) return undefined;
  return { type: analysis.typeOf.get(best) ?? 'any', isRoot: false };
}

function isExpression(node: Node): boolean {
  switch (node.kind) {
    case 'Identifier':
    case 'MemberExpression':
    case 'IndexExpression':
    case 'CallExpression':
    case 'ThisExpression':
    case 'BaseExpression':
    case 'Literal':
    case 'ArrayExpression':
    case 'TableExpression':
      return true;
    default:
      return false;
  }
}

function isFunctionNamePosition(text: string, offset: number): boolean {
  const before = text.slice(Math.max(0, offset - 40), offset);
  return /\bfunction\s+[A-Za-z0-9_]*$/.test(before);
}

export function scopeChain(fileScope: Scope, offset: number): Scope[] {
  const chain: Scope[] = [];
  let current: Scope | undefined = fileScope;
  while (current) {
    chain.unshift(current);
    let next: Scope | undefined;
    for (const child of current.children) {
      if (offset >= child.range.start && offset <= child.range.end) {
        next = child;
        break;
      }
    }
    current = next;
  }
  return chain;
}

export { truncate };
