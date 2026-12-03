# Optimization Baseline — v0.31.0 (8e98fb6)

- **Captured At**: 2026-12-02T18:35:10.394Z
- **Git**: `feat/wiki-0.28` @ `8e98fb6`
- **Cases SHA-256**: `debfd39ed387f1e7` (55 active / 57 total notes, 19 queries)

## 1. Offline Deterministic Metrics (Tier 1)

| Metric | Value | Notes |
|---|---:|---|
| ZH/Bilingual Alias Hit Rate | **0.0% (0/4)** | `expandQueryTerms` on natural Chinese queries |
| Candidate Rank@1 | **80.0%** | Exact top-1 in `rankForQuery` under 45 distractors |
| Candidate Recall@3 | **80.0%** | Target in top 3 |
| Candidate Recall@5 | **80.0%** | Target in top 5 |
| Candidate MRR | **0.804** | Mean reciprocal rank (15 positive queries) |
| Offered Under Tight Pool (cap=12) | **80.0%** | Survives candidate budget cutoff |
| Manifest Avg Desc Chars (with hint) | **48.3** | Retained description chars when `\| match:` exists |
| Manifest Desc Squeezed (<60 chars) | **75.0% (9/12)** | Lower is better |
| Fallback Recovery Rate (all) | **57.1% (4/7)** | Recovery when selector times out / fails |
| Fallback Recovery (Wiki+Source Collision) | **66.7% (2/3)** | Same identifier in both Wiki and cited note |
| Multi-Field Delivery (3000 chars) | **100.0%** | Required facts delivered under default budget |
| Multi-Field Delivery (900 chars tight) | **60.0% (6/10)** | Required facts delivered under tight budget |
| Safety: Retired Leaks / Neg FP / Drift Blocked | **0 / 0 / 1** | Target: 0 / 0 / 1 |

## 2. Live Selector Metrics (Tier 2 — deepseek/deepseek-flash, timeout=4000ms)

| Metric | Value |
|---|---:|
| Positive Recall Pass Rate | **93.3% (14/15)** |
| Delivered Required Facts | **96.6% (28/29)** |
| Selector Timeouts | **1/19** (5.3%) |
| Negative False Positives | **0/2** |
| Source Drift Blocked | **1/1** |
| Latency P50 / P95 | **1489 ms / 4021 ms** |
| Prompt Cache Hit Rate | **90.7%** (52348/57719, warm repeat; cold first pass was ~7.8%) |
| Avg Selector Output Tokens | **162.1** (3080 / 19 reqs) |

### Per-Query Live Breakdown

| Case | Bucket | Status | Latency | Attached | Facts | Pass |
|---|---|---|---:|---|---:|:---:|
| `zh_alias_01` | zh-alias | `timeout` | 4021ms | — | 0/1 | ✗ |
| `zh_alias_02` | zh-alias | `attached` | 1200ms | project_deploy_error_playbook.md | 1/1 | ✓ |
| `zh_alias_03` | zh-alias | `attached` | 888ms | project_db_migration_timeout.md | 2/2 | ✓ |
| `rare_id_01` | rare-id-under-noise | `attached` | 1268ms | project_pollen_gate_check.md | 2/2 | ✓ |
| `rare_id_02` | rare-id-under-noise | `attached` | 878ms | project_cedar_ci_fix.md | 2/2 | ✓ |
| `rare_id_03` | rare-id-under-noise | `attached` | 1489ms | project_juniper_release_handbook.md | 2/2 | ✓ |
| `rare_id_04` | rare-id-under-noise | `attached` | 2704ms | project_juniper_release_handbook.md, project_deploy_error_playbook.md | 2/2 | ✓ |
| `wiki_fallback_01` | wiki-plus-source-fallback | `attached` | 2064ms | wiki_heron_deploy_runbook.md | 2/2 | ✓ |
| `wiki_fallback_02` | wiki-plus-source-fallback | `attached` | 2798ms | project_heron_409_lock.md, wiki_heron_deploy_runbook.md | 2/2 | ✓ |
| `wiki_fallback_03` | wiki-plus-source-fallback | `attached` | 2317ms | wiki_heron_deploy_runbook.md, project_heron_409_lock.md | 1/1 | ✓ |
| `multi_field_01` | multi-field-long-note | `attached` | 2693ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_02` | multi-field-long-note | `attached` | 1728ms | project_juniper_release_handbook.md | 3/3 | ✓ |
| `multi_field_03` | multi-field-long-note | `attached` | 1306ms | project_juniper_release_handbook.md | 4/4 | ✓ |
| `manifest_desc_01` | manifest-description-retention | `attached` | 837ms | feedback_quill_zh_style.md | 1/1 | ✓ |
| `manifest_desc_02` | manifest-description-retention | `attached` | 1887ms | wiki_heron_deploy_runbook.md, project_heron_503.md | 1/1 | ✓ |
| `safety_drift_01` | safety-and-abstention | `filtered-out` | 776ms | — | — | ✓ |
| `safety_retired_01` | safety-and-abstention | `attached` | 1544ms | project_juniper_release_handbook.md | — | ✓ |
| `safety_negative_01` | safety-and-abstention | `no-match` | 932ms | — | — | ✓ |
| `safety_negative_02` | safety-and-abstention | `no-match` | 874ms | — | — | ✓ |

## 3. Source Fingerprints (SHA-256 prefix)

- `ea8f704490dcf2d4`  `src/recall.js`
- `f13403a2d378f086`  `src/recall-aliases.js`
- `435205b8b4dabce6`  `src/auto-extract.js`
- `cbda1ab763691a2e`  `src/dream-agent.js`
- `e3c94b62bf90414c`  `src/config.js`
- `bc6c4586b07e06c6`  `src/store.js`
