// Drives the packaged language server over stdio with a real LSP handshake.
// This is the one path unit tests cannot cover, since it exercises the bundled
// dist/server.js exactly as VS Code launches it.
//
//   node tools/smoke-server.mjs

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = spawn(process.execPath, [path.join(root, 'dist/server.js'), '--stdio'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

server.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));

let buffer = Buffer.alloc(0);
const pending = new Map();
const notifications = [];
let nextId = 1;

server.stdout.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString('ascii');
    const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1]);
    if (!Number.isFinite(length) || buffer.length < headerEnd + 4 + length) return;
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
    buffer = buffer.subarray(headerEnd + 4 + length);
    const message = JSON.parse(body);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    } else if (message.method) {
      notifications.push(message);
    }
  }
});

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  server.stdin.write(body);
}

function request(method, params) {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`${method} timed out`));
    }, 20000);
  });
}

const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const failures = [];
function check(name, condition, detail = '') {
  const status = condition ? 'ok  ' : 'FAIL';
  console.log(`${status} ${name}${detail && !condition ? ` — ${detail}` : ''}`);
  if (!condition) failures.push(name);
}

const SOURCE = `// smoke test fixture
DirectorOptions <-
{
	CommonLimit = 30
	MaxSpecials = 4
}

/** @type {CTerrorPlayer} */
local tracked = null;

function OnGameEvent_player_death(params)
{
	local victim = GetPlayerFromUserID(params.userid);
	if (victim == null)
		return;

	ClientPrint(null, HUD_PRINTTALK, "down!");
	tracked = victim;
}

function Helper(a, b)
{
	local unusedLocal = 1;
	return a + b;
}

Helper(1);
__CollectEventCallbacks(this, "OnGameEvent_", "GameEventCallbacks", RegisterScriptGameEventListener);
`;

const uri = pathToFileURL(path.join(root, 'smoke.nut')).toString();

try {
  const init = await request('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(root).toString(),
    capabilities: { textDocument: { completion: { completionItem: { snippetSupport: true } } } },
    workspaceFolders: [{ uri: pathToFileURL(root).toString(), name: 'l4d2' }],
  });
  check('initialize returns capabilities', Boolean(init?.capabilities?.completionProvider));
  check('semantic tokens legend is advertised', (init.capabilities.semanticTokensProvider?.legend?.tokenTypes?.length ?? 0) > 5);
  notify('initialized', {});

  notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'l4d2-vscript', version: 1, text: SOURCE },
  });
  await wait(1500);

  const published = notifications.filter((n) => n.method === 'textDocument/publishDiagnostics');
  const diagnostics = published.at(-1)?.params.diagnostics ?? [];
  const codes = diagnostics.map((d) => d.code);
  check('diagnostics are published', published.length > 0);
  check('no syntax errors in valid source', !diagnostics.some((d) => d.severity === 1), JSON.stringify(diagnostics.slice(0, 3)));
  check('unused local is reported', codes.includes('unused-local'), codes.join(','));
  check('argument count is checked', codes.includes('argument-count'), codes.join(','));

  const line = SOURCE.split('\n').findIndex((l) => l.includes('ClientPrint'));
  const hover = await request('textDocument/hover', {
    textDocument: { uri },
    position: { line, character: 3 },
  });
  check('hover returns engine documentation', /ClientPrint/.test(hover?.contents?.value ?? ''));

  const completion = await request('textDocument/completion', {
    textDocument: { uri },
    position: { line: 3, character: 4 },
  });
  const items = Array.isArray(completion) ? completion : (completion?.items ?? []);
  check('completion returns DirectorOptions keys', items.some((i) => i.label === 'CommonLimit'), `${items.length} items`);

  const signature = await request('textDocument/signatureHelp', {
    textDocument: { uri },
    position: { line, character: SOURCE.split('\n')[line].indexOf('null,') + 5 },
  });
  check('signature help resolves', (signature?.signatures?.length ?? 0) > 0);

  const symbols = await request('textDocument/documentSymbol', { textDocument: { uri } });
  check(
    'document symbols include the declarations',
    symbols?.some((s) => s.name === 'OnGameEvent_player_death') && symbols?.some((s) => s.name === 'Helper'),
    JSON.stringify(symbols?.map((s) => s.name)),
  );

  const tokens = await request('textDocument/semanticTokens/full', { textDocument: { uri } });
  check('semantic tokens are returned', (tokens?.data?.length ?? 0) > 0 && tokens.data.length % 5 === 0);

  const stats = await request('l4d2VScript/apiStats', {});
  check('api stats are reachable', (stats?.globals ?? 0) > 200, JSON.stringify(stats));
  console.log(`\nengine API: ${JSON.stringify(stats)}`);

  await request('shutdown', null);
  notify('exit', null);
} catch (error) {
  console.error(`\nsmoke test threw: ${error.stack}`);
  failures.push('exception');
} finally {
  await wait(300);
  server.kill();
}

console.log(`\n${failures.length === 0 ? 'all checks passed' : `${failures.length} check(s) failed: ${failures.join(', ')}`}`);
process.exit(failures.length === 0 ? 0 : 1);
