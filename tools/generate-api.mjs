// Converts the Valve Developer Community wikitext dump into the structured API
// database consumed by the language server.
//
//   node tools/generate-api.mjs [--in research/l4d2-wiki-raw.txt] [--out src/data/engine-api.json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectTables, toMarkdown, toPlainText } from './wikitext.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
};

const inputPath = path.resolve(root, argOf('--in', 'research/l4d2-wiki-raw.txt'));
const outputPath = path.resolve(root, argOf('--out', 'src/data/engine-api.json'));

const dump = fs.readFileSync(inputPath, 'utf8');

// The dump concatenates several wiki pages; the function reference is the one we parse.
const pageMatch = dump.match(
  /===== WIKIPAGE: Left 4 Dead 2\/Scripting\/Script Functions =====\n([\s\S]*?)(?=\n===== WIKIPAGE: |$)/,
);
if (!pageMatch) throw new Error(`Could not find the Script Functions page inside ${inputPath}`);
const lines = pageMatch[1].split(/\r?\n/);

// ---------------------------------------------------------------------------
// Section index
// ---------------------------------------------------------------------------

/** @type {{level:number,title:string,line:number}[]} */
const headings = [];
lines.forEach((line, i) => {
  const m = /^(={2,5})\s*(.+?)\s*\1\s*$/.exec(line);
  if (m) headings.push({ level: m[1].length, title: cleanHeading(m[2]), line: i });
});

