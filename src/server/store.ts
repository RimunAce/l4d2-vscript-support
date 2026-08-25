/**
 * Document store: keeps parse trees and analyses for open documents, indexes
 * the rest of the workspace for cross-file symbols, and resolves
 * `IncludeScript` paths.
 */

import { promises as fs } from 'node:fs';
import * as nodePath from 'node:path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI, Utils } from 'vscode-uri';
import * as api from './api';
import { analyze, type Analysis, type AnalysisSettings, type Arity, type Sym } from './analyzer';
import { parse } from './parser';

export interface WorkspaceSettings extends AnalysisSettings {
  enable: boolean;
  scriptRoots: string[];
  maxFiles: number;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  enable: true,
  unusedLocals: true,
  unreachableCode: true,
  undefinedGlobals: true,
  argumentCount: true,
  deprecatedAndBuggy: true,
  scriptRoots: ['scripts/vscripts'],
  maxFiles: 3000,
};

const SCRIPT_EXTENSIONS = ['.nut', '.gnut'];
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '.vscode', 'out', 'dist', 'bin', 'obj', '.svn', '.hg']);

export interface IndexedFile {
  uri: string;
  /** Symbols this file publishes into the root table. */
  globals: Sym[];
  /**
   * Names of class methods and table slots declared in this file. Squirrel
   * resolves free identifiers inside member closures through the owning table,
   * so these count as "defined somewhere" for diagnostics.
   */
  memberNames: string[];
  version: number;
}

export class Store {
  private readonly analyses = new Map<string, Analysis>();
  private readonly documents = new Map<string, TextDocument>();
  private readonly index = new Map<string, IndexedFile>();
  private workspaceFolders: string[] = [];

  settings: WorkspaceSettings = DEFAULT_WORKSPACE_SETTINGS;

  setWorkspaceFolders(folders: string[]) {
    this.workspaceFolders = folders;
  }

  getWorkspaceFolders(): readonly string[] {
    return this.workspaceFolders;
  }

  get(uri: string): Analysis | undefined {
    return this.analyses.get(uri);
  }

  getDocument(uri: string): TextDocument | undefined {
    return this.documents.get(uri);
  }

  openDocuments(): TextDocument[] {
    return [...this.documents.values()];
  }

  indexedUris(): string[] {
    return [...this.index.keys()];
  }

  /** Re-parse and re-analyze a document, refreshing its contribution to the index. */
  update(document: TextDocument): Analysis {
    this.documents.set(document.uri, document);
    const result = this.reanalyze(document);
    this.index.set(document.uri, {
      uri: document.uri,
      globals: result.globalSymbols,
      memberNames: memberNamesOf(result),
      version: document.version,
    });
    return result;
  }

  /** Recompute an analysis without touching the stored document text. */
  reanalyze(document: TextDocument): Analysis {
    const parsed = parse(document.getText());
    const result = analyze(
      document.uri,
      parsed,
      this.settings,
      this.externalGlobalNames(document.uri),
      this.externalFunctionArities(document.uri),
    );
    this.analyses.set(document.uri, result);
    return result;
  }

  /**
   * Parameter counts for functions other files publish globally. Only names
   * with a single consistent signature are included, so an ambiguous name
   * never produces a wrong warning.
   */
  externalFunctionArities(exceptUri?: string): Map<string, Arity> {
    const candidates = new Map<string, Arity | null>();
    for (const [uri, file] of this.index) {
      if (uri === exceptUri) continue;
      for (const symbol of file.globals) {
        if (!symbol.params) continue;
        // A name the engine also defines is ambiguous at run time; skip it.
        if (api.globals.has(symbol.name)) continue;
        const arity: Arity = {
          min: symbol.params.filter((p) => !p.optional).length,
          max: symbol.params.some((p) => p.name === 'vargv') ? Infinity : symbol.params.length,
        };
        const existing = candidates.get(symbol.name);
        if (existing === undefined) candidates.set(symbol.name, arity);
        else if (existing === null || existing.min !== arity.min || existing.max !== arity.max) {
          candidates.set(symbol.name, null);
        }
      }
    }
    const out = new Map<string, Arity>();
    for (const [name, arity] of candidates) if (arity) out.set(name, arity);
    return out;
  }

  close(uri: string) {
    this.documents.delete(uri);
    this.analyses.delete(uri);
  }

  remove(uri: string) {
    this.close(uri);
    this.index.delete(uri);
  }

  /** Names published by every *other* indexed file, plus all known member names. */
  externalGlobalNames(exceptUri?: string): Set<string> {
    const names = new Set<string>();
    for (const [uri, file] of this.index) {
      if (uri === exceptUri) continue;
      for (const sym of file.globals) names.add(sym.name);
      for (const name of file.memberNames) names.add(name);
    }
    return names;
  }

