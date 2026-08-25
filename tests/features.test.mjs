import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { TextDocument } from 'vscode-languageserver-textdocument';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const lib = require(path.join(root, 'dist/lib.cjs'));
const { parse, analyze } = lib;

const SETTINGS = {
  unusedLocals: true,
  unreachableCode: true,
  undefinedGlobals: true,
  argumentCount: true,
  deprecatedAndBuggy: true,
};

/**
 * Build a document from source containing a single `|` marker, which is
 * removed and used as the cursor position.
 */
function at(source) {
  const offset = source.indexOf('|');
  assert.notEqual(offset, -1, 'the fixture must contain a | cursor marker');
  const text = source.slice(0, offset) + source.slice(offset + 1);
  const document = TextDocument.create('file:///test.nut', 'l4d2-vscript', 1, text);
  const analysis = analyze(document.uri, parse(text), SETTINGS);
  return { document, analysis, position: document.positionAt(offset) };
}

const labels = (items) => items.map((i) => i.label);

// --- Completion -------------------------------------------------------------

test('completes members of a global engine instance', () => {
  const { document, analysis, position } = at('function f() { Director.|; }');
  const items = lib.complete(document, analysis, position, { stringLiterals: true });
  const names = labels(items);
  assert.ok(names.includes('GetSurvivorSet'), 'CDirector methods');
  assert.ok(names.includes('PlayMegaMobWarningSounds'), 'CDirector methods');
  assert.ok(!names.includes('if'), 'keywords must not leak into member completion');
});

test('completes inherited methods on an inferred entity type', () => {
  const { document, analysis, position } = at(`
    function f() {
      local player = Entities.FindByClassname(null, "player");
      player.|;
    }
  `);
  const names = labels(lib.complete(document, analysis, position, { stringLiterals: true }));
  assert.ok(names.includes('GetOrigin'), 'CBaseEntity method');
  assert.ok(names.includes('ValidateScriptScope'), 'CBaseEntity method');
});

test('completes Squirrel delegate methods on a typed local', () => {
  const { document, analysis, position } = at('function f() { local list = [1, 2]; list.|; }');
  const names = labels(lib.complete(document, analysis, position, { stringLiterals: true }));
  for (const expected of ['append', 'len', 'sort', 'filter']) {
    assert.ok(names.includes(expected), `missing array delegate ${expected}`);
  }
});

test('completes DirectorOptions keys inside the options table', () => {
  const { document, analysis, position } = at('DirectorOptions <-\n{\n\tCom|\n}');
  const names = labels(lib.complete(document, analysis, position, { stringLiterals: true }));
  assert.ok(names.includes('CommonLimit'));
  assert.ok(names.includes('cm_CommonLimit') || names.includes('CommonLimitUpdate') || names.length > 50);
});

test('completes entity classnames inside a classname string argument', () => {
  const { document, analysis, position } = at('function f() { SpawnEntityFromTable("weapon_|", {}); }');
  const names = labels(lib.complete(document, analysis, position, { stringLiterals: true }));
  assert.ok(names.some((n) => n.startsWith('weapon_')), 'weapon classnames');
  assert.ok(names.includes('prop_dynamic'), 'all entity classnames are offered');
});

test('completes network property names inside a NetProps call', () => {
  const { document, analysis, position } = at('function f() { NetProps.GetPropInt(ent, "m_|"); }');
  const names = labels(lib.complete(document, analysis, position, { stringLiterals: true }));
  assert.ok(names.some((n) => n.startsWith('m_')), 'netprop names');
});

test('completes game event hook names after "function"', () => {
  const { document, analysis, position } = at('function OnGameEvent_|');
  const names = labels(lib.complete(document, analysis, position, { stringLiterals: true }));
  assert.ok(names.includes('OnGameEvent_player_death'));
  assert.ok(names.includes('OnGameEvent_tank_spawn'));
});

test('completes locals in scope ahead of engine symbols', () => {
  const { document, analysis, position } = at('function f(alpha) { local beta = 1; return al|; }');
  const items = lib.complete(document, analysis, position, { stringLiterals: true });
  const alpha = items.find((i) => i.label === 'alpha');
  const engine = items.find((i) => i.label === 'Director');
  assert.ok(alpha, 'parameter is offered');
  assert.ok(alpha.sortText < engine.sortText, 'locals sort before engine symbols');
});

test('string literal completion can be disabled', () => {
  const { document, analysis, position } = at('function f() { SpawnEntityFromTable("weapon_|", {}); }');
  assert.deepEqual(lib.complete(document, analysis, position, { stringLiterals: false }), []);
});

// --- Hover ------------------------------------------------------------------

const hoverText = (source) => {
  const { document, analysis, position } = at(source);
  const result = lib.hover(document, analysis, position);
  return result?.contents?.value ?? '';
};

