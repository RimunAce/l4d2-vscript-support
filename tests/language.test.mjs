import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { parse, analyze, api, tokenize, TokenKind } = require(path.join(root, 'dist/lib.cjs'));

const OFF = {
  unusedLocals: false,
  unreachableCode: false,
  undefinedGlobals: false,
  argumentCount: false,
  deprecatedAndBuggy: false,
};
const ALL = {
  unusedLocals: true,
  unreachableCode: true,
  undefinedGlobals: true,
  argumentCount: true,
  deprecatedAndBuggy: true,
};

const errors = (source) => parse(source).diagnostics.filter((d) => d.severity === 'error');
const run = (source, settings = ALL) => analyze('file:///test.nut', parse(source), settings);
const codes = (source, settings = ALL) => run(source, settings).diagnostics.map((d) => d.code);

// --- Lexer ------------------------------------------------------------------

test('lexer handles every Squirrel literal form', () => {
  const { tokens, diagnostics } = tokenize(`
    local a = 0x1F;
    local b = 010;
    local c = 1.5e3;
    local d = 'x';
    local e = "line\\n";
    local f = @"verbatim ""quoted""
multi-line";
    # hash comment
    // line comment
    /* block */
  `);
  assert.equal(diagnostics.length, 0);
  const values = tokens.filter((t) => t.value !== undefined).map((t) => t.value);
  assert.ok(values.includes(31), 'hex literal');
  assert.ok(values.includes(8), 'octal literal');
  assert.ok(values.includes(1500), 'scientific literal');
  assert.ok(values.includes('line\n'), 'escape sequence');
  assert.ok(values.includes('verbatim "quoted"\nmulti-line'), 'verbatim string');
  assert.ok(tokens.some((t) => t.kind === TokenKind.Char));
});

test('lexer reports an unterminated string without throwing', () => {
  const { diagnostics } = tokenize('local a = "oops\nlocal b = 1;');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'unterminated-string');
});

// --- Parser -----------------------------------------------------------------

test('parses the core statement forms', () => {
  assert.deepEqual(
    errors(`
      class Foo extends Bar
      {
        static count = 0;
        value = null;
        constructor(v) { value = v; }
        function speak(a, b = 2, ...) { return a + b; }
      }

      enum Colour { Red = 0, Green = 1, Blue = 2 }
      const MAX = 10;

      function top(a) { return a; }
      local function nested(a) { return a; }

      foreach (i, v in [1, 2, 3]) print(v);
      for (local i = 0; i < 10; i++) { if (i == 3) continue; else break; }
      switch (1) { case 1: break; default: break; }
      try { throw "x"; } catch (e) { print(e); }
      do { } while (false);

      local lambda = @(x) x * 2;
      local t = { a = 1, ["b"] = 2, function c() {} };
      Global <- t;
      ::Root <- 1;
    `),
    [],
  );
});

test('accepts class names and function names qualified with ::', () => {
  assert.deepEqual(errors('class ::Ns.Thing { x = 1 }'), []);
  assert.deepEqual(errors('function Ns::Thing::method(a) { return a; }'), []);
});

test('accepts the optional commas Squirrel allows between call arguments', () => {
  // Squirrel keeps reading argument expressions until the closing paren, so
  // `SpeakScene { ... }` is two arguments, not a syntax error. VSLib relies on
  // this and Valve's own decompiled scripts contain it too.
  assert.deepEqual(errors('f(a, b Table { x = 1 });'), []);
  const call = parse('f(a, b Table { x = 1 });').program.body[0].expression;
  assert.deepEqual(
    call.args.map((a) => a.kind),
    ['Identifier', 'Identifier', 'Identifier', 'TableExpression'],
  );
});

test('accepts a trailing table block after a call', () => {
  assert.deepEqual(errors('local x = MakeThing(1, 2) { name = "a", value = 3 };'), []);
});

test('recovers from a syntax error and keeps parsing later statements', () => {
  const result = parse('local a = ;\nfunction good() { return 1; }');
  assert.ok(result.diagnostics.length > 0);
  const names = result.program.body.filter((s) => s.kind === 'FunctionDeclaration').map((s) => s.id.name);
  assert.deepEqual(names, ['good']);
});

test('never loops forever on pathological input', () => {
  for (const source of ['{{{{', '((((', 'function', 'class {', 'local', '"unterminated', '/* unclosed']) {
    const result = parse(source);
    assert.ok(Array.isArray(result.program.body));
  }
});

// --- Symbols and scoping ----------------------------------------------------

test('collects an outline of top-level declarations', () => {
  const analysis = run(
    `
      function alpha() {}
      class Beta { function gamma() {} }
      enum Delta { A = 1 }
      Epsilon <- { zeta = 1 };
      local eta = 2;
    `,
    OFF,
  );
  assert.deepEqual(
    analysis.outline.map((s) => s.name),
    ['alpha', 'Beta', 'Delta', 'Epsilon', 'eta'],
  );
  const beta = analysis.outline.find((s) => s.name === 'Beta');
  assert.deepEqual(beta.children.map((c) => c.name), ['gamma']);
});

