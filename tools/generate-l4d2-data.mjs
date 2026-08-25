// Builds the L4D2-specific data sets that sit alongside the engine API:
// DirectorOptions keys, DirectorScript enumerations, game events and entity classnames.
//
//   node tools/generate-l4d2-data.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectTables, toMarkdown, toPlainText } from './wikitext.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.resolve(root, p), 'utf8');
const outDir = path.resolve(root, 'src/data');

function page(dump, title) {
  const re = new RegExp(
    `===== WIKIPAGE: ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} =====\\n([\\s\\S]*?)(?=\\n===== WIKIPAGE: |$)`,
  );
  const m = dump.match(re);
  if (!m) throw new Error(`page not found: ${title}`);
  return m[1];
}

const emsDump = read('research/l4d2-wiki-ems.txt');
const extraDump = read('research/l4d2-wiki-extra.txt');
const directorPage = page(emsDump, 'Left 4 Dead 2/Scripting/Director Scripts');
const hudPage = page(emsDump, 'Left 4 Dead 2/Scripting/Expanded Mutation System/Appendix: HUD');
const entityPage = page(extraDump, 'List of L4D2 Entities');
// L4D2-specific events first so their (richer) documentation wins over the
// generic Source definitions of the same name.
const eventsWiki = [
  read('research/l4d2-events.wiki'),
  read('research/Generic_Source_Events.wiki'),
  read('research/Generic_Source_Server_Events.wiki'),
].join('\n\n');

const WIKI = 'https://developer.valvesoftware.com/wiki/';

// ---------------------------------------------------------------------------
// DirectorOptions
// ---------------------------------------------------------------------------

function extractDirectorOptions() {
  const lines = directorPage.split(/\r?\n/);
  const start = lines.findIndex((l) => /^==\s*DirectorOptions\s*==\s*$/.test(l));
  if (start === -1) throw new Error('DirectorOptions section not found');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^==[^=]/.test(lines[i])) { end = i; break; }
  }

  const options = [];
  let category = 'General';
  let tableStart = -1;
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    const heading = /^(={3,5})\s*(.+?)\s*\1\s*$/.exec(line);
    if (heading) {
      category = heading[2].replace(/<[^>]*>/g, '').replace(/\{\{[^}]*\}\}/g, '').trim();
      continue;
    }
    if (line.trimStart().startsWith('{|')) tableStart = i + 1;
    else if (line.trimStart().startsWith('|}') && tableStart !== -1) {
      for (const row of collectTables(lines, tableStart - 1, i + 1).flat()) {
        const opt = rowToOption(row, category);
        if (opt) options.push(opt);
      }
      tableStart = -1;
    }
  }
  return dedupeByName(options);
}

function rowToOption(row, category) {
  if (row.length < 2) return null;
  const name = toPlainText(row[0]).replace(/[↓↑\s]/g, '');
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  const type = normalizeOptionType(toPlainText(row[1]));
  let defaultValue = row.length > 2 ? toPlainText(row[2]) : '';
  let documentation = row.length > 3 ? toMarkdown(row.slice(3).join('\n\n')) : '';

  // The callback tables omit the "Default value" column, so what looks like a
  // default is really the description.
  if (!documentation && /\s/.test(defaultValue) && defaultValue.length > 24) {
    documentation = toMarkdown(row[2]);
    defaultValue = '';
  }

  return {
    name,
    type,
    ...(defaultValue ? { default: defaultValue } : {}),
    category,
    documentation,
  };
}

function normalizeOptionType(raw) {
  const t = raw.toLowerCase().trim();
  if (t.startsWith('bool')) return 'bool';
  if (t.startsWith('int')) return 'int';
  if (t.startsWith('float')) return 'float';
  if (t.startsWith('string')) return 'string';
  if (t.startsWith('func') || t.startsWith('closure')) return 'function';
  if (t.startsWith('table')) return 'table';
  if (t.startsWith('array')) return 'array';
  if (t.startsWith('vector')) return 'Vector';
  return raw.trim() || 'any';
}

// ---------------------------------------------------------------------------
// DirectorScript enumerations
// ---------------------------------------------------------------------------

