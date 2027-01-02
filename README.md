<div align="center">

# CodeWinnow (`codewinnow`)

### Know what your coding agent sees.

**Deterministic codebase context. Explainable file selection. Enforced token budgets. Reproducible output.**

*Give your coding agent the context it needs. Keep a record of exactly what it received.*

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg?style=flat-square)](https://opensource.org/licenses/Apache-2.0)
[![Node.js Version](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen?style=flat-square)](https://nodejs.org/)
[![Release: 0.3.0 Public Preview](https://img.shields.io/badge/Release-0.3.0%20Public%20Preview-blue.svg?style=flat-square)](https://github.com/gokulgawande/codewinnow)

</div>

> **Public Preview (`0.3.0`; `algorithmVersion: "1.5.0"`, `schemaVersion: "1.2.0"`):** CodeWinnow is a public preview, not `1.0.0`; CLI flags, manifest fields, and selection heuristics may evolve (see [`CHANGELOG.md`](https://github.com/gokulgawande/codewinnow/blob/main/CHANGELOG.md)). `--task` selection is heuristic with mixed budgeted results — see [Section 10](#10-roadmap-evaluation-results-limitations--contributing), [`docs/ws5-phase-b-report.md`](https://github.com/gokulgawande/codewinnow/blob/main/docs/ws5-phase-b-report.md), and [`benchmarks/sql-slice-1/REPORT.md`](https://github.com/gokulgawande/codewinnow/blob/main/benchmarks/sql-slice-1/REPORT.md).

---

## 1. The Problem

Preparing repository context for AI coding workflows (Claude, GPT-4o, DeepSeek, or local coding agents) is often ad-hoc and hard to audit:

* **Context window surprises:** Guessing context size leads to truncated prompts, failed requests, or unexpected token spend.
* **Accidental secret exposure:** Copying directories manually risks including `.env` files, private keys, or inline credentials.
* **No audit trail:** Without a manifest, you cannot inspect or verify which exact files, byte sizes, and content hashes were sent to a model.
* **Noisy repository trees:** Build outputs, binary assets, and lockfiles consume budget without helping the task.

---

## 2. What CodeWinnow Does

CodeWinnow is a **local-first, deterministic CLI** that packages repository context with inspectable guarantees:

1. **Deterministic output:** Given the same directory state and flags, CodeWinnow produces the same sorted file list, formatted context packet, and SHA-256 digests.
2. **Explainable selection (`--task`):** Ranks candidate files using deterministic lexical TF-IDF plus local dependency-graph expansion (up to 2 hops across TS/JS, Python `.py`, Java `.java`, and dbt/SQL `.sql` in `0.3.0` — see [Section 10](#10-roadmap-evaluation-results-limitations--contributing) for exact scope and held-out numbers) and prints per-file scores, matched terms, and reason codes (`--explain-selection`) to `stderr`.
3. **Hard token-budget enforcement (`--max-output-tokens`):** Fails closed in export mode (exits with code `1` and writes no output file or clipboard content) if the final serialized output exceeds your configured token limit.
4. **Reproducible, inspectable manifests (`--manifest`):** Emits a JSON report conforming to [`schemas/manifest-v1.json`](https://github.com/gokulgawande/codewinnow/blob/main/schemas/manifest-v1.json) recording every included file's path, byte size, token count, and SHA-256 hash, along with exclusions and redaction counts.
5. **Local-first operation:** Runs entirely on your local filesystem with no hosted backend, telemetry, or remote indexing.

| Language | Graph edges | Held-out result |
| --- | --- | --- |
| TypeScript / JavaScript | relative import/export/require | 29 TP, 1 FP (since fixed), 0 FN |
| Python | static imports incl. parent `__init__.py` | 62/64 TP, 0 FP (both FNs since fixed) |
| Java | imports + same-package | 101/101 TP, 0 FP, 0 FN |
| SQL / dbt | `ref`/`source` + table/view lineage | 133 TP, 0 FP, 65 FN (67.2% recall) |

Exact scope, abstention behaviour, and full evaluation detail are in [Section 10](#10-roadmap-evaluation-results-limitations--contributing).

---

## 3. Five-Minute Quickstart

Requires **Node.js 22 or newer** (`>=22`).

```bash
# Run without global installation
npx codewinnow --help

# Or install globally
npm install -g codewinnow
codewinnow --version
```

> **Package name note:** Install `codewinnow` only. Unrelated third-party packages on npm (such as `ctxforge` or `context-forge`) are not CodeWinnow.

### 30-Second Example

```bash
codewinnow . -i "benchmarks/**,docs/**,.github/**" \
  --task "Fix SQL dbt-ref edge extraction" \
  --max-output-tokens 12000 \
  --manifest qs-manifest.json \
  -o qs-context.md
```

Captured output (`codewinnow@0.3.0`):

```text
- Scanning files...
✓ Output written to .../qs-context.md
  Format:       MARKDOWN
  Tokens:       8,624 (cl100k_base)
  Est. cost:    $0.0172 (proxy input-only estimate for GPT-6.2 Sol)
  Pricing rate: $2/1M input tokens (OpenAI, verified 2026-12-01)
✓ Manifest written to .../qs-manifest.json
```

### Building from Source

```bash
git clone https://github.com/gokulgawande/codewinnow.git
cd codewinnow
pnpm install --frozen-lockfile
pnpm run build
node dist/cli.mjs --help
```

### Programmatic / Library Usage

CodeWinnow exports a side-effect-free ESM library entrypoint (`dist/index.mjs` + `dist/index.d.mts`) separate from the CLI binary (`dist/cli.mjs`), so importing `'codewinnow'` never invokes CLI argument parsing:

```ts
import { getFiles, selectTaskFiles, ALGORITHM_VERSION } from 'codewinnow';

const files = await getFiles('./my-repo');
const result = selectTaskFiles(files, 'Add auth middleware', {
  maxOutputTokens: 8000,
  format: 'markdown',
});

console.log(ALGORITHM_VERSION, result.selectedFiles.map((f) => f.relativePath));
```

---

## 4. Practical Examples (Captured Output)

All terminal outputs below were captured directly from `codewinnow@0.3.0` (`node dist/cli.mjs`) running against this repository itself.

### Example 1: Pack a Repository into a Deterministic Context Packet

```bash
codewinnow . \
  -i "benchmarks/**,docs/**,.github/**" \
  -o ex1-context.md
```

Captured terminal output:

```text
- Scanning files...
✓ Output written to .../ex1-context.md
  Format:       MARKDOWN
  Tokens:       169,861 (cl100k_base)
  Est. cost:    $0.3397 (proxy input-only estimate for GPT-6.2 Sol)
  Pricing rate: $2/1M input tokens (OpenAI, verified 2026-12-01)
  Security:     2 secrets redacted from 1 file(s)
```

### Example 2: Enforce a Hard Token Budget (Fail-Closed) & Generate a Manifest

Preview with `--dry-run`, or enforce a hard ceiling with `--max-output-tokens`. If the serialized output exceeds the budget, export halts with exit code `1` and writes nothing:

```bash
codewinnow . \
  -i "benchmarks/**,docs/**,.github/**" \
  -o ex2-blocked.md \
  --max-output-tokens 50000
```

Captured terminal output (exit code `1`; `ex2-blocked.md` not created):

```text
- Scanning files...

❌ Error: Output context exceeds token budget!
  Generated tokens: 169,861
  Configured limit: 50,000
  (Budget exceeded by 119,861 tokens)
No output file was written and clipboard copy was prevented.
```

To export with an audit manifest when within budget (or without a ceiling):

```bash
codewinnow . \
  -i "benchmarks/**,docs/**,.github/**" \
  -o ex2-context.md \
  --manifest ex2-manifest.json
```

### Example 3: Task-Aware Selection with Explainability

```bash
codewinnow . \
  -i "benchmarks/**,docs/**,.github/**" \
  --task "Fix SQL dbt-ref edge extraction" \
  --explain-selection \
  --manifest ex3-manifest.json \
  -o ex3-context.md
```

Captured `stderr` diagnostics + `stdout` summary (`3` of `43` candidate files selected, `22,327` tokens):

```text
- Scanning files...
================================================================
CodeWinnow Task-Aware Context Selection Explanation
================================================================
Task Query Hash   : 4f74aa5acad63e75e784d11bc1337b11a73a01032921e50058984f912b962e7a
Candidates Scanned: 43
Files Selected    : 3
Candidates Omitted: 40
Context Tokens    : 22,327 tokens

Selected Files and Deterministic Reasons:
  1. src/graph/index.ts (Rank: #1, Role: primary-implementation, Score: 304.72, Density: 61.86, Tokens: 577)
     Reasons : content-term-match, local-import-dependency, local-importer-dependency
     Terms   : dbt, edge, extraction, ref, sql
     Graph   : via src/graph/sql-resolver.ts, src/selector.ts
  2. src/graph/sql-resolver.ts (Rank: #2, Role: primary-implementation, Score: 384.99, Density: 40.66, Tokens: 8020)
     Reasons : content-term-match, local-import-dependency, path-term-match
     Terms   : dbt, edge, extraction, ref, sql
     Graph   : via src/graph/index.ts
  3. src/selector.ts (Rank: #3, Role: primary-implementation, Score: 307.02, Density: 28.38, Tokens: 13690)
     Reasons : content-term-match, local-importer-dependency
     Terms   : dbt, edge, extraction, fix, ref, sql
     Graph   : via src/graph/index.ts

Omitted Candidates Summary:
  - below-score-cutoff: 19
  - no-query-or-graph-match: 18
  - non-code-insufficient-lexical: 3
...
================================================================
✓ Output written to .../ex3-context.md
  Format:       MARKDOWN
  Tokens:       22,327 (cl100k_base)
  Est. cost:    $0.0447 (proxy input-only estimate for GPT-6.2 Sol)
  Pricing rate: $2/1M input tokens (OpenAI, verified 2026-12-01)
✓ Manifest written to .../ex3-manifest.json
```

> **Note:** `--task` selection is heuristic and does not guarantee downstream model task success. Held-out budgeted evaluations show both wins and regressions (`HARMFUL` cells under tight budgets where graph-expanded neighbors displace direct lexical seeds); see [Section 10](#10-roadmap-evaluation-results-limitations--contributing).

---

## 5. Manifest & Explainability Example

Excerpt from `demo2-zod-manifest.json` generated by `codewinnow@0.1.0` (validated against [`schemas/manifest-v1.json`](https://github.com/gokulgawande/codewinnow/blob/main/schemas/manifest-v1.json)):

```json
{
  "schemaVersion": "1.0.0",
  "tool": {
    "name": "codewinnow",
    "version": "0.1.0"
  },
  "tokenAccounting": {
    "tokenizer": "cl100k_base",
    "isProxy": true,
    "totalTokens": 210867,
    "label": "210,867 tokens under cl100k_base (proxy estimate for GPT-6.2 Sol)"
  },
  "pricing": {
    "available": true,
    "modelId": "gpt-6.2-sol",
    "modelName": "GPT-6.2 Sol",
    "inputCostPerMillion": 2,
    "estimatedCost": 0.421734,
    "currency": "USD",
    "pricingVerifiedDate": "2026-12-01",
    "pricingSource": "https://openai.com/api/pricing/",
    "disclaimer": "Approximate proxy input-only estimate under cl100k_base for the exported context packet; excludes system prompts, conversation history, other request framing, output tokens, caching, and variable discounts. Any long-context threshold is approximate and actual provider billing tiers may differ."
  },
  "budget": {
    "maxFileSizeMb": 10,
    "maxTotalSizeMb": 50,
    "maxOutputTokens": null,
    "budgetSatisfied": true
  },
  "metrics": {
    "candidateFilesScanned": 126,
    "includedFilesCount": 126,
    "excludedFilesCount": 0,
    "aggregateInputBytes": 728560,
    "outputBytes": 735942,
    "outputTokens": 210867
  },
  "security": {
    "redactionCount": 0,
    "redactionsByRule": {},
    "redactedFiles": [],
    "statement": "Heuristic detection protects against common accidental secret disclosures; not guaranteed to catch all custom or obfuscated secrets."
  },
  "files": [
    {
      "path": "_redirects",
      "bytes": 51,
      "tokens": 16,
      "sha256": "b69bfaea7371e617f1cb359a5d861cd9c9ca1f613e5408dc1a44c5b6744352c9"
    },
    {
      "path": ".dependency-cruiser.js",
      "bytes": 12892,
      "tokens": 3014,
      "sha256": "2a9b151d56b718e79fc60b4efd8bc1373b442e7ab396a4b8deaa60ff34485621"
    },
    {
      "path": ".devcontainer/devcontainer.json",
      "bytes": 906,
      "tokens": 225,
      "sha256": "502304050e7d1e07610add92d8b6cb09912196c031af2e36e47e4b6f46f5979a"
    }
  ],
  "artifact": {
    "sha256": "907a10c2633f194610dda0344c9e3bd808c7b210ee074db2d6f72ccd362a22b6"
  }
}
```

> **Schema note:** The captured `codewinnow@0.1.0` excerpt above uses `"schemaVersion": "1.0.0"`. CodeWinnow `0.2.0` emits `"schemaVersion": "1.1.0"`. Current `0.3.0` manifests emit `"schemaVersion": "1.2.0"` (`"algorithmVersion": "1.5.0"`), backward-compatible with `"1.0.0"` and `"1.1.0"` under [`schemas/manifest-v1.json`](https://github.com/gokulgawande/codewinnow/blob/main/schemas/manifest-v1.json), adding `tokenAccounting.contentTokensSum` / `framingOverheadTokens`, separated `exclusionBreakdown` (`scanner`, `mandatorySensitive`, hashed zero-traversal `userIgnoreRules`, and aggregate `repositoryIgnore`), and full per-candidate `selection.omissions` telemetry.

Manifests record relative paths, byte counts, `cl100k_base` token counts, SHA-256 digests, exclusion reasons, and redaction rule counts. Raw file contents, redacted secret values, raw `--task` descriptions, and private ignore-rule directory literals are never written to the manifest.

**Metric semantics:**
* `metrics.candidateFilesScanned`: Number of validated candidate files entering the processing pipeline before optional `--task` selection (in `--task` mode this equals `selection.candidateCount`).
* `metrics.includedFilesCount`: Number of files actually included in the exported context packet (equals `files.length`).
* `metrics.excludedFilesCount`: Number of scanner-stage and mandatory sensitive-file exclusions recorded in `exclusions.items` (distinct from task-selection omissions).
* `exclusionBreakdown`: Separates operational `scanner` skips, non-bypassable `mandatorySensitive` exclusions, privacy-preserving `userIgnoreRules` (`patternSha256`, `source`, `prunedAtTraversal`, `postTraversalMatchedCount`), and aggregate `repositoryIgnore` `.gitignore` counts.
* `tokenAccounting.contentTokensSum` / `framingOverheadTokens`: Reconciles raw per-file token totals against the complete serialized Markdown or XML packet token count.
* `security`: Reports content-level secret redactions (`redactionCount`, `redactionsByRule`, `redactedFiles`) for files included in the emitted context packet (so unselected files in `--task` mode do not leak into `security.redactedFiles`).
* **Task-selection omissions (`selection.omissions`):** Every candidate evaluated by `--task` but not selected (`selection.candidateCount === selection.selectedCount + selection.omittedCount`) receives a deterministic eligibility or packing omission reason (`no-query-or-graph-match`, `test-without-query-match`, `non-code-insufficient-lexical`, `below-score-cutoff`, `exceeded-remaining-budget`, or `blocked-by-monotonic-prefix`). Under `--max-output-tokens`, the default `monotonic-prefix-fallback` packing policy attempts a prefix walk over the ranked candidate list and falls back to skipping an oversized leading item when the prefix would otherwise be empty; strict superset monotonicity (`S(B1) ⊆ S(B2)`) is **not** guaranteed across all budget transitions, and held-out evidence showed transitions dropping files at larger budgets.

---

## 6. Why CodeWinnow / Comparison with Alternatives

Several strong open-source tools exist for packing repositories for LLMs. The comparison below is **as of 2026-12-01** based on official documentation for [Repomix](https://repomix.com/guide/), [Gitingest](https://github.com/coderamp-labs/gitingest), and [Code2Prompt](https://code2prompt.dev/docs/):

| Capability | **CodeWinnow (`0.3.0` Preview)** | **[Repomix](https://repomix.com/guide/)** | **[Gitingest](https://github.com/coderamp-labs/gitingest)** | **[Code2Prompt](https://code2prompt.dev/docs/)** |
| :--- | :--- | :--- | :--- | :--- |
| **Runtime / Install** | Node.js (`>=22`), `npx codewinnow` | Node.js, `npx repomix` | Python (`pip` / `pipx`) & web service | Rust CLI, Python SDK, MCP server |
| **Primary Scope** | Local-first deterministic packing & audit manifests | Local & remote GitHub repo packing, Tree-sitter `--compress`, MCP | Local & remote GitHub URLs into `digest.txt` | Fast Rust ingestion, Handlebars templates, Git diffs/logs |
| **Token Budgets & Overflow Semantics** | **Fail-closed `--max-output-tokens`:** exits `1` and **refuses to write** the output file or copy to clipboard | **`--token-budget` (`output.tokenBudget`):** exits non-zero when exceeded, **while still generating the output file**; also supports `--split-output` | Summary token estimate | `--tokens` reporting (`tiktoken`) |
| **Structured Output / Manifest** | **JSON manifest (`--manifest`)** conforming to `schemas/manifest-v1.json` with per-file SHA-256, tokens, exclusions, redactions | XML/Markdown/JSON output & `--token-count-tree` | Text summary header | JSON output (`--json`) |
| **Task-Aware Selection** | **Experimental `--task`** with deterministic scores & `--explain-selection` reason codes | Glob `--include` / `--ignore` | `--include-pattern` / `--exclude-pattern` | Glob `--include` / `--exclude` |
| **File Filtering & Ignore Rules** | Directory-scoped `.gitignore`, default noise patterns, `--ignore` globs | `.gitignore`, `.ignore`, `.repomixignore`, default patterns, `--include`/`--ignore` | `.gitignore`, `.gitingestignore`, `--include-pattern`/`--exclude-pattern` | `.gitignore`, `--include`/`--exclude` globs |
| **Mandatory Sensitive-Path Exclusions** | Always-on sensitive-path blocklist (`.env`, keys, `.aws`, `.kube`, `.npmrc`), active even with `--no-gitignore` | Relies on default/ignore patterns + Secretlint scanning | Relies on `.gitignore` / exclude patterns | Relies on `.gitignore` / exclude patterns |
| **Content-Level Secret Detection** | Best-effort in-memory regex redaction (non-destructive) | Secretlint scanning (enabled by default; `--no-security-check` to disable) | Not built-in | Not built-in |

CodeWinnow is not the only tool with token counting, budgets, JSON output, or security checks. Its specific focus is **fail-closed export budgets (no oversized file written), schema-validated per-file SHA-256 audit manifests, deterministic local-first output, and explainable heuristic selection (`--task`)** rather than remote repository cloning, Tree-sitter compression, or custom Handlebars templating.

---

## 7. Security Model & Limitations

CodeWinnow applies three layers of defensive local controls:

1. **Mandatory sensitive-path exclusions (always active, even with `--no-gitignore`, checked on both path name and `realpath` target):**
   * `.env`, `.env.*`, `*.env`
   * `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.pkcs8`, `*.crt`, `*.cer`, `*.der`, `*.ppk`, `*.ovpn`
   * `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`
   * `.aws/credentials`, `.aws/config`, `.docker/config.json`, `.kube/config`, `.netrc`, `.npmrc`
2. **Best-effort in-memory content redaction:**
   * Replaces recognizable high-confidence secret patterns (private key blocks, AWS Access Key IDs, GitHub tokens, Slack tokens, Google API keys, OpenAI/Anthropic keys) with markers such as `[REDACTED SECRET: aws-access-key-id]`.
   * **Source files on disk are never modified.**
3. **Filesystem safety:**
   * Ignores symlinks resolving outside the repository root (`symlink-outside-root`), rejects circular symlinks, and checks `isSensitivePath` on the `realpath`-resolved target so in-root symlink aliases to sensitive files cannot bypass exclusions.
   * Exported `readFiles` / `readFileInfo` string-path calls enforce the same sensitive-path check (`sensitive-file`) and 10 MB default per-file size limit (`file-too-large`) as `getFiles`, skipping rejected paths rather than throwing.
   * Repository config (`manifest` in `.codewinnowrc` / `.codewinnow.json`) is root-confined to the target directory — absolute, `~`, `..` escape, and symlinked manifest/ancestor-escape paths are rejected. Explicit CLI `--manifest` flags remain unrestricted.
   * `--dry-run` never writes output or manifest files, regardless of config or flags.
   * Automatically excludes `--output` and `--manifest` destination paths from scanning.

### Excluding Personal or Private Directories

CodeWinnow cannot infer every user-specific private directory (such as personal persona notes, client workspaces, or internal strategy docs). Use explicit directory exclusions before packing or running `--task`:

**Via CLI (`--ignore`):**

```bash
npx codewinnow . --ignore "personas/test-user/**,clients/acme/**,internal/**" --dry-run
```

**Via `.codewinnowrc` (JSON configuration):**

```json
{
  "ignore": [
    "personas/test-user/**",
    "clients/acme/**",
    "internal/**"
  ]
}
```

* **`.gitignore` vs. privacy exclusions & precedence:** `--no-gitignore` disables repository `.gitignore` files **only**. Precedence rules:
  1. **Mandatory built-in sensitive-path exclusions** (`.env`, `*.pem`, `*.key`, etc.) — cannot be bypassed by `.gitignore`, `--no-gitignore`, or custom `!` negations.
  2. **`.git/**` and `node_modules/**`** — always excluded and cannot be re-included.
  3. **Built-in default ignores** (`dist/**`, `build/**`, lockfiles, `.gitignore`), followed by **`.codewinnowrc` `ignore` patterns**, followed by **CLI `--ignore` patterns** (CLI takes highest precedence among custom rules). Custom `!` negations can re-include files excluded by built-in defaults or earlier custom rules, but **do not** override repository `.gitignore` rules (pass `--no-gitignore` to disable `.gitignore`).
  4. **Repository `.gitignore` hierarchy** (evaluated independently alongside global rules).
  Explicitly excluded directories (`dir`, `dir/`, `dir/**`, `/dir/**`) are pruned before file contents are read, redacted, tokenized, or scored when no `!` negations are active; when `!` negations are present, non-`.git`/`node_modules` directory pruning is disabled during traversal so re-included files and nested `.gitignore` rules are evaluated accurately without reading excluded file contents. Paths inside user-excluded directories are never emitted to `exclusions.items` or CLI skipped-file listings.
* **Best-effort secret redaction is not a substitute:** Regex redaction cannot catch custom internal documents, proprietary business context, or arbitrary credentials. Always configure explicit directory exclusions for private folders rather than relying on content redaction alone.

**Important Limitations:**
* **Secret detection is best-effort.** Regex heuristics cannot detect every custom credential, high-entropy token, encrypted secret, or sensitive business logic. Always inspect generated artifacts before sharing proprietary code.
* **Token counts and cost estimates are approximate `cl100k_base` proxies for context input only.** Counts cover only the exported context packet under `cl100k_base` and serve as **proxy estimates** (not exact native token counts) for all currently supported presets (`gpt-6.2-sol`, `claude-sonnet-5-5`, `deepseek-flash`). Static input-only rates were verified on **2026-12-01** (`deepseek-flash` uses the conservative peak cache-miss rate of `$0.30/1M` vs. `$0.15/1M` off-peak). Any long-context threshold check (such as `gpt-6.2-sol` >272K) is **approximate** based on the exported context's `cl100k_base` proxy count alone; system prompts, conversation history, and other request framing are excluded, so actual provider billing tiers and API totals may differ.
* **No downstream model guarantee.** CodeWinnow prepares deterministic context packets; it does not guarantee coding-agent task success.

---

## 8. Supported Node.js Versions & Dependencies

* **Supported Runtime:** Node.js 22 or newer (`>=22`, ESM).
* **CodeWinnow License:** Apache-2.0 — see [`LICENSE`](https://github.com/gokulgawande/codewinnow/blob/main/LICENSE) and [`NOTICE`](https://github.com/gokulgawande/codewinnow/blob/main/NOTICE) (versions prior to `0.3.0` remain under the MIT License).
* **Third-Party Dependency Licenses:** Production dependencies are installed externally by npm/pnpm (not bundled into `dist/index.mjs` or `dist/cli.mjs`) under `MIT`, `BlueOak-1.0.0`, and `ISC`. See [`THIRD_PARTY_NOTICES.md`](https://github.com/gokulgawande/codewinnow/blob/main/THIRD_PARTY_NOTICES.md) for the complete 29-package inventory and upstream links (including the Blue Oak Model License 1.0.0).

---

## 9. CLI Reference

```text
Usage: codewinnow [options] [path]

Arguments:
  path                         Directory to crawl (defaults to current directory) (default: ".")

Options:
  -V, --version                output the version number
  -o, --output <filename>      Save output to a file instead of stdout
  -i, --ignore <patterns>      Comma-separated glob patterns to ignore
  -f, --format <format>        Output format: markdown or xml (default: "markdown")
  -m, --model <name>           Model for input cost estimation (gpt-6.2-sol, claude-sonnet-5-5, deepseek-flash; default: gpt-6.2-sol)
  -c, --copy                   Copy the generated context directly to the system clipboard
  --manifest <filename>        Write a machine-readable JSON manifest report
  --no-gitignore               Do not respect .gitignore files (security exclusions remain active)
  --dry-run                    Output summary without generating full output
  --max-file-size <mb>         Maximum individual file size in MB to process (default: 10)
  --max-total-size <mb>        Maximum aggregate input size in MB across all files (default: 50)
  --max-output-tokens <count>  Hard upper limit for output context tokens
  -t, --task <description>     [Experimental] Select context files relevant to an engineering task description
  --explain-selection          Display file selection scores and reasons on stderr (requires --task)
  -h, --help                   Display help for command
```

### Stdout Purity & Configuration Files
* **Clean `stdout`:** When writing to `stdout`, all spinners, diagnostics, and `--explain-selection` output go to `stderr` so `codewinnow . > context.md` stays clean.
* **Config files:** Defaults can be stored in `.codewinnowrc`, `.codewinnow.json`, or `.codewinnowrc.json` (with fallback support for legacy `.ctxforgerc`, `.ctxforge.json`, and `.ctxforgerc.json`). CLI flags always take highest precedence.

---

## 10. Roadmap, Evaluation Results, Limitations & Contributing

* **Current versions (`0.3.0`):** `package.json: "0.3.0"`, `algorithmVersion: "1.5.0"`, `schemaVersion: "1.2.0"`. See [`CHANGELOG.md`](https://github.com/gokulgawande/codewinnow/blob/main/CHANGELOG.md) for release history.
  * In `codewinnow@0.1.0`, `--task` import-graph expansion supported relative TypeScript/JavaScript imports only (`schemaVersion: "1.0.0"`, `algorithmVersion: "1.0.0"`).
  * In `codewinnow@0.2.0` (`schemaVersion: "1.1.0"`, `algorithmVersion: "1.1.0"`), `--task` selection added static Python (`.py`) import-graph expansion alongside TypeScript/JavaScript.
* **Language dependency-graph support & held-out evidence (exact scope):**
  * **Java (`.java`, in `0.3.0`):** Source-level dependency resolution (`java-import`, `java-same-package`) across Maven/Gradle source roots. WS5 Phase B held-out audit (`algorithmVersion: "1.4.0"`): **`101/101` TP, `0` FP, `0` FN** across `awaitility` and `spotless` (`16/16` OOS TP; real-world duplicate-FQN ambiguity was not triggered — `0` ambiguous diagnostics).
  * **Python (`.py`):** Static import resolution across repo root, `src/`, and constrained descriptor roots (with Reliability Slice 1 ignores/precedence/CR/brace parsing). WS5 Phase B held-out audit (`algorithmVersion: "1.4.0"`): **`62/64` TP, `0` FP, `2` FN** across `click` and `starlette` (`16/16` OOS TP). Both FNs were the missing parent `__init__.py` defect (**P-H4**), which has **since been fixed** in `0.3.0` (`algorithmVersion: "1.4.1"`, with `__init__.py` excluded from out-degree boost normalization).
  * **TypeScript / JavaScript (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`):** Static relative `import`/`export`/`require` resolution across JS/TS extensions, `.json`, and `index.*` files. WS5 Phase B held-out audit (`algorithmVersion: "1.4.0"`): **`29` TP, `1` FP (JSDoc comment example), `0` FN** across `unstorage` and `hono` (`16/16` OOS TP). Comment, string, template, and regex literal extraction (**`DEF-TS-COMMENTS`**) has **since been fixed** in `0.3.0`.
  * **SQL / dbt (`.sql`, in `0.3.0`, `algorithmVersion: "1.5.0"`):** Scoped specifically to dbt `ref`/`source` plus in-repo table/view lineage (`dbt-ref`, `sql-lineage`; Jinja extracted outside SQL comments/strings/dynamic blocks, dollar-quotes and `E'...'` skipped, CTEs/temp tables/table functions excluded, `dbt-ref` takes precedence over `sql-lineage`, and dbt source YAML targeted by a `dbt-ref` edge is eligible via graph relation). Across 3 held-out public dbt repositories (`jaffle_shop_duckdb`, `fivetran/dbt_github`, `fivetran/dbt_stripe`; `121` evaluated models, `198` expected in-repo `manifest.json` dependencies), SQL slice 1 emitted **`133` `dbt-ref` edges at `100%` precision (`133 TP / 0 FP / 65 FN`, `67.2%` recall, `74` abstentions reported separately)**, with misses from conditional Jinja (`{% if %}`) and macro-mediated source loading (`fivetran_utils.union_*`). See [`benchmarks/sql-slice-1/REPORT.md`](https://github.com/gokulgawande/codewinnow/blob/main/benchmarks/sql-slice-1/REPORT.md).
  * **Other languages:** Files with other extensions remain eligible for lexical matching when scored as text, without language-specific dependency-graph parsing.
* **Held-out budgeted selection results (mixed — not all positive):**
  * **WS5 Phase B (`algorithmVersion: "1.4.0"`, 6 held-out repos, 24 tasks; [`docs/ws5-phase-b-report.md`](https://github.com/gokulgawande/codewinnow/blob/main/docs/ws5-phase-b-report.md)):**
    * *Graph-lift cells (4K/8K primary cells, default arm):* Stage 1 had `1 PASS / 5 NEUTRAL / 0 HARMFUL`; Stage 2 had **`1 PASS / 3 NEUTRAL / 2 HARMFUL`** (`ts-js @ 8K`: `-0.0625`, `java @ 4K`: `-0.0833`, from graph-expanded neighbors displacing core seeds); pooled fixed default arm: **`0 PASS / 6 NEUTRAL / 0 HARMFUL`**.
    * *Ranking regression:* `qroot-density` trailed pre-WS5 `sqrt-density` on both unseen stages (Stage 1: `-0.0167`, Stage 2: `-0.0382`, **pooled `-0.0274`**, `2W/16T/6L`).
    * *Protocol deviation disclosure:* The Phase B dependency audit sampled **4 files per language per stage (24 files total)** against a pre-registered plan of roughly **10–12 files per language per stage (60–72 files total)**.
  * **SQL slice 1 (`algorithmVersion: "1.5.0"`, 3 held-out dbt repos, 6 cells at `4,000` tokens; [`benchmarks/sql-slice-1/REPORT.md`](https://github.com/gokulgawande/codewinnow/blob/main/benchmarks/sql-slice-1/REPORT.md)):** **`1 PASS / 4 NEUTRAL / 1 HARMFUL`** (`stripe-2`: `2/6 → 0/6`, `-0.3333`, from graph expansion displacing direct lexical seeds under the tight budget).
* **Included in `0.3.0` (highlights):**
  * **`DEF-LIB-IMPORT` closed:** Side-effect-free library entrypoint (`dist/index.mjs` + `dist/index.d.mts`, mapped via `package.json` `exports`) separated from CLI binary (`dist/cli.mjs`).
  * **Security fixes (B-04, B-05):** Root-confined repo config `manifest` paths, `--dry-run` no-write (including manifests), `isSensitivePath` on `realpath`-resolved targets in `getFiles` and `readFiles`, and 10 MB default per-file cap in `readFiles`.
  * **Python Reliability Slice 1 + `P-H4` closed (`algorithmVersion: "1.4.1"`):** `()`/`[]`/`{}` depth tracking, bare `\r` handling, package-over-module precedence, `conftest.py` test classification, default venv/cache ignores, constrained descriptor roots, locality precedence, root-bounded parent `__init__.py` edges (`P-H4` closed), and `__init__.py` excluded from out-degree normalization.
* **Known deferred Python limitations (still open):**
  * **P-H2** (unrelated to `DEF-LIB-IMPORT`), **P-H5** (relative-import package-depth validation), **P-H6 remainder**, **P-H7** (PEP 701 f-string edge-case desync, e.g., `f"{foo(\"x\")}"` can swallow a subsequent `import`), and **P-H8** (one-line suites such as `def f(): import x` and full Unicode identifiers) remain **open**.
  * Also still open: dynamic `__import__()` / `importlib.import_module()`, runtime `sys.path` edits, wildcard `*` re-exports, full PEP 420 namespace-package synthesis, descriptor roots requiring `__init__.py`, uppercase `.PY` import targets, `doc(s)`/`sample(s)`/`vendor` exclusion overbreadth, hybrid flat+`src` duplicate-module abstention, test-named packages hosting import roots, nesting deeper than `MAX_FSTRING_DEPTH` (`32`), and malformed/unclosed string syntax.
* **General limitations:**
  * `--task` selection is heuristic; no guarantee of downstream coding-agent task success is made.
  * Token estimation uses `cl100k_base` (proxy for non-`cl100k_base` models).
  * Secret redaction is heuristic and best-effort.
* **Near-term roadmap:** Addressing graph-expanded seed displacement (`DEF-GRAPH-DISPLACEMENT`), fresh held-out evaluation of post-fix TS/Python resolvers and ranking (`sqrt` vs `qroot`), and schema-stabilized `1.0.0` CLI contracts.
* **Contributing:** Issues and PRs are welcome at <https://github.com/gokulgawande/codewinnow>. Please run `pnpm test`, `pnpm run build`, and `npm pack --dry-run` before submitting changes, and report security issues privately per [`SECURITY.md`](https://github.com/gokulgawande/codewinnow/blob/main/SECURITY.md).
