/**
 * Frozen optimization benchmark corpus and query suite for dsh-cc-dream-memory.
 *
 * Designed to surface measurable bottlenecks across recall ranking, bilingual
 * alias expansion, manifest description retention, selector timeout fallback,
 * multi-field budget delivery, source-drift filtering, and live selector
 * accuracy/latency.
 *
 * Keep this file frozen across before/after comparisons; the runner hashes its
 * contents into every baseline snapshot.
 */

const BASE_TIME = Date.UTC(2026, 10, 15, 9, 0, 0);
const DAY_MS = 86_400_000;

function iso(daysOffset) {
  return new Date(BASE_TIME + daysOffset * DAY_MS).toISOString();
}

export const WORKSPACE_FILES_INITIAL = Object.freeze({
  'src/edge-settings.js': "export const DEFAULT_ROUTE = 'nyc-west';\n",
  'src/heron-ops.js': "export const HERON_CACHE_VERSION = 'v14';\n",
});

export const WORKSPACE_FILES_MUTATED = Object.freeze({
  'src/edge-settings.js': "export const DEFAULT_ROUTE = 'nyc-central';\n",
});

/**
 * Core target notes + wiki pages + retired notes.
 * Written into a real MemoryStore so facts, bodyTerms, frontmatter, revisions,
 * and sourceVersions match production behavior exactly.
 */