test('hover describes engine functions, classes and constants', () => {
  assert.match(hoverText('function f() { Sp|awnEntityFromTable("x", {}); }'), /SpawnEntityFromTable\(string classname/);
  assert.match(hoverText('function f() { local v = Vec|tor(0, 0, 0); return v; }'), /class Vector/);
  assert.match(hoverText('function f() { return ZOMBIE_T|ANK; }'), /ZOMBIE_TANK = \d+/);
});

test('hover describes methods through the class hierarchy', () => {
  const text = hoverText(`
    function f() {
      local p = Entities.FindByClassname(null, "player");
      p.GetOri|gin();
    }
  `);
  assert.match(text, /Vector GetOrigin\(\)/);
});

test('hover on a game event hook lists the event payload', () => {
  const text = hoverText('function OnGameEvent_player_de|ath(params) {}');
  assert.match(text, /params\.userid/);
  assert.match(text, /params\.attacker/);
});

test('hover on a local shows its declaration and doc comment', () => {
  const text = hoverText(`
    /** The survivor we are tracking. */
    local target = null;
    function f() { return tar|get; }
  `);
  assert.match(text, /The survivor we are tracking\./);
});

test('hover flags engine functions documented as broken', () => {
  assert.match(hoverText('function f() { Show|Message("x"); }'), /Non-functional in L4D2/);
});

// --- Signature help ---------------------------------------------------------

test('signature help tracks the active parameter', () => {
  const { document, analysis, position } = at('function f() { ClientPrint(null, |); }');
  const help = lib.signatureHelp(document, analysis, position);
  assert.match(help.signatures[0].label, /ClientPrint\(CTerrorPlayer player, int destination, string message\)/);
  assert.equal(help.activeParameter, 1);
});

test('signature help works for functions declared in the document', () => {
  const { document, analysis, position } = at('function mine(a, b = 2) {} function f() { mine(1, |); }');
  const help = lib.signatureHelp(document, analysis, position);
  assert.match(help.signatures[0].label, /mine\(a, b\?\)/);
  assert.equal(help.activeParameter, 1);
});

// --- Navigation -------------------------------------------------------------

test('go to definition finds the declaration of a local', () => {
  const { document, analysis, position } = at('function f() { local value = 1; return val|ue; }');
  const [location] = lib.definitionLocations(document, analysis, position);
  assert.equal(document.getText(location.range), 'value');
  assert.equal(location.range.start.character, 21);
});

test('find references returns every use plus the declaration', () => {
  const { document, analysis, position } = at('function f() { local v = 1; print(v); print(v|); }');
  const locations = lib.referenceLocations(document, analysis, position, true);
  assert.equal(locations.length, 3);
});

test('rename rewrites every occurrence but refuses engine symbols', () => {
  const { document, analysis, position } = at('function f() { local v = 1; return v|; }');
  const edit = lib.renameEdits(document, analysis, position, 'renamed');
  assert.equal(edit.changes['file:///test.nut'].length, 2);

  const engine = at('function f() { return Direc|tor; }');
  assert.equal(lib.prepareRename(engine.document, engine.analysis, engine.position), null);
});

test('document symbols mirror the declaration structure', () => {
  const { document, analysis } = at('|class Alpha { function beta() {} }\nfunction gamma() {}');
  const symbols = lib.documentSymbols(document, analysis);
  assert.deepEqual(symbols.map((s) => s.name), ['Alpha', 'gamma']);
  assert.deepEqual(symbols[0].children.map((s) => s.name), ['beta']);
});

test('inlay hints label arguments with the parameter name', () => {
  const { document, analysis } = at('|function f() { ClientPrint(null, 3, "hello"); }');
  const hints = lib.inlayHints(
    document,
    analysis,
    { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
    { parameterNames: true, parameterTypes: false },
  );
  assert.deepEqual(hints.map((h) => h.label), ['player:', 'destination:', 'message:']);
});

test('semantic tokens are produced as valid 5-tuples', () => {
  const { document, analysis } = at('|function f() { local x = Director.GetSurvivorSet(); return x + ZOMBIE_TANK; }');
  const { data } = lib.semanticTokens(document, analysis);
  assert.ok(data.length > 0);
  assert.equal(data.length % 5, 0);
  for (const value of data) assert.ok(Number.isInteger(value) && value >= 0);
});

test('folding ranges cover blocks and tables', () => {
  const { document, analysis } = at('|function f()\n{\n\tlocal t =\n\t{\n\t\ta = 1\n\t}\n}');
  const ranges = lib.foldingRanges(document, analysis);
  assert.ok(ranges.length >= 2);
  for (const range of ranges) assert.ok(range.endLine > range.startLine);
});

test('selection ranges nest from the innermost node outwards', () => {
  const { document, analysis, position } = at('function f() { return alpha.be|ta; }');
  const [range] = lib.selectionRanges(document, analysis, [position]);
  assert.ok(range.parent, 'has an enclosing range');
  assert.equal(document.getText(range.range), 'beta');
});

test('document highlights separate reads from writes', () => {
  const { document, analysis, position } = at('function f() { local v = 1; v = 2; return v|; }');
  const highlights = lib.documentHighlights(document, analysis, position);
  assert.equal(highlights.length, 3);
  assert.ok(highlights.some((h) => h.kind === 3), 'a write is recorded');
});

// --- Robustness -------------------------------------------------------------

test('features never throw on malformed or partial input', () => {
  const sources = [
    'function f() { Director.| }',
    'local x = |',
    'class | {',
    'foreach (a, b in | )',
    '"unterminated |',
    'function f(| ',
    '{ a = | }',
    'IncludeScript("|',
  ];
  for (const source of sources) {
    const { document, analysis, position } = at(source);
    assert.doesNotThrow(() => lib.complete(document, analysis, position, { stringLiterals: true }), source);
    assert.doesNotThrow(() => lib.hover(document, analysis, position), source);
    assert.doesNotThrow(() => lib.signatureHelp(document, analysis, position), source);
    assert.doesNotThrow(() => lib.semanticTokens(document, analysis), source);
    assert.doesNotThrow(() => lib.documentSymbols(document, analysis), source);
    assert.doesNotThrow(() => lib.foldingRanges(document, analysis), source);
  }
});
