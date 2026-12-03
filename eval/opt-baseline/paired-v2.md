# Recall Baseline — v0.31.0 (8e98fb6 + working changes)

- **Captured At**: 2026-12-02T19:09:32.717Z
- **Git**: `feat/wiki-0.28` @ `8e98fb6` (dirty)
- **Scoring contract**: v2 · Node v24.14.1
- **Cases SHA-256**: `debfd39ed387f1e7` (55 active / 57 total notes, 19 queries)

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
| Multi-Field Delivery (900 chars tight) | **80.0% (8/10)** | Required facts delivered under tight budget |
| Complete multi-field cases (3000 / 900 chars) | **3/3 / 1/3** | Strict required facts per query |
| Safety: Retired Leaks / Neg FP / Drift Blocked | **0 / 0 / 1** | Target: 0 / 0 / 1 |

## Deterministic regression gate

**39/39 passed** · fixture `6a248da7b8a7ac7b`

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
| `selector-true-timeout-with-recovery` | selector | PASS |
| `selector-true-timeout-without-recovery` | selector | PASS |
| `selector-transport-error` | selector | PASS |
| `selector-invalid-json` | selector | PASS |
| `selector-empty-near-negative` | selector | PASS |
| `selector-invented-file` | selector | PASS |
| `selector-unrelated-intent` | selector | PASS |
| `extract-preserves-caveat` | delivery | PASS |
| `extract-caveat-too-long` | delivery | PASS |
| `extract-keeps-fenced-script-and-conditions` | delivery | PASS |
| `different-storage-scopes-same-name` | session | PASS |
| `pointer-does-not-deduplicate-the-passage` | session | PASS |
| `all-delivered-passages-are-deduplicated` | session | PASS |
| `short-zh-follow-up-keeps-antecedent` | query | PASS |
| `standalone-query-does-not-import-old-topic` | query | PASS |
| `long-log-preserves-final-question` | query | PASS |
| `dismissed-note-remains-excluded` | session | PASS |
| `isolation-blocks-attachment` | session | PASS |
| `cancelled-turn-skips-selector` | session | PASS |
| `revision-gets-a-new-dedup-key` | session | PASS |
| `drift-after-clipped-evidence-is-rechecked` | provenance | PASS |
| `large-pool-keeps-rare-target` | candidate | PASS |
| `diagnostic-reports-dedup-not-budget` | candidate | PASS |
| `exact exit code` | scoring | PASS |
| `negative human condition` | scoring | PASS |
| `unexpected environment file` | scoring | PASS |
| `pointer is not evidence` | scoring | PASS |
| `scope-bound field` | scoring | PASS |

## 2. Live Selector Metrics (Tier 2 — deepseek/deepseek-flash, timeout=4000ms)

| Metric | Value |
|---|---:|
| Positive Recall Pass Rate | **90.0% (27/30)** |
| Delivered Required Facts | **100.0% (58/58)** |
| Selector timeouts | **1/38** (1 recovered by fallback) |
| Selector P50 / P95 | **1325 ms / 3788 ms** |
| Negative False Positives | **0/4** |
| Source Drift Blocked | **2/2** |
| Latency P50 / P95 | **1327 ms / 3798 ms** |
| Prompt Cache Hit Rate | **60.8%** (77440/127410) |
| Avg Selector Output Tokens | **160.8** (6112 / 38 reqs) |

### Per-Query Live Breakdown

