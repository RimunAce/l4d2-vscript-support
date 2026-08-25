/**
 * Read-only view over the generated L4D2 engine API and the Squirrel standard
 * library, with the lookup tables the language features need.
 */

import engineApi from '../data/engine-api.json';
import l4d2Data from '../data/l4d2-data.json';
import builtins from '../data/squirrel-builtins.json';

export interface ApiParam {
  name: string;
  type: string;
  optional?: boolean;
  variadic?: boolean;
  default?: string;
}

export interface ApiFunction {
  name: string;
  returnType: string;
  params: ApiParam[];
  signature: string;
  overloads?: { returnType: string; params: ApiParam[]; signature: string }[];
  documentation?: string;
  category?: string;
  buggy?: boolean;
  broken?: boolean;
  deprecated?: boolean;
}

export interface ApiValue {
  name: string;
  type: string;
  documentation?: string;
  value?: string;
  fields?: { name: string; value: string }[];
}

export interface ApiClass {
  name: string;
  extends?: string;
  description?: string;
  methods: ApiFunction[];
  members: ApiValue[];
  hooks: ApiFunction[];
  operations: { operator: string; documentation?: string }[];
}

export interface ApiHook extends ApiFunction {
  scope: string;
}

export interface DirectorOption {
  name: string;
  type: string;
  default?: string;
  category: string;
  documentation?: string;
}

export interface EnumMember {
  name: string;
  value: string;
  subgroup?: string;
  note?: string;
  group: string;
}

export interface GameEventField {
  name: string;
  type: string;
  documentation?: string;
}

export interface GameEvent {
  name: string;
  documentation?: string;
  fields: GameEventField[];
}

export interface EntityClass {
  name: string;
  section: string;
  url: string;
}

const api = engineApi as unknown as {
  meta: Record<string, string>;
  instances: ApiValue[];
  scopes: ApiValue[];
  variables: ApiValue[];
  constants: ApiValue[];
  classes: Record<string, ApiClass>;
  globals: ApiFunction[];
  hooks: ApiHook[];
};

const data = l4d2Data as unknown as {
  meta: Record<string, unknown>;
  directorOptions: DirectorOption[];
  enums: { group: string; members: Omit<EnumMember, 'group'>[] }[];
  hudKeys: string[];
  gameEvents: GameEvent[];
  entities: EntityClass[];
  netProps: string[];
};

const std = builtins as unknown as {
  delegates: Record<string, ApiFunction[]>;
  metamethods: { name: string; signature: string; documentation: string }[];
};

// --- Indexes ----------------------------------------------------------------

export const globals = new Map<string, ApiFunction>(api.globals.map((g) => [g.name, g]));
export const classes = new Map<string, ApiClass>(Object.entries(api.classes));
export const hooks = new Map<string, ApiHook>(api.hooks.map((h) => [h.name, h]));
export const directorOptions = new Map<string, DirectorOption>(data.directorOptions.map((o) => [o.name, o]));
export const gameEvents = new Map<string, GameEvent>(data.gameEvents.map((e) => [e.name, e]));
export const entities = new Map<string, EntityClass>(data.entities.map((e) => [e.name, e]));
export const hudKeys: readonly string[] = data.hudKeys;
export const netProps: readonly string[] = data.netProps;
export const metamethods = std.metamethods;
export const meta = api.meta;

export const enumMembers = new Map<string, EnumMember>();
for (const group of data.enums) {
  for (const member of group.members) enumMembers.set(member.name, { ...member, group: group.group });
}

/** Global values that are not functions: instances, script scopes, variables and constants. */
export const globalValues = new Map<string, ApiValue & { origin: string }>();
for (const [origin, list] of [
  ['instance', api.instances],
  ['scope', api.scopes],
  ['variable', api.variables],
  ['constant', api.constants],
] as const) {
  for (const value of list) globalValues.set(value.name, { ...value, origin });
}

/** Constants exposed through a table, e.g. `SPAWN_FLAGS.SPAWN`. */
export const constantTables = new Map<string, { name: string; value: string }[]>();
for (const constant of api.constants) {
  if (constant.fields?.length) constantTables.set(constant.name, constant.fields);
}

/** Squirrel type name -> the delegate methods available on values of that type. */
export const delegates = new Map<string, Map<string, ApiFunction>>();
for (const [type, list] of Object.entries(std.delegates)) {
  delegates.set(type, new Map(list.map((fn) => [fn.name, { ...fn, signature: formatSignature(fn) }])));
}

// --- Class hierarchy --------------------------------------------------------

