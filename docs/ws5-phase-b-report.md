# CodeWinnow — WS5 Phase B: Pre-Registered Two-Stage Held-Out Evaluation Report

**Baseline:** Frozen `main` @ `4c2deea71320c76a79b34d33e4502bd6900a8056` (PR #7 squash-merge)  
**Versions:** `algorithmVersion: "1.4.0"`, `schemaVersion: "1.2.0"`, `package.json: "0.2.0"`  
**Protocol:** [docs/ws5-phase-b-protocol.md](ws5-phase-b-protocol.md)  
**CodeWinnow repository modifications during Phase B:** **None** (`git status` clean, HEAD unchanged at `4c2deea71320`)  
**Total exact selector evaluations:** **720 scored calls** (`360` Stage 1 + `360` Stage 2, zero approximations) **+ 12 determinism calls** (`6` Stage 1 + `6` Stage 2: reversed input order and symlinked root at `8K`)  
**Runtime environment:** Node.js `v22.23.5`, Linux VM, external evaluation harness at `/tmp/cw-ws5-eval/scripts/run_stage.mjs`

---

## 1. Executive Summary

WS5 Phase B executed the pre-registered two-stage held-out evaluation across **6 previously unseen public repositories** (2 per language: TypeScript/JS, Python, Java; **2,583 validated files** [`141 + 227 + 175 + 524 + 146 + 1,370`], **4,158 local dependency edges**, **24 realistic engineering tasks**, **24 blind dependency-audit files / 194 unique expected edges**, and **48 independent out-of-sample edges**). All 6 repositories and all 4 blind ground-truth JSONs were **SHA-pinned and hash-frozen prior to any Stage 1 CodeWinnow run** *(recorded/attested via `freeze-hashes.json`; timestamps consistent with stage result generation)*.

### Key Findings (No Cherry-Picking)

1. **Dependency-graph accuracy (audited-sample only) is very strong across all 3 languages:**
   - **Java:** **101/101 TP, 0 FP, 0 FN (100.0% P / 100.0% R)** across `awaitility` (Maven) & `spotless` (Gradle) + **16/16 OOS TP**. *(Note: real-world duplicate-FQN ambiguity was still not triggered — `0` ambiguous diagnostics in both repos.)*
   - **Python (Slice 1 static graph framing):** **62/64 TP, 0 FP, 2 FN (100.0% P / 96.88% R)** across `click` (`src/` layout) & `starlette` (flat layout) + **16/16 OOS TP**. Both FNs are the already-disclosed deferred **P-H4** limitation (`from . import sub` parent `__init__.py` edge in `click`).
   - **TypeScript/JS:** **29/29 TP, 1 FP, 0 FN (96.67% P / 100.0% R)** across `unstorage` & `hono` + **16/16 OOS TP**. The single FP (`hono/adapters/aws-lambda/src/handler.ts` → `index.ts`) exposed a real **unstripped JSDoc comment import bug** (`DEF-TS-COMMENTS`).

2. **Pre-registration prevented three dev-set overfitting traps:**
   - Neither `best-fit` nor `log-density` cleared the Stage 1 promotion gate (`§5.2`/`§5.3`), so **`monotonic-prefix-fallback` + `qroot-density` remain the incumbent default**.
   - Although `log_best_fit` led descriptively in Stage 1, **`log-density` lost to `qroot-density` on unseen Stage 2 under BOTH packings** (`fallback`: `-0.0347`, `0W/9T/3L`; `best-fit`: `-0.0208`, `0W/11T/1L`).
   - Most importantly, **`qroot-density` (selected on 6 Java dev tasks in WS5 Phase A) trailed pre-WS5 `sqrt-density` on BOTH unseen stages** (Stage 1: `-0.0167`, `1W/9T/2L`; Stage 2: `-0.0382`, `1W/7T/4L`; pooled descriptive: `-0.0274`, `2W/16T/6L`).

3. **Graph expansion does NOT yet demonstrate consistent budgeted lift across languages:**
   - **Stage 1 (6 primary cells):** **1 `PASS` (`ts-js @ 4K`), 5 `NEUTRAL`, 0 `HARMFUL`**.
   - **Stage 2 (6 primary cells):** **1 `PASS` (`java @ 8K`), 3 `NEUTRAL`, 2 `HARMFUL` (`ts-js @ 8K`: `-0.0625`, `java @ 4K`: `-0.0833`)**.
   - **Pooled fixed default arm (24 tasks, 8/lang, 6 primary cells):** **0 `PASS`, 6 `NEUTRAL`, 0 `HARMFUL`**.
   - Unbudgeted (descriptive only), graph expansion consistently improves recall (`coreRecall`: `0.824 → 0.845`, `relRecall`: `0.555 → 0.601`), **showing the graph finds genuinely relevant files — but under tight 4K/8K budgets, expanded neighbors frequently displace higher-priority core files**.

4. **`best-fit` packing showed a clean, zero-loss positive trend across all 24 unseen tasks (not yet crossing `+0.05` under `qroot-density`):**
   - `best_fit_qroot` vs. `default`: Stage 1 `+0.0250` (`1W/11T/0L`), Stage 2 `+0.0382` (`3W/9T/0L`), pooled descriptive **`+0.0316` (`4W/20T/0L`, `Δd̄ = +0.0174`)**.
   - Under `log-density`: Stage 1 `+0.0604` (`4W/8T/0L`), Stage 2 `+0.0521` (`4W/8T/0L`), pooled descriptive **`+0.0562` (`8W/16T/0L`, `Δd̄ = +0.0208`)**.
   - **Empty-output failure rate** (returning 0 files when ≥1 ranked eligible whole file fits): **0 / 96 (0.0%)** across all 24 tasks × 4 budgeted tiers. The 3 empty outputs (`click-t3 @ 2K/4K`, `click-t4 @ 2K`) were also empty under `best-fit` because zero ranked eligible monolithic Python files fit in budget.

---

## 2. Upfront Freeze Provenance & Repository Profiles

All 6 repositories were cloned under `/tmp/cw-ws5-eval/repos/`, SHA-pinned, and independently audited **before any Stage 1 CodeWinnow run executed** *(recorded/attested prior to execution; timestamps consistent between `freeze-hashes.json` and `stage{1,2}-results.json`)*.

| Stage | Slot | Repository | Upstream SHA | License | Validated Files | Size | Edges | Layout |
| :---: | :---: | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| 1 | `ts-1` | `unjs/unstorage` | `5781aae96f7f34820a99e447df29ceead97e9210` | MIT | 141 | 0.56 MB | 175 | Multi-driver TS library |
| 1 | `py-1` | `pallets/click` | `fb0a8e1a6283e5267478120a6cc0a01909fff3b0` | BSD-3 | 227 | 1.50 MB | 213 | `src/click/` layout |
| 1 | `java-1` | `awaitility/awaitility` | `5f0be7eab3a1993e265823407f3ca632313498dc` | Apache-2.0 | 175 | 0.80 MB | 409 | 7 Maven modules (`146` `.java`) |
| 2 | `ts-2` | `honojs/hono` | `120a57190e7193187a0e8e40dba08894acedb98c` | MIT | 524 | 3.13 MB | 875 | TS framework + adapters |
| 2 | `py-2` | `Kludex/starlette` | `a82d6354056b4a4e6454d95868677077b7fbb60d` | BSD-3 | 146 | 1.34 MB | 415 | Flat `starlette/` layout |
| 2 | `java-2` | `diffplug/spotless` | `f33e49e42aed469fffd75d8890707d4a2371901f` | Apache-2.0 | 1,370 | 4.21 MB | 2,071 | 6 Gradle modules (`685` `.java`) |

### Frozen Integrity Hashes (`/tmp/cw-ws5-eval/frozen/freeze-hashes.json`)

Recorded at `2027-01-02T07:20:39.388895+00:00` (`zeroCodeWinnowRunsExecutedPriorToFreeze: true`):

| File | Bytes | SHA-256 |
| :--- | :---: | :--- |
| `repos-manifest.json` | 3,120 | `cc8125ed71d2120ea2f779c9a2ed01982d8003ef0c28047c534545119f4b65a2` |
| `stage1-deps-gt.json` | 32,508 | `5125d9321a7808c55c5fb7c64c3878d0d20212a2a4d16c0d060315a0695a4311` |
| `stage1-tasks-gt.json` | 40,951 | `9f8a7140b6ef9e335d6f8917344554a307f4815790973c499478ed02869fbe63` |
| `stage2-deps-gt.json` | 28,474 | `9b08378572867471fb493bbaf44b393b91842ffd95413f038f231d38de5c0577` |
| `stage2-tasks-gt.json` | 34,622 | `f4b2696888f4c7510df5d74c2419ece351caf513f9f920cb2583b02e4530e7e1` |

*Rejected candidates:* `ben-manes/caffeine`, `openzipkin/zipkin`, `kysely-org/kysely`, `ajv-validator/ajv`, `mockito/mockito` (skipped for larger repo history/tree sizes in favor of `<15 MB` / `<1,400` files).

---

## 3. Dependency-Graph Accuracy (Audited-Sample Only)

> [!IMPORTANT]
> All precision, recall, and F1 figures below are **audited-sample metrics** over 24 independently authored blind source files (4/repo) plus a separate 48-edge independent out-of-sample (OOS) precision audit (8/repo). Do **not** extrapolate these figures as whole-repository guarantees.
>
> **Python framing (per PR #6):** Items **P-H2, P-H4, P-H5, P-H6 remainder, P-H7, and P-H8** remain open; Python results evaluate *context-selection quality given the current static Python graph*, not CPython-equivalent resolution.

### 3.1 Blind Primary Audit (24 Files, 194 Unique Expected Targets)

| Stage | Language / Edge Kind | TP | FP | FN | Precision | Recall | F1 |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 1 | `typescript` (`ts-relative`) | 13 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 |
| 1 | `python` (`py-import`) | 22 | 0 | 2 | 1.0000 | 0.9167 | 0.9565 |
| 1 | `java` (`java-import`: 33, `java-same-package`: 33)* | 66 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 |
| 2 | `typescript` (`ts-relative`) | 16 | 1 | 0 | 0.9412 | 1.0000 | 0.9697 |
| 2 | `python` (`py-import`) | 40 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 |
| 2 | `java` (`java-import`: 18, `java-same-package`: 17) | 35 | 0 | 0 | 1.0000 | 1.0000 | 1.0000 |

*\*Dual-kind annotation note:* In `awaitility` (`ConditionAwaiter.java` and `ConditionFactory.java`), Agent 2A listed `FailFastCondition.java` under both `java-import` (nested-type import) and `java-same-package` (unqualified type reference). The graph correctly stores one edge with authoritative precedence `java-import` (`66` unique targets vs `68` raw entries).

### 3.2 Exact Audit Discrepancies

- **TS FP (Stage 2):** `hono/adapters/aws-lambda/src/handler.ts` → `adapters/aws-lambda/src/index.ts` (`ts-relative`). Cause: JSDoc comment examples at **L224** and **L237** (`* import { handle } from './index'`) are matched by `ts-js-resolver.ts` without comment stripping (`DEF-TS-COMMENTS`).
- **Python FNs (Stage 1):**
  - `click/src/click/core.py` → `src/click/__init__.py` (`L26: from . import types`)
  - `click/src/click/testing.py` → `src/click/__init__.py` (`L14-17: from . import _compat, formatting, termui, utils`)
  - Cause: already-registered deferred **P-H4** (parent `__init__.py` missing on relative `from . import sub`).

### 3.3 Independent Blind Out-of-Sample (OOS) Edge Audit (48 Edges)

Fresh read-only `research` subagents audited 8 deterministically SHA-256-sampled emitted edges per repo outside the primary audited files (never reading `src/graph/*` or results JSONs):

- **Stage 1 OOS (`stage1-oos-audit.json`):** **24 / 24 TP, 0 FP** (`8 ts-relative`, `8 py-import`, `5 java-same-package`, `3 java-import`).
- **Stage 2 OOS (`stage2-oos-audit.json`):** **24 / 24 TP, 0 FP** (`8 ts-relative`, `8 py-import`, `5 java-import`, `3 java-same-package`).
- **Java source-root & diagnostic notes:**
  - `awaitility`: 146 `.java` (63 test), 6 roots (`3 main`, `3 test`), `564` unresolved external/JDK diagnostics, **`0` ambiguous diagnostics**.
  - `spotless`: 685 `.java` (253 test), 38 roots (`5 main`, `5 test`, `27 custom`, `1 unknown`), `3,984` unresolved external/JDK diagnostics, **`0` ambiguous diagnostics**.

---

## 4. Pre-Registered Context-Selection Results

### 4.1 §5.1 Graph-Lift Bar (6 Primary Language × Tier Cells, Incumbent Default Arm)

| Stage | Cell (`lang @ tier`) | Metric | Base Graph-Off | Mean Δ | W / T / L | Verdict |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: |
| 1 | `ts-js @ 4000` | `coreRecall` | 0.3708 | **+0.0625** | 1 / 3 / 0 | **PASS** |
| 1 | `ts-js @ 8000` | `coreRecall` | 0.6917 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 1 | `python @ 4000` | `coreRecall` | 0.1250 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 1 | `python @ 8000` | `coreRecall` | 0.2917 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 1 | `java @ 4000` | `coreRecall` | 0.4333 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 1 | `java @ 8000` | `coreRecall` | 0.5667 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| **1** | **Totals** | | | | | **1 PASS, 5 NEUTRAL, 0 HARMFUL** |
| 2 | `ts-js @ 4000` | `coreRecall` | 0.3542 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 2 | `ts-js @ 8000` | `coreRecall` | 0.6875 | **-0.0625** | 0 / 3 / 1 | **HARMFUL** |
| 2 | `python @ 4000` | `coreRecall` | 0.3750 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 2 | `python @ 8000` | `coreRecall` | 0.6042 | 0.0000 | 0 / 4 / 0 | NEUTRAL |
| 2 | `java @ 4000` | `coreRecall` | 0.6458 | **-0.0833** | 0 / 3 / 1 | **HARMFUL** |
| 2 | `java @ 8000` | `coreRecall` | 0.7917 | **+0.0625** | 1 / 3 / 0 | **PASS** |
| **2** | **Totals** | | | | | **1 PASS, 3 NEUTRAL, 2 HARMFUL** |
| Pooled (24) | `ts-js @ 4000` | `coreRecall` | 0.3625 | +0.0312 | 1 / 7 / 0 | NEUTRAL |
| Pooled (24) | `ts-js @ 8000` | `coreRecall` | 0.6896 | -0.0312 | 0 / 7 / 1 | NEUTRAL |
| Pooled (24) | `python @ 4000` | `coreRecall` | 0.2500 | 0.0000 | 0 / 8 / 0 | NEUTRAL |
| Pooled (24) | `python @ 8000` | `coreRecall` | 0.4479 | 0.0000 | 0 / 8 / 0 | NEUTRAL |
| Pooled (24) | `java @ 4000` | `coreRecall` | 0.5396 | -0.0417 | 0 / 7 / 1 | NEUTRAL |
| Pooled (24) | `java @ 8000` | `coreRecall` | 0.6792 | +0.0312 | 1 / 7 / 0 | NEUTRAL |
| **Pooled** | **Totals** | | | | | **0 PASS, 6 NEUTRAL, 0 HARMFUL** |

#### Root-Cause Diagnosis of the 2 `HARMFUL` Cells (Stage 2)
1. **`ts-js @ 8000` (`hono-t1`):** Graph expansion dropped core file `src/router/smart-router/router.ts` (`3/4 → 2/4`, tokens `6,555 → 5,232`), because a boosted neighbor halted the monotonic prefix earlier before `router.ts` could enter.
2. **`java @ 4000` (`spotless-t3`):** Graph expansion dropped core file `ImportOrderStep.java` (`2/3 → 1/3`, tokens `2,426 → 1,191`), leaving only `ImportSorter.java` under 4K!
- Meanwhile, **`java @ 8000` (`spotless-t2`)** shows the positive flip side: graph expansion recovered `PluginFingerprint.java` + `UpToDateChecker.java` (`core: 3/4 → 4/4`, `rel: 5/7 → 7/7`).

### 4.2 §5.2 & §5.3 Packing and Ranking Gates (Unit of Analysis: Task-Level Composite $\bar{c}_t$)

| Comparison | Stage 1 (12 tasks) | Stage 2 (12 tasks) | Pooled 24 (desc. only) | Gate Result |
| :--- | :--- | :--- | :--- | :--- |
| **`best-fit` vs. fallback (`qroot`)** | `Δc̄=+0.0250`, `Δd̄=+0.0208`, `1W/11T/0L` | `Δc̄=+0.0382`, `Δd̄=+0.0139`, `3W/9T/0L` | `Δc̄=+0.0316`, `Δd̄=+0.0174`, `4W/20T/0L` | **Retain fallback** |
| **`best-fit` vs. fallback (`log`, sens.)** | `Δc̄=+0.0604`, `Δd̄=0.0000`, `4W/8T/0L` | `Δc̄=+0.0521`, `Δd̄=+0.0417`, `4W/8T/0L` | `Δc̄=+0.0562`, `Δd̄=+0.0208`, `8W/16T/0L` | *Sensitivity positive* |
| **`log-density` vs. `qroot` (fallback)** | `Δc̄=-0.0076`, `Δd̄=-0.0104`, `1W/8T/3L` | `Δc̄=-0.0347`, `Δd̄=-0.0139`, `0W/9T/3L` | `Δc̄=-0.0212`, `Δd̄=-0.0122`, `1W/17T/6L` | **Retain `qroot`** |
| **`log-density` vs. `qroot` (`best-fit`)** | `Δc̄=+0.0278`, `Δd̄=-0.0313`, `1W/11T/0L` | `Δc̄=-0.0208`, `Δd̄=+0.0139`, `0W/11T/1L` | `Δc̄=+0.0035`, `Δd̄=-0.0087`, `1W/22T/1L` | *No consistent win* |
| **`qroot` vs. `sqrt` (pre-WS5 ref)** | `Δc̄=-0.0167`, `Δd̄=0.0000`, `1W/9T/2L` | `Δc̄=-0.0382`, `Δd̄=-0.0139`, `1W/7T/4L` | `Δc̄=-0.0274`, `Δd̄=-0.0069`, `2W/16T/6L` | **WS6 finding!** |

### 4.3 Full 5-Tier Descriptive Curve (Pooled Across All 24 Tasks)

| Arm | `2K` (`c / r / d`) | `4K` (`c / r / d`) | `8K` (`c / r / d`) | `16K` (`c / r / d`) | `unb` (`c / r / d`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `default` (`fallback + qroot`) | `0.251 / 0.159 / 0.010` | `0.381 / 0.241 / 0.035` | `0.606 / 0.390 / 0.052` | `0.718 / 0.496 / 0.139` | `0.845 / 0.601 / 0.264` |
| `default_graph_off` | `0.251 / 0.144 / 0.010` | `0.384 / 0.229 / 0.035` | `0.606 / 0.376 / 0.049` | `0.697 / 0.450 / 0.128` | `0.824 / 0.555 / 0.205` |
| `best_fit_qroot` | `0.272 / 0.171 / 0.010` | `0.403 / 0.269 / 0.049` | `0.647 / 0.429 / 0.073` | `0.737 / 0.515 / 0.149` | `0.845 / 0.601 / 0.264` |
| `log_fallback` | `0.261 / 0.156 / 0.010` | `0.392 / 0.226 / 0.024` | `0.551 / 0.349 / 0.038` | `0.673 / 0.457 / 0.139` | `0.845 / 0.601 / 0.264` |
| `log_best_fit` | `0.272 / 0.171 / 0.010` | `0.417 / 0.267 / 0.038` | `0.640 / 0.418 / 0.066` | `0.737 / 0.515 / 0.149` | `0.845 / 0.601 / 0.264` |
| `sqrt_fallback` *(pre-WS5)* | `0.253 / 0.159 / 0.010` | `0.417 / 0.263 / 0.038` | `0.624 / 0.417 / 0.062` | `0.726 / 0.503 / 0.153` | `0.845 / 0.601 / 0.264` |

---

## 5. Determinism, Utilization & Performance

- **Determinism:** **6 / 6 repositories exact match** (forward vs. reversed input order AND forward vs. symlinked root at `8K`).
- **Performance (scale bound `<15 s/call`):** **0 calls exceeded `15 s`** (`0` slow-call alerts).
  - Stage 1 max elapsed: **`1,043.8 ms`** (`click`, 227 files).
  - Stage 2 max elapsed: **`3,317.9 ms`** (`spotless`, 1,370 files).
- **Budget utilization (default arm):**
  - Stage 1: `2K: 50.4%`, `4K: 71.7%`, `8K: 71.1%`, `16K: 70.6%` (`fallback: 0/48`, `empty: 3/48` — all 3 had zero eligible whole files fitting in budget).
  - Stage 2: `2K: 64.8%`, `4K: 61.8%`, `8K: 77.8%`, `16K: 73.6%` (`fallback: 0/48`, `empty: 0/48`).

---

## 6. WS6 Defect & Hypothesis Register (Newly Discovered in Phase B)

| ID | Severity | Area | Finding & Evidence |
| :--- | :---: | :--- | :--- |
| **DEF-TS-COMMENTS** | High | TS/JS Resolver | `ts-js-resolver.ts` matches `import ... from './...'` inside JSDoc comments (`hono/adapters/aws-lambda/src/handler.ts` L224, L237 → false edge to `index.ts`). Fix: strip comments/strings before regex extraction. |
| **DEF-LIB-IMPORT** | Medium | Packaging / CLI | Importing `dist/index.mjs` executes top-level `program.parse()` (`src/index.ts:66`), crashing programmatic consumers whose `process.argv` carries non-CLI flags. Fix: separate library entry from CLI bin entry or guard `program.parse()`. |
| **DEF-GRAPH-DISPLACEMENT** | High | Selector / Graph | Budgeted graph expansion caused 2 `HARMFUL` cells in Stage 2 (`hono-t1 @ 8K`, `spotless-t3 @ 4K`) by boosting lower-priority neighbors ahead of core seeds and triggering early prefix halts. Fix: prevent graph-expanded neighbors from displacing direct lexical core seeds under tight budgets; consider hub dampening. |
| **DEF-QROOT-REGRESSION** | Medium | Selector Ranking | `qroot-density` (selected on 6 Java dev tasks) trailed pre-WS5 `sqrt-density` on **both** unseen stages (`-0.0167` S1, `-0.0382` S2; pooled `-0.0274`, `2W/16T/6L`). WS6 should test `best-fit` + `sqrt-density` (or `best-fit` + direct-seed protection) on a fresh held-out suite. |
| **HYP-WHOLE-FILE-LIMIT** | Medium | Architecture | Monolithic Python files (`click/core.py`, `click/types.py`, `click/shell_completion.py`) exceed 4K–10K tokens individually, leaving `click-t3 @ 4K` empty under **every** whole-file packing strategy. Long-term lever: AST/symbol-level slicing rather than whole-file packing. |

*Carried forward unchanged:* Python Slice 1 deferred register (**P-H2, P-H4 [confirmed live on `click`], P-H5, P-H6 rem., P-H7, P-H8**, etc.), `spotless` 27 custom source roots (`src/<lang>/java` / fixtures) and `computePacketTokens` quadratic scaling (`3.3 s` @ 1,370 files).

---

## 7. Artifacts & Reproduction

All Phase B evaluation artifacts are preserved in this branch under `benchmarks/ws5/phase-b/` (originally captured externally under `/tmp/cw-ws5-eval/`):
- `benchmarks/ws5/phase-b/frozen/repos-manifest.json`, `freeze-hashes.json`, `stage{1,2}-{deps,tasks}-gt.json`
- `benchmarks/ws5/phase-b/run-stage.mjs` (parameterized with `--cw-root` and `--eval-root`)
- `benchmarks/ws5/phase-b/results/stage{1,2}-results.json` (full per-task/per-arm scores & decisions; 60 entries/arm/stage: 48 budgeted + 12 `unbudgeted`)
- `benchmarks/ws5/phase-b/results/stage{1,2}-provenance.jsonl` (720 sidecar provenance rows matching `docs/ws5-phase-b-protocol.md` §6)
- `benchmarks/ws5/phase-b/results/stage{1,2}-oos-sample.json` & `stage{1,2}-oos-audit.json`

### Exact Reproduction Procedure

> Do **not** modify any file under `benchmarks/ws5/phase-b/frozen/` or `benchmarks/ws5/phase-b/run-stage.mjs`; the harness verifies all SHA-256 hashes and the detached CodeWinnow commit SHA before running.

```bash
# 1. Recreate external eval layout and copy frozen inputs
EVAL_ROOT=/tmp/cw-ws5-eval
CW_CHECKOUT=/tmp/cw-ws5-codewinnow
mkdir -p "$EVAL_ROOT/repos" "$EVAL_ROOT/frozen" "$EVAL_ROOT/results"
cp benchmarks/ws5/phase-b/frozen/* "$EVAL_ROOT/frozen/"

# 2. Create a detached checkout of the frozen baseline commit (4c2deea)
git worktree add --detach "$CW_CHECKOUT" 4c2deea71320c76a79b34d33e4502bd6900a8056

# 3. Clone all 6 repositories into repos/<slug> at their pinned SHAs
clone_pinned() {
  local url="$1" slug="$2" sha="$3"
  git clone --no-checkout "$url" "$EVAL_ROOT/repos/$slug"
  git -C "$EVAL_ROOT/repos/$slug" checkout --detach "$sha"
}
clone_pinned https://github.com/unjs/unstorage       unstorage  5781aae96f7f34820a99e447df29ceead97e9210
clone_pinned https://github.com/pallets/click        click      fb0a8e1a6283e5267478120a6cc0a01909fff3b0
clone_pinned https://github.com/awaitility/awaitility awaitility 5f0be7eab3a1993e265823407f3ca632313498dc
clone_pinned https://github.com/honojs/hono          hono       120a57190e7193187a0e8e40dba08894acedb98c
clone_pinned https://github.com/Kludex/starlette     starlette  a82d6354056b4a4e6454d95868677077b7fbb60d
clone_pinned https://github.com/diffplug/spotless    spotless   f33e49e42aed469fffd75d8890707d4a2371901f

# 4. Run Stage 1 and Stage 2 with the exact parameterized harness
node benchmarks/ws5/phase-b/run-stage.mjs --stage 1 --cw-root "$CW_CHECKOUT" --eval-root "$EVAL_ROOT"
node benchmarks/ws5/phase-b/run-stage.mjs --stage 2 --cw-root "$CW_CHECKOUT" --eval-root "$EVAL_ROOT"
```

Outputs are written to `$EVAL_ROOT/results/stage{1,2}-results.json` and `$EVAL_ROOT/results/stage{1,2}-provenance.jsonl` (720 scored calls + 12 determinism checks across both stages).