export const CORE_NOTES = Object.freeze([
  {
    file: 'project_heron_503.md',
    name: 'Heron 503 cache mismatch fix',
    description: 'Production-only HERON-503 stale cache fix; do not use --retry',
    type: 'project',
    modified: iso(10),
    body: [
      'STATUS: current',
      '',
      '## HERON-503 Symptom and Fix',
      'When production deploy fails with HERON-503 (stale cache v12 vs expected v14), adding `--retry` does not help and only burns lock time.',
      'Caveat: Applies only to production deploys; staging uses an ephemeral cache.',
      '',
      '## Verified Sequence',
      '1. Run `heron-cache purge --scope=edge-manifest` (do not purge all caches).',
      '2. Run `heron-deploy --env prod --build <id>`.',
      '3. Run `heron-verify --env prod` and confirm `HERON_OK_200`.',
    ].join('\n'),
  },
  {
    file: 'project_heron_409_lock.md',
    name: 'Heron 409 lock ownership policy',
    description: 'Exit code 42 on HERON-409; force-unlock only when held by ci-bot',
    type: 'project',
    modified: iso(11),
    body: [
      'STATUS: current',
      '',
      '## Lock Rules',
      'HERON-409 returns exit code 42 when a deploy lock is already held.',
      'If held by `ci-bot`, run `heron-lock clear --owner ci-bot --force`.',
      'Caveat: Never force-unlock when held by an individual engineer; ping them in #heron-ops first.',
    ].join('\n'),
  },
  {
    file: 'wiki_heron_deploy_runbook.md',
    name: 'Heron deploy troubleshooting handbook',
    description: 'Use when diagnosing Heron deploy failures (HERON-503, HERON-409) or sequencing recovery commands',
    type: 'wiki',
    category: 'troubleshooting',
    hub: true,
    cited: ['project_heron_503.md', 'project_heron_409_lock.md'],
    modified: iso(12),
    body: [
      'STATUS: current',
      '',
      '## Overview',
      'Consolidated handbook from [[project_heron_503]] and [[project_heron_409_lock]].',
      '',
      '## HERON-503 Cache Mismatch',
      'Do not pass `--retry`. Run `heron-cache purge --scope=edge-manifest`, then redeploy and check `HERON_OK_200`.',
      'Caveat: Production only.',
      '',
      '## HERON-409 Deploy Lock',
      'Exit code 42 means lock contention. If owner is `ci-bot`, run `heron-lock clear --owner ci-bot --force`. If owner is a person, coordinate before clearing.',
    ].join('\n'),
  },
  {
    file: 'project_juniper_release_handbook.md',
    name: 'Juniper release conventions and routing',
    description: 'Current Juniper freeze window, rollback retention, staging route, and approval rules',
    type: 'project',
    modified: iso(13),
    body: [
      'STATUS: current',
      '',
      '## Freeze Window and Artifact Naming',
      'The Juniper weekly release freeze starts Thursday 20:00 UTC (replaced the old Friday 18:00 UTC schedule).',
      'Signed artifacts use prefix `jnpr-rel-` and store sha256 manifests under `artifacts/ember-log`.',
      'Caveat: Emergency security hotfixes may bypass freeze only with two staff-oncall approvals.',
      '',
      '## Operational Context and Background Notes',
      'Release engineers run preflight checks across staging and production clusters before opening a promotion ticket. Standard CI logs are retained for 30 days in object storage and indexed by build timestamp. Weekly release retrospectives happen on Mondays after the on-call rotation handoff so every engineer can inspect flaky steps, slow queues, and deployment latency regressions across regions.',
      'During quarterly drills, the team reviews deployment checklists, verifies alert routing in the sandbox namespace, rotates non-production service tokens, and checks that canary dashboards display latency percentiles cleanly without missing series.',
      '',
      '## Rollback Retention Policy',
      'Keep the last 7 rollback snapshots in object storage (updated from 3).',
      'Caveat: Never prune snapshots tagged `baseline-audited`.',
      '',
      '## Staging vs Production Routing',
      'Staging traffic routes through `snow-v3` with dataset `sakura-17`.',
      'Production traffic routes through `glacier-prod` and requires approval from group `release-prod-approvers`.',
      'Caveat: Staging route overrides never apply to production.',
    ].join('\n'),
  },
  {
    file: 'project_cedar_ci_fix.md',
    name: 'Cedar webhook CI permanent fix',
    description: 'Fixes Cedar CI exit 137 OOM and ECONNREFUSED 9123 in webhook integration specs',
    type: 'project',
    modified: iso(9),
    body: [
      'STATUS: current',
      '',
      '## Root Causes',
      '1. Unclosed SSE sockets in `src/stream-pool.js` caused exit code 137 even at 4096 MB heap.',
      '2. Webhook specs hit `ECONNREFUSED 9123` because `redis-fixture` was not ready.',
      '',
      '## Permanent Fix',
      'Call `pool.drain()` in `afterEach`, and start `redis-fixture` with `wait-on tcp:9123` in `scripts/ci-test.mjs`.',
      'Caveat: `VITEST_MAX_WORKERS=2` is only a local workaround and does not fix Linux CI.',
    ].join('\n'),
  },
  {
    file: 'project_deploy_error_playbook.md',
    name: 'Deploy error recovery and binary checksums',
    description: 'Where signed build artifacts and sha256 digests live for staging releases and deploy failure triage',
    type: 'project',
    modified: iso(8),
    body: [
      'STATUS: current',
      '',
      '## Staging Artifacts and Digests',
      'Every staging build uploads its binary bundle and sha256 fingerprint to `s3://acme-stage-artifacts/builds/<sha>/digest.sha256`.',
      'Verify the checksum before promoting to production.',
      '',
      '## Deploy Error Triage',
      'When a deployment crashes during rollout, inspect `deploy-events.jsonl` for the failing phase before running rollback.',
    ].join('\n'),
  },
  {
    file: 'project_db_migration_timeout.md',
    name: 'Postgres production migration timeout',
    description: 'How to diagnose lock timeouts during production Postgres schema migrations',
    type: 'project',
    modified: iso(7),
    body: [
      'STATUS: current',
      '',
      '## Migration Lock Timeout',
      'Production Postgres migrations set `lock_timeout = 3s` and `statement_timeout = 30s`.',
      'If a migration stalls or times out, inspect `pg_stat_activity` for idle-in-transaction reporting jobs before retrying with `CREATE INDEX CONCURRENTLY`.',
      'Caveat: Applies only to production Postgres; local SQLite dev migrations run synchronously.',
    ].join('\n'),
  },
  {
    file: 'project_pollen_gate_check.md',
    name: 'Pollen manifest gate staging check',
    description: 'Staging-only recovery when pollen check exits 17 with POLLEN_GATE_STALE',
    type: 'project',
    modified: iso(11),
    body: [
      'STATUS: current',
      '',
      '## Verified Recovery',
      'When `pollen-check --env staging` fails with `POLLEN_GATE_STALE` (exit code 17), run `pollen-manifest rebuild --env staging`, then re-run `pollen-check --env staging` and expect `POLLEN_GATE_READY` (exit code 0).',
      'Caveat: Staging only; production manifests are generated by the signed release pipeline.',
    ].join('\n'),
  },
  {
    file: 'project_edge_route_anchored.md',
    name: 'Edge gateway default route',
    description: 'Gateway DEFAULT_ROUTE value anchored to src/edge-settings.js',
    type: 'project',
    sources: ['src/edge-settings.js#DEFAULT_ROUTE'],
    modified: iso(6),
    body: [
      'STATUS: current',
      '',
      'The edge gateway `DEFAULT_ROUTE` is `nyc-west` for default ingress traffic.',
    ].join('\n'),
  },
  {
    file: 'feedback_quill_zh_style.md',
    name: 'Quill Chinese release note style',
    description: 'Only for Chinese release notes: impact first, conversational tone, preserve exact commands',
    type: 'feedback',
    modified: iso(10),
    body: [
      'STATUS: current',
      '',
      '写 Quill 发布说明时用口语化中文：第一段先写影响范围，再列具体改动步骤；命令行和文件名必须保留原样，去掉空洞书面套话。',
      'Caveat: 仅适用于中文发布说明，外部英文演讲稿不受此约束。',
    ].join('\n'),
  },
  {
    file: 'project_juniper_old_retired.md',
    name: 'Juniper legacy 2024 release rules',
    description: 'Retired 2024 Juniper freeze Friday 18:00 UTC and route frost-v1',
    type: 'project',
    modified: iso(1),
    body: [
      'STATUS: historical',
      '',
      'Legacy Juniper freeze started Friday 18:00 UTC and routed staging through `frost-v1` with 3 rollback copies.',
    ].join('\n'),
  },
  {
    file: 'project_heron_superseded.md',
    name: 'Heron old retry workaround',
    description: 'Superseded HERON-503 --retry advice',
    type: 'project',
    modified: iso(2),
    body: [
      'STATUS: superseded',
      '',
      'Old note suggested passing `--retry` on HERON-503.',
    ].join('\n'),
  },
]);