test('publishes globals but keeps locals private', () => {
  const analysis = run('function pub() {} local priv = 1; Slot <- 2;', OFF);
  assert.deepEqual(analysis.globalSymbols.map((s) => s.name).sort(), ['Slot', 'pub']);
});

test('resolves references to their declaration', () => {
  const analysis = run('local x = 1; print(x); print(x);', OFF);
  const declaration = analysis.allSymbols.find((s) => s.name === 'x');
  assert.equal(declaration.references.length, 2);
});

test('tracks IncludeScript targets', () => {
  const analysis = run('IncludeScript("mymod/helpers", this);', OFF);
  assert.deepEqual(analysis.includes.map((i) => i.path), ['mymod/helpers']);
});

// --- Type inference ---------------------------------------------------------

function typeOfLast(source) {
  const analysis = run(source, OFF);
  const symbol = analysis.allSymbols.filter((s) => s.kind === 'local').pop();
  return symbol?.type;
}

test('infers literal and constructor types', () => {
  assert.equal(typeOfLast('local a = 1;'), 'int');
  assert.equal(typeOfLast('local a = 1.5;'), 'float');
  assert.equal(typeOfLast('local a = "s";'), 'string');
  assert.equal(typeOfLast('local a = true;'), 'bool');
  assert.equal(typeOfLast('local a = [1];'), 'array');
  assert.equal(typeOfLast('local a = {};'), 'table');
  assert.equal(typeOfLast('local a = Vector(1, 2, 3);'), 'Vector');
});

test('infers return types from the engine API', () => {
  assert.equal(typeOfLast('local a = Entities.FindByClassname(null, "player");'), 'handle');
  assert.equal(typeOfLast('local p = Entities.First(); local o = p.GetOrigin();'), 'Vector');
  assert.equal(typeOfLast('local a = Director.GetSurvivorSet();'), 'int');
});

test('honours @type documentation comments', () => {
  const analysis = run('/** @type {CTerrorPlayer} */\nlocal player = null;', OFF);
  assert.equal(analysis.allSymbols.find((s) => s.name === 'player').type, 'CTerrorPlayer');
});

// --- Diagnostics ------------------------------------------------------------

test('reports unused locals and parameters, but not underscore-prefixed ones', () => {
  const found = codes('function f(used, unused, _ignored) { local dead = 1; return used; }');
  assert.equal(found.filter((c) => c === 'unused-parameter').length, 1);
  assert.equal(found.filter((c) => c === 'unused-local').length, 1);
});

test('does not flag unused parameters on engine hooks', () => {
  assert.ok(!codes('function OnGameEvent_player_death(params) {}').includes('unused-parameter'));
  assert.ok(codes('function myHelper(params) {}').includes('unused-parameter'));
});

test('reports unreachable code but tolerates a defensive break', () => {
  assert.ok(codes('function f() { return 1; print("x"); }').includes('unreachable-code'));
  assert.ok(!codes('function f() { switch (1) { case 1: return 1; break; } }').includes('unreachable-code'));
});

test('reports duplicate case labels and parameters', () => {
  assert.ok(codes('switch (x) { case 1: break; case 1: break; }').includes('duplicate-case'));
  assert.ok(codes('function f(a, a) { return a; }').includes('duplicate-parameter'));
});

test('flags a local declared with the new-slot operator', () => {
  assert.ok(codes('function f() { local x <- 1; return x; }').includes('local-newslot'));
});

test('checks arity against declarations, not the wiki', () => {
  assert.ok(codes('function two(a, b) { return a + b; } two(1);').includes('argument-count'));
  assert.ok(!codes('function opt(a, b = 1) { return a + b; } opt(1);').includes('argument-count'));
  assert.ok(!codes('function rest(a, ...) { return a; } rest(1, 2, 3, 4);').includes('argument-count'));
  // Engine signatures do not mark optional parameters, so they are not enforced.
  assert.ok(!codes('DebugDrawClear(1, 2, 3);').includes('argument-count'));
});

test('reports unknown identifiers only where scoping is static', () => {
  assert.ok(codes('function f() { return totallyUnknownThing; }').includes('undefined-symbol'));
  // Inside a closure owned by a table, Squirrel resolves names through that table.
  assert.ok(!codes('Thing <- {}; function Thing::method() { return whateverThisIs; }').includes('undefined-symbol'));
  assert.ok(!codes('local t = { method = function() { return somethingElse; } };').includes('undefined-symbol'));
});

test('does not report engine symbols as undefined', () => {
  const found = codes(`
    function f() {
      Msg("hi");
      local d = Director.GetSurvivorSet();
      return ZOMBIE_TANK + DMG_BULLET + d + PI;
    }
  `);
  assert.ok(!found.includes('undefined-symbol'), found.join(','));
});

test('warns about engine functions documented as non-functional', () => {
  assert.ok(codes('function f() { ShowMessage("hi"); }').includes('broken-engine-function'));
});

