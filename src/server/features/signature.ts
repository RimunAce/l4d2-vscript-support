import {
  MarkupKind,
  type ParameterInformation,
  type Position,
  type SignatureHelp,
  type SignatureInformation,
} from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import * as api from '../api';
import type { Analysis, ParamInfo, Sym } from '../analyzer';
import { contextAt } from '../context';
import { stripDocTags } from '../markdown';

export function signatureHelp(document: TextDocument, analysis: Analysis, position: Position): SignatureHelp | null {
  const offset = document.offsetAt(position);
  const context = contextAt(analysis, offset);
  const call = context.call;
  if (!call) return null;

  const signatures: SignatureInformation[] = [];

  if (call.receiverType) {
    const method = api.findMethod(call.receiverType, call.memberName);
    if (method) signatures.push(...engineSignatures(method.fn, `${method.owner.name}.`));
    const delegate = api.delegateForType(call.receiverType)?.get(call.memberName);
    if (delegate && !signatures.length) signatures.push(...engineSignatures(delegate, `${call.receiverType}.`));
    const userMember = analysis.allSymbols.find((s) => s.container === call.receiverType && s.name === call.memberName);
    if (userMember?.params && !signatures.length) signatures.push(symbolSignature(userMember));
  } else {
    const local = findLocalCallable(analysis, call.memberName, offset);
    if (local?.params) signatures.push(symbolSignature(local));
    const global = api.globals.get(call.memberName);
    if (global) signatures.push(...engineSignatures(global));
    const cls = api.classes.get(call.memberName);
    if (cls) {
      const constructorLike = cls.methods.find((m) => m.name === 'constructor');
      if (constructorLike) signatures.push(...engineSignatures(constructorLike, `${cls.name}.`));
    }
  }

  if (!signatures.length) return null;

  // Prefer the overload that can accept the current argument count.
  let activeSignature = 0;
  for (let i = 0; i < signatures.length; i++) {
    const count = signatures[i].parameters?.length ?? 0;
    if (call.argumentIndex < count) {
      activeSignature = i;
      break;
    }
  }

  return {
    signatures,
    activeSignature,
    activeParameter: Math.min(call.argumentIndex, Math.max(0, (signatures[activeSignature].parameters?.length ?? 1) - 1)),
  };
}

function engineSignatures(fn: api.ApiFunction, prefix = ''): SignatureInformation[] {
  const variants = [{ returnType: fn.returnType, params: fn.params, signature: fn.signature }, ...(fn.overloads ?? [])];
  return variants.map((variant) => ({
    label: `${prefix}${variant.signature}`,
    documentation: fn.documentation
      ? { kind: MarkupKind.Markdown, value: fn.documentation }
      : undefined,
    parameters: variant.params.map<ParameterInformation>((param) => ({
      label: api.formatParam(param),
      documentation: param.default ? `Defaults to \`${param.default}\`.` : undefined,
    })),
  }));
}

function symbolSignature(symbol: Sym): SignatureInformation {
  const params = symbol.params ?? [];
  return {
    label: `${symbol.name}(${params.map(labelForParam).join(', ')})${symbol.returnType ? ` -> ${symbol.returnType}` : ''}`,
    documentation: symbol.doc ? { kind: MarkupKind.Markdown, value: stripDocTags(symbol.doc) } : undefined,
    parameters: params.map<ParameterInformation>((param) => ({
      label: labelForParam(param),
      documentation: param.doc,
    })),
  };
}

function labelForParam(param: ParamInfo): string {
  const base = param.type !== 'any' ? `${param.type} ${param.name}` : param.name;
  return param.optional ? `${base}?` : base;
}

function findLocalCallable(analysis: Analysis, name: string, offset: number): Sym | undefined {
  let best: Sym | undefined;
  for (const symbol of analysis.allSymbols) {
    if (symbol.name !== name || !symbol.params) continue;
    if (!best) best = symbol;
    // Prefer a declaration whose scope contains the call site.
    if (offset >= symbol.scope.range.start && offset <= symbol.scope.range.end) return symbol;
  }
  return best;
}
