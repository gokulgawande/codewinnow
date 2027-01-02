# WS5 Phase B — Pre-Registered Held-Out Evaluation Protocol

**Status:** Pre-registered **prior to selecting, cloning, or inspecting** any Phase B held-out repository.  
**Baseline:** Frozen WS5 Phase A merge commit on `main` (`algorithmVersion: "1.4.0"`, `schemaVersion: "1.2.0"`).  
**Companion dev-split evidence:** [`benchmarks/ws5/dev-r0-r4-results.json`](../benchmarks/ws5/dev-r0-r4-results.json) (6 Java dev tasks, exact packet tokenization).

---

## 1. Two-Stage Confirmation Discipline (Zero Mid-Stage Tuning)

| Stage | Repositories | Tasks | Purpose |
| :--- | :--- | :---: | :--- |
| **Stage 1 (Exploratory + Selection Gate)** | **1 unseen repo per language** (TS/JS, Python, Java = **3 repos**) | **12 tasks** (4/repo) | Validate the cross-language harness end-to-end, collect initial held-out evidence across all 3 languages, and evaluate pre-specified arm choices (`best-fit` vs Option B; `qroot-density` vs `log-density`). |
| **Stage 2 (Frozen Confirmation)** | **+1 unseen repo per language** (TS/JS, Python, Java = **3 new repos**; 6 total) | **12 new tasks** (24 total) | Run the **exact** configuration frozen at the end of Stage 1 with **zero code or heuristic changes** as true out-of-sample confirmation. |

> **Rule:** Never pool Stage 1 and Stage 2 together when evaluating a hypothesis that was *chosen* on Stage 1. Report Stage 1 and Stage 2 separately (and only report pooled totals for fixed, pre-registered baselines that were never selected between stages).

---

## 2. Repository-Selection Criteria & Rejection Rules

Select repositories **before** running CodeWinnow against them. Record both selected repos and any rejected candidates with reasons.