function extractEnums() {
  const lines = directorPage.split(/\r?\n/);
  const start = lines.findIndex((l) => /^==\s*Enumerations\s*==\s*$/.test(l));
  if (start === -1) throw new Error('Enumerations section not found');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^==[^=]/.test(lines[i])) { end = i; break; }
  }

  const groups = [];
  let group = null;
  let subgroup = '';

  for (let i = start + 1; i < end; i++) {
    const line = lines[i];

    const label = /^;\s*(.+)$/.exec(line);
    if (label) {
      group = { group: cleanLabel(label[1]), members: [] };
      subgroup = '';
      groups.push(group);
      continue;
    }

    const sub = /^:\s*<u>\s*(.+?)\s*<\/u>\s*$/.exec(line);
    if (sub) { subgroup = cleanLabel(sub[1]); continue; }

    const member = /^:?\*+\s*([A-Za-z_]\w*)\s*=\s*(.+?)\s*$/.exec(line);
    if (member && group) {
      const [value, note] = splitValueAndNote(member[2]);
      group.members.push({
        name: member[1],
        value,
        ...(subgroup ? { subgroup } : {}),
        ...(note ? { note: toMarkdown(note) } : {}),
      });
    }
  }
  return groups.filter((g) => g.members.length);
}

function splitValueAndNote(raw) {
  const m = /^(-?(?:0x[0-9a-fA-F]+|\d+))\s*(.*)$/.exec(raw.trim());
  if (!m) return [toPlainText(raw), ''];
  let note = m[2].trim();
  // The wiki repeats the hex form of the value in parentheses; keep it out of the note.
  note = note.replace(/^\(0x[0-9a-fA-F]+\)\s*/, '');
  return [m[1], note];
}

function cleanLabel(raw) {
  return raw
    .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1')
    .replace(/\[\[([^\]]*)\]\]/g, '$1')
    .replace(/\{\{[^}]*\|([^}|]*)\}\}/g, '$1')
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/''/g, '')
    .trim();
}

// ---------------------------------------------------------------------------
// HUD constants and layout keys
// ---------------------------------------------------------------------------

function extractHudKeys() {
  const keys = new Set();
  for (const m of hudPage.matchAll(/\b(HUD_[A-Z0-9_]+)\b/g)) keys.add(m[1]);
  for (const m of directorPage.matchAll(/\b(HUD_[A-Z0-9_]+)\b/g)) keys.add(m[1]);
  return [...keys].sort();
}

// ---------------------------------------------------------------------------
// Game events
// ---------------------------------------------------------------------------

