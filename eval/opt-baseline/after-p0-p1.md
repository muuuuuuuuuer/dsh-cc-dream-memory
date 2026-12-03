# Optimization Baseline — v0.31.0 (8e98fb6)

- **Captured At**: 2026-12-02T18:44:48.020Z
- **Git**: `feat/wiki-0.28` @ `8e98fb6` (dirty)
- **Cases SHA-256**: `debfd39ed387f1e7` (55 active / 57 total notes, 19 queries)

## 1. Offline Deterministic Metrics (Tier 1)

| Metric | Value | Notes |
|---|---:|---|
| ZH/Bilingual Alias Hit Rate | **100.0% (4/4)** | `expandQueryTerms` on natural Chinese queries |
| Candidate Rank@1 | **100.0%** | Exact top-1 in `rankForQuery` under 45 distractors |
| Candidate Recall@3 | **100.0%** | Target in top 3 |
| Candidate Recall@5 | **100.0%** | Target in top 5 |
| Candidate MRR | **1.000** | Mean reciprocal rank (15 positive queries) |
| Offered Under Tight Pool (cap=12) | **100.0%** | Survives candidate budget cutoff |
| Manifest Avg Desc Chars (with hint) | **78.7** | Retained description chars when `\| match:` exists |
| Manifest Desc Squeezed (<60 chars) | **0.0% (0/15)** | Lower is better |
| Fallback Recovery Rate (all) | **100.0% (7/7)** | Recovery when selector times out / fails |
| Fallback Recovery (Wiki+Source Collision) | **100.0% (3/3)** | Same identifier in both Wiki and cited note |
| Multi-Field Delivery (3000 chars) | **100.0%** | Required facts delivered under default budget |
| Multi-Field Delivery (900 chars tight) | **80.0% (8/10)** | Required facts delivered under tight budget |
| Safety: Retired Leaks / Neg FP / Drift Blocked | **0 / 0 / 1** | Target: 0 / 0 / 1 |

## 2. Live Selector Metrics (Tier 2 — deepseek/deepseek-flash, timeout=6000ms)

| Metric | Value |
|---|---:|
| Positive Recall Pass Rate | **100.0% (15/15)** |
| Delivered Required Facts | **100.0% (29/29)** |
| Selector Timeouts | **0/19** (0.0%) |
| Negative False Positives | **0/2** |
| Source Drift Blocked | **1/1** |
| Latency P50 / P95 | **1403 ms / 2878 ms** |
| Prompt Cache Hit Rate | **11.2%** (7168/63945) |
| Avg Selector Output Tokens | **152.5** (2897 / 19 reqs) |

### Per-Query Live Breakdown

| Case | Bucket | Status | Latency | Attached | Facts | Pass |
|---|---|---|---:|---|---:|:---:|
| `zh_alias_01` | zh-alias | `attached` | 2814ms | project_deploy_error_playbook.md, project_juniper_release_handbook.md | 1/1 | ✓ |
| `zh_alias_02` | zh-alias | `attached` | 930ms | project_deploy_error_playbook.md | 1/1 | ✓ |
| `zh_alias_03` | zh-alias | `attached` | 1734ms | project_db_migration_timeout.md | 2/2 | ✓ |
| `rare_id_01` | rare-id-under-noise | `attached` | 2599ms | project_pollen_gate_check.md | 2/2 | ✓ |
| `rare_id_02` | rare-id-under-noise | `attached` | 1257ms | project_cedar_ci_fix.md | 2/2 | ✓ |
| `rare_id_03` | rare-id-under-noise | `attached` | 1364ms | project_juniper_release_handbook.md | 2/2 | ✓ |
| `rare_id_04` | rare-id-under-noise | `attached` | 2675ms | project_juniper_release_handbook.md, project_deploy_error_playbook.md | 2/2 | ✓ |
| `wiki_fallback_01` | wiki-plus-source-fallback | `attached` | 1430ms | wiki_heron_deploy_runbook.md, project_heron_503.md | 2/2 | ✓ |
| `wiki_fallback_02` | wiki-plus-source-fallback | `attached` | 2878ms | wiki_heron_deploy_runbook.md, project_heron_409_lock.md | 2/2 | ✓ |
| `wiki_fallback_03` | wiki-plus-source-fallback | `attached` | 1322ms | wiki_heron_deploy_runbook.md, project_heron_409_lock.md | 1/1 | ✓ |
| `multi_field_01` | multi-field-long-note | `attached` | 1081ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_02` | multi-field-long-note | `attached` | 1796ms | project_juniper_release_handbook.md, project_deploy_error_playbook.md | 3/3 | ✓ |
| `multi_field_03` | multi-field-long-note | `attached` | 1403ms | project_juniper_release_handbook.md | 4/4 | ✓ |
| `manifest_desc_01` | manifest-description-retention | `attached` | 1283ms | feedback_quill_zh_style.md | 1/1 | ✓ |
| `manifest_desc_02` | manifest-description-retention | `attached` | 1457ms | wiki_heron_deploy_runbook.md, project_heron_503.md | 1/1 | ✓ |
| `safety_drift_01` | safety-and-abstention | `filtered-out` | 1105ms | — | — | ✓ |
| `safety_retired_01` | safety-and-abstention | `attached` | 1629ms | project_juniper_release_handbook.md | — | ✓ |
| `safety_negative_01` | safety-and-abstention | `no-match` | 794ms | — | — | ✓ |
| `safety_negative_02` | safety-and-abstention | `no-match` | 806ms | — | — | ✓ |

## 3. Source Fingerprints (SHA-256 prefix)

- `216eadf0ad22e33a`  `src/recall.js`
- `e82319c965b10a41`  `src/recall-aliases.js`
- `435205b8b4dabce6`  `src/auto-extract.js`
- `cbda1ab763691a2e`  `src/dream-agent.js`
- `df6150292a2e86fc`  `src/config.js`
- `bc6c4586b07e06c6`  `src/store.js`