export function classChain(name: string): ApiClass[] {
  const chain: ApiClass[] = [];
  const seen = new Set<string>();
  let current = classes.get(name);
  while (current && !seen.has(current.name)) {
    seen.add(current.name);
    chain.push(current);
    current = current.extends ? classes.get(current.extends) : undefined;
  }
  return chain;
}

export function findMethod(className: string, methodName: string): { fn: ApiFunction; owner: ApiClass } | undefined {
  for (const cls of classChain(className)) {
    const fn = cls.methods.find((m) => m.name === methodName) ?? cls.hooks.find((m) => m.name === methodName);
    if (fn) return { fn, owner: cls };
  }
  return undefined;
}

export function findMember(className: string, memberName: string): { value: ApiValue; owner: ApiClass } | undefined {
  for (const cls of classChain(className)) {
    const value = cls.members.find((m) => m.name === memberName);
    if (value) return { value, owner: cls };
  }
  return undefined;
}

/** Every method and member reachable on a class, nearest override winning. */
export function allClassMembers(className: string): { methods: ApiFunction[]; members: ApiValue[] } {
  const methods = new Map<string, ApiFunction>();
  const members = new Map<string, ApiValue>();
  for (const cls of classChain(className)) {
    for (const m of cls.methods) if (!methods.has(m.name)) methods.set(m.name, m);
    for (const m of cls.hooks) if (!methods.has(m.name)) methods.set(m.name, m);
    for (const m of cls.members) if (!members.has(m.name)) members.set(m.name, m);
  }
  return { methods: [...methods.values()], members: [...members.values()] };
}

/** Resolve the class backing a global instance, e.g. `Director` -> `CDirector`. */
export function instanceClass(name: string): ApiClass | undefined {
  const value = globalValues.get(name);
  if (!value) return undefined;
  return classes.get(value.type);
}

// --- Formatting -------------------------------------------------------------

export function formatParam(p: ApiParam): string {
  if (p.variadic) return '...';
  const base = `${p.type} ${p.name}`;
  if (p.default) return `${base} = ${p.default}`;
  return p.optional ? `${base}?` : base;
}

export function formatSignature(fn: { name: string; returnType: string; params: ApiParam[] }): string {
  return `${fn.returnType} ${fn.name}(${fn.params.map(formatParam).join(', ')})`;
}

export function arity(fn: ApiFunction): { min: number; max: number } {
  let min = 0;
  let max = 0;
  for (const p of fn.params) {
    if (p.variadic) return { min, max: Infinity };
    max++;
    if (!p.optional && p.default === undefined) min++;
  }
  return { min, max };
}

/** The most permissive arity across a function and all of its overloads. */
export function overloadArity(fn: ApiFunction): { min: number; max: number } {
  let { min, max } = arity(fn);
  for (const overload of fn.overloads ?? []) {
    const a = arity({ ...fn, ...overload });
    min = Math.min(min, a.min);
    max = Math.max(max, a.max);
  }
  return { min, max };
}

const WIKI_FUNCTIONS = 'https://developer.valvesoftware.com/wiki/Left_4_Dead_2/Scripting/Script_Functions';

export function wikiLinkFor(anchor?: string): string {
  return anchor ? `${WIKI_FUNCTIONS}#${encodeURIComponent(anchor)}` : WIKI_FUNCTIONS;
}

/** Types the engine documents that map onto a Squirrel delegate table. */
export function delegateForType(type: string): Map<string, ApiFunction> | undefined {
  switch (type) {
    case 'string':
      return delegates.get('string');
    case 'array':
      return delegates.get('array');
    case 'table':
      return delegates.get('table');
    case 'int':
      return delegates.get('int');
    case 'float':
      return delegates.get('float');
    case 'bool':
      return delegates.get('bool');
    case 'function':
      return delegates.get('function');
    default:
      return undefined;
  }
}

/** True when `name` is documented anywhere in the engine API. */
export function isKnownGlobal(name: string): boolean {
  return (
    globals.has(name) ||
    globalValues.has(name) ||
    classes.has(name) ||
    enumMembers.has(name) ||
    hooks.has(name) ||
    hudKeys.includes(name)
  );
}

export const stats = {
  globals: globals.size,
  classes: classes.size,
  classMethods: [...classes.values()].reduce((n, c) => n + c.methods.length, 0),
  constants: globalValues.size + enumMembers.size,
  hooks: hooks.size,
  directorOptions: directorOptions.size,
  gameEvents: gameEvents.size,
  entities: entities.size,
};
