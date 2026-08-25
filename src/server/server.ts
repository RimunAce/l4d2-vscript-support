/** L4D2 VScript language server entry point. */

import {
  CodeActionKind,
  createConnection,
  Diagnostic,
  DiagnosticSeverity,
  DidChangeConfigurationNotification,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  type CodeAction,
  type CompletionItem,
  type Connection,
  type InitializeResult,
  type Range,
  type TextEdit,
  type WorkspaceSymbol,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI } from 'vscode-uri';
import * as apiData from './api';
import { DEFAULT_WORKSPACE_SETTINGS, Store, type WorkspaceSettings } from './store';
import type { Analysis } from './analyzer';
import {
  complete,
  identifierPrefix,
  memberAccessTarget,
  scriptPathCompletions,
  userMemberCompletions,
  workspaceCompletions,
} from './features/completion';
import { hover } from './features/hover';
import { signatureHelp } from './features/signature';
import { TOKEN_MODIFIERS, TOKEN_TYPES, semanticTokens } from './features/tokens';
import {
  definitionLocations,
  documentHighlights,
  documentSymbols,
  foldingRanges,
  includeSpans,
  inlayHints,
  prepareRename,
  referenceLocations,
  renameEdits,
  selectionRanges,
  symbolKindFor,
} from './features/navigation';
import { contextAt } from './context';

const connection: Connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const store = new Store();

let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;

connection.onInitialize((params): InitializeResult => {
  hasConfigurationCapability = Boolean(params.capabilities.workspace?.configuration);
  hasWorkspaceFolderCapability = Boolean(params.capabilities.workspace?.workspaceFolders);
  const folders = params.workspaceFolders ?? [];
  store.setWorkspaceFolders(
    folders.length ? folders.map((folder) => folder.uri) : params.rootUri ? [params.rootUri] : [],
  );

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        resolveProvider: false,
        triggerCharacters: ['.', ':', '"', '/', '_'],
      },
      hoverProvider: true,
      signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [','] },
      definitionProvider: true,
      typeDefinitionProvider: true,
      referencesProvider: true,
      documentHighlightProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      renameProvider: { prepareProvider: true },
      foldingRangeProvider: true,
      selectionRangeProvider: true,
      documentLinkProvider: { resolveProvider: false },
      inlayHintProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
      semanticTokensProvider: {
        legend: { tokenTypes: [...TOKEN_TYPES], tokenModifiers: [...TOKEN_MODIFIERS] },
        full: true,
      },
      workspace: {
        workspaceFolders: { supported: true, changeNotifications: true },
      },
    },
    serverInfo: { name: 'L4D2 VScript Language Server', version: '0.1.0' },
  };
});

connection.onInitialized(async () => {
  if (hasConfigurationCapability) {
    try {
      await connection.client.register(DidChangeConfigurationNotification.type, undefined);
    } catch {
      // The client declined dynamic registration; settings stay at their defaults.
    }
  }
  if (hasWorkspaceFolderCapability) {
    connection.workspace.onDidChangeWorkspaceFolders((event) => {
      const folders = new Set(store.getWorkspaceFolders());
      for (const removed of event.removed) folders.delete(removed.uri);
      for (const added of event.added) folders.add(added.uri);
      store.setWorkspaceFolders([...folders]);
      void rescan();
    });
  }

  await refreshSettings();
  void rescan();
});

async function rescan() {
  try {
    const count = await store.scanWorkspace();
    connection.console.log(`L4D2 VScript: indexed ${count} script file${count === 1 ? '' : 's'}.`);
  } catch (error) {
    connection.console.error(`L4D2 VScript: workspace scan failed: ${String(error)}`);
  }
  for (const document of documents.all()) validate(document);
}

async function refreshSettings() {
  if (!hasConfigurationCapability) return;
  try {
    const raw = (await connection.workspace.getConfiguration('l4d2VScript')) as Record<string, unknown> | undefined;
    store.settings = mergeSettings(raw);
  } catch {
    store.settings = DEFAULT_WORKSPACE_SETTINGS;
  }
}