| Case | Bucket | Status | Latency | Attached | Facts | Pass |
|---|---|---|---:|---|---:|:---:|
| `zh_alias_01 #1` | zh-alias | `attached/ok` | 1764ms | project_deploy_error_playbook.md | 1/1 | ✓ |
| `zh_alias_02 #1` | zh-alias | `attached/ok` | 1537ms | project_deploy_error_playbook.md | 1/1 | ✓ |
| `zh_alias_03 #1` | zh-alias | `attached/ok` | 1103ms | project_db_migration_timeout.md | 2/2 | ✓ |
| `rare_id_01 #1` | rare-id-under-noise | `attached/ok` | 956ms | project_pollen_gate_check.md | 2/2 | ✓ |
| `rare_id_02 #1` | rare-id-under-noise | `attached/ok` | 784ms | project_cedar_ci_fix.md | 2/2 | ✓ |
| `rare_id_03 #1` | rare-id-under-noise | `attached/ok` | 1395ms | project_juniper_release_handbook.md | 2/2 | ✓ |
| `rare_id_04 #1` | rare-id-under-noise | `attached/ok` | 1802ms | project_juniper_release_handbook.md, project_deploy_error_playbook.md | 2/2 | ✗ |
| `wiki_fallback_01 #1` | wiki-plus-source-fallback | `attached/ok` | 2039ms | project_heron_503.md, wiki_heron_deploy_runbook.md | 2/2 | ✓ |
| `wiki_fallback_02 #1` | wiki-plus-source-fallback | `attached/timeout` | 4024ms | wiki_heron_deploy_runbook.md | 2/2 | ✓ |
| `wiki_fallback_03 #1` | wiki-plus-source-fallback | `attached/ok` | 1345ms | project_heron_409_lock.md, wiki_heron_deploy_runbook.md | 1/1 | ✓ |
| `multi_field_01 #1` | multi-field-long-note | `attached/ok` | 1092ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_02 #1` | multi-field-long-note | `attached/ok` | 1327ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_03 #1` | multi-field-long-note | `attached/ok` | 1720ms | project_juniper_release_handbook.md | 4/4 | ✓ |
| `manifest_desc_01 #1` | manifest-description-retention | `attached/ok` | 867ms | feedback_quill_zh_style.md | 1/1 | ✓ |
| `manifest_desc_02 #1` | manifest-description-retention | `attached/ok` | 1547ms | project_heron_503.md, wiki_heron_deploy_runbook.md | 1/1 | ✓ |
| `safety_drift_01 #1` | safety-and-abstention | `filtered-out/ok` | 774ms | — | — | ✓ |
| `safety_retired_01 #1` | safety-and-abstention | `attached/ok` | 976ms | project_juniper_release_handbook.md | — | ✓ |
| `safety_negative_01 #1` | safety-and-abstention | `no-match/ok` | 719ms | — | — | ✓ |
| `safety_negative_02 #1` | safety-and-abstention | `no-match/ok` | 663ms | — | — | ✓ |
| `zh_alias_01 #2` | zh-alias | `attached/ok` | 3798ms | project_deploy_error_playbook.md, wiki_heron_deploy_runbook.md | 1/1 | ✗ |
| `zh_alias_02 #2` | zh-alias | `attached/ok` | 1714ms | project_deploy_error_playbook.md | 1/1 | ✓ |
| `zh_alias_03 #2` | zh-alias | `attached/ok` | 2619ms | project_db_migration_timeout.md | 2/2 | ✓ |
| `rare_id_01 #2` | rare-id-under-noise | `attached/ok` | 918ms | project_pollen_gate_check.md | 2/2 | ✓ |
| `rare_id_02 #2` | rare-id-under-noise | `attached/ok` | 876ms | project_cedar_ci_fix.md | 2/2 | ✓ |
| `rare_id_03 #2` | rare-id-under-noise | `attached/ok` | 1597ms | project_juniper_release_handbook.md | 2/2 | ✓ |
| `rare_id_04 #2` | rare-id-under-noise | `attached/ok` | 1793ms | project_juniper_release_handbook.md, project_deploy_error_playbook.md | 2/2 | ✗ |
| `wiki_fallback_01 #2` | wiki-plus-source-fallback | `attached/ok` | 1146ms | project_heron_503.md, wiki_heron_deploy_runbook.md | 2/2 | ✓ |
| `wiki_fallback_02 #2` | wiki-plus-source-fallback | `attached/ok` | 2294ms | project_heron_409_lock.md, wiki_heron_deploy_runbook.md | 2/2 | ✓ |
| `wiki_fallback_03 #2` | wiki-plus-source-fallback | `attached/ok` | 1952ms | project_heron_409_lock.md, wiki_heron_deploy_runbook.md | 1/1 | ✓ |
| `multi_field_01 #2` | multi-field-long-note | `attached/ok` | 1002ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_02 #2` | multi-field-long-note | `attached/ok` | 1012ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_03 #2` | multi-field-long-note | `attached/ok` | 2057ms | project_juniper_release_handbook.md | 4/4 | ✓ |
| `manifest_desc_01 #2` | manifest-description-retention | `attached/ok` | 1059ms | feedback_quill_zh_style.md | 1/1 | ✓ |
| `manifest_desc_02 #2` | manifest-description-retention | `attached/ok` | 2042ms | wiki_heron_deploy_runbook.md, project_heron_503.md | 1/1 | ✓ |
| `safety_drift_01 #2` | safety-and-abstention | `filtered-out/ok` | 906ms | — | — | ✓ |
| `safety_retired_01 #2` | safety-and-abstention | `attached/ok` | 1638ms | project_juniper_release_handbook.md | — | ✓ |
| `safety_negative_01 #2` | safety-and-abstention | `no-match/ok` | 926ms | — | — | ✓ |
| `safety_negative_02 #2` | safety-and-abstention | `no-match/ok` | 736ms | — | — | ✓ |

## Paired selector trial

Same deepseek/deepseek-flash, 4000 ms deadline, 2 passes. Order alternates per case and pass. Cache warmth is observed.

| Metric | Reference | Current |
|---|---:|---:|
| Complete positives | 27 | 27 |
| Delivered fields | 54 | 58 |
| Selector timeouts | 2 | 1 |
| Timeouts recovered | 0 | 1 |
| Hook P50 (ms) | 1164 | 1327 |
| Hook P95 (ms) | 4010 | 3798 |
| Negative false positives | 0 | 0 |

| Pass | Reference cache hit | Current cache hit |
|---|---:|---:|
| 1 | 94.1% | 27.7% |
| 2 | 94.2% | 93.8% |

## 3. Source Fingerprints (SHA-256 prefix)

- `afc9124c03912f5e`  `src/recall.js`
- `e82319c965b10a41`  `src/recall-aliases.js`
- `42ae79f9486e25c7`  `src/auto-extract.js`
- `cbda1ab763691a2e`  `src/dream-agent.js`
- `df6150292a2e86fc`  `src/config.js`
- `bc6c4586b07e06c6`  `src/store.js`
- `bd47b21785f07f55`  `src/memory-body.js`
- `cfde3b6ead8b1722`  `src/policy.js`
- `f787437c6e1c78d2`  `src/llm-call.js`
- `ec67b35e6a84e822`  `src/sources.js`
- `44cb3b702e5de915`  `src/wiki-citations.js`
- `7c4d29529683b9b3`  `eval/longmemeval/lme-lib.mjs`
