// Parses every script under corpus/ and reports syntax errors.
// Valve's own decompiled scripts are known-good input, so anything reported
// there is a parser bug.
//
//   node tools/check-corpus.mjs [--verbose] [--limit N]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { parse, analyze } = require(path.join(root, 'dist/lib.cjs'));

const verbose = process.argv.includes('--verbose');
const limitIndex = process.argv.indexOf('--limit');
const limit = limitIndex !== -1 ? Number(process.argv[limitIndex + 1]) : Infinity;

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(nut|gnut)$/i.test(entry.name)) yield full;
  }
}

const corpus = path.join(root, 'corpus');
if (!fs.existsSync(corpus)) {
  console.error('corpus/ not found. Download some real scripts there first.');
  process.exit(1);
}

const files = [...walk(corpus)].slice(0, limit);
let withErrors = 0;
let totalErrors = 0;
let totalBytes = 0;
const byCode = new Map();
const examples = new Map();

const started = Date.now();
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  totalBytes += text.length;
  let result;
  try {
    result = parse(text);
    analyze(file, result, { unusedLocals: false, unreachableCode: false, undefinedGlobals: false, argumentCount: false, deprecatedAndBuggy: false });
  } catch (error) {
    console.error(`CRASH ${path.relative(corpus, file)}: ${error.stack}`);
    withErrors++;
    continue;
  }
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  if (!errors.length) continue;
  withErrors++;
  totalErrors += errors.length;
  for (const error of errors) {
    byCode.set(error.code, (byCode.get(error.code) ?? 0) + 1);
    if (!examples.has(error.code)) {
      const line = text.slice(0, error.start).split('\n').length;
      const source = text.split('\n')[line - 1] ?? '';
      examples.set(error.code, `${path.relative(corpus, file)}:${line}  ${error.message}\n      ${source.trim().slice(0, 140)}`);
    }
  }
  if (verbose) {
    for (const error of errors.slice(0, 4)) {
      const line = text.slice(0, error.start).split('\n').length;
      console.log(`${path.relative(corpus, file)}:${line}  [${error.code}] ${error.message}`);
    }
  }
}

const elapsed = Date.now() - started;
console.log('');
console.log(`files            ${files.length}`);
console.log(`clean            ${files.length - withErrors}`);
console.log(`with errors      ${withErrors}`);
console.log(`total errors     ${totalErrors}`);
console.log(`parsed           ${(totalBytes / 1024 / 1024).toFixed(2)} MB in ${elapsed} ms (${((totalBytes / 1024) / (elapsed / 1000)).toFixed(0)} KB/s)`);
if (byCode.size) {
  console.log('\nby code:');
  for (const [code, count] of [...byCode].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(5)}  ${code}`);
    console.log(`         ${examples.get(code)}`);
  }
}

process.exit(withErrors === 0 ? 0 : 1);
