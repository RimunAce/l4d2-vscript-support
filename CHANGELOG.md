# Changelog

## 0.1.0

First release.

- Language server for Left 4 Dead 2 VScript written against Squirrel 3.0.4, the
  interpreter the game embeds.
- Engine API generated from the Valve Developer Community wiki: 225 global
  functions, 32 classes with 449 methods, 148 `DirectorOptions` keys, 166
  `DirectorScript` constants, 333 game events and 594 entity classnames.
- Completion, hover, signature help, go to definition, find references, rename,
  document and workspace symbols, semantic tokens, inlay hints, folding,
  selection ranges, document links for `IncludeScript`, and quick fixes.
- Diagnostics: syntax errors, unused locals and parameters, unreachable code,
  duplicate case labels and parameters, unresolved identifiers, argument counts,
  and use of engine functions the wiki documents as non-functional.
- Branch-awareness checks for code ported from other Source games:
  `EntFireByHandle`, the `Constants.*` namespace, `vargc` and
  `__KeyValueFromFloat` are all flagged, since none of them exist in L4D2 and
  the in-game failure is a silent script abort.
- `\u` and `\U` string escapes are flagged: they postdate Squirrel 3.0.4, so
  L4D2 reads them as a literal `u`.
- Syntax highlighting and snippets for mode scripts, map scripts, director
  options, game event hooks, and entity manipulation.
