// Minimal wikitext utilities: table splitting and markup -> markdown conversion.
// Tuned for the layout used by the Valve Developer Community "Script Functions" pages.

const OPEN_CODE = /<(source|syntaxhighlight|pre)\b[^>]*>/i;
const CLOSE_CODE = /<\/(source|syntaxhighlight|pre)>/i;

/**
 * Split a `{| ... |}` wikitable body into rows of cells.
 * Returns an array of rows; each row is an array of raw cell strings.
 */
export function parseTable(bodyLines) {
  const rows = [];
  let current = null;
  let inCode = false;

  const pushCell = (text) => {
    if (!current) current = [];
    current.push(text);
  };

  for (const line of bodyLines) {
    if (OPEN_CODE.test(line)) inCode = true;

    const trimmed = line.trimStart();
    const isRowBreak = !inCode && /^\|-/.test(trimmed);

    if (isRowBreak) {
      if (current && current.some((c) => c.trim())) rows.push(current);
      current = null;
    } else if (!inCode && /^!/.test(trimmed)) {
      // header row; ignored
    } else if (!inCode && trimmed.startsWith('|')) {
      const stripped = trimmed.startsWith('||') ? trimmed.slice(2) : trimmed.slice(1);
      for (const piece of splitTopLevel(stripped, '||')) pushCell(piece);
    } else if (current && current.length) {
      current[current.length - 1] += '\n' + line;
    }

    if (CLOSE_CODE.test(line)) inCode = false;
  }
  if (current && current.some((c) => c.trim())) rows.push(current);
  return rows.map((r) => r.map((c) => c.trim()));
}

/** Split on a separator, ignoring separators nested inside {{ }} or [[ ]]. */
function splitTopLevel(text, sep) {
  const out = [];
  let depthBrace = 0;
  let depthBracket = 0;
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('{{', i)) { depthBrace++; buf += '{{'; i++; continue; }
    if (text.startsWith('}}', i)) { depthBrace = Math.max(0, depthBrace - 1); buf += '}}'; i++; continue; }
    if (text.startsWith('[[', i)) { depthBracket++; buf += '[['; i++; continue; }
    if (text.startsWith(']]', i)) { depthBracket = Math.max(0, depthBracket - 1); buf += ']]'; i++; continue; }
    if (depthBrace === 0 && depthBracket === 0 && text.startsWith(sep, i)) {
      out.push(buf);
      buf = '';
      i += sep.length - 1;
      continue;
    }
    buf += text[i];
  }
  out.push(buf);
  return out;
}

/** Extract every `{| ... |}` table that follows a given predicate-matched heading. */
export function collectTables(lines, fromIndex, toIndex) {
  const tables = [];
  let start = -1;
  for (let i = fromIndex; i < toIndex; i++) {
    const t = lines[i].trimStart();
    if (t.startsWith('{|')) start = i + 1;
    else if (t.startsWith('|}') && start !== -1) {
      tables.push(parseTable(lines.slice(start, i)));
      start = -1;
    }
  }
  return tables;
}

const TEMPLATE_TEXT = {
  sq: '',
  l4d2: 'L4D2',
  tf2: 'TF2',
  csgo: 'CS:GO',
  portal2: 'Portal 2',
  hl2: 'Half-Life 2',
  as: 'Alien Swarm',
};

/** Convert a chunk of wikitext into GitHub-flavoured markdown suitable for LSP hovers. */
export function toMarkdown(input) {
  if (!input) return '';
  let s = input;

  // Fenced code first so later rules do not mangle their contents.
  const fences = [];
  s = s.replace(
    /<(?:source|syntaxhighlight)\b[^>]*>\r?\n?([\s\S]*?)<\/(?:source|syntaxhighlight)>/gi,
    (_m, code) => {
      fences.push('```squirrel\n' + code.replace(/\s+$/, '') + '\n```');
      return `\u0000FENCE${fences.length - 1}\u0000`;
    },
  );

  s = s.replace(/<!--[\s\S]*?-->/g, '');

  // Admonition templates -> blockquotes.
  s = s.replace(/\{\{(note|tip|warning|important|bug|bug\*|confirm|todo)\s*\|([\s\S]*?)\}\}/gi, (_m, kind, body) => {
    const label = { 'bug*': 'Bug', bug: 'Bug', note: 'Note', tip: 'Tip', warning: 'Warning', important: 'Important', confirm: 'Unconfirmed', todo: 'Todo' }[kind.toLowerCase()] || 'Note';
    const text = body.split('|only=')[0].split('|since=')[0];
    return `\n\n> **${label}:** ${text.trim()}\n\n`;
  });

  s = s.replace(/\{\{Expand\s*\|title=([^|]*)\|([\s\S]*?)\}\}\s*$/gi, (_m, title, body) => `\n\n**${title.trim()}**\n\n${body.trim()}`);

  // {{Code|x}} / {{ent|x}} -> inline code. {{↓|X}} / {{↑|X}} are cross-links.
  s = s.replace(/\{\{(?:Code|ent|cvar|code)\s*\|([^{}|]*?)\}\}/gi, (_m, x) => '`' + x.trim() + '`');
  s = s.replace(/\{\{[↓↑]\s*\|([^{}|]*?)\}\}/g, (_m, x) => '`' + x.trim() + '`');
  s = s.replace(/\{\{(\w+)\}\}/g, (_m, name) => TEMPLATE_TEXT[name.toLowerCase()] ?? '');
  s = s.replace(/\{\{[^{}]*\}\}/g, '');

  // Links.
  s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_m, target, label) => wikiLink(label, target));
  s = s.replace(/\[\[([^\]|]+)\]\]/g, (_m, target) => wikiLink(target, target));
  s = s.replace(/\[(https?:\/\/\S+?)\s+([^\]]+)\]/g, '[$2]($1)');
  s = s.replace(/\[(https?:\/\/\S+?)\]/g, '$1');

  // Inline HTML.
  s = s.replace(/<\/?(?:kbd|code|tt)>/gi, '`');
  s = s.replace(/<br\s*\/?>/gi, '\n\n');
  s = s.replace(/<\/?(?:span|div|small|big|sup|sub|nowiki|ref)[^>]*>/gi, '');

  // Emphasis: '''bold''' then ''italic''.
  s = s.replace(/'''([^']+?)'''/g, '**$1**');
  s = s.replace(/''([^']+?)''/g, '*$1*');

  // Bullets (a lone leading asterisk, never the start of bold markup).
  s = s.replace(/^\*(?!\*)\s?/gm, '- ');

  s = s.replace(/``/g, '');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  s = s.replace(/\u0000FENCE(\d+)\u0000/g, (_m, i) => '\n\n' + fences[Number(i)] + '\n\n');
  return s.trim();
}

const WIKI_BASE = 'https://developer.valvesoftware.com/wiki/';

function wikiLink(label, target) {
  const clean = String(target).trim();
  if (clean.startsWith('#') || clean.startsWith('/')) return '`' + String(label).trim() + '`';
  if (clean.startsWith(':Category:') || clean.startsWith('Category:') || clean.startsWith('File:')) {
    return String(label).trim();
  }
  return `[${String(label).trim()}](${WIKI_BASE}${encodeURIComponent(clean.replace(/ /g, '_'))})`;
}

/** Strip all markup down to a single plain-text line. */
export function toPlainText(input) {
  return toMarkdown(input)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[`*_>[\]]/g, '')
    .replace(/\(https?:\/\/[^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