function cleanHeading(title) {
  return title
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1')
    .replace(/\[\[([^\]]*)\]\]/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

/** Range of lines belonging to a heading, stopping at the next heading of equal or lower level. */
function sectionRange(index) {
  const h = headings[index];
  let end = lines.length;
  for (let i = index + 1; i < headings.length; i++) {
    if (headings[i].level <= h.level) {
      end = headings[i].line;
      break;
    }
  }
  return [h.line + 1, end];
}

function findHeading(title, level, after = 0) {
  return headings.findIndex((h, i) => i >= after && h.level === level && h.title === title);
}

// ---------------------------------------------------------------------------
// Signature parsing
// ---------------------------------------------------------------------------

const TYPE_ALIASES = new Map(
  Object.entries({
    vector: 'Vector',
    qangle: 'QAngle',
    quaternion: 'Quaternion',
    vector2d: 'Vector2D',
    vector4d: 'Vector4D',
    bool: 'bool',
    boolean: 'bool',
    int: 'int',
    integer: 'int',
    float: 'float',
    string: 'string',
    table: 'table',
    array: 'array',
    handle: 'handle',
    instance: 'handle',
    void: 'void',
    variable: 'any',
    var: 'any',
    unknown: 'any',
    function: 'function',
    closure: 'function',
    char: 'string',
  }),
);

function normalizeType(raw) {
  if (!raw) return 'any';
  const t = raw.replace(/[`'*]/g, '').trim();
  if (!t) return 'any';
  return TYPE_ALIASES.get(t.toLowerCase()) ?? t;
}

/** Strip wiki emphasis/markup but keep the code text intact. */
function signatureText(raw) {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\{\{[↓↑]\s*\|([^{}|]*?)\}\}/g, '$1')
    .replace(/\{\{(?:Code|code)\s*\|([^{}|]*?)\}\}/gi, '$1')
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1')
    .replace(/\[\[([^\]]*)\]\]/g, '$1')
    .replace(/<\/?(?:kbd|code|tt|nowiki|span|div|small)[^>]*>/gi, '')
    .replace(/'''/g, '')
    .replace(/''/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse `returnType Name(type name, type name = default)` into a structured signature.
 * Tolerates the malformed quoting that appears in a handful of wiki rows.
 */
function parseSignature(raw) {
  const text = signatureText(raw);
  if (!text) return null;

  const open = text.indexOf('(');
  if (open === -1) {
    // Property-style entry such as `Vector origin`.
    const parts = text.split(/\s+/);
    if (parts.length === 2) return { kind: 'property', name: parts[1], returnType: normalizeType(parts[0]), params: [], text };
    return { kind: 'property', name: text, returnType: 'any', params: [], text };
  }

  const close = text.lastIndexOf(')');
  const head = text.slice(0, open).trim();
  const inner = text.slice(open + 1, close === -1 ? text.length : close).trim();

  const headParts = head.split(/\s+/).filter(Boolean);
  const name = headParts.length ? headParts[headParts.length - 1] : '';
  const returnType = headParts.length > 1 ? normalizeType(headParts.slice(0, -1).join(' ')) : 'any';

  const params = [];
  if (inner && inner !== 'void') {
    let optionalFromHere = false;
    for (let chunk of splitParams(inner)) {
      let p = chunk.trim();
      if (!p) continue;
      let optional = optionalFromHere;
      if (p.includes('[')) { optional = true; optionalFromHere = true; }
      p = p.replace(/[[\]]/g, '').trim();
      if (!p) continue;

      let def;
      const eq = p.indexOf('=');
      if (eq !== -1) {
        def = p.slice(eq + 1).trim();
        p = p.slice(0, eq).trim();
        optional = true;
      }

      const bits = p.split(/\s+/).filter(Boolean);
      if (bits.length === 0) continue;
      // The wiki writes variadic tails as `...`, `args...` or `...args`.
      if (p.includes('...')) {
        params.push({ name: p.replace(/\.{3}/g, '').split(/\s+/).pop() || '...', type: 'any', variadic: true });
        continue;
      }
      const pName = bits.length > 1 ? bits[bits.length - 1] : bits[0];
      const pType = bits.length > 1 ? normalizeType(bits.slice(0, -1).join(' ')) : 'any';
      params.push({ name: pName.replace(/[^A-Za-z0-9_.]/g, ''), type: pType, ...(optional ? { optional: true } : {}), ...(def ? { default: def } : {}) });
    }
  }

  return { kind: 'function', name, returnType, params, text };
}

function splitParams(inner) {
  const out = [];
  let depth = 0;
  let buf = '';
  for (const ch of inner) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth <= 0) { out.push(buf); buf = ''; continue; }
    buf += ch;
  }
  out.push(buf);
  return out;
}

function splitVariants(cell) {
  return cell
    .split(/<br\s*\/?>/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

function nameFromCell(cell) {
  return signatureText(cell)
    .replace(/^\/+/, '')
    .replace(/[↓↑]/g, '')
    .trim();
}

// ---------------------------------------------------------------------------
// Row -> entries
// ---------------------------------------------------------------------------

/** A single wiki row can declare several overloads sharing one description. */
function rowToFunctions(row) {
  if (row.length < 2) return [];
  const names = splitVariants(row[0]).map(nameFromCell).filter(Boolean);
  const sigCells = splitVariants(row[1]);
  const doc = row.length > 2 ? toMarkdown(row.slice(2).join('\n\n')) : '';

  const parsed = sigCells.map(parseSignature).filter((s) => s && s.name);
  if (parsed.length === 0) {
    return names.map((n) => ({ name: n, returnType: 'any', params: [], signature: n, documentation: doc }));
  }

  const byName = new Map();
  for (const sig of parsed) {
    const key = sig.name;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(sig);
  }

  const out = [];
  for (const [name, sigs] of byName) {
    const primary = sigs[0];
    out.push({
      name,
      returnType: primary.returnType,
      params: primary.params,
      signature: primary.text,
      ...(sigs.length > 1 ? { overloads: sigs.slice(1).map((s) => ({ returnType: s.returnType, params: s.params, signature: s.text })) } : {}),
      documentation: doc,
      ...flagsFor(doc),
    });
  }

  // Rows that name aliases without giving each one a signature (rare).
  for (const n of names) {
    if (!byName.has(n) && parsed.length === 1) {
      out.push({
        name: n,
        returnType: parsed[0].returnType,
        params: parsed[0].params,
        signature: parsed[0].text.replace(parsed[0].name, n),
        documentation: doc,
        ...flagsFor(doc),
      });
    }
  }
  return out;
}

function flagsFor(doc) {
  const flags = {};
  if (/\*\*Bug:\*\*/i.test(doc)) flags.buggy = true;
  if (/non-functional|does not work|doesn't work|has no effect|does nothing/i.test(doc)) flags.broken = true;
  if (/\bdeprecated\b/i.test(doc)) flags.deprecated = true;
  return flags;
}

/** `Name | Type | Description` tables (instances, scopes, variables, constants, members). */
function rowToValues(row) {
  if (row.length < 2) return [];
  const names = splitVariants(row[0]).map(nameFromCell).filter(Boolean);
  const type = normalizeType(signatureText(row[1]).replace(/\(.*$/, ''));
  const doc = row.length > 2 ? toMarkdown(row.slice(2).join('\n\n')) : '';
  return names.map((name) => ({ name, type, documentation: doc, ...flagsFor(doc) }));
}

function tableRowsIn(range) {
  return collectTables(lines, range[0], range[1]).flat();
}

/** Rows from tables that belong to this heading only, not to nested sub-headings. */
function directTableRowsIn(headingIndex) {
  const [start, end] = sectionRange(headingIndex);
  const h = headings[headingIndex];
  let stop = end;
  for (let i = headingIndex + 1; i < headings.length; i++) {
    if (headings[i].line >= end) break;
    if (headings[i].level > h.level) { stop = headings[i].line; break; }
  }
  return tableRowsIn([start, stop]);
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

const api = {
  meta: {
    game: 'Left 4 Dead 2',
    squirrelVersion: '3.0.4',
    source: 'https://developer.valvesoftware.com/wiki/Left_4_Dead_2/Scripting/Script_Functions',
    license: 'Valve Developer Community wiki content, CC BY-NC-SA 2.5',
    generated: new Date().toISOString().slice(0, 10),
  },
  instances: [],
  scopes: [],
  variables: [],
  constants: [],
  classes: {},
  globals: [],
  hooks: [],
};

function extractValueSection(title, target, level = 2) {
  const idx = findHeading(title, level);
  if (idx === -1) return;
  for (const row of tableRowsIn(sectionRange(idx))) target.push(...rowToValues(row));
}

extractValueSection('Instances', api.instances);
extractValueSection('Script Scopes', api.scopes);
extractValueSection('Variables', api.variables);
extractValueSection('Constants', api.constants);

// Constants declared as inline tables, e.g. SPAWN_FLAGS = { SPAWN = 1, ... }
for (const c of api.constants) {
  const m = /```squirrel\n([\s\S]*?)```/.exec(c.documentation || '');
  if (c.type === 'table' && m) {
    c.fields = m[1]
      .split(/\r?\n/)
      .map((l) => /^\s*([A-Za-z_]\w*)\s*=\s*(.+?)\s*$/.exec(l))
      .filter(Boolean)
      .map((mm) => ({ name: mm[1], value: mm[2] }));
  } else if (!c.value) {
    const plain = toPlainText(c.documentation || '');
    if (plain && plain.length < 40) c.value = plain;
  }
}

// --- Classes and data types -------------------------------------------------

function extractClasses(sectionTitle) {
  const secIdx = findHeading(sectionTitle, 2);
  if (secIdx === -1) return;
  const [secStart, secEnd] = sectionRange(secIdx);

  for (let i = secIdx + 1; i < headings.length; i++) {
    const h = headings[i];
    if (h.line >= secEnd) break;
    if (h.level !== 3) continue;

    // "Vector2D, Vector4D" declares two identical classes.
    const classNames = h.title.split(',').map((s) => s.trim()).filter(Boolean);
    const [cStart, cEnd] = sectionRange(i);
    const intro = lines.slice(cStart, Math.min(cEnd, cStart + 25)).join('\n');
    const extendsMatch = /Extends\s*\{\{[↑↓]\s*\|([^{}|]+)\}\}/.exec(intro);
    const description = toMarkdown(
      lines
        .slice(cStart, cEnd)
        .filter((l) => !/^\s*[{|!]/.test(l) && !/^=+/.test(l))
        .join('\n')
        .replace(/Extends\s*\{\{[↑↓][^}]*\}\}\.?/g, '')
        .replace(/Extended by:[\s\S]*?(?=\n\n|$)/, '')
        .split(/\n\n/)
        .slice(0, 3)
        .join('\n\n'),
    );

    const entry = {
      name: classNames[0],
      ...(extendsMatch ? { extends: extendsMatch[1].trim() } : {}),
      description,
      methods: [],
      members: [],
      hooks: [],
      operations: [],
    };

    for (let j = i + 1; j < headings.length; j++) {
      const sub = headings[j];
      if (sub.line >= cEnd) break;
      if (sub.level !== 4) continue;
      const rows = directTableRowsIn(j);
      switch (sub.title.toLowerCase()) {
        case 'methods':
          for (const row of rows) entry.methods.push(...rowToFunctions(row));
          break;
        case 'hooks':
          for (const row of rows) entry.hooks.push(...rowToFunctions(row));
          break;
        case 'members':
          for (const row of rows) entry.members.push(...rowToValues(row));
          break;
        case 'operations':
          for (const row of rows) {
            const op = signatureText(row[0] ?? '');
            if (op) entry.operations.push({ operator: op, documentation: toMarkdown(row.slice(1).join('\n\n')) });
          }
          break;
        default:
          break;
      }
    }

    for (const name of classNames) {
      api.classes[name] = name === classNames[0] ? entry : { ...structuredClone(entry), name };
    }
  }
}

extractClasses('Classes');
extractClasses('Data Types');

// --- Global functions -------------------------------------------------------

const globalsIdx = findHeading('Global Functions', 2);
if (globalsIdx !== -1) {
  const [gStart, gEnd] = sectionRange(globalsIdx);
  for (let i = globalsIdx + 1; i < headings.length; i++) {
    const h = headings[i];
    if (h.line >= gEnd) break;
    if (h.level !== 3) continue;
    const category = h.title;

    if (category.toLowerCase() === 'hooks') {
      collectHookSection(i);
      continue;
    }

    const [cStart, cEnd] = sectionRange(i);
    const subCategories = headings.filter((s, j) => j > i && s.line < cEnd && s.level === 4);
    for (const row of directTableRowsIn(i)) {
      for (const fn of rowToFunctions(row)) api.globals.push({ ...fn, category });
    }
    for (const sub of subCategories) {
      const j = headings.indexOf(sub);
      for (const row of directTableRowsIn(j)) {
        for (const fn of rowToFunctions(row)) api.globals.push({ ...fn, category: `${category} / ${sub.title}` });
      }
    }
  }
}

/** Hooks are documented as prose headings: `<kbd>void Update()</kbd>: description`. */
function collectHookSection(headingIndex) {
  const [start, end] = sectionRange(headingIndex);
  for (let i = headingIndex + 1; i < headings.length; i++) {
    const h = headings[i];
    if (h.line >= end) break;
    if (h.level !== 4) continue;
    const [hStart, hEnd] = sectionRange(i);
    const body = lines.slice(hStart, hEnd).join('\n');
    pushHook(h.title, body, 'global');

    // Some hooks also carry a helper-function table (ScriptedMode_*).
    for (const row of tableRowsIn([hStart, hEnd])) {
      for (const fn of rowToFunctions(row)) {
        if (fn.name && !api.globals.some((g) => g.name === fn.name)) {
          api.globals.push({ ...fn, category: `Hooks / ${h.title}` });
        }
      }
    }
  }
}

function pushHook(title, body, scope) {
  const sigMatch = /<kbd>([^<]*?\([^<]*?\))<\/kbd>/.exec(body);
  const name = title.replace(/\*+/g, '').replace(/''/g, '').trim();
  const parsed = sigMatch ? parseSignature(sigMatch[1]) : null;
  const doc = toMarkdown(body.replace(/<kbd>[^<]*?\([^<]*?\)<\/kbd>\s*:?/, ''));
  if (api.hooks.some((h) => h.name === (parsed?.name || name))) return;
  api.hooks.push({
    name: parsed?.name || name,
    scope,
    returnType: parsed?.returnType ?? 'void',
    params: parsed?.params ?? [],
    signature: parsed?.text ?? `void ${name}()`,
    documentation: doc,
  });
}

// --- Scripted mode hooks ----------------------------------------------------

const smIdx = findHeading('Scripted Mode', 2);
if (smIdx !== -1) {
  const [smStart, smEnd] = sectionRange(smIdx);
  const hooksIdx = headings.findIndex((h, j) => j > smIdx && h.line < smEnd && h.level === 3 && h.title === 'Hooks');
  if (hooksIdx !== -1) {
    const [hStart, hEnd] = sectionRange(hooksIdx);
    for (let i = hooksIdx + 1; i < headings.length; i++) {
      const h = headings[i];
      if (h.line >= hEnd) break;
      if (h.level !== 4) continue;
      const [s, e] = sectionRange(i);
      pushHook(h.title, lines.slice(s, e).join('\n'), 'scriptedmode');
    }
  }
  // sm_utilities.nut helpers
  for (const row of tableRowsIn([smStart, smEnd])) {
    for (const fn of rowToFunctions(row)) {
      if (fn.name && !api.globals.some((g) => g.name === fn.name)) {
        api.globals.push({ ...fn, category: 'Scripted Mode' });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Post-processing
// ---------------------------------------------------------------------------

// Deduplicate globals, preferring the entry with the richest documentation.
const globalsByName = new Map();
for (const g of api.globals) {
  if (!g.name || !/^[A-Za-z_]\w*$/.test(g.name)) continue;
  const prev = globalsByName.get(g.name);
  if (!prev || (g.documentation?.length ?? 0) > (prev.documentation?.length ?? 0)) globalsByName.set(g.name, g);
}
api.globals = [...globalsByName.values()].sort((a, b) => a.name.localeCompare(b.name));

for (const cls of Object.values(api.classes)) {
  cls.methods = dedupe(cls.methods);
  cls.hooks = dedupe(cls.hooks);
  cls.members = dedupe(cls.members);
}
function dedupe(list) {
  const seen = new Map();
  for (const item of list) {
    if (!item.name || !/^[A-Za-z_]\w*$/.test(item.name)) continue;
    if (!seen.has(item.name)) seen.set(item.name, item);
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

api.instances = api.instances.filter((i) => /^[A-Za-z_]\w*$/.test(i.name));
api.scopes = api.scopes.filter((i) => /^[A-Za-z_]\w*$/.test(i.name));
api.variables = api.variables.filter((i) => /^[A-Za-z_]\w*$/.test(i.name));
api.constants = api.constants.filter((i) => /^[A-Za-z_]\w*$/.test(i.name));

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(api, null, 1));

const classCount = Object.keys(api.classes).length;
const methodCount = Object.values(api.classes).reduce((n, c) => n + c.methods.length, 0);
console.log(`wrote ${path.relative(root, outputPath)}`);
console.log(`  instances ${api.instances.length}  scopes ${api.scopes.length}  variables ${api.variables.length}  constants ${api.constants.length}`);
console.log(`  classes   ${classCount}  methods ${methodCount}`);
console.log(`  globals   ${api.globals.length}  hooks ${api.hooks.length}`);