function mergeSettings(raw: Record<string, unknown> | undefined): WorkspaceSettings {
  const get = <T>(path: string, fallback: T): T => {
    const value = path.split('.').reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], raw);
    return (value as T) ?? fallback;
  };
  return {
    enable: get('diagnostics.enable', true),
    unusedLocals: get('diagnostics.unusedLocals', true),
    unreachableCode: get('diagnostics.unreachableCode', true),
    undefinedGlobals: get('diagnostics.undefinedGlobals', true),
    argumentCount: get('diagnostics.argumentCount', true),
    deprecatedAndBuggy: get('diagnostics.deprecatedAndBuggy', true),
    scriptRoots: get('workspace.scriptRoots', DEFAULT_WORKSPACE_SETTINGS.scriptRoots),
    maxFiles: get('workspace.maxFiles', DEFAULT_WORKSPACE_SETTINGS.maxFiles),
  };
}

let inlayHintSettings = { parameterNames: true, parameterTypes: false };
let stringLiteralCompletion = true;

connection.onDidChangeConfiguration(async () => {
  await refreshSettings();
  try {
    const raw = (await connection.workspace.getConfiguration('l4d2VScript')) as Record<string, unknown> | undefined;
    const hints = raw?.inlayHints as Record<string, boolean> | undefined;
    inlayHintSettings = {
      parameterNames: hints?.parameterNames ?? true,
      parameterTypes: hints?.parameterTypes ?? false,
    };
    const completion = raw?.completion as Record<string, boolean> | undefined;
    stringLiteralCompletion = completion?.stringLiterals ?? true;
  } catch {
    // keep the previous values
  }
  for (const document of documents.all()) validate(document);
});

// --- Document lifecycle -----------------------------------------------------

documents.onDidOpen((event) => validate(event.document));
documents.onDidChangeContent((event) => validate(event.document));
documents.onDidClose((event) => {
  store.close(event.document.uri);
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
});

const DIAGNOSTIC_SOURCE = 'l4d2-vscript';

function validate(document: TextDocument) {
  const analysis = store.update(document);
  if (!store.settings.enable) {
    connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
    return;
  }
  const diagnostics: Diagnostic[] = analysis.diagnostics.map((d) => ({
    range: { start: document.positionAt(d.start), end: document.positionAt(d.end) },
    message: d.message,
    severity: d.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
    source: DIAGNOSTIC_SOURCE,
    code: d.code,
    tags: UNNECESSARY_CODES.has(d.code) ? [1] : DEPRECATED_CODES.has(d.code) ? [2] : undefined,
  }));
  connection.sendDiagnostics({ uri: document.uri, diagnostics: diagnostics.slice(0, 1000) });
}

const UNNECESSARY_CODES = new Set(['unused-local', 'unused-parameter', 'unreachable-code']);
const DEPRECATED_CODES = new Set(['broken-engine-function', 'deprecated-engine-function']);

function analysisFor(uri: string): { document: TextDocument; analysis: Analysis } | undefined {
  const document = documents.get(uri);
  if (!document) return undefined;
  const analysis = store.get(uri) ?? store.update(document);
  return { document, analysis };
}

// --- Language features ------------------------------------------------------

connection.onCompletion((params) => {
  const found = analysisFor(params.textDocument.uri);
  if (!found) return [];
  const { document, analysis } = found;
  const offset = document.offsetAt(params.position);
  const text = document.getText();
  const items: CompletionItem[] = complete(document, analysis, params.position, {
    stringLiterals: stringLiteralCompletion,
  });

  const context = contextAt(analysis, offset);
  const prefix = identifierPrefix(text, offset);
  const replaceRange: Range = { start: document.positionAt(offset - prefix.length), end: params.position };

  // Script paths inside IncludeScript("...").
  if (context.string && stringLiteralCompletion) {
    const call = context.call;
    if (call && (call.memberName === 'IncludeScript' || call.memberName === 'DoIncludeScript') && call.argumentIndex === 0) {
      const range: Range = {
        start: document.positionAt(context.string.contentStart),
        end: document.positionAt(context.string.contentEnd),
      };
      items.push(...scriptPathCompletions(store.indexedUris(), store.settings.scriptRoots, range));
    }
    return items;
  }

  const memberTarget = memberAccessTarget(analysis, text, offset, prefix);
  if (memberTarget && !memberTarget.isRoot) {
    items.push(...userMemberCompletions(analysis, memberTarget.type, replaceRange));
    return items;
  }

  items.push(...workspaceCompletions(store.globalSymbols(), params.textDocument.uri));
  return items;
});

