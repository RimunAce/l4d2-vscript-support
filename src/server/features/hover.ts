import type { Hover, Position } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import * as api from '../api';
import type { Analysis } from '../analyzer';
import { contextAt, resolveHandleType } from '../context';
import { identifierPrefix, memberAccessTarget } from './completion';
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
  markdown,
  symbolMarkdown,
} from '../markdown';

export function hover(document: TextDocument, analysis: Analysis, position: Position): Hover | null {
  const offset = document.offsetAt(position);
  const text = document.getText();
  const context = contextAt(analysis, offset);

  // Inside a string literal: describe the L4D2 asset it names.
  if (context.string) {
    const value = String(context.string.node.value ?? '');
    const range = {
      start: document.positionAt(context.string.contentStart),
      end: document.positionAt(context.string.contentEnd),
    };
    const entity = api.entities.get(value);
    if (entity) return { contents: markdown(entityMarkdown(entity)), range };
    const event = api.gameEvents.get(value.replace(/^OnGameEvent_/, ''));
    if (event) return { contents: markdown(gameEventMarkdown(event)), range };
    return null;
  }

  const identifier = context.identifier;
  if (!identifier || !identifier.name) return null;
  const range = { start: document.positionAt(identifier.start), end: document.positionAt(identifier.end) };
  const name = identifier.name;

  // Member access: resolve against the owner type first.
  const ownerType = context.memberOwnerType;
  if (ownerType) {
    const content = memberHover(analysis, ownerType, name);
    if (content) return { contents: markdown(content), range };
  }

  // An event hook's payload is more useful than its (empty) declaration.
  const eventName = /^(?:OnGameEvent|OnScriptEvent)_(.+)$/.exec(name)?.[1];
  if (eventName) {
    const event = api.gameEvents.get(eventName);
    if (event) return { contents: markdown(gameEventMarkdown(event)), range };
  }

  // A locally declared symbol wins over the engine API.
  const reference = analysis.references.find((r) => r.span.start === identifier.start && r.target);
  if (reference?.target) return { contents: markdown(symbolMarkdown(reference.target)), range };

  const declaration = analysis.allSymbols.find(
    (s) => s.selection.start === identifier.start && s.selection.end === identifier.end,
  );
  if (declaration) return { contents: markdown(symbolMarkdown(declaration)), range };

  const engine = engineHover(name);
  if (engine) return { contents: markdown(engine), range };

  // Hovering right after a dot with no identifier yet.
  const prefix = identifierPrefix(text, offset);
  const target = memberAccessTarget(analysis, text, offset, prefix);
  if (target && !target.isRoot) {
    const content = memberHover(analysis, target.type, prefix);
    if (content) return { contents: markdown(content), range };
  }

  return null;
}

function memberHover(analysis: Analysis, ownerTypeRaw: string, name: string): string | undefined {
  const ownerType = resolveHandleType(ownerTypeRaw);

  const method = api.findMethod(ownerType, name);
  if (method) return engineFunctionMarkdown(method.fn, method.owner.name);

  const member = api.findMember(ownerType, name);
  if (member) return engineValueMarkdown(member.value, member.owner.name);

  const delegate = api.delegateForType(ownerType)?.get(name);
  if (delegate) return delegateMarkdown(ownerType, delegate);

  if (ownerType === 'DirectorScript') {
    const enumMember = api.enumMembers.get(name);
    if (enumMember) return enumMemberMarkdown(enumMember);
  }

  const constantTable = api.constantTables.get(ownerTypeRaw);
  const field = constantTable?.find((f) => f.name === name);
  if (field) return '```squirrel\n' + `${ownerTypeRaw}.${field.name} = ${field.value}` + '\n```';

  const userMember = analysis.allSymbols.find((s) => s.container === ownerType && s.name === name);
  if (userMember) return symbolMarkdown(userMember);

  return undefined;
}

export function engineHover(name: string): string | undefined {
  const fn = api.globals.get(name);
  if (fn) return engineFunctionMarkdown(fn);

  const value = api.globalValues.get(name);
  if (value) {
    const cls = api.classes.get(value.type);
    return cls ? `${engineValueMarkdown(value)}\n\n${classMarkdown(cls)}` : engineValueMarkdown(value);
  }

  const cls = api.classes.get(name);
  if (cls) return classMarkdown(cls);

  const enumMember = api.enumMembers.get(name);
  if (enumMember) return enumMemberMarkdown(enumMember);

  const hook = api.hooks.get(name);
  if (hook) return hookMarkdown(hook);

  const option = api.directorOptions.get(name);
  if (option) return directorOptionMarkdown(option);

  if (api.hudKeys.includes(name)) return '```squirrel\n' + name + '\n```\n\n*L4D2 HUD constant*';

  return undefined;
}
