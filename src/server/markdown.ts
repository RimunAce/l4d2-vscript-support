/** Builds the markdown shown in hovers, completion details and signature help. */

import { MarkupKind, type MarkupContent } from 'vscode-languageserver';
import * as api from './api';
import type { Sym } from './analyzer';

export function markdown(value: string): MarkupContent {
  return { kind: MarkupKind.Markdown, value };
}

export function codeBlock(code: string): string {
  return '```squirrel\n' + code + '\n```';
}

const SEPARATOR = '\n\n---\n\n';

export function engineFunctionMarkdown(fn: api.ApiFunction, owner?: string): string {
  const parts: string[] = [];
  const signatures = [fn.signature, ...(fn.overloads ?? []).map((o) => o.signature)];
  parts.push(codeBlock(signatures.map((s) => (owner ? `${owner}::${s}` : s)).join('\n')));

  const badges: string[] = [];
  if (fn.broken) badges.push('**Non-functional in L4D2**');
  else if (fn.buggy) badges.push('**Has known bugs**');
  if (fn.deprecated) badges.push('**Deprecated**');
  if (badges.length) parts.push(badges.join(' · '));

  if (fn.documentation) parts.push(fn.documentation);

  const footer: string[] = [];
  if (fn.category) footer.push(`*${fn.category}*`);
  footer.push(`[Valve Developer Community](${api.wikiLinkFor(owner ?? fn.name)})`);
  parts.push(SEPARATOR.trim() + '\n' + footer.join(' · '));

  return parts.join('\n\n');
}

export function engineValueMarkdown(value: api.ApiValue & { origin?: string }, anchor?: string): string {
  const parts: string[] = [];
  const declaration = value.value !== undefined ? `${value.type} ${value.name} = ${value.value}` : `${value.type} ${value.name}`;
  parts.push(codeBlock(declaration));
  if (value.origin) parts.push(`*L4D2 engine ${value.origin}*`);
  if (value.documentation) parts.push(value.documentation);
  if (value.fields?.length) {
    parts.push(codeBlock(value.fields.map((f) => `${f.name} = ${f.value}`).join('\n')));
  }
  parts.push(SEPARATOR.trim() + `\n[Valve Developer Community](${api.wikiLinkFor(anchor ?? value.name)})`);
  return parts.join('\n\n');
}

export function classMarkdown(cls: api.ApiClass): string {
  const parts: string[] = [];
  parts.push(codeBlock(cls.extends ? `class ${cls.name} extends ${cls.extends}` : `class ${cls.name}`));
  if (cls.description) parts.push(cls.description);
  const counts: string[] = [];
  if (cls.methods.length) counts.push(`${cls.methods.length} methods`);
  if (cls.members.length) counts.push(`${cls.members.length} members`);
  if (cls.hooks.length) counts.push(`${cls.hooks.length} hooks`);
  if (counts.length) parts.push(`*${counts.join(' · ')}*`);
  parts.push(SEPARATOR.trim() + `\n[Valve Developer Community](${api.wikiLinkFor(cls.name)})`);
  return parts.join('\n\n');
}

export function enumMemberMarkdown(member: api.EnumMember): string {
  const parts = [codeBlock(`${member.name} = ${member.value}`)];
  const scope = member.subgroup ? `${member.group} · ${member.subgroup}` : member.group;
  parts.push(`*Used by ${scope}*`);
  if (member.note) parts.push(member.note);
  parts.push(
    SEPARATOR.trim() +
      '\n[Valve Developer Community](https://developer.valvesoftware.com/wiki/Left_4_Dead_2/Scripting/Director_Scripts#Enumerations)',
  );
  return parts.join('\n\n');
}