connection.onHover((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? hover(found.document, found.analysis, params.position) : null;
});

connection.onSignatureHelp((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? signatureHelp(found.document, found.analysis, params.position) : null;
});

connection.onDefinition(async (params) => {
  const found = analysisFor(params.textDocument.uri);
  if (!found) return [];
  const local = definitionLocations(found.document, found.analysis, params.position);
  if (local.length) return local;

  // Fall back to a workspace-wide global with the same name.
  const offset = found.document.offsetAt(params.position);
  const context = contextAt(found.analysis, offset);
  const name = context.identifier?.name;
  if (!name) return [];

  const global = store.findGlobal(name);
  if (!global || global.uri === params.textDocument.uri) return [];
  const target = await store.loadAnalysis(global.uri);
  const symbol = target?.globalSymbols.find((s) => s.name === name) ?? global.symbol;
  const text = documents.get(global.uri)?.getText() ?? (await readText(global.uri));
  if (text === undefined) return [];
  const virtual = TextDocument.create(global.uri, 'l4d2-vscript', 0, text);
  return [
    {
      uri: global.uri,
      range: {
        start: virtual.positionAt(symbol.selection.start),
        end: virtual.positionAt(symbol.selection.end),
      },
    },
  ];
});

connection.onTypeDefinition((params) => {
  const found = analysisFor(params.textDocument.uri);
  if (!found) return [];
  const offset = found.document.offsetAt(params.position);
  const context = contextAt(found.analysis, offset);
  const name = context.identifier?.name;
  if (!name) return [];
  const symbol = found.analysis.allSymbols.find((s) => s.name === name);
  const typeName = symbol?.type;
  if (!typeName) return [];
  const declaration = found.analysis.allSymbols.find((s) => s.name === typeName && s.kind === 'class');
  if (!declaration) return [];
  return [
    {
      uri: params.textDocument.uri,
      range: {
        start: found.document.positionAt(declaration.selection.start),
        end: found.document.positionAt(declaration.selection.end),
      },
    },
  ];
});

connection.onReferences((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found
    ? referenceLocations(found.document, found.analysis, params.position, params.context.includeDeclaration)
    : [];
});

connection.onDocumentHighlight((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? documentHighlights(found.document, found.analysis, params.position) : [];
});

connection.onDocumentSymbol((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? documentSymbols(found.document, found.analysis) : [];
});

connection.onWorkspaceSymbol((params) => {
  const query = params.query.toLowerCase();
  const results: WorkspaceSymbol[] = [];
  for (const { uri, symbol } of store.globalSymbols()) {
    if (!symbol.name) continue;
    if (query && !symbol.name.toLowerCase().includes(query)) continue;
    results.push({
      name: symbol.name,
      kind: symbolKindFor(symbol),
      location: { uri },
      containerName: symbol.container,
    });
    if (results.length >= 500) break;
  }
  return results;
});

connection.onPrepareRename((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? prepareRename(found.document, found.analysis, params.position) : null;
});

connection.onRenameRequest((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? renameEdits(found.document, found.analysis, params.position, params.newName) : null;
});

connection.onFoldingRanges((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? foldingRanges(found.document, found.analysis) : [];
});

connection.onSelectionRanges((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? selectionRanges(found.document, found.analysis, params.positions) : [];
});