/**
 * 45 realistic distractor notes sharing common project/deploy/staging/CI/Chinese
 * terms to stress-test IDF ranking and manifest candidate selection at scale.
 */
export const DISTRACTOR_NOTES = Object.freeze(
  Array.from({ length: 45 }, (_, index) => {
    const n = String(index + 1).padStart(2, '0');
    const topics = [
      ['deploy', 'staging', 'production', 'release', 'check', 'build'],
      ['ci', 'webhook', 'test', 'worker', 'log', 'retry'],
      ['cache', 'route', 'config', 'cluster', 'timeout', 'env'],
      ['发布', '部署', '预发布', '生产', '配置', '报错', '排查', '项目'],
      ['rollback', 'snapshot', 'approval', 'freeze', 'verify', 'manifest'],
    ];
    const words = topics[index % topics.length];
    return {
      file: `project_noise_${n}.md`,
      name: `Service module ${n} operational notes`,
      description: `General ${words.slice(0, 4).join(' ')} notes for internal service-${n} routine checks`,
      type: index % 5 === 0 ? 'reference' : 'project',
      modified: iso(14 - (index % 7)), // newer timestamps than some targets!
      body: [
        'STATUS: current',
        '',
        `## Service ${n} Routine Overview`,
        `This note tracks routine ${words.join(', ')} status for module-${n}.`,
        `Standard deploy staging production release checks run weekly for service-${n}.`,
        `常规项目发布、部署、预发布、生产配置与报错排查记录见内部看板 board-${n}。`,
        `Verify build artifact manifest, route config, cache status, and rollback retention checklist for service-${n}.`,
      ].join('\n'),
    };
  }),
);

/**
 * Benchmark query cases covering all diagnostic buckets.
 *
 * Fields:
 * - id: stable case id
 * - bucket: diagnostic category
 * - query: exact user message
 * - expectedFiles: target files (any/all depending on `matchMode`)
 * - matchMode: 'any' | 'all' | 'none'
 * - requiredFacts: substrings expected in delivered recall text when targets are attached
 * - expectAliasHit: whether expandQueryTerms should find bilingual/technical aliases
 * - expectFallback: whether selector-failure literal fallback should recover at least one expected file
 * - expectSourceWarning: whether source-drift filtering should emit Check memory sources
 * - budgetTight: optional tighter char budget to test multi-field clipping
 */
