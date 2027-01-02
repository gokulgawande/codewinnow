# WS5 Phase B — Pre-Registered Held-Out Evaluation Protocol

**Status:** Pre-registered **prior to selecting, cloning, or inspecting** any Phase B held-out repository.  
**Baseline:** Frozen WS5 Phase A merge commit on `main` (`algorithmVersion: "1.4.0"`, `schemaVersion: "1.2.0"`).  
**Companion dev-split evidence:** [`benchmarks/ws5/dev-r0-r4-results.json`](../benchmarks/ws5/dev-r0-r4-results.json) (6 Java dev tasks, 162 exact calls, GT SHA-256 `b85bb108dc499450213b2cb056e00d031bc8e4acb8a8c7be261ebf590ab01742`).

---

## 1. Two-Stage Confirmation Discipline (All 6 Repos & GT Frozen Upfront)

**Upfront freeze requirement (non-negotiable):** **ALL 6 repositories (both Stage 1 AND Stage 2)** must be selected, SHA-pinned, and have their dependency and task ground-truth JSONs independently authored and frozen on disk **before any Stage 1 CodeWinnow run executes**. Stage 2 repositories and ground truth must never be selected, inspected for selection errors, swapped, or edited after seeing Stage 1 results.

| Stage | Repositories | Tasks | Purpose |
| :--- | :--- | :---: | :--- |
| **Stage 1 (Exploratory + Selection Gate)** | **1 unseen repo per language** (TS/JS, Python, Java = **3 repos**, pinned upfront) | **12 tasks** (4/repo, GT frozen upfront) | Validate cross-language harness end-to-end, collect held-out evidence across all 3 languages, and evaluate pre-specified arm choices (`best-fit` vs Option B; `log-density` vs `qroot-density`). |
| **Stage 2 (Frozen Out-of-Sample Confirmation)** | **+1 unseen repo per language** (TS/JS, Python, Java = **3 new repos**, pinned upfront before Stage 1) | **12 new tasks** (4/repo, GT frozen upfront before Stage 1) | Run **both** the incumbent default (`monotonic-prefix-fallback` + `qroot-density`) **and** the Stage 1 candidate arm (if a flip was triggered) — plus `disableGraphExpansion: true` comparators — with **zero** code or heuristic changes. |

> **Rule:** Never pool Stage 1 and Stage 2 together when evaluating a hypothesis *chosen* on Stage 1. Report Stage 1 and Stage 2 separately; pool all 24 tasks **only** for fixed, pre-registered baselines that were never selected between stages (such as the default `monotonic-prefix-fallback` + `qroot-density` graph-on vs. graph-off ablation).

---

## 2. Repository-Selection Criteria & Rejection Rules

Select and SHA-pin all 6 repositories **before** running CodeWinnow against any of them. Record both selected repos and any rejected candidates with reasons.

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

**4 realistic engineering tasks per repository** (12 Stage 1 + 12 Stage 2 = 24 total), covering 4 distinct categories:
1. **Flow understanding** — trace execution across components/modules.
2. **Modification impact** — change a signature/contract and identify affected callers & tests.
3. **Defect / cross-module investigation** — diagnose an interaction across files/modules.
4. **Test-intent task** — fix behavior + add/update focused regression tests.

**Blinding protocol (strict separation):**
- **Agent 1 (Validation Lead):** Pins all 6 repos upfront, executes CodeWinnow, logs outputs, computes metrics.
- **Agent 2 (Independent Dependency Auditor):** Samples ~10–12 source files per language per stage, inspects source code **only** (never resolver code or graph output), and freezes expected edges/non-edges JSON **before** graph comparison.
- **Agent 3 (Independent Task Reviewer):** Authors all 24 realistic tasks across all 6 repos and freezes `relevantFiles` (`importance: 'core' | 'supporting'`) + `plausibleUnnecessaryFiles` **before** Stage 1 executes.
- **Separate OOS FP check:** Performed by an independent reviewer agent whenever quota permits. If any agent hits quota exhaustion or independence breaks, **stop and disclose immediately** in the report (do not silently substitute Agent 1 and call it blind).