connection.languages.inlayHint.on((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? inlayHints(found.document, found.analysis, params.range, inlayHintSettings) : [];
});

connection.languages.semanticTokens.on((params) => {
  const found = analysisFor(params.textDocument.uri);
  return found ? semanticTokens(found.document, found.analysis) : { data: [] };
});

connection.onDocumentLinks(async (params) => {
  const found = analysisFor(params.textDocument.uri);
  if (!found) return [];
  const links = [];
  for (const include of includeSpans(found.document, found.analysis)) {
    const target = await store.resolveInclude(params.textDocument.uri, include.path);
    links.push({
      range: include.range,
      target,
      tooltip: target ? undefined : `Could not resolve '${include.path}' under any configured script root.`,
    });
  }
  return links;
});

connection.onCodeAction((params) => {
  const found = analysisFor(params.textDocument.uri);
  if (!found) return [];
  const actions: CodeAction[] = [];

  for (const diagnostic of params.context.diagnostics) {
    if (diagnostic.source !== DIAGNOSTIC_SOURCE) continue;

    if (diagnostic.code === 'unused-local' || diagnostic.code === 'unused-parameter') {
      const name = /'([^']+)'/.exec(diagnostic.message)?.[1];
      if (!name) continue;
      const edit: TextEdit = { range: diagnostic.range, newText: `_${name}` };
      actions.push({
        title: `Prefix '${name}' with '_' to mark it intentionally unused`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: { changes: { [params.textDocument.uri]: [edit] } },
      });
    }

    if (diagnostic.code === 'local-newslot') {
      actions.push({
        title: "Replace '<-' with '='",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: { changes: { [params.textDocument.uri]: [{ range: diagnostic.range, newText: '=' }] } },
      });
    }

    if (diagnostic.code === 'table-newslot') {
      actions.push({
        title: "Replace '<-' with '='",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: { changes: { [params.textDocument.uri]: [{ range: diagnostic.range, newText: '=' }] } },
      });
    }

    if (diagnostic.code === 'undefined-symbol') {
      const name = /'([^']+)'/.exec(diagnostic.message)?.[1];
      if (!name) continue;
      const suggestion = closestKnownName(name);
      if (suggestion) {
        actions.push({
          title: `Change spelling to '${suggestion}'`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          edit: { changes: { [params.textDocument.uri]: [{ range: diagnostic.range, newText: suggestion }] } },
        });
      }
      actions.push({
        title: `Declare '${name}' as a global slot`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [params.textDocument.uri]: [
              { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: `${name} <- null\n` },
            ],
          },
        },
      });
    }
  }

  return actions;
});

connection.onRequest('l4d2VScript/apiStats', () => ({
  ...apiData.stats,
  indexedFiles: store.indexedUris().length,
  source: apiData.meta.source,
  generated: apiData.meta.generated,
}));

function closestKnownName(name: string): string | undefined {
  const lower = name.toLowerCase();
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(name.length / 3));
  const consider = (candidate: string) => {
    if (Math.abs(candidate.length - name.length) > bestDistance) return;
    const distance = editDistance(lower, candidate.toLowerCase(), bestDistance);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  };
  for (const key of apiData.globals.keys()) consider(key);
  for (const key of apiData.globalValues.keys()) consider(key);
  for (const key of apiData.classes.keys()) consider(key);
  for (const key of apiData.enumMembers.keys()) consider(key);
  return best;
}

function editDistance(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  const previous = new Array<number>(b.length + 1);
  const current = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    let rowMin = current[0];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
      rowMin = Math.min(rowMin, current[j]);
    }
    if (rowMin > limit) return limit + 1;
    for (let j = 0; j <= b.length; j++) previous[j] = current[j];
  }
  return previous[b.length];
}

async function readText(uri: string): Promise<string | undefined> {
  try {
    const { promises: fs } = await import('node:fs');
    return await fs.readFile(URI.parse(uri).fsPath, 'utf8');
  } catch {
    return undefined;
  }
}

documents.listen(connection);
connection.listen();
