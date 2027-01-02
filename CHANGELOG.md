# Changelog

All notable changes to CodeWinnow are documented in this file.

## 0.3.0 (2027-01-02)

Versions: package `0.3.0`, `algorithmVersion: "1.5.0"`, `schemaVersion: "1.2.0"`.

- **Licence change (MIT → Apache-2.0):** Versions before `0.3.0` remain MIT; `0.3.0` onward is licensed under Apache-2.0 (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).

- **Library / CLI packaging split (`DEF-LIB-IMPORT`):** Separated side-effect-free ESM library entrypoint (`dist/index.mjs` + `dist/index.d.mts`, mapped via `package.json` `exports`) from CLI binary (`dist/cli.mjs`, `bin.codewinnow`), moved `program.parse()` inside `runCli()`, constructed `new Command()` per invocation, and guarded execution via `realpathSync`.
- **Security fixes (B-04, B-05):** Root-confined repository config `manifest` paths against `realpath(targetDir)` (rejecting absolute, `~`, `..` escape, and symlinked targets/ancestors; explicit CLI `--manifest` remains user-controlled), disabled manifest writes during `--dry-run`, added `isSensitivePath` checks on `realpath`-resolved targets in `getFiles` and `readFiles`, and enforced the 10 MB default per-file cap in exported `readFiles` / `readFileInfo`.
- **Manifest schema `1.2.0` & packing observability:** Added `tokenAccounting.contentTokensSum` / `framingOverheadTokens`, separated `exclusionBreakdown`, per-candidate `selection.omissions`, and `monotonic-prefix-fallback` packing (strict `S(B1) ⊆ S(B2)` superset monotonicity is **not** guaranteed across all budget transitions).
- **Java source-level dependency resolution:** Added `java-import` and `java-same-package` resolution across Maven/Gradle source roots. WS5 Phase B held-out audit (`algorithmVersion: "1.4.0"`): `101/101` TP, `0` FP, `0` FN (`16/16` OOS TP; `0` ambiguous diagnostics observed).
- **TypeScript/JS comment & literal stripping (`DEF-TS-COMMENTS`):** Replaced raw-content regex import extraction with a single-pass scanner skipping line/block/JSDoc comments, strings, nested `${}` template literals, and regex literals (Phase B held-out prior to fix: `29` TP, `1` JSDoc FP, `0` FN; `16/16` OOS TP).
- **Python Reliability Slice 1 & `P-H4` (`algorithmVersion: "1.4.1"`):** Added bracket/brace depth tracking, bare `\r` handling, package-over-module precedence, `conftest.py` test classification, default venv/cache ignores, constrained descriptor roots, locality precedence, root-bounded parent `__init__.py` edges (`P-H4` closed; Phase B held-out prior to fix: `62/64` TP, `0` FP, `2` FN; `16/16` OOS TP), and excluded `__init__.py` from out-degree boost normalization at 1-hop and 2-hop.
- **SQL slice 1 — dbt-first resolver (`algorithmVersion: "1.5.0"`):** Added `.sql` admission, `dbt-ref` (`ref`/`source`) and `sql-lineage` (in-repo table/view lineage) resolution with dollar-quote and `E'...'` stripping, special-form `FROM` masking, YAML table-level-only source parsing, `LOCAL`/`GLOBAL` temp and `MATERIALIZED VIEW` handling, `dbt-ref` edge-kind precedence, and narrow dbt source YAML selection eligibility. Across 3 held-out public dbt repositories (`jaffle_shop_duckdb`, `fivetran/dbt_github`, `fivetran/dbt_stripe`; `121` models, `198` expected in-repo dependencies), emitted `133` `dbt-ref` edges at `100%` precision (`133 TP / 0 FP / 65 FN`, `67.2%` recall, `74` abstentions reported separately); misses from conditional Jinja and macro-mediated source loading; budgeted graph-on selection at `4,000` tokens produced `1 PASS / 4 NEUTRAL / 1 HARMFUL` (`stripe-2`: `2/6 → 0/6`, `-0.3333`).
- **WS5 Phase B held-out evaluation findings carried honestly (`docs/ws5-phase-b-report.md`):** `qroot-density` trailed pre-WS5 `sqrt-density` on both unseen stages (pooled `-0.0274`, `2W/16T/6L`); Stage 2 graph-lift had `2 HARMFUL` cells (`ts-js @ 8K`: `-0.0625`, `java @ 4K`: `-0.0833`; pooled fixed default arm: `0 PASS / 6 NEUTRAL / 0 HARMFUL`); dependency audit sampled 4 files per language per stage (24 files total) against a pre-registered plan of roughly 10–12 per language per stage (60–72 files total).

### Open Deferred Limitations (Python)

- Python **P-H2** (unrelated to `DEF-LIB-IMPORT`), **P-H5** (relative-import package-depth validation), **P-H6 remainder**, **P-H7** (PEP 701 f-string edge-case desync), and **P-H8** (one-line suites and full Unicode identifiers) remain **open**. **P-H4** is **closed**.

## 0.2.0

- Python static import-graph support (`import pkg.mod`, `import pkg.mod as alias`, comma-separated imports, `from pkg.mod import Name`, relative `.` / `..` imports, backslash-continued and parenthesized multiline imports, and `__init__.py` / namespace-package resolution across repo root and `src/`).
- Expanded Python import parsing, including documented PEP 701 nested f-string handling (single- and triple-quoted multiline expressions, `#` comments inside `{...}`, `:=#` format specifiers, adjacent keyword/string literals, and conservative fallback on unclosed/malformed syntax).
- Improved task-aware ranking (`test-intent-match` reasoning, production-seed prioritization, symmetric 1-hop and 2-hop caller out-degree hub dampening, sublinear `sqrt(estTokens)` density scaling, and deterministic `relativePath` tie-breaking).
- Better ignore processing, CLI/config precedence, and privacy exclusions (root-anchored `directorySubtreeIgnore` for `dist/**`, `build/**`, `/dir/**`, and `dir/**`; unanchored `dir`/`dir/`/`**/dir/**` multi-depth matching; CLI `--ignore` > `.codewinnowrc` > default precedence; unbypassable `.git/**`, `node_modules/**`, and mandatory sensitive-path rules; packet-scoped `manifest.security` accounting).
- Manifest schema `1.1.0` and selection algorithm `1.1.0` (backward-compatible with `1.0.0` manifests and optional `ValidatedFile.redactionsByRule` public TypeScript API).
- Expanded validation and regression coverage (`162` automated tests, Git-independent schema compatibility fixture, and instrumented filesystem-read checks).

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
