# CodeWinnow — SQL Slice 1 Held-Out Evaluation Protocol

**Baseline CodeWinnow commit:** `f4b5b3a3249dd634b337c5603112ea284ccf12b5` (post PR #13 squash-merge)  
**Versions:** `algorithmVersion: "1.5.0"`, `schemaVersion: "1.2.0"`, `package.json: "0.2.0"`  
**Pre-registration rule:** This file is committed **alone** as the first commit on `eval/sql-slice-1`, before any repository is cloned, inspected, or evaluated.

---

## 1. Held-Out Public dbt Projects

None of these projects were used in CodeWinnow development fixtures or unit tests.

| ID | Project | Source URL | Pinned Commit SHA | License | Ground-Truth `manifest.json` Source |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `jaffle` | `dbt-labs/jaffle_shop_duckdb` | https://github.com/dbt-labs/jaffle_shop_duckdb | `20cc904370818ceab08cf19f8fd196e9e81def88` | Apache-2.0 | Produced via `dbt parse` / `dbt compile` at pinned commit (using `dbt-duckdb`) |
| `github` | `fivetran/dbt_github` | https://github.com/fivetran/dbt_github | `14ea5cc2166b8e61b29756459fdb31f8df240087` | Apache-2.0 | Committed in repo (`docs/manifest.json`) at pinned commit |
| `stripe` | `fivetran/dbt_stripe` | https://github.com/fivetran/dbt_stripe | `348c8954b5517995e3e0a90e21b7ab2fc59d3bf2` | Apache-2.0 | Committed in repo (`docs/manifest.json`) at pinned commit |

*Substitution backup (only if `jaffle` manifest generation fails offline/tooling):* `fivetran/dbt_hubspot` (`https://github.com/fivetran/dbt_hubspot`, pinned `f8448af0eb72709e2cfb1c30445253ba77bbf987`, Apache-2.0, committed `docs/manifest.json`). Any substitution will be disclosed explicitly in `REPORT.md`.

---

## 2. Ground Truth & Node Mapping

For each project, the dbt `manifest.json` is the sole dependency ground truth:

- Consider every `model` node in `manifest.nodes` whose `original_file_path` ends with `.sql` and exists in the repository working tree.
- For each such model node `M`, inspect every dependency ID `D` in `M.depends_on.nodes`:
  - **Model-to-model (`model.*`):** map `D` to its `original_file_path` if `D` belongs to the evaluated repository and its `.sql` file exists in-repo.
  - **Model-to-source (`source.*`):** map `D` to `manifest.sources[D].original_file_path` if that YAML file exists in-repo.
  - **Non-SQL / out-of-repo dependencies** (seeds `.csv`, snapshots, analyses, macros, external dbt packages whose files do not exist inside the evaluated repo working tree): excluded from expected in-repo `dbt-ref` edges and counted **separately** as out-of-scope manifest dependencies (not folded into TP/FP/FN).
- Compare the deduplicated set of expected in-repo `(from_file, to_file)` pairs against the deduplicated set of resolver-emitted `dbt-ref` edges where `from_file` is an evaluated manifest model file.

*(Note: `sql-lineage` edges are reported separately as descriptive diagnostics if any are emitted on dbt repos; the primary audit counts strictly evaluate `dbt-ref` edges against manifest `depends_on.nodes`.)*

---

## 3. Audit Metrics & Separate Abstention Accounting

Report the following **four counts separately** per project and pooled:

- **TP (True Positive):** `(from, to)` is both in the expected in-repo manifest set and emitted as a `dbt-ref` edge by CodeWinnow.
- **FP (False Positive):** `(from, to)` is emitted as a `dbt-ref` edge by CodeWinnow (from an evaluated model file) but is **not** in the expected in-repo manifest set. Every FP will be listed individually in `REPORT.md` with exact file paths and root cause.
- **FN (False Negative):** `(from, to)` is in the expected in-repo manifest set but was **not** emitted as a `dbt-ref` edge by CodeWinnow.
- **Abstentions:** Static Jinja `ref(...)` / `source(...)` calls and manifest dependencies that the resolver intentionally declined to emit (ambiguous model stem, missing target file, ambiguous/missing YAML source file, dynamic Jinja control block, two-argument `ref('pkg', 'model')`).

**Rule:** Abstentions are **never** folded into TP, precision, or recall calculations. Precision = `TP / (TP + FP)` and Recall = `TP / (TP + FN)` are reported strictly over the emitted and expected counts, with abstentions reported in their own column.

---

## 4. Known Recall Limits (Expected FN Sources, Not Surprises)

The following limitations are known by design for SQL slice 1 (`algorithmVersion: "1.5.0"`) and are expected FN sources:

1. **Comma joins** (implicit cross joins via `FROM a, b`).
2. **Two-argument `ref('package', 'model')`** (only single-argument `ref('model')` is matched).
3. **File-global CTE shadowing** (a CTE defined anywhere in a file shadows unqualified references of the same name across the entire file).
4. **Dynamic Jinja** (`ref`/`source` inside `for`/`if`/`elif`/`else`/`macro` blocks, non-literal arguments, conditional expressions).
5. **Sources without in-repo YAML definitions** (e.g., sources defined in external dbt packages such as `dbt_github_source` / `dbt_stripe_source` when those packages are not vendored in-repo).

---

## 5. Stop Rule

> **Hard stop rule:** If the pooled or per-project **FP rate on emitted `dbt-ref` edges exceeds 5%** (`FP / (TP + FP) > 0.05`), **stop and report before writing any accuracy claims**. Do not modify `src/` on this branch.

---

## 6. Selection Cells (Graph-On vs. Graph-Off)

Run **6 task-style engineering queries** (2 per project) using `selectTaskFiles` at the **same budget (`maxOutputTokens: 4000`)**, comparing:

- **Graph-on:** default `selectTaskFiles(files, query, { maxOutputTokens: 4000 })`
- **Graph-off:** `selectTaskFiles(files, query, { maxOutputTokens: 4000, disableGraphExpansion: true })`

Ground-truth relevant set for each cell is derived **mechanically from `manifest.json`** (zero hand-tuning): the matched target model file(s) plus their direct in-repo upstream `depends_on.nodes` model/source files.

| Cell ID | Project | Pre-Registered Task Query |
| :--- | :--- | :--- |
| `jaffle-1` | `jaffle` | `Fix customer lifetime value aggregation logic in orders and customers model` |
| `jaffle-2` | `jaffle` | `Update payment method breakdown calculation in orders model` |
| `github-1` | `github` | `Fix pull request review and merge metrics calculation` |
| `github-2` | `github` | `Update issue close time and label aggregation logic` |
| `stripe-1` | `stripe` | `Fix customer invoice and subscription revenue metrics` |
| `stripe-2` | `stripe` | `Update payment intent and refund balance transaction rollup` |

For every cell, report:
- Target model(s) & ground-truth relevant files (from `manifest.json`)
- Graph-off selected set vs. Graph-on selected set
- Added files (`on \ off`), dropped files (`off \ on`)
- Relevant recall change (`Δ`)
- **Harmful cell flag:** `HARMFUL` if graph-on **drops at least one ground-truth-relevant file that graph-off kept**; otherwise `PASS` (net gain on relevant recall, 0 drops) or `NEUTRAL`.

---

## 7. Scope & Non-Changes

- Do **not** modify `src/`, `README.md`, `CHANGELOG.md`, or any existing `ground-truth.json` in `eval/sql-slice-1`.
- Clone evaluated repositories externally under `/tmp/cw-sql-eval/repos/` (do not commit third-party source trees).
- Commit harness scripts and JSON/Markdown results under `benchmarks/sql-slice-1/`.