function extractGameEvents() {
  const events = [];
  const lines = eventsWiki.split(/\r?\n/);
  let current = null;
  let pendingNote = '';

  for (const line of lines) {
    const heading = /^={2,4}\s*([a-z0-9_]+)\s*={2,4}\s*$/.exec(line.trim());
    if (heading) {
      current = null;
      pendingNote = '';
      continue;
    }

    const notice = /\{\{qnotice\|([\s\S]*?)\}\}/.exec(line);
    if (notice) pendingNote = toMarkdown(notice[1]);

    const begin = /\{\{begin-hl2msg\|([a-z0-9_]+)/.exec(line);
    if (begin) {
      current = { name: begin[1], documentation: pendingNote, fields: [] };
      events.push(current);
      pendingNote = '';
      continue;
    }

    const field = /\{\{hl2msg\|([^|]*)\|([^|]*)\|([\s\S]*?)\}\}/.exec(line);
    if (field && current) {
      const type = field[1].trim();
      const name = field[2].trim();
      if (!/^[A-Za-z_]\w*$/.test(name)) continue;
      current.fields.push({
        name,
        type: normalizeEventFieldType(type),
        ...(field[3].trim() ? { documentation: toMarkdown(field[3]) } : {}),
      });
      continue;
    }

    if (/\{\{end-hl2msg\}\}/.test(line)) current = null;
  }

  return dedupeByName(events.filter((e) => /^[a-z0-9_]+$/.test(e.name)));
}

function normalizeEventFieldType(t) {
  switch (t.toLowerCase()) {
    case 'short':
    case 'long':
    case 'byte':
    case 'uint64':
      return 'int';
    case 'bool':
      return 'bool';
    case 'float':
      return 'float';
    case 'string':
      return 'string';
    default:
      return 'any';
  }
}

// ---------------------------------------------------------------------------
// Entity classnames
// ---------------------------------------------------------------------------

function extractEntities() {
  const found = new Map();
  let section = 'base.fgd';
  for (const line of entityPage.split(/\r?\n/)) {
    const h = /<h2>\[\[([^\]|]+)(?:\|([^\]]+))?\]\]<\/h2>/.exec(line);
    if (h) { section = (h[2] || h[1]).trim(); continue; }
    const plainH = /^<h2>(.+?)<\/h2>/.exec(line);
    if (plainH) { section = plainH[1].replace(/\[\[|\]\]/g, '').trim(); continue; }

    const m = /^\*\s*\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(line.trim());
    if (!m) continue;
    const classname = (m[2] || m[1]).trim();
    if (!/^[a-z][a-z0-9_]*$/.test(classname)) continue;
    if (!found.has(classname)) {
      found.set(classname, {
        name: classname,
        section,
        url: `${WIKI}${encodeURIComponent(m[1].trim().replace(/ /g, '_'))}`,
      });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Network properties
// ---------------------------------------------------------------------------

/**
 * There is no published netprop dump for L4D2, so the list is assembled from
 * two places: names the wiki mentions in code samples, and the string literals
 * real scripts pass to `NetProps.*Prop*`. Any `corpus/` checkout is scanned
 * when present so the shipped list reflects what people actually use.
 */
function extractNetProps() {
  const found = new Set();

  const wikiSources = [read('research/l4d2-wiki-raw.txt'), directorPage, hudPage];
  for (const source of wikiSources) {
    for (const m of source.matchAll(/\bm_[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) {
      if (m[0].length >= 4 && m[0].length <= 64) found.add(m[0]);
    }
  }

  const corpus = path.resolve(root, 'corpus');
  if (fs.existsSync(corpus)) {
    const netPropCall = /(?:Get|Set|Has)Prop\w*\s*\([^)]*?["']([A-Za-z_][\w.[\]]*)["']/g;
    for (const file of walkScripts(corpus)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(netPropCall)) {
        const name = m[1].replace(/\[\d*\]/g, '');
        if (!name.startsWith('m_')) continue;
        if (name.length >= 4 && name.length <= 80) found.add(name);
      }
    }
  }

  return [...found].sort();
}

function* walkScripts(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkScripts(full);
    else if (/\.(nut|gnut)$/i.test(entry.name)) yield full;
  }
}

// ---------------------------------------------------------------------------

function dedupeByName(items) {
  const seen = new Map();
  for (const item of items) if (!seen.has(item.name)) seen.set(item.name, item);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const data = {
  meta: {
    game: 'Left 4 Dead 2',
    sources: [
      `${WIKI}Left_4_Dead_2/Scripting/Director_Scripts`,
      `${WIKI}Left_4_Dead_2/Scripting/Expanded_Mutation_System/Appendix:_HUD`,
      `${WIKI}List_of_L4D2_Entities`,
      'https://wiki.alliedmods.net/Left_4_Dead_2_Events',
    ],
    generated: new Date().toISOString().slice(0, 10),
  },
  directorOptions: extractDirectorOptions(),
  enums: extractEnums(),
  hudKeys: extractHudKeys(),
  gameEvents: extractGameEvents(),
  entities: extractEntities(),
  netProps: extractNetProps(),
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'l4d2-data.json'), JSON.stringify(data, null, 1));

console.log('wrote src/data/l4d2-data.json');
console.log(`  directorOptions ${data.directorOptions.length}`);
console.log(`  enum groups     ${data.enums.length} (${data.enums.reduce((n, g) => n + g.members.length, 0)} constants)`);
console.log(`  hud keys        ${data.hudKeys.length}`);
console.log(`  game events     ${data.gameEvents.length} (${data.gameEvents.reduce((n, e) => n + e.fields.length, 0)} fields)`);
console.log(`  entities        ${data.entities.length}`);
console.log(`  net props       ${data.netProps.length}`);
