// Emits syntaxes/l4d2-vscript.tmLanguage.json.
//
// The engine symbol lists are baked in from the generated API database so that
// highlighting is correct before the language server has finished starting.
//
//   node tools/generate-grammar.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = JSON.parse(fs.readFileSync(path.join(root, 'src/data/engine-api.json'), 'utf8'));
const l4d2 = JSON.parse(fs.readFileSync(path.join(root, 'src/data/l4d2-data.json'), 'utf8'));

const alt = (names) => [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length).join('|');

const engineFunctions = alt(api.globals.filter((g) => g.params !== undefined).map((g) => g.name));
const engineClasses = alt([...Object.keys(api.classes), 'Vector', 'QAngle', 'Quaternion']);
const engineInstances = alt([
  ...api.instances.map((i) => i.name),
  ...api.scopes.map((i) => i.name),
  ...api.variables.map((i) => i.name),
]);
const engineConstants = alt([
  ...api.constants.map((c) => c.name),
  ...api.constants.flatMap((c) => (c.fields ?? []).map((f) => f.name)),
  ...l4d2.enums.flatMap((g) => g.members.map((m) => m.name)),
  ...l4d2.hudKeys,
]);
const hookNames = alt([
  ...api.hooks.map((h) => h.name).filter((n) => !n.includes('_x')),
  'OnGameplayStart',
  'OnActivate',
  'OnShutdown',
  'MapInit',
  'EndScript',
  'Precache',
  'OnPostSpawn',
  'InputKill',
  'Think',
]);