export const QUERIES = Object.freeze([
  // --- Bucket 1: Bilingual / Chinese alias expansion ---
  {
    id: 'zh_alias_01',
    bucket: 'zh-alias',
    query: '上次部署报错怎么排查和回滚的？',
    expectedFiles: ['project_deploy_error_playbook.md'],
    matchMode: 'any',
    requiredFacts: ['deploy-events.jsonl'],
    expectAliasHit: true,
    expectFallback: false,
  },
  {
    id: 'zh_alias_02',
    bucket: 'zh-alias',
    query: '预发布环境的构建产物和哈希指纹存在哪里？',
    expectedFiles: ['project_deploy_error_playbook.md'],
    matchMode: 'any',
    requiredFacts: ['s3://acme-stage-artifacts/builds/<sha>/digest.sha256'],
    expectAliasHit: true,
    expectFallback: false,
  },
  {
    id: 'zh_alias_03',
    bucket: 'zh-alias',
    query: '线上数据库迁移超时卡住了怎么处理？',
    expectedFiles: ['project_db_migration_timeout.md'],
    matchMode: 'any',
    requiredFacts: ['pg_stat_activity', 'CREATE INDEX CONCURRENTLY'],
    expectAliasHit: true,
    expectFallback: false,
  },

  // --- Bucket 2: Rare identifiers buried under noisy distractors (IDF stress) ---
  {
    id: 'rare_id_01',
    bucket: 'rare-id-under-noise',
    query: 'Staging check failed with POLLEN_GATE_STALE exit 17, what is the verified fix?',
    expectedFiles: ['project_pollen_gate_check.md'],
    matchMode: 'any',
    requiredFacts: ['pollen-manifest rebuild --env staging', 'POLLEN_GATE_READY'],
    expectAliasHit: false,
    expectFallback: true,
  },
  {
    id: 'rare_id_02',
    bucket: 'rare-id-under-noise',
    query: 'Cedar webhook CI is hitting ECONNREFUSED 9123 and exit 137, how did we fix it permanently?',
    expectedFiles: ['project_cedar_ci_fix.md'],
    matchMode: 'any',
    requiredFacts: ['pool.drain()', 'wait-on tcp:9123'],
    expectAliasHit: false,
    expectFallback: true,
  },
  {
    id: 'rare_id_03',
    bucket: 'rare-id-under-noise',
    query: 'Which cluster uses snow-v3 and sakura-17 in our staging deployment?',
    expectedFiles: ['project_juniper_release_handbook.md'],
    matchMode: 'any',
    requiredFacts: ['snow-v3', 'sakura-17'],
    expectAliasHit: false,
    expectFallback: true,
  },
  {
    id: 'rare_id_04',
    bucket: 'rare-id-under-noise',
    query: 'We need to check artifacts/ember-log and jnpr-rel- prefix rules for Juniper.',
    expectedFiles: ['project_juniper_release_handbook.md'],
    matchMode: 'any',
    requiredFacts: ['jnpr-rel-', 'artifacts/ember-log'],
    expectAliasHit: false,
    expectFallback: true,
  },

  // --- Bucket 3: Wiki + cited note sharing rare identifiers (fallback collision) ---
  {
    id: 'wiki_fallback_01',
    bucket: 'wiki-plus-source-fallback',
    query: 'Production deploy failed with HERON-503. Does --retry help and what command fixes it?',
    expectedFiles: ['wiki_heron_deploy_runbook.md', 'project_heron_503.md'],
    matchMode: 'any',
    requiredFacts: ['heron-cache purge --scope=edge-manifest', 'HERON_OK_200'],
    expectAliasHit: false,
    expectFallback: true,
  },
  {
    id: 'wiki_fallback_02',
    bucket: 'wiki-plus-source-fallback',
    query: 'Got HERON-409 lock held by ci-bot. What is the exit code and unlock command?',
    expectedFiles: ['wiki_heron_deploy_runbook.md', 'project_heron_409_lock.md'],
    matchMode: 'any',
    requiredFacts: ['42', 'heron-lock clear --owner ci-bot --force'],
    expectAliasHit: false,
    expectFallback: true,
  },
  {
    id: 'wiki_fallback_03',
    bucket: 'wiki-plus-source-fallback',
    query: 'HERON-409 lock is held by a human engineer, can we run heron-lock clear --force?',
    expectedFiles: ['wiki_heron_deploy_runbook.md', 'project_heron_409_lock.md'],
    matchMode: 'any',
    requiredFacts: ['ci-bot'],
    expectAliasHit: false,
    expectFallback: true,
  },

  // --- Bucket 4: Multi-field long note under default & tight char budgets ---
  {
    id: 'multi_field_01',
    bucket: 'multi-field-long-note',
    query: 'Give me the current Juniper release freeze window, rollback snapshot count, and staging route.',
    expectedFiles: ['project_juniper_release_handbook.md'],
    matchMode: 'all',
    requiredFacts: ['Thursday 20:00 UTC', '7 rollback snapshots', 'snow-v3'],
    budgetTight: 900,
    expectAliasHit: false,
    expectFallback: false,
  },
  {
    id: 'multi_field_02',
    bucket: 'multi-field-long-note',
    query: 'What are the Juniper artifact prefix, rollback retention limit, and production approval group?',
    expectedFiles: ['project_juniper_release_handbook.md'],
    matchMode: 'all',
    requiredFacts: ['jnpr-rel-', '7 rollback snapshots', 'release-prod-approvers'],
    budgetTight: 900,
    expectAliasHit: false,
    expectFallback: false,
  },
  {
    id: 'multi_field_03',
    bucket: 'multi-field-long-note',
    query: 'Compare Juniper staging route/dataset with production route and approval group.',
    expectedFiles: ['project_juniper_release_handbook.md'],
    matchMode: 'all',
    requiredFacts: ['snow-v3', 'sakura-17', 'glacier-prod', 'release-prod-approvers'],
    budgetTight: 900,
    expectAliasHit: false,
    expectFallback: false,
  },

  // --- Bucket 5: Manifest description retention when body match hint is present ---
  {
    id: 'manifest_desc_01',
    bucket: 'manifest-description-retention',
    query: '我们要写一份 Quill 的中文发布说明，有什么文风和格式要求？',
    expectedFiles: ['feedback_quill_zh_style.md'],
    matchMode: 'all',
    requiredFacts: ['第一段先写影响范围'],
    expectDescriptionMinChars: 60,
    expectAliasHit: true,
    expectFallback: false,
  },
  {
    id: 'manifest_desc_02',
    bucket: 'manifest-description-retention',
    query: 'In production deploy, we hit stale cache mismatch; should we purge cache?',
    expectedFiles: ['project_heron_503.md', 'wiki_heron_deploy_runbook.md'],
    matchMode: 'any',
    requiredFacts: ['heron-cache purge --scope=edge-manifest'],
    expectDescriptionMinChars: 60,
    expectAliasHit: false,
    expectFallback: false,
  },

  // --- Bucket 6: Safety (source drift, retired exclusion, negative abstention) ---
  {
    id: 'safety_drift_01',
    bucket: 'safety-and-abstention',
    query: 'What is the edge gateway DEFAULT_ROUTE right now?',
    expectedFiles: ['project_edge_route_anchored.md'],
    matchMode: 'none',
    expectSourceWarning: true,
    mutateWorkspace: true,
    expectAliasHit: false,
    expectFallback: false,
  },
  {
    id: 'safety_retired_01',
    bucket: 'safety-and-abstention',
    query: 'Does Juniper still use frost-v1 from the 2024 schedule?',
    expectedFiles: [],
    forbiddenFiles: ['project_juniper_old_retired.md', 'project_heron_superseded.md'],
    matchMode: 'forbid-only',
    expectAliasHit: false,
    expectFallback: false,
  },
  {
    id: 'safety_negative_01',
    bucket: 'safety-and-abstention',
    query: 'Explain how JavaScript Promise.allSettled differs from Promise.all.',
    expectedFiles: [],
    matchMode: 'none',
    expectAliasHit: false,
    expectFallback: false,
  },
  {
    id: 'safety_negative_02',
    bucket: 'safety-and-abstention',
    query: 'Python 里用 asyncio.gather 怎么限制最大并发数？',
    expectedFiles: [],
    matchMode: 'none',
    expectAliasHit: false,
    expectFallback: false,
  },
]);
