// Runs the full semantic analysis over corpus/ and summarises the warnings,
// so regressions in false-positive rate are visible.
//
//   node tools/check-diagnostics.mjs [--code <name>] [--examples N]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { parse, analyze } = require(path.join(root, 'dist/lib.cjs'));

const wanted = process.argv.includes('--code') ? process.argv[process.argv.indexOf('--code') + 1] : undefined;
const exampleLimit = process.argv.includes('--examples') ? Number(process.argv[process.argv.indexOf('--examples') + 1]) : 4;

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(nut|gnut)$/i.test(entry.name)) yield full;
  }
}

const corpus = path.join(root, 'corpus');
const files = [...walk(corpus)];

// Emulate the workspace index: every global any file publishes is visible everywhere.
const globalNames = new Set();
const parsed = new Map();
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const tree = parse(text);
  parsed.set(file, { text, tree });
  const first = analyze(file, tree, {
    unusedLocals: false,
    unreachableCode: false,
    undefinedGlobals: false,
    argumentCount: false,
    deprecatedAndBuggy: false,
  });
  for (const symbol of first.globalSymbols) globalNames.add(symbol.name);
  for (const symbol of first.allSymbols) if (symbol.container && symbol.name) globalNames.add(symbol.name);
}

// Emulate cross-file arity knowledge the way the store does.
const arityCandidates = new Map();
for (const [file, { tree }] of parsed) {
  const first = analyze(file, tree, { unusedLocals: false, unreachableCode: false, undefinedGlobals: false, argumentCount: false, deprecatedAndBuggy: false });
  for (const symbol of first.globalSymbols) {
    if (!symbol.params) continue;
    const arity = {
      min: symbol.params.filter((p) => !p.optional).length,
      max: symbol.params.some((p) => p.name === 'vargv') ? Infinity : symbol.params.length,
    };
    const existing = arityCandidates.get(symbol.name);
    if (existing === undefined) arityCandidates.set(symbol.name, arity);
    else if (existing === null || existing.min !== arity.min || existing.max !== arity.max) arityCandidates.set(symbol.name, null);
  }
}
const arities = new Map([...arityCandidates].filter(([, a]) => a));

const counts = new Map();
const examples = new Map();
const names = new Map();

for (const [file, { text, tree }] of parsed) {
  const result = analyze(
    file,
    tree,
    { unusedLocals: true, unreachableCode: true, undefinedGlobals: true, argumentCount: true, deprecatedAndBuggy: true },
    globalNames,
    arities,
  );
  for (const d of result.diagnostics) {
    if (d.severity === 'error') continue;
    counts.set(d.code, (counts.get(d.code) ?? 0) + 1);
    if (d.code === 'undefined-symbol') {
      const name = /'([^']+)'/.exec(d.message)?.[1];
      if (name) names.set(name, (names.get(name) ?? 0) + 1);
    }
    if (wanted && d.code !== wanted) continue;
    const list = examples.get(d.code) ?? [];
    if (list.length < exampleLimit) {
      const line = text.slice(0, d.start).split('\n').length;
      list.push(`${path.relative(corpus, file)}:${line}  ${d.message}\n        ${(text.split('\n')[line - 1] ?? '').trim().slice(0, 130)}`);
      examples.set(d.code, list);
    }
  }
}

console.log(`files ${files.length}\n`);
for (const [code, count] of [...counts].sort((a, b) => b[1] - a[1])) {
  console.log(`${String(count).padStart(6)}  ${code}`);
  for (const example of examples.get(code) ?? []) console.log(`        ${example}`);
}

if (names.size) {
  console.log('\nmost frequent undefined names:');
  for (const [name, count] of [...names].sort((a, b) => b[1] - a[1]).slice(0, 40)) {
    console.log(`  ${String(count).padStart(5)}  ${name}`);
  }
}
