# CodeWinnow — SQL Slice 1 Held-Out Evaluation Report

**Protocol commit (pre-registered alone prior to any clone/run):** `4ae803fac27167200fd1fcdf3b3cf5c7588afa40`  
**Baseline CodeWinnow commit:** `f4b5b3a3249dd634b337c5603112ea284ccf12b5` (post PR #13 squash-merge)  
**Versions:** `algorithmVersion: "1.5.0"`, `schemaVersion: "1.2.0"`, `package.json: "0.2.0"`  
**Runtime:** Node.js `v22.23.4` (`benchmarks/sql-slice-1/run-eval.mjs`, zero `src/` changes)  
**Protocol deviations / substitutions:** **None.** All 3 pre-registered repositories were evaluated at their exact pinned commits; `jaffle` manifest was generated via `dbt parse` (`dbt-core 1.12.8`, `dbt-duckdb 1.12.0`).

---

## 1. Headline Findings

- **Stop rule check (FP rate > 5%):** **Not triggered.** Pooled FP rate on emitted `dbt-ref` edges is **`0 / 133 = 0.00%`** (`0.00%` on every individual project).
- **Pooled `dbt-ref` dependency accuracy (manifest ground truth, abstentions reported separately):**
  - **TP:** `133`
  - **FP:** `0`
  - **FN:** `65`
  - **Abstentions (separate, never folded into accuracy):** `74` (`71` dynamic Jinja, `3` missing model ref [CSV seeds in `jaffle`], `0` two-arg `ref`, `0` ambiguous model ref, `0` missing/ambiguous source YAML)
  - **Precision:** **`1.0000`** (`133 / 133`)
  - **Recall:** **`0.6717`** (`133 / 198`)
- **Selection cells (`maxOutputTokens: 4000`, graph-on vs. graph-off):** **`1 PASS`, `4 NEUTRAL`, `1 HARMFUL`** (`stripe-2`: `2/6 → 0/6`, `-0.3333`).
- **`sql-lineage` edges emitted from evaluated dbt model files:** `0` across all 3 projects (expected for dbt repos that use `ref`/`source`/macros rather than `CREATE TABLE`).

---

## 2. Per-Project `dbt-ref` Dependency Audit

| Project | Pinned SHA | `manifest.json` Source | Eval Models | Expected In-Repo | Emitted `dbt-ref` | TP | FP | FN | Precision | Recall | FP Rate | Abstentions* | Out-of-Scope Deps** |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `jaffle` (`dbt-labs/jaffle_shop_duckdb`) | `20cc90437081` | `dbt parse` (`dbt-duckdb`) | 5 | 5 | 5 | 5 | 0 | 0 | 1.0000 | 1.0000 | 0.00% | 3 | 3 (CSV seeds) |
| `github` (`fivetran/dbt_github`) | `14ea5cc2166b` | Committed `docs/manifest.json` | 47 | 72 | 50 | 50 | 0 | 22 | 1.0000 | 0.6944 | 0.00% | 23 | 0 |
| `stripe` (`fivetran/dbt_stripe`) | `348c8954b551` | Committed `docs/manifest.json` | 69 | 121 | 78 | 78 | 0 | 43 | 1.0000 | 0.6446 | 0.00% | 48 | 0 |
| **Pooled** | — | — | **121** | **198** | **133** | **133** | **0** | **65** | **1.0000** | **0.6717** | **0.00%** | **74** | **3** |

*\*Abstentions are never folded into TP, Precision, or Recall.*  
*\*\*Out-of-scope manifest dependencies: `jaffle` has 3 `seed.*` edges pointing to `seeds/*.csv` (non-SQL seed nodes, explicitly excluded from in-repo `dbt-ref` expectations per `PROTOCOL.md` §2).*

### False Positives (Individual Listing)

**None (`0` FPs across all 3 projects / `133` emitted `dbt-ref` edges).**

### False Negative & Abstention Root Causes

All **65 FNs** fall into the pre-registered known recall limits (`PROTOCOL.md` §4):

1. **Conditional / dynamic Jinja (`{% if var(...) %} ... {{ ref(...) }} ... {% endif %}`):**
   - `github`: `7` model FNs (e.g., `models/intermediate/int_github__issue_joined.sql` conditionally references `int_github__issue_labels`, `int_github__issue_assignees`, and `int_github__repository_teams` inside `{% if var(...) %}`).
   - `stripe`: model FNs where `ref(...)` sits inside feature-flag `{% if %}` blocks (e.g., `int_stripe__date_spine.sql` → `stripe__balance_transactions.sql`).
2. **Macro-mediated source loading (`fivetran_utils.union_data` / `fivetran_utils.union_connections`):**
   - `github`: `15` staging source FNs (no literal `{{ source(...) }}` call inside the `.sql` file).
   - `stripe`: staging `tmp/*.sql` source FNs (e.g., `models/staging/tmp/stg_stripe__account_tmp.sql` invokes `fivetran_utils.union_data` / `union_connections` rather than `source()`).
3. **`jaffle` abstentions (`3` `missingModelRef`, `0` FN):** `ref('raw_customers')`, `ref('raw_orders')`, and `ref('raw_payments')` target CSV seeds (outside `.sql` model stem lookup).

---

## 3. Selection Cells (Graph-On vs. Graph-Off, Budget `4,000` Tokens)

Ground-truth relevant sets are derived mechanically from `manifest.json` (`targetModels` + direct in-repo upstream `depends_on.nodes`).

| Cell ID | Project | Query | GT Relevant | Graph-Off | Graph-On | `Δ` Recall | Added (`on \ off`) | Dropped (`off \ on`) | Dropped GT-Relevant | Verdict |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- | :--- | :---: |
| `jaffle-1` | `jaffle` | Fix customer lifetime value aggregation logic in orders and customers model | 5 | 4/5 (`0.8000`) | 5/5 (`1.0000`) | **`+0.2000`** | `models/staging/stg_payments.sql` | `models/staging/schema.yml`, `seeds/raw_customers.csv` | *(none)* | **PASS** |
| `jaffle-2` | `jaffle` | Update payment method breakdown calculation in orders model | 3 | 3/3 (`1.0000`) | 3/3 (`1.0000`) | `0.0000` | *(none)* | *(none)* | *(none)* | NEUTRAL |
| `github-1` | `github` | Fix pull request review and merge metrics calculation | 6 | 3/6 (`0.5000`) | 3/6 (`0.5000`) | `0.0000` | *(none)* | *(none)* | *(none)* | NEUTRAL |
| `github-2` | `github` | Update issue close time and label aggregation logic | 9 | 5/9 (`0.5556`) | 5/9 (`0.5556`) | `0.0000` | *(none)* | *(none)* | *(none)* | NEUTRAL |
| `stripe-1` | `stripe` | Fix customer invoice and subscription revenue metrics | 7 | 1/7 (`0.1429`) | 1/7 (`0.1429`) | `0.0000` | `models/staging/stg_stripe__invoice.sql` | `integration_tests/seeds/subscription_discount_data.csv`, `integration_tests/seeds/subscription_discount_data_postgres.csv` | *(none)* | NEUTRAL |
| `stripe-2` | `stripe` | Update payment intent and refund balance transaction rollup | 6 | 2/6 (`0.3333`) | 0/6 (`0.0000`) | **`-0.3333`** | `models/stripe_financial_reports/stripe__balance_change_from_activity_itemized_3.sql` | `macros/staging/get_payout_balance_transaction_columns.sql`, `models/staging/stg_stripe__payment_intent.sql`, `models/staging/tmp/stg_stripe__payment_intent_tmp.sql` | `models/staging/stg_stripe__payment_intent.sql`, `models/staging/tmp/stg_stripe__payment_intent_tmp.sql` | **HARMFUL** |

### Harmful Cell Diagnosis (`stripe-2`)

In `stripe-2`, graph expansion boosted the large reporting model `models/stripe_financial_reports/stripe__balance_change_from_activity_itemized_3.sql` ahead of direct lexical seeds under the `4,000`-token budget, halting the monotonic prefix before `models/staging/stg_stripe__payment_intent.sql` and `models/staging/tmp/stg_stripe__payment_intent_tmp.sql` could fit (`2/6 → 0/6`). This matches the same **`DEF-GRAPH-DISPLACEMENT`** failure class previously observed in WS5 Phase B Stage 2 (`src/` was **not** modified on this evaluation branch).

---

## 4. Scoped Claim Supported by These Numbers

> Across 3 held-out public dbt repositories (`jaffle_shop_duckdb`, `fivetran/dbt_github`, `fivetran/dbt_stripe`; `121` evaluated `.sql` models, `198` expected in-repo `manifest.json` dependencies), CodeWinnow SQL slice 1 (`algorithmVersion: "1.5.0"`) emitted **`133` `dbt-ref` edges with `100.0%` precision (`133 TP / 0 FP / 65 FN`, `67.2%` recall, `74` separate abstentions)** — all misses came from expected conditional Jinja (`{% if %}`) and macro-mediated source loading (`fivetran_utils.union_*`) — while budgeted graph-on selection at `4,000` tokens produced **`1 PASS / 4 NEUTRAL / 1 HARMFUL`** across 6 pre-registered cells (the harmful cell reflects existing `DEF-GRAPH-DISPLACEMENT` under tight budgets, not a `dbt-ref` false positive).

*Artifacts:* [PROTOCOL.md](PROTOCOL.md), [run-eval.mjs](run-eval.mjs), [results.json](results.json).