export function directorOptionMarkdown(option: api.DirectorOption): string {
  const parts = [codeBlock(`${option.type} ${option.name}${option.default ? ` // default: ${option.default}` : ''}`)];
  parts.push(`*DirectorOptions · ${option.category}*`);
  if (option.documentation) parts.push(option.documentation);
  parts.push(
    SEPARATOR.trim() +
      `\n[Valve Developer Community](https://developer.valvesoftware.com/wiki/Left_4_Dead_2/Scripting/Director_Scripts#DirectorOptions)`,
  );
  return parts.join('\n\n');
}

export function gameEventMarkdown(event: api.GameEvent): string {
  const parts: string[] = [];
  parts.push(codeBlock(`function OnGameEvent_${event.name}(params)`));
  if (event.documentation) parts.push(event.documentation);
  if (event.fields.length) {
    parts.push(
      ['**Event data**', '', ...event.fields.map((f) => `- \`params.${f.name}\` — *${f.type}*${f.documentation ? ` — ${f.documentation}` : ''}`)].join('\n'),
    );
  } else {
    parts.push('*This event carries no data.*');
  }
  parts.push(SEPARATOR.trim() + '\n[AlliedModders Wiki](https://wiki.alliedmods.net/Left_4_Dead_2_Events)');
  return parts.join('\n\n');
}

export function entityMarkdown(entity: api.EntityClass): string {
  return [codeBlock(entity.name), `*Entity class · ${entity.section}*`, SEPARATOR.trim() + `\n[Valve Developer Community](${entity.url})`].join('\n\n');
}

export function hookMarkdown(hook: api.ApiHook): string {
  const parts = [codeBlock(`function ${hook.signature.replace(/^\w+\s+/, '')}`)];
  parts.push(`*${hook.scope === 'scriptedmode' ? 'Scripted mode hook' : 'Script hook'}*`);
  if (hook.documentation) parts.push(hook.documentation);
  parts.push(SEPARATOR.trim() + `\n[Valve Developer Community](${api.wikiLinkFor(hook.name)})`);
  return parts.join('\n\n');
}

export function delegateMarkdown(type: string, fn: api.ApiFunction): string {
  return [
    codeBlock(`${type}.${fn.signature}`),
    '*Squirrel standard library*',
    fn.documentation ?? '',
    SEPARATOR.trim() + '\n[Squirrel 3.0.4 reference](http://squirrel-lang.org/squirreldoc/stdlib/stdbuiltin.html)',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Hover content for a symbol declared in the workspace. */
export function symbolMarkdown(symbol: Sym): string {
  const parts: string[] = [];
  parts.push(codeBlock(declarationText(symbol)));
  if (symbol.doc) parts.push(stripDocTags(symbol.doc));

  if (symbol.params?.length) {
    const documented = symbol.params.filter((p) => p.doc);
    if (documented.length) {
      parts.push(documented.map((p) => `- \`${p.name}\`${p.type !== 'any' ? ` — *${p.type}*` : ''} — ${p.doc}`).join('\n'));
    }
  }
  return parts.join('\n\n');
}

export function declarationText(symbol: Sym): string {
  const container = symbol.container ? `${symbol.container}.` : '';
  switch (symbol.kind) {
    case 'function':
    case 'method':
      return `function ${container}${symbol.name}(${(symbol.params ?? [])
        .map((p) => (p.type !== 'any' ? `${p.type} ${p.name}` : p.name) + (p.optional ? ' = ...' : ''))
        .join(', ')})${symbol.returnType ? ` -> ${symbol.returnType}` : ''}`;
    case 'class':
      return symbol.detail ?? `class ${symbol.name}`;
    case 'enum':
      return `enum ${symbol.name}`;
    case 'enumMember':
      return `${container}${symbol.name}${symbol.detail ? ` = ${symbol.detail}` : ''}`;
    case 'constant':
      return `const ${symbol.name}${symbol.detail ? ` = ${symbol.detail}` : ''}`;
    case 'parameter':
      return `(parameter) ${symbol.type !== 'any' ? `${symbol.type} ` : ''}${symbol.name}`;
    case 'loopVariable':
      return `(loop variable) ${symbol.name}`;
    case 'catchParam':
      return `(exception) ${symbol.name}`;
    case 'globalSlot':
      return `${symbol.name} <- ${symbol.type}`;
    case 'tableSlot':
    case 'field':
      return `${container}${symbol.name}${symbol.type !== 'any' ? `: ${symbol.type}` : ''}`;
    default:
      return `local ${symbol.name}${symbol.type !== 'any' ? `: ${symbol.type}` : ''}`;
  }
}

/** Remove `@param`/`@return` lines that are rendered separately. */
export function stripDocTags(doc: string): string {
  return doc
    .split(/\r?\n/)
    .filter((line) => !/^\s*@(param|arg|argument|returns?|type|var)\b/.test(line))
    .join('\n')
    .trim();
}

export function truncate(text: string, max = 160): string {
  const flat = text.replace(/```[\s\S]*?```/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