---

## 4. Budgets & Experimental Arms

**Budget ladder (exact packet tokenization, Markdown format):**
`[2000, 4000, 8000, 16000, unbudgeted]`

**Primary budgeted tiers for decision rules:** `4000` and `8000` tokens (`2000`, `16000`, and `unbudgeted` are reported **descriptively** for full-curve transparency).

**Arms executed on every task × budget:**
1. **Incumbent default (`v1.4.0`):** `packingStrategy: 'monotonic-prefix-fallback'`, `rankingStrategy: 'qroot-density'`, `disableGraphExpansion: false`.
2. **Graph-off ablation:** Same as (1) with `disableGraphExpansion: true` — executed at **every tier** (`2K, 4K, 8K, 16K, unbudgeted`).
3. **Packing candidate:** `packingStrategy: 'best-fit'`, `rankingStrategy: 'qroot-density'`, `disableGraphExpansion: false`.
4. **Ranking candidate:** `rankingStrategy: 'log-density'` under **both** `monotonic-prefix-fallback` and `best-fit` (paired so packing vs. ranking are never confounded), plus `disableGraphExpansion: true` comparator under the Stage 1 winner.
5. **Pre-WS5 reference arm (`sqrt-density`):** `rankingStrategy: 'sqrt-density'`, `packingStrategy: 'monotonic-prefix-fallback'` (isolates `R0 → R2`/`R1` with DEF-2 & DEF-4 held constant).

---

## 5. Primary Endpoints, Unit of Analysis & Pre-Registered Decision Rules

Keep **Dependency-Graph Accuracy** (audited-sample TP/FP/FN/P/R/F1 per language and `edgeKind`) **strictly separate** from **Context-Selection Quality**.

### Unit of Analysis (Avoiding Correlated-Pair Pseudo-Replication)
For every task $t$, define its composite primary score across the two primary budgets as:

$$\bar{c}_t = \frac{\text{coreRecall}_t(4000) + \text{coreRecall}_t(8000)}{2}$$

and similarly $\bar{d}_t = \frac{\text{distRate}_t(4000) + \text{distRate}_t(8000)}{2}$.  
**All Stage 1 and Stage 2 win/tie/loss counts and means are computed across independent tasks (12 tasks in Stage 1, 12 new tasks in Stage 2)** — **never** across 24 correlated task × budget pairs. Ties use tolerance `1e-9`.

### Secondary Endpoints (reported alongside primary)
- Mean `relRecall` (all ground-truth `relevantFiles`)
- Mean `distRate` (fraction of `plausibleUnnecessaryFiles` admitted)
- Empty-output failure rate (tasks returning `0` files when ≥1 eligible file fits)
- Token budget utilization (`selectedTokens / maxOutputTokens`)
- Selection determinism (forward vs. reversed input order + symlinked root)
- Per-task execution time (monitoring deferred quadratic `computePacketTokens`)

### 5.1 Numeric Graph-Lift Bar (Primary Budgeted Tiers Only: `4000` and `8000`)
Applied **only** at the two primary budgeted tiers (`4000` and `8000`), yielding **6 primary language × tier verdicts** (`ts-js`, `python`, `java` × `{4000, 8000}`).  
*(Note: `unbudgeted`, `2000`, and `16000` are **excluded** from the pass/fail gate and reported descriptively — unbudgeted `coreRecall` saturates near `1.0` and dev `ΔcoreRecall` was `0.0000`, making a `+0.05` unbudgeted gate structurally near-unattainable.)*

