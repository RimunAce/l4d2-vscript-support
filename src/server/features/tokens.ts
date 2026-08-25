import type { SemanticTokens } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import * as api from '../api';
import type { Analysis } from '../analyzer';
import { walk } from '../ast';
import type * as A from '../ast';
import { resolveHandleType } from '../context';

export const TOKEN_TYPES = [
  'namespace',
  'class',
  'enum',
  'type',
  'parameter',
  'variable',
  'property',
  'enumMember',
  'event',
  'function',
  'method',
  'keyword',
  'string',
  'number',
  'operator',
] as const;

export const TOKEN_MODIFIERS = ['declaration', 'definition', 'readonly', 'static', 'deprecated', 'defaultLibrary'] as const;

type TokenType = (typeof TOKEN_TYPES)[number];
type TokenModifier = (typeof TOKEN_MODIFIERS)[number];

const TYPE_INDEX = new Map(TOKEN_TYPES.map((t, i) => [t, i]));
const MODIFIER_BIT = new Map(TOKEN_MODIFIERS.map((m, i) => [m, 1 << i]));

interface RawToken {
  start: number;
  length: number;
  type: TokenType;
  modifiers: TokenModifier[];
}

export function semanticTokens(document: TextDocument, analysis: Analysis): SemanticTokens {
  const raw: RawToken[] = [];
  const push = (span: { start: number; end: number }, type: TokenType, modifiers: TokenModifier[] = []) => {
    const length = span.end - span.start;
    if (length <= 0) return;
    raw.push({ start: span.start, length, type, modifiers });
  };

  // Declarations.
  for (const symbol of analysis.allSymbols) {
    if (!symbol.name) continue;
    const modifiers: TokenModifier[] = ['declaration'];
    if (symbol.kind === 'constant' || symbol.kind === 'enumMember') modifiers.push('readonly');
    push(symbol.selection, tokenTypeForSymbolKind(symbol.kind), modifiers);
  }

  // References.
  for (const reference of analysis.references) {
    if (!reference.name) continue;

    if (reference.isMember) {
      const ownerType = resolveHandleType(reference.objectType ?? 'any');
      const method = api.findMethod(ownerType, reference.name);
      if (method) {
        push(reference.span, 'method', modifiersFor(method.fn, ['defaultLibrary']));
        continue;
      }
      const member = api.findMember(ownerType, reference.name);
      if (member) {
        push(reference.span, 'property', ['defaultLibrary']);
        continue;
      }
      if (api.delegateForType(ownerType)?.has(reference.name)) {
        push(reference.span, 'method', ['defaultLibrary']);
        continue;
      }
      if (ownerType === 'DirectorScript' && api.enumMembers.has(reference.name)) {
        push(reference.span, 'enumMember', ['defaultLibrary', 'readonly']);
        continue;
      }
      const userMember = analysis.allSymbols.find((s) => s.container === ownerType && s.name === reference.name);
      if (userMember) {
        push(reference.span, tokenTypeForSymbolKind(userMember.kind));
        continue;
      }
      push(reference.span, 'property');
      continue;
    }

    if (reference.target) {
      push(reference.span, tokenTypeForSymbolKind(reference.target.kind));
      continue;
    }

    const global = api.globals.get(reference.name);
    if (global) {
      push(reference.span, 'function', modifiersFor(global, ['defaultLibrary']));
      continue;
    }
    if (api.classes.has(reference.name)) {
      push(reference.span, 'class', ['defaultLibrary']);
      continue;
    }
    const value = api.globalValues.get(reference.name);
    if (value) {
      push(reference.span, value.origin === 'constant' ? 'enumMember' : 'variable', ['defaultLibrary', ...(value.origin === 'constant' ? (['readonly'] as TokenModifier[]) : [])]);
      continue;
    }
    if (api.enumMembers.has(reference.name) || api.hudKeys.includes(reference.name)) {
      push(reference.span, 'enumMember', ['defaultLibrary', 'readonly']);
      continue;
    }
    if (api.directorOptions.has(reference.name)) {
      push(reference.span, 'property', ['defaultLibrary']);
      continue;
    }
  }

  // Hook function names and DirectorOptions slots get their own colour.
  walk(analysis.parse.program, (node) => {
    if (node.kind === 'FunctionDeclaration') {
      const fn = node as A.FunctionDeclaration;
      if (fn.id && isHookName(fn.id.name)) push(fn.id, 'event', ['declaration']);
    }
    if (node.kind === 'TableSlot') {
      const slot = node as A.TableSlot;
      if (slot.name && api.directorOptions.has(slot.name)) push(slot.key, 'property', ['defaultLibrary']);
    }
  });

  return { data: encode(raw, document) };
}

function isHookName(name: string): boolean {
  return api.hooks.has(name) || /^(?:OnGameEvent|OnScriptEvent)_/.test(name);
}

function modifiersFor(fn: api.ApiFunction, base: TokenModifier[]): TokenModifier[] {
  const modifiers = [...base];
  if (fn.deprecated || fn.broken) modifiers.push('deprecated');
  return modifiers;
}

function tokenTypeForSymbolKind(kind: string): TokenType {
  switch (kind) {
    case 'function':
      return 'function';
    case 'method':
      return 'method';
    case 'class':
      return 'class';
    case 'enum':
      return 'enum';
    case 'enumMember':
    case 'constant':
      return 'enumMember';
    case 'parameter':
      return 'parameter';
    case 'field':
    case 'tableSlot':
      return 'property';
    default:
      return 'variable';
  }
}

function encode(tokens: RawToken[], document: TextDocument): number[] {
  const sorted = tokens
    .filter((t) => t.length > 0)
    .sort((a, b) => a.start - b.start || a.length - b.length);

  // Drop duplicates at the same position, keeping the first (most specific) one.
  const unique: RawToken[] = [];
  let lastStart = -1;
  for (const token of sorted) {
    if (token.start === lastStart) continue;
    unique.push(token);
    lastStart = token.start;
  }

  const data: number[] = [];
  let previousLine = 0;
  let previousCharacter = 0;
  for (const token of unique) {
    const position = document.positionAt(token.start);
    const deltaLine = position.line - previousLine;
    const deltaCharacter = deltaLine === 0 ? position.character - previousCharacter : position.character;
    if (deltaLine < 0 || deltaCharacter < 0) continue;
    let modifierMask = 0;
    for (const modifier of token.modifiers) modifierMask |= MODIFIER_BIT.get(modifier) ?? 0;
    data.push(deltaLine, deltaCharacter, token.length, TYPE_INDEX.get(token.type) ?? 0, modifierMask);
    previousLine = position.line;
    previousCharacter = position.character;
  }
  return data;
}