**Inclusion criteria:**
- Public GitHub repository with a permissive/standard OSS license.
- Exact upstream commit SHA pinned prior to audit/evaluation; cloned under `/tmp/cw-ws5-eval/repos/`.
- Meaningful multi-module or multi-package structure with production + test code.
- Total non-ignored source size under CodeWinnow's default `50 MB` aggregate limit (record skipped files if any).
- Never previously used to design, debug, or tune CodeWinnow (excludes `dropwizard/metrics`, `resilience4j/resilience4j`, and all 4 synthetic fixtures).
- Language-specific diversity targets:
  - **TypeScript/JS:** 1 monorepo/workspace package (barrel re-exports/relative imports) + 1 medium service/library.
  - **Python:** 1 `src/`-layout package + 1 multi-package or app repo (note PR #6 scoping below).
  - **Java:** 1 multi-module Maven repo + 1 multi-module Gradle repo (prefer at least one repo containing real duplicate FQNs across modules if practical).

**Exclusion criteria:**
- Generated/minified code dominates >50% of source files.
- Requires proprietary build plugins or private dependencies to read source.
- Single flat file or trivial tutorial repository.

---

## 3. Task Design & Ground-Truth Blinding

**4 realistic engineering tasks per repository**, covering 4 distinct categories:
1. **Flow understanding** — trace execution across components/modules.
2. **Modification impact** — change a signature/contract and identify affected callers & tests.
3. **Defect / cross-module investigation** — diagnose an interaction across files/modules.
4. **Test-intent task** — fix behavior + add/update focused regression tests.

**Blinding protocol (strict separation):**
- **Agent 1 (Validation Lead):** Pins repos, executes CodeWinnow, logs outputs, computes metrics.
- **Agent 2 (Independent Dependency Auditor):** Samples ~10–12 source files per language across the stage's repos, inspects source code **only** (never resolver code or graph output), and freezes expected edges/non-edges JSON **before** graph comparison.
- **Agent 3 (Independent Task Reviewer):** Authors realistic tasks and freezes `relevantFiles` (`importance: 'core' | 'supporting'`) + `plausibleUnnecessaryFiles` **before** CodeWinnow runs.
- **Separate OOS FP check:** Performed by an independent reviewer agent whenever quota permits. If any agent hits quota exhaustion or independence breaks, **stop and disclose immediately** in the report (do not silently substitute Agent 1 and call it blind).

---

## 4. Budgets & Experimental Arms

**Budget ladder (exact packet tokenization, Markdown format):**
`[2000, 4000, 8000, 16000, unbudgeted]`

**Primary budgets for decision rules:** `4000` and `8000` tokens (reported alongside `2000`, `16000`, and `unbudgeted` for full curve transparency).

**Arms executed on every task × budget:**
1. **Default baseline (`v1.4.0`):** `packingStrategy: 'monotonic-prefix-fallback'`, `rankingStrategy: 'qroot-density'`, `disableGraphExpansion: false`.
2. **Graph-off ablation:** Same as (1) with `disableGraphExpansion: true` — run **at every budget (`2K, 4K, 8K, 16K, unbudgeted`)**, not only unbudgeted!
3. **Packing candidate:** `packingStrategy: 'best-fit'`, `rankingStrategy: 'qroot-density'`, `disableGraphExpansion: false`.
4. **Ranking candidate:** `rankingStrategy: 'log-density'` under **both** `monotonic-prefix-fallback` and `best-fit` (included so packing vs. ranking are **never confounded**, addressing PR #7 review).
5. **Pre-WS5 reference arm (`sqrt-density`):** `rankingStrategy: 'sqrt-density'`, `packingStrategy: 'monotonic-prefix-fallback'` (isolates `R0 → R2`/`R1` with DEF-2 & DEF-4 held constant).

---

## 5. Primary Endpoints & Pre-Registered Decision Rules

Keep **Dependency-Graph Accuracy** (audited-sample TP/FP/FN/P/R/F1 per language and `edgeKind`) **strictly separate** from **Context-Selection Quality**.

### Primary Selection Endpoint
- **Mean `coreRecall` at `4000` and `8000` token budgets** (fraction of `importance: 'core'` ground-truth files admitted inside the budget).

### Secondary Endpoints (always reported alongside primary)
- Mean `relRecall` (all ground-truth `relevantFiles`)
- Mean `distRate` (fraction of `plausibleUnnecessaryFiles` admitted)
- Empty-output failure rate (tasks returning `0` files when ≥1 eligible file fits)
- Token budget utilization (`selectedTokens / maxOutputTokens`)
- Selection determinism (forward vs. reversed input order + symlinked root)
- Per-task execution time (monitoring deferred quadratic `computePacketTokens`)

### Numeric Graph-Lift Bar (per language, **budgeted 4K/8K AND unbudgeted**)
Graph expansion is considered to show **meaningful positive lift** for a language at a budget tier only if **both** hold:
1. Mean $\Delta\text{coreRecall} = \text{coreRecall}(\text{graph-on}) - \text{coreRecall}(\text{graph-off}) \ge \mathbf{+0.05}$ (or mean $\Delta\text{relRecall} \ge \mathbf{+0.05}$ when `coreRecall` is already ≥ 0.90), **AND**
2. Win count strictly exceeds loss count (`wins > losses` on `coreHits` across tasks in that language at that tier).
*(Ties or negative deltas are reported verbatim as neutral/harmful — never averaged away across languages!)*

### `best-fit` vs. Option B (`monotonic-prefix-fallback`) Decision Rule
On **Stage 1** (12 tasks across 3 languages), compare `best-fit` against Option B **paired under the same ranking arm** (`qroot-density` and `log-density`):
- **Recommend flipping default to `'best-fit'` in Stage 2 confirmation** only if `best-fit` achieves:
  1. Mean $\Delta\text{coreRecall} \ge \mathbf{+0.05}$ averaged across `4000` and `8000` budgets,
  2. `wins > losses` (strictly more task wins than losses on `coreHits`), **AND**
  3. Mean `distRate` does not worsen by more than **`+0.02`** relative to Option B.
- Otherwise, retain **Option B (`monotonic-prefix-fallback`)** as the default for Stage 2 confirmation and record the trade-off honestly.

### `log-density` (`R1`) vs. `qroot-density` (`R2`) Decision Rule
Compare `log-density` vs. `qroot-density` paired under the **winning packing policy** from the rule above on Stage 1:
- **Promote `log-density` for Stage 2 confirmation** only if mean $\Delta\text{coreRecall} \ge \mathbf{+0.05}$ across `4000`/`8000`, `wins > losses`, and mean `distRate` does not worsen by more than **`+0.02`**.
- Otherwise retain **`qroot-density`** for Stage 2 confirmation.

*(If Stage 1 recommends any flip, **Stage 2** runs untouched with that single frozen arm to confirm whether the gain replicates out-of-sample.)*

---

## 6. External Provenance Logging Schema

Because `schemas/manifest-v1.json` stays unchanged at **`1.2.0`**, the Phase B evaluation harness MUST record these fields in an external sidecar JSON file alongside every run's manifest:

```json
{
  "runId": "stage1-ts-repo1-t1-4000-default",
  "stage": 1,
  "language": "ts-js",
  "repoUrl": "https://github.com/owner/repo",
  "repoCommitSha": "<40-char-sha>",
  "codewinnowCommitSha": "<40-char-sha>",
  "algorithmVersion": "1.4.0",
  "schemaVersion": "1.2.0",
  "nodeVersion": "v22.x.x",
  "taskId": "ts-repo1-t1",
  "maxOutputTokens": 4000,
  "packingStrategy": "monotonic-prefix-fallback",
  "rankingStrategy": "qroot-density",
  "disableGraphExpansion": false,
  "emptyPrefixFallbackTriggered": false,
  "prefixHaltedAt": null,
  "selectedTokens": 0,
  "budgetSatisfied": true,
  "elapsedMs": 0.0,
  "manifestSha256": "<64-char-sha256>"
}
```

---

## 7. Known Scope Boundaries & Scale Bounds Carried into Phase B

- **Python Slice 1 framing (per PR #6):** Items **P-H2, P-H4, P-H5, P-H6 remainder, P-H7, and P-H8** remain open. Phase B Python evaluation claims must be framed explicitly as *context-selection quality given the current static Python graph*, not CPython-equivalent resolution.
- **Deferred quadratic `computePacketTokens` scale bound:** Measured runtime on `resilience4j` (1,389 validated files, 114 eligible candidates on `r4j-t1`) is **~3.3–3.4 s/call** at `8K` (`~2.6 s` tokenization/graph + `~0.7–0.8 s` packing). Phase B targets repos with ≤2,000 validated files / ≤200 eligible candidates per task; if any task exceeds **15 s/call**, log it explicitly as a performance finding for WS6 rather than silently skipping it.
- **Deferred duplicate normalized paths (`src/file-utils.ts`):** `getFiles` still relies on OS paths; duplicate POSIX/backslash path deduplication is handled in `buildLocalDependencyGraph` (`src/graph/index.ts`), not in `file-utils.ts`.
- **DEF-4 config/doc seed note:** `.json` remains in `CODE_EXTENSIONS` (seed-eligible), whereas `.yaml`/`.toml`/`.xml`/`.sh` are excluded; one matching code seed can suppress all config/doc seeds on config-led or doc-intent tasks. Phase B tracks whether this causes any misses in Task Category 1–4.
- **No mid-eval patching:** Defects discovered during Phase B are logged in the defect register with reproduction details and fixed in a subsequent workstream, never patched mid-stage.