  /** Every global symbol in the workspace, for go-to-definition and completion. */
  globalSymbols(): { uri: string; symbol: Sym }[] {
    const out: { uri: string; symbol: Sym }[] = [];
    for (const [uri, file] of this.index) {
      for (const symbol of file.globals) out.push({ uri, symbol });
    }
    return out;
  }

  findGlobal(name: string): { uri: string; symbol: Sym } | undefined {
    for (const [uri, file] of this.index) {
      const symbol = file.globals.find((s) => s.name === name);
      if (symbol) return { uri, symbol };
    }
    return undefined;
  }

  // --- Workspace scanning ---------------------------------------------------

  /** Walk the workspace folders and index every script file we find. */
  async scanWorkspace(onProgress?: (indexed: number) => void): Promise<number> {
    let indexed = 0;
    for (const folder of this.workspaceFolders) {
      const root = URI.parse(folder).fsPath;
      for await (const file of walk(root, this.settings.maxFiles - indexed)) {
        if (indexed >= this.settings.maxFiles) break;
        const uri = URI.file(file).toString();
        if (this.documents.has(uri)) continue;
        try {
          const text = await fs.readFile(file, 'utf8');
          this.indexText(uri, text);
          indexed++;
          if (onProgress && indexed % 100 === 0) onProgress(indexed);
        } catch {
          // Unreadable files are skipped; they will be picked up on open.
        }
      }
    }
    onProgress?.(indexed);
    return indexed;
  }

  /** Index a file we do not have open: keep only its published names. */
  indexText(uri: string, text: string) {
    const parsed = parse(text);
    const result = analyze(uri, parsed, { ...this.settings, undefinedGlobals: false });
    this.index.set(uri, { uri, globals: result.globalSymbols, memberNames: memberNamesOf(result), version: -1 });
  }

  /** Load and analyze a file that is not open, without adding it to the open set. */
  async loadAnalysis(uri: string): Promise<Analysis | undefined> {
    const existing = this.analyses.get(uri);
    if (existing) return existing;
    try {
      const text = await fs.readFile(URI.parse(uri).fsPath, 'utf8');
      const result = analyze(uri, parse(text), { ...this.settings, undefinedGlobals: false });
      this.analyses.set(uri, result);
      return result;
    } catch {
      return undefined;
    }
  }

  // --- Include resolution ---------------------------------------------------

  /**
   * `IncludeScript("foo/bar")` resolves relative to a `scripts/vscripts` root.
   * The `.nut` extension is implicit in game and optional in source.
   */
  async resolveInclude(fromUri: string, includePath: string): Promise<string | undefined> {
    const normalized = includePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const candidates = new Set<string>();
    const withExtension = /\.(nut|gnut|nuc)$/i.test(normalized) ? [normalized] : SCRIPT_EXTENSIONS.map((ext) => normalized + ext);

    const fromDir = Utils.dirname(URI.parse(fromUri));

    for (const folder of [...this.workspaceFolders]) {
      const folderUri = URI.parse(folder);
      for (const root of this.settings.scriptRoots) {
        for (const name of withExtension) {
          candidates.add(Utils.joinPath(folderUri, ...root.split('/'), ...name.split('/')).toString());
        }
      }
      for (const name of withExtension) {
        candidates.add(Utils.joinPath(folderUri, ...name.split('/')).toString());
      }
    }

    // Also try relative to the including file, which is handy for loose projects.
    for (const name of withExtension) {
      candidates.add(Utils.joinPath(fromDir, ...name.split('/')).toString());
    }

    for (const candidate of candidates) {
      if (this.documents.has(candidate) || this.index.has(candidate)) return candidate;
    }
    for (const candidate of candidates) {
      try {
        const stat = await fs.stat(URI.parse(candidate).fsPath);
        if (stat.isFile()) return candidate;
      } catch {
        // try the next candidate
      }
    }

    // Last resort: match on filename across the index, which covers projects
    // whose script root is not configured.
    const base = nodePath.basename(normalized).toLowerCase();
    const baseWithExt = /\.\w+$/.test(base) ? base : `${base}.nut`;
    for (const uri of this.index.keys()) {
      if (uri.toLowerCase().endsWith(`/${baseWithExt}`)) return uri;
    }
    return undefined;
  }
}

function memberNamesOf(analysis: { allSymbols: Sym[] }): string[] {
  const names = new Set<string>();
  for (const symbol of analysis.allSymbols) {
    if (symbol.container && symbol.name) names.add(symbol.name);
  }
  return [...names];
}

async function* walk(directory: string, budget: number): AsyncGenerator<string> {
  if (budget <= 0) return;
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  let remaining = budget;
  for (const entry of entries) {
    if (remaining <= 0) return;
    const full = nodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      for await (const file of walk(full, remaining)) {
        yield file;
        remaining--;
        if (remaining <= 0) return;
      }
    } else if (entry.isFile() && SCRIPT_EXTENSIONS.includes(nodePath.extname(entry.name).toLowerCase())) {
      yield full;
      remaining--;
    }
  }
}
