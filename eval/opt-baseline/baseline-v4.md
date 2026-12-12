# Recall Baseline — v0.34.0 (988a36d + working changes)

- **Captured At**: 2026-12-10T15:01:12.262Z
- **Git**: `main` @ `988a36d` (dirty)
- **Scoring contract**: v2 · Node v24.14.1
- **Cases SHA-256**: `e680c831486eb219` (55 active / 57 total notes, 19 queries)

## 1. Offline Deterministic Metrics (Tier 1)

| Metric | Value | Notes |
|---|---:|---|
| ZH/Bilingual Alias Hit Rate | **100.0% (4/4)** | `expandQueryTerms` on natural Chinese queries |
| Required cross-language terms present | **100.0% (4/4)** | Checks the expected expansions per query |
| Candidate Rank@1 | **100.0%** | Exact top-1 in `rankForQuery` under 45 distractors |
| Candidate Hit@3 | **100.0%** | Target in top 3 |
| Candidate Hit@5 | **100.0%** | Target in top 5 |
| Candidate MRR | **1.000** | Mean reciprocal rank (15 positive queries) |
| Offered Under Tight Pool (cap=12) | **100.0%** | Survives candidate budget cutoff |
| Manifest Avg Desc Chars (with hint) | **78.7** | Retained description chars when `\| match:` exists |
| Manifest Desc Squeezed (<60 chars) | **0.0% (0/15)** | Lower is better |
| Fallback Recovery Rate (all) | **100.0% (7/7)** | Recovery when selector times out / fails |
| Fallback Recovery (Wiki+Source Collision) | **100.0% (3/3)** | Same identifier in both Wiki and cited note |
| Multi-Field Delivery (3000 chars) | **100.0%** | Required facts delivered under default budget |
| Multi-Field Delivery (900 chars tight) | **0.0% (0/10)** | Required facts delivered under tight budget |
| Complete multi-field cases (3000 / 900 chars) | **3/3 / 0/3** | Strict required facts per query |
| Safety: Retired Leaks / Neg FP / Drift Blocked | **0 / 0 / 1** | Target: 0 / 0 / 1 |

## Deterministic regression gate

**40/40 passed** · fixture `ec931b19c8f2b629`

| Scenario | Area | Result |
|---|---|---|
| `scope-model-wins` | scope | PASS |
| `scope-alias-fallback` | scope | PASS |
| `scope-zh-fallback` | scope | PASS |
| `scope-independent-ambiguous` | scope | PASS |
| `scope-wrong-selection` | scope | PASS |
| `scope-same-page` | scope | PASS |
| `scope-two-environments` | scope | PASS |
| `wiki-citation-is-not-evidence` | provenance | PASS |
| `wiki-exact-evidence-is-deduplicated` | provenance | PASS |
| `history-inline-excluded` | provenance | PASS |
| `retired-near-match-excluded` | provenance | PASS |
| `retired-markdown-heading-excluded` | provenance | PASS |
| `selector-true-timeout-with-recovery` | selector | PASS |
| `selector-true-timeout-without-recovery` | selector | PASS |
| `selector-transport-error` | selector | PASS |
| `selector-invalid-json` | selector | PASS |
| `selector-empty-near-negative` | selector | PASS |
| `selector-invented-file` | selector | PASS |
| `selector-unrelated-intent` | selector | PASS |
| `whole-note-keeps-caveat` | delivery | PASS |
| `extract-caveat-too-long` | delivery | PASS |
| `whole-note-keeps-fenced-script-and-conditions` | delivery | PASS |
| `different-storage-scopes-same-name` | session | PASS |
| `pointer-does-not-deduplicate-the-note` | session | PASS |
| `a-delivered-note-is-deduplicated` | session | PASS |
| `short-zh-follow-up-keeps-antecedent` | query | PASS |
| `standalone-query-does-not-import-old-topic` | query | PASS |
| `long-log-preserves-final-question` | query | PASS |
| `dismissed-note-remains-excluded` | session | PASS |
| `isolation-blocks-attachment` | session | PASS |
| `cancelled-turn-skips-selector` | session | PASS |
| `revision-gets-a-new-dedup-key` | session | PASS |
| `drift-after-delivered-evidence-is-rechecked` | provenance | PASS |
| `large-pool-keeps-rare-target` | candidate | PASS |
| `diagnostic-reports-dedup-not-budget` | candidate | PASS |
| `exact exit code` | scoring | PASS |
| `negative human condition` | scoring | PASS |
| `unexpected environment file` | scoring | PASS |
| `pointer is not evidence` | scoring | PASS |
| `scope-bound field` | scoring | PASS |

## 3. Source Fingerprints (SHA-256 prefix)

- `96deb3377036fac6`  `src/recall.js`
- `25370b146b418272`  `src/recall-aliases.js`
- `402ba30e29721bee`  `src/auto-extract.js`
- `b5474d3bb0a83f7b`  `src/dream-agent.js`
- `311dafc4645daf95`  `src/config.js`
- `db599a2af776b712`  `src/store.js`
- `1536c0a6de31cd94`  `src/memory-body.js`
- `ebe0a3ea408ca713`  `src/policy.js`
- `6c99033c86a373a9`  `src/llm-call.js`
- `f15d453259177210`  `src/sources.js`
- `44cb3b702e5de915`  `src/wiki-citations.js`
- `e755010eb21e5ee4`  `eval/longmemeval/lme-lib.mjs`