**Verdict per `(language, budget)` cell** (comparing incumbent `monotonic-prefix-fallback` + `qroot-density` graph-on vs. graph-off):
- **`PASS` (positive lift):** mean $\Delta\text{coreRecall} \ge +0.05$ **AND** `wins > losses` on `coreHits` across the tasks in that language at that tier. *(When baseline graph-off `coreRecall ≥ 0.90`, substitute `relRecall` with the same bar.)*
- **`HARMFUL` (negative lift):** mean $\Delta\text{coreRecall} \le -0.05$ **AND** `losses > wins` on `coreHits`. Consequence: report *"graph expansion hurt selection"* for that cell and file a WS6 hub-dampening/ranking defect.
- **`NEUTRAL` (no demonstrated lift):** all other cases (including ties or small deltas). Consequence: report *"no demonstrated graph lift"* (do not claim graph benefit for that cell).

**Stage application & aggregation:**
- Compute all 6 cell verdicts **separately** for Stage 1 (4 tasks/language) and Stage 2 (4 tasks/language).
- Because the default arm is fixed and never selected between stages, also report the **pooled 8-task/language** 6 cell verdicts across all 24 tasks.
- **No grand-average masking:** Always report the count explicitly as *"X of 6 language × budget-tier cells `PASS`, Y `NEUTRAL`, Z `HARMFUL`"* alongside the individual cell table.

### 5.2 `best-fit` vs. Option B (`monotonic-prefix-fallback`) Decision Rule
**Stage 1 selection gate (12 independent Stage 1 tasks, using $\bar{c}_t$ and $\bar{d}_t$):**  
Primary pairing is **`qroot-density`**; **`log-density`** is a non-confounding sensitivity check. Propose flipping the default to `'best-fit'` for Stage 2 confirmation **only if both hold**:
1. **Primary (`qroot-density`):** mean $\Delta\bar{c} \ge +0.05$, `wins > losses` across the 12 tasks, **AND** mean $\Delta\bar{d} \le +0.02$.
2. **Sensitivity (`log-density`):** mean $\Delta\bar{c} \ge 0.00$ (no reversal / harmful packing×ranking interaction under the alternative ranking arm).

Otherwise, **Option B (`monotonic-prefix-fallback`)** remains the incumbent default (and `'best-fit'` is still run in Stage 2 only as descriptive evidence).

### 5.3 `log-density` (`R1`) vs. `qroot-density` (`R2`) Decision Rule
**Stage 1 selection gate (12 independent Stage 1 tasks, paired under the packing policy selected by §5.2):**  
Propose promoting **`log-density`** for Stage 2 confirmation **only if**:
- mean $\Delta\bar{c} \ge +0.05$, `wins > losses` across the 12 tasks, **AND** mean $\Delta\bar{d} \le +0.02$.

Otherwise, **`qroot-density`** remains the incumbent default.

### 5.4 Stage 2 Confirmation & Replication Bar
If Stage 1 proposes flipping packing (`best-fit`), ranking (`log-density`), or both, **Stage 2 executes BOTH**:
- the **incumbent default** (`monotonic-prefix-fallback` + `qroot-density`, plus its `disableGraphExpansion: true` comparator), **AND**
- the **frozen Stage 1 candidate arm** (plus its `disableGraphExpansion: true` comparator)

on the 12 pre-frozen unseen Stage 2 tasks with **zero code or heuristic changes**.

**Confirmation bar (on the 12 Stage 2 tasks, candidate vs. incumbent default):**
- **Confirmed:** mean $\Delta\bar{c} \ge +0.03$, `wins > losses` (strictly positive sign replication), **AND** mean $\Delta\bar{d} \le +0.02$. Consequence: authorize a separate post-WS5 PR to flip the CLI default (with version bump).
- **Not confirmed:** Retain the incumbent default and report the non-replication verbatim (do not re-tune on Stage 2).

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
  "gtSha256": "<64-char-sha256>",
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
- **DEF-4 config/doc seed note:** `.json` remains in `CODE_EXTENSIONS` (seed-eligible), whereas `.yaml`/`.toml`/`.xml`/`.sh` do not; one matching code seed can suppress all config/doc seeds on config-led or doc-intent tasks. Phase B tracks whether this causes any misses in Task Category 1–4.
- **No mid-eval patching:** Defects discovered during Phase B are logged in the defect register with reproduction details and fixed in a subsequent workstream, never patched mid-stage.