const grammar = {
  $schema: 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
  name: 'L4D2 VScript',
  scopeName: 'source.squirrel.l4d2',
  fileTypes: ['nut', 'gnut'],
  patterns: [{ include: '#statement' }],
  repository: {
    statement: {
      patterns: [
        { include: '#comment' },
        { include: '#class-declaration' },
        { include: '#enum-declaration' },
        { include: '#function-declaration' },
        { include: '#constructor-declaration' },
        { include: '#hook-declaration' },
        { include: '#game-event-hook' },
        { include: '#keyword' },
        { include: '#include-call' },
        { include: '#string' },
        { include: '#number' },
        { include: '#engine-symbol' },
        { include: '#function-call' },
        { include: '#property-access' },
        { include: '#operator' },
        { include: '#punctuation' },
        { include: '#identifier' },
      ],
    },

    comment: {
      patterns: [
        {
          name: 'comment.block.documentation.squirrel',
          begin: '/\\*\\*(?!/)',
          end: '\\*/',
          beginCaptures: { 0: { name: 'punctuation.definition.comment.squirrel' } },
          endCaptures: { 0: { name: 'punctuation.definition.comment.squirrel' } },
          patterns: [{ include: '#docblock' }],
        },
        {
          name: 'comment.block.squirrel',
          begin: '/\\*',
          end: '\\*/',
          beginCaptures: { 0: { name: 'punctuation.definition.comment.squirrel' } },
          endCaptures: { 0: { name: 'punctuation.definition.comment.squirrel' } },
        },
        {
          name: 'comment.line.double-slash.squirrel',
          begin: '//',
          end: '$',
          beginCaptures: { 0: { name: 'punctuation.definition.comment.squirrel' } },
          patterns: [{ include: '#comment-tag' }],
        },
        {
          name: 'comment.line.number-sign.squirrel',
          begin: '#(?!\\{)',
          end: '$',
          beginCaptures: { 0: { name: 'punctuation.definition.comment.squirrel' } },
          patterns: [{ include: '#comment-tag' }],
        },
      ],
    },

    'comment-tag': {
      match: '\\b(TODO|FIXME|HACK|NOTE|XXX|BUG)\\b:?',
      name: 'keyword.other.comment-tag.squirrel',
    },

    docblock: {
      patterns: [
        {
          match: '(@(?:param|arg|argument))\\s+(?:\\{([^}]*)\\}\\s+)?([A-Za-z_]\\w*)',
          captures: {
            1: { name: 'storage.type.class.squirrel' },
            2: { name: 'entity.name.type.squirrel' },
            3: { name: 'variable.parameter.squirrel' },
          },
        },
        {
          match: '(@(?:returns?|type|var|const|enum|throws?))\\s+(?:\\{([^}]*)\\}|([A-Za-z_][\\w.]*))?',
          captures: {
            1: { name: 'storage.type.class.squirrel' },
            2: { name: 'entity.name.type.squirrel' },
            3: { name: 'entity.name.type.squirrel' },
          },
        },
        {
          match: '@[A-Za-z]+',
          name: 'storage.type.class.squirrel',
        },
        { include: '#comment-tag' },
      ],
    },

    keyword: {
      patterns: [
        {
          name: 'keyword.control.squirrel',
          match: '\\b(if|else|while|do|for|foreach|in|switch|case|default|break|continue|return|yield|resume|throw|try|catch)\\b',
        },
        {
          name: 'keyword.other.squirrel',
          match: '\\b(delete|typeof|instanceof|clone)\\b',
        },
        {
          name: 'storage.type.squirrel',
          match: '\\b(local|const|function|class|enum|extends|constructor)\\b',
        },
        {
          name: 'storage.modifier.squirrel',
          match: '\\b(static)\\b',
        },
        {
          name: 'constant.language.squirrel',
          match: '\\b(true|false|null)\\b',
        },
        {
          name: 'variable.language.squirrel',
          match: '\\b(this|base|self|activator|caller|vargv|vargc)\\b',
        },
        {
          name: 'support.constant.preprocessor.squirrel',
          match: '\\b(__LINE__|__FILE__)\\b',
        },
      ],
    },

    'class-declaration': {
      match: '\\b(class)\\s+([A-Za-z_][\\w:.]*)(?:\\s+(extends)\\s+([A-Za-z_][\\w:.]*))?',
      captures: {
        1: { name: 'storage.type.class.squirrel' },
        2: { name: 'entity.name.type.class.squirrel' },
        3: { name: 'storage.modifier.extends.squirrel' },
        4: { name: 'entity.other.inherited-class.squirrel' },
      },
    },

    'enum-declaration': {
      match: '\\b(enum)\\s+([A-Za-z_]\\w*)',
      captures: {
        1: { name: 'storage.type.enum.squirrel' },
        2: { name: 'entity.name.type.enum.squirrel' },
      },
    },

    'constructor-declaration': {
      match: '\\b(constructor)\\s*(?=\\()',
      captures: { 1: { name: 'storage.type.constructor.squirrel' } },
    },

    'function-declaration': {
      begin: '\\b(function)\\s+(?:([A-Za-z_]\\w*)\\s*(::|\\.)\\s*)?([A-Za-z_]\\w*)?\\s*(\\()',
      end: '\\)',
      beginCaptures: {
        1: { name: 'storage.type.function.squirrel' },
        2: { name: 'entity.name.type.squirrel' },
        3: { name: 'punctuation.accessor.squirrel' },
        4: { name: 'entity.name.function.squirrel' },
        5: { name: 'punctuation.definition.parameters.begin.squirrel' },
      },
      endCaptures: { 0: { name: 'punctuation.definition.parameters.end.squirrel' } },
      patterns: [{ include: '#parameter-list' }],
    },

    'hook-declaration': {
      match: `\\b(function)\\s+(${hookNames})\\b`,
      captures: {
        1: { name: 'storage.type.function.squirrel' },
        2: { name: 'entity.name.function.hook.squirrel' },
      },
    },

    'game-event-hook': {
      match: '\\b(function\\s+)?((?:OnGameEvent|OnScriptEvent)_[a-z0-9_]+)\\b',
      captures: {
        1: { name: 'storage.type.function.squirrel' },
        2: { name: 'entity.name.function.hook.squirrel' },
      },
    },

    'parameter-list': {
      patterns: [
        { include: '#comment' },
        { include: '#string' },
        { include: '#number' },
        {
          match: '\\.\\.\\.',
          name: 'keyword.operator.variadic.squirrel',
        },
        {
          match: '([A-Za-z_]\\w*)\\s*(?=[,)=])',
          captures: { 1: { name: 'variable.parameter.squirrel' } },
        },
        { include: '#operator' },
        { include: '#identifier' },
      ],
    },

    'include-call': {
      begin: '\\b(IncludeScript|DoIncludeScript|DoEntFire|EntFire)\\s*(\\()',
      end: '\\)',
      beginCaptures: {
        1: { name: 'support.function.builtin.squirrel' },
        2: { name: 'punctuation.definition.arguments.begin.squirrel' },
      },
      endCaptures: { 0: { name: 'punctuation.definition.arguments.end.squirrel' } },
      patterns: [{ include: '#statement' }],
    },

    string: {
      patterns: [
        {
          name: 'string.quoted.double.raw.squirrel',
          begin: '@"',
          end: '"(?!")',
          beginCaptures: { 0: { name: 'punctuation.definition.string.begin.squirrel' } },
          endCaptures: { 0: { name: 'punctuation.definition.string.end.squirrel' } },
          patterns: [{ match: '""', name: 'constant.character.escape.squirrel' }],
        },
        {
          name: 'string.quoted.double.squirrel',
          begin: '"',
          end: '"',
          beginCaptures: { 0: { name: 'punctuation.definition.string.begin.squirrel' } },
          endCaptures: { 0: { name: 'punctuation.definition.string.end.squirrel' } },
          patterns: [{ include: '#string-escape' }, { include: '#format-specifier' }],
        },
        {
          name: 'string.quoted.single.squirrel',
          begin: "'",
          end: "'",
          beginCaptures: { 0: { name: 'punctuation.definition.string.begin.squirrel' } },
          endCaptures: { 0: { name: 'punctuation.definition.string.end.squirrel' } },
          patterns: [{ include: '#string-escape' }],
        },
      ],
    },

    'string-escape': {
      patterns: [
        { name: 'constant.character.escape.squirrel', match: '\\\\(?:x[0-9A-Fa-f]{1,4}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[abfnrtv\\\\"\'0])' },
        { name: 'invalid.illegal.unknown-escape.squirrel', match: '\\\\.' },
      ],
    },

    'format-specifier': {
      name: 'constant.other.placeholder.squirrel',
      match: '%[-+ #0]*[0-9*]*(?:\\.[0-9*]+)?(?:hh|h|ll|l|L)?[diouxXeEfgGcsp%]',
    },

    number: {
      patterns: [
        { name: 'constant.numeric.hex.squirrel', match: '\\b0[xX][0-9a-fA-F]+\\b' },
        { name: 'constant.numeric.float.squirrel', match: '\\b\\d+\\.\\d*(?:[eE][-+]?\\d+)?\\b|\\.\\d+(?:[eE][-+]?\\d+)?\\b|\\b\\d+[eE][-+]?\\d+\\b' },
        { name: 'constant.numeric.octal.squirrel', match: "\\b0[0-7]+\\b" },
        { name: 'constant.numeric.integer.squirrel', match: '\\b\\d+\\b' },
      ],
    },

    'engine-symbol': {
      patterns: [
        {
          name: 'support.constant.builtin.squirrel',
          match: `\\b(?:${engineConstants})\\b`,
        },
        {
          match: `\\b(?:${engineFunctions})\\b(?=\\s*\\()`,
          name: 'support.function.builtin.squirrel',
        },
        {
          name: 'support.class.builtin.squirrel',
          match: `\\b(?:${engineClasses})\\b`,
        },
        {
          name: 'support.variable.builtin.squirrel',
          match: `\\b(?:${engineInstances})\\b`,
        },
      ],
    },

    'function-call': {
      match: '([A-Za-z_]\\w*)\\s*(?=\\()',
      captures: { 1: { name: 'entity.name.function.squirrel' } },
    },

    'property-access': {
      match: '(\\.|::)\\s*([A-Za-z_]\\w*)',
      captures: {
        1: { name: 'punctuation.accessor.squirrel' },
        2: { name: 'variable.other.property.squirrel' },
      },
    },

    operator: {
      patterns: [
        { name: 'keyword.operator.newslot.squirrel', match: '<-' },
        { name: 'keyword.operator.comparison.squirrel', match: '<=>|===|!==|==|!=|<=|>=|<|>' },
        { name: 'keyword.operator.logical.squirrel', match: '&&|\\|\\||!' },
        { name: 'keyword.operator.assignment.squirrel', match: '>>>=|<<=|>>=|\\*=|/=|%=|\\+=|-=|&=|\\^=|\\|=|=' },
        { name: 'keyword.operator.arithmetic.squirrel', match: '\\+\\+|--|\\+|-|\\*|/|%' },
        { name: 'keyword.operator.bitwise.squirrel', match: '>>>|<<|>>|&|\\||\\^|~' },
        { name: 'keyword.operator.ternary.squirrel', match: '\\?|:' },
        { name: 'keyword.operator.variadic.squirrel', match: '\\.\\.\\.' },
        { name: 'keyword.operator.attribute.squirrel', match: '</|/>' },
      ],
    },

    punctuation: {
      patterns: [
        { name: 'punctuation.terminator.statement.squirrel', match: ';' },
        { name: 'punctuation.separator.comma.squirrel', match: ',' },
        { name: 'punctuation.accessor.squirrel', match: '::|\\.' },
        { name: 'punctuation.section.braces.squirrel', match: '[{}]' },
        { name: 'punctuation.section.brackets.squirrel', match: '[\\[\\]]' },
        { name: 'punctuation.section.parens.squirrel', match: '[()]' },
      ],
    },

    identifier: {
      patterns: [
        { name: 'constant.other.squirrel', match: '\\b[A-Z][A-Z0-9_]{2,}\\b' },
        { name: 'variable.other.squirrel', match: '\\b[A-Za-z_]\\w*\\b' },
      ],
    },
  },
};

const out = path.join(root, 'syntaxes/l4d2-vscript.tmLanguage.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(grammar, null, 2));
console.log(`wrote syntaxes/l4d2-vscript.tmLanguage.json (${(fs.statSync(out).size / 1024).toFixed(1)} KB)`);