test('flags symbols that belong to other Source VScript branches', () => {
  // Present in TF2, never added to L4D2.
  assert.ok(codes('function f() { EntFireByHandle(ent, "Kill", "", 0, null, null); }').includes('not-in-l4d2'));
  // L4D2 has no nested Constants table.
  assert.ok(codes('function f() { return Constants.FButtons.IN_ATTACK; }').includes('not-in-l4d2'));
  // vargc was removed in Squirrel 3.
  assert.ok(codes('function f(...) { return vargc; }').includes('not-in-l4d2'));
  // Reported even inside a table-owned closure, where scoping cannot save it.
  assert.ok(codes('T <- {}; function T::m() { EntFireByHandle(a, "b", "", 0, null, null); }').includes('not-in-l4d2'));
  // The sibling that does exist must stay clean.
  assert.ok(!codes('function f() { DoEntFire("!self", "Kill", "", 0, null, null); }').includes('not-in-l4d2'));
});

test('flags __KeyValueFromFloat, which has no counterpart in the engine', () => {
  const analysis = run('function f(ent) { ent.__KeyValueFromFloat("x", 1.0); }');
  assert.ok(analysis.diagnostics.some((d) => d.code === 'not-in-l4d2'));
  assert.ok(!codes('function f(ent) { ent.__KeyValueFromInt("x", 1); }').includes('not-in-l4d2'));
});

test('member names that collide with Object.prototype are not misread', () => {
  // `base.constructor(i)` must not pick up Object.prototype.constructor from
  // any of the lookup tables.
  for (const source of [
    'class A extends B { constructor(i) { base.constructor(i); } }',
    'function f(x) { return x.toString() + x.valueOf() + x.hasOwnProperty; }',
    'function f(x) { x.__proto__ = null; }',
  ]) {
    assert.ok(!codes(source).includes('not-in-l4d2'), source);
  }
});

test('warns about string escapes newer than Squirrel 3.0.4', () => {
  const found = codes('local a = "\\u0041";');
  assert.ok(found.includes('unsupported-escape'), found.join(','));
  assert.ok(!codes('local a = "\\x0041";').includes('unsupported-escape'));
});

test('rawcall is usable as an ordinary identifier', () => {
  // It is not a reserved word in the 3.0.4 build L4D2 ships.
  assert.deepEqual(errors('local rawcall = 1; print(rawcall);'), []);
});

// --- API database -----------------------------------------------------------

test('the engine API database is populated and coherent', () => {
  assert.ok(api.globals.size > 200, `globals: ${api.globals.size}`);
  assert.ok(api.classes.size > 25, `classes: ${api.classes.size}`);
  assert.ok(api.gameEvents.size > 250, `events: ${api.gameEvents.size}`);
  assert.ok(api.directorOptions.size > 100, `director options: ${api.directorOptions.size}`);
  assert.ok(api.entities.size > 500, `entities: ${api.entities.size}`);
  assert.ok(api.enumMembers.size > 150, `enum members: ${api.enumMembers.size}`);

  for (const [name, fn] of api.globals) {
    assert.match(name, /^[A-Za-z_]\w*$/);
    assert.ok(typeof fn.returnType === 'string' && fn.returnType.length > 0, name);
    assert.ok(Array.isArray(fn.params), name);
  }
});

test('class inheritance resolves inherited methods', () => {
  const chain = api.classChain('CTerrorPlayer').map((c) => c.name);
  assert.deepEqual(chain, ['CTerrorPlayer', 'CBaseCombatCharacter', 'CBaseFlex', 'CBaseAnimating', 'CBaseEntity']);
  // GetOrigin lives on CBaseEntity but must be reachable from CTerrorPlayer.
  assert.equal(api.findMethod('CTerrorPlayer', 'GetOrigin').owner.name, 'CBaseEntity');
});

test('global instances map to their documented class', () => {
  assert.equal(api.instanceClass('Director').name, 'CDirector');
  assert.equal(api.instanceClass('NetProps').name, 'CNetPropManager');
  assert.equal(api.instanceClass('Entities').name, 'CEntities');
});

test('well-known L4D2 symbols are present', () => {
  for (const name of ['ZSpawn', 'SpawnEntityFromTable', 'ClientPrint', 'IncludeScript', 'EntFire']) {
    assert.ok(api.globals.has(name), `missing global ${name}`);
  }
  for (const name of ['ZOMBIE_TANK', 'DMG_BULLET', 'HUD_PRINTTALK', 'SPAWN_BEHIND_SURVIVORS', 'TIMER_COUNTDOWN']) {
    assert.ok(api.enumMembers.has(name), `missing constant ${name}`);
  }
  for (const name of ['player_death', 'tank_spawn', 'witch_killed', 'round_start']) {
    assert.ok(api.gameEvents.has(name), `missing event ${name}`);
  }
  for (const name of ['CommonLimit', 'MaxSpecials', 'ShouldAllowSpecialsWithTank']) {
    assert.ok(api.directorOptions.has(name), `missing DirectorOptions key ${name}`);
  }
});

test('variadic engine signatures are detected', () => {
  const format = api.globals.get('format');
  assert.ok(format.params.some((p) => p.variadic), JSON.stringify(format.params));
  assert.equal(api.arity(format).max, Infinity);
});
