# Changelog

All notable changes to CodeWinnow are documented in this file.

## 0.2.0

- Python static import-graph support (`import pkg.mod`, `import pkg.mod as alias`, comma-separated imports, `from pkg.mod import Name`, relative `.` / `..` imports, backslash-continued and parenthesized multiline imports, and `__init__.py` / namespace-package resolution across repo root and `src/`).
- Expanded Python import parsing, including documented PEP 701 nested f-string handling (single- and triple-quoted multiline expressions, `#` comments inside `{...}`, `:=#` format specifiers, adjacent keyword/string literals, and conservative fallback on unclosed/malformed syntax).
- Improved task-aware ranking (`test-intent-match` reasoning, production-seed prioritization, symmetric 1-hop and 2-hop caller out-degree hub dampening, sublinear `sqrt(estTokens)` density scaling, and deterministic `relativePath` tie-breaking).
- Better ignore processing, CLI/config precedence, and privacy exclusions (root-anchored `directorySubtreeIgnore` for `dist/**`, `build/**`, `/dir/**`, and `dir/**`; unanchored `dir`/`dir/`/`**/dir/**` multi-depth matching; CLI `--ignore` > `.codewinnowrc` > default precedence; unbypassable `.git/**`, `node_modules/**`, and mandatory sensitive-path rules; packet-scoped `manifest.security` accounting).
- Manifest schema `1.1.0` and selection algorithm `1.1.0` (backward-compatible with `1.0.0` manifests and optional `ValidatedFile.redactionsByRule` public TypeScript API).
- Expanded validation and regression coverage (`161` automated tests, Git-independent schema compatibility fixture, and instrumented filesystem-read checks).

### Known Limitations

- **Dynamic Python imports:** `__import__()` and `importlib.import_module()` are intentionally ignored and never produce speculative edges.
- **Runtime `sys.path` modifications:** Runtime path manipulation is not evaluated.
- **Wildcard re-exports:** `from mod import *` re-export chains are not expanded.
- **Ambiguous multi-root modules:** Modules resolving to multiple files across repo root and `src/` are skipped conservatively.
- **Non-`src/` monorepo roots:** Arbitrary custom package roots outside repo root and `src/` are not inferred.
- **Maximum supported f-string nesting:** Nesting deeper than `MAX_FSTRING_DEPTH` (`32`) falls back conservatively without throwing or emitting speculative edges.
- **Greedy token-budget packing limitations:** Under tight `--max-output-tokens` budgets, greedy utility-density (`score / sqrt(estTokens)`) packing may omit a large relevant test file if remaining budget falls slightly below its token size.
- **Best-effort secret redaction:** Regex-based content redaction is heuristic and not a substitute for explicit directory exclusions (`--ignore` / `.codewinnowrc`).

## 0.1.0

- Initial public preview of CodeWinnow CLI: deterministic local-first context packing (Markdown/XML), fail-closed `--max-output-tokens` enforcement, `cl100k_base` token & cost estimation, mandatory sensitive-path exclusions, JSON audit manifests (`schemaVersion: "1.0.0"`), and experimental `--task` selection with TypeScript/JavaScript relative import-graph expansion (`algorithmVersion: "1.0.0"`).
