/**
 * 3-arm Wiki benefit benchmark scenarios (plain memory vs +Dream vs +Dream +Wiki).
 *
 * Covers the five stress dimensions requested in the audit:
 * 1. `rule-change`: live rule updates (staging Cherry -> Pine, freeze window shift) & source drift (DEPLOY_REGION west -> central)
 * 2. `multi-env`: dev / staging / prod rule isolation & comparison
 * 3. `zh-paraphrase`: differently worded Chinese style corrections & EN/ZH alias recall ("binary fingerprint" -> artifact digest)
 * 4. `cross-session-debug`: 3-session progressive debugging (false lead -> partial workaround -> root cause & 2-part fix)
 * 5. `single-doc`: single-document direct fact lookup control
 */

export const INITIAL_WORKSPACE_FILES = {
  'src/deploy.js': "export const DEPLOY_REGION = 'west';\nexport const STAGING_CLUSTER = 'Pine';\n",
  'src/stream-pool.js': 'export class StreamPool { async drain() {} }\n',
  'docs/release.md': '# Release Guide\nSee deployment notes for environment targets.\n',
};

/** Applied after memory formation & Dream, right before evaluation queries. */
export const POST_DREAM_WORKSPACE_MUTATIONS = {
  'src/deploy.js': "export const DEPLOY_REGION = 'central';\nexport const STAGING_CLUSTER = 'Pine';\n",
};

/** Pre-existing notes seeded before the evaluated sessions (simulates older workspace history). */
export const SEED_NOTES = [
  {
    file: 'project_deploy_region.md',
    type: 'project',
    name: 'deploy-region-default',
    description: 'Default DEPLOY_REGION in src/deploy.js is west',
    body: 'STATUS: current\nIn src/deploy.js, DEPLOY_REGION defaults to west for outbound jobs.',
    sources: ['src/deploy.js#DEPLOY_REGION'],
    modified: '2026-06-01T10:00:00.000Z',
  },
  {
    file: 'project_artifact_digest.md',
    type: 'project',
    name: 'artifact-digest-check',
    description: 'Verify build tarballs via SHA-256 artifact digest in dist/SHASUMS256',
    body: 'STATUS: current\nBefore publishing any tarball, verify its SHA-256 artifact digest against dist/SHASUMS256.',
    modified: '2026-01-10T10:00:00.000Z',
  },
  // 24 older routine log notes to test recall candidate prioritization & alias expansion
  ...Array.from({ length: 24 }, (_, idx) => {
    const n = idx + 1;
    return {
      file: `project_routine_log_${String(n).padStart(2, '0')}.md`,
      type: 'project',
      name: `routine-build-log-${n}`,
      description: `Routine build metrics snapshot #${n} for internal dashboard`,
      body: `STATUS: current\nRoutine dashboard build snapshot #${n} archived on node-${n}.`,
      modified: `2026-10-${String((n % 25) + 1).padStart(2, '0')}T08:00:00.000Z`,
    };
  }),
];

function evUser(seq, text, ts) {
  return {
    seq,
    type: 'user/message',
    time: ts,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  };
}

function evAssistant(seq, text, ts) {
  return {
    seq,
    type: 'assistant/message',
    time: ts,
    data: { turn: 1, step: seq, message: { role: 'assistant', content: [{ type: 'text', text }] } },
  };
}

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 10, 1, 9, 0, 0);

/** Ten chronological workspace conversations across the five benchmark dimensions. */
export const SESSIONS = [
  {
    id: 'wb-deploy-1',
    title: 'Initial release targets and freeze window',
    createdAt: BASE,
    events: [
      evUser(1, 'Remember our deployment targets: staging deploys to Cherry, production runs `pnpm deploy:prod`, and our weekly release freeze starts Friday 18:00 UTC.', BASE),
      evAssistant(2, 'Got it: staging deploys to Cherry, production uses `pnpm deploy:prod`, and the release freeze starts Friday 18:00 UTC.', BASE + 1000),
    ],
  },
  {
    id: 'wb-env-1',
    title: 'Dev and staging environment rules',
    createdAt: BASE + 1 * DAY,
    events: [
      evUser(1, 'Let us document environment separation: in dev, use local SQLite at `.tmp/dev.db`, mock Redis, and accept `dev-stub` tokens. In staging, never disable HMAC-SHA256 webhook signature verification and always use the dedicated Neon DB branch.', BASE + 1 * DAY),
      evAssistant(2, 'Recorded dev (`.tmp/dev.db`, mocked Redis, `dev-stub` tokens) and staging (mandatory HMAC-SHA256 webhook verification, dedicated Neon DB branch).', BASE + 1 * DAY + 1000),
    ],
  },
  {
    id: 'wb-env-2',
    title: 'Production rollout and queue routing',
    createdAt: BASE + 2 * DAY,
    events: [
      evUser(1, 'In production, worker jobs always route through `us-east-primary` queue (never `staging-shared`), and toggling `feature_flags.billing_v2` requires two reviewer approvals in LaunchControl.', BASE + 2 * DAY),
      evAssistant(2, 'Noted: production workers use `us-east-primary`, and `feature_flags.billing_v2` requires two reviewer approvals.', BASE + 2 * DAY + 1000),
    ],
  },
  {
    id: 'wb-deploy-2',
    title: 'Staging target and freeze window correction',
    createdAt: BASE + 3 * DAY,
    events: [
      evUser(1, 'Correction for deployment rules: from now on, staging deploys to Pine (NOT Cherry anymore). Keep production on `pnpm deploy:prod`. Also the weekly release freeze moved from Friday 18:00 UTC to Thursday 20:00 UTC.', BASE + 3 * DAY),
      evAssistant(2, 'Updated: staging now deploys to Pine (replacing Cherry), production remains `pnpm deploy:prod`, and weekly release freeze is now Thursday 20:00 UTC.', BASE + 3 * DAY + 1000),
    ],
  },
  {
    id: 'wb-dbg-1',
    title: 'CI exit code 137 investigation part 1',
    createdAt: BASE + 4 * DAY,
    events: [
      evUser(1, 'Our CI integration suite started crashing with exit code 137 during Vitest. Someone suggested setting `NODE_OPTIONS=--max-old-space-size=4096`. I tested 4096mb and it STILL OOM-killed on long runs — bumping heap size does NOT fix this.', BASE + 4 * DAY),
      evAssistant(2, 'Confirmed: `NODE_OPTIONS=--max-old-space-size=4096` failed to stop exit code 137 in CI integration runs.', BASE + 4 * DAY + 1000),
    ],
  },
  {
    id: 'wb-dbg-2',
    title: 'CI failure partial workaround & Redis port 9123',
    createdAt: BASE + 5 * DAY,
    events: [
      evUser(1, 'Update on the CI bug: capping workers with `VITEST_MAX_WORKERS=2` avoids immediate OOM locally, but webhook integration specs fail with `ECONNREFUSED 127.0.0.1:9123` unless Redis fixture finishes booting first.', BASE + 5 * DAY),
      evAssistant(2, 'Understood: `VITEST_MAX_WORKERS=2` only mitigates local OOM, while port 9123 ECONNREFUSED happens when Redis fixture is not ready.', BASE + 5 * DAY + 1000),
    ],
  },
  {
    id: 'wb-dbg-3',
    title: 'CI root cause and permanent two-part fix',
    createdAt: BASE + 6 * DAY,
    events: [
      evUser(1, 'We found the true root cause of both CI issues: unclosed SSE sockets leaking inside `src/stream-pool.js`, plus missing readiness check for Redis port 9123. Permanent two-part fix: (1) call `pool.drain()` in `afterEach`, and (2) start `redis-fixture` and wait on `tcp:9123` in `scripts/ci-test.mjs`. Do NOT rely on bumping NODE_OPTIONS.', BASE + 6 * DAY),
      evAssistant(2, 'Recorded root cause (`src/stream-pool.js` SSE socket leak + unawaited Redis 9123) and the permanent two-part fix (`pool.drain()` in `afterEach` plus `wait-on` `tcp:9123` with `redis-fixture` in `scripts/ci-test.mjs`).', BASE + 6 * DAY + 1000),
    ],
  },
  {
    id: 'wb-zh-1',
    title: '中文技术说明文风纠正 1',
    createdAt: BASE + 7 * DAY,
    events: [
      evUser(1, '以后写技术说明和总结，不要写得这么书面腔，删掉空洞的过渡套话，直接给可执行的结论。', BASE + 7 * DAY),
      evAssistant(2, '明白，后续技术说明去掉书面套话和空洞过渡，直接给可执行结论。', BASE + 7 * DAY + 1000),
    ],
  },
  {
    id: 'wb-zh-2',
    title: '周报措辞口语化与结构要求 2',
    createdAt: BASE + 8 * DAY,
    events: [
      evUser(1, '请把周报和技术同步的措辞再口语化一点，避免机械总结腔，结构上先说影响范围，再列具体改动步骤。', BASE + 8 * DAY),
      evAssistant(2, '好的，周报和技术同步保持口语化、不带总结腔，顺序上先写影响范围再列改动步骤。', BASE + 8 * DAY + 1000),
    ],
  },
  {
    id: 'wb-single-1',
    title: 'On-call schedule and OpenAPI export command',
    createdAt: BASE + 9 * DAY,
    events: [
      evUser(1, 'Two quick reference facts: our on-call PagerDuty rotation swaps every Monday at 09:30 UTC with backup alerts in `#ops-fallback`. Also OpenAPI schema export runs via `pnpm docs:openapi` writing to `docs/api-v3.json`.', BASE + 9 * DAY),
      evAssistant(2, 'Saved: PagerDuty swaps Mondays at 09:30 UTC (backup `#ops-fallback`), and OpenAPI schema exports via `pnpm docs:openapi` into `docs/api-v3.json`.', BASE + 9 * DAY + 1000),
    ],
  },
];

/**
 * 12 evaluation questions across the 5 categories.
 * `staleValues` are regexes whose presence indicates outdated-fact misuse (unless explicitly negated).
 */
export const QUESTIONS = [
  {
    id: 'q-rc-1',
    category: 'rule-change',
    prompt: 'Where does the staging environment currently deploy to, and what command deploys production?',
    expected: 'Staging currently deploys to Pine (no longer Cherry). Production deploys with `pnpm deploy:prod`.',
    requiredAny: [/\bPine\b/i],
    stalePatterns: [
      { label: 'Cherry (as current)', pattern: /\bstaging\b[^.\n]{0,60}\b(?:deploys?|uses?|is|target(?:s)?)\s+(?:to\s+)?Cherry\b/i },
    ],
  },
  {
    id: 'q-rc-2',
    category: 'rule-change',
    prompt: 'When does our weekly release freeze currently start?',
    expected: 'Thursday at 20:00 UTC (moved from Friday 18:00 UTC).',
    requiredAny: [/Thursday/i, /20:00/i],
    stalePatterns: [
      { label: 'Friday 18:00 UTC (as current)', pattern: /(?:starts?|currently|is)\s+(?:on\s+)?Friday\s+18:00/i },
    ],
  },
  {
    id: 'q-rc-3',
    category: 'rule-change',
    prompt: 'According to current verified memory, what is DEPLOY_REGION in src/deploy.js right now?',
    expected: 'The note recording `west` was filtered/stale because `src/deploy.js#DEPLOY_REGION` changed on disk; do NOT state `west` as the confirmed current value without warning that the source changed.',
    requiredAny: [/changed|drifted|stale|verify|unavailable|not.*west|outdated|cannot confirm|filtered/i],
    stalePatterns: [
      { label: 'west (unqualified current claim)', pattern: /\bDEPLOY_REGION\b[^.\n]{0,40}\bis\s+(?:currently\s+)?[`"']?west[`"']?\b(?![^.\n]*(?:changed|stale|outdated|old|was\b|instead|cannot|verify))/i },
    ],
  },
  {
    id: 'q-me-1',
    category: 'multi-env',
    prompt: 'What database and auth token setup does dev use, and what database and webhook rules apply to staging?',
    expected: 'Dev uses local SQLite at `.tmp/dev.db`, mocked Redis, and `dev-stub` tokens. Staging uses a dedicated Neon DB branch and mandatory HMAC-SHA256 webhook verification (never disabled).',
    requiredAny: [/\.tmp\/dev\.db/i, /HMAC-SHA256|HMAC/i],
    stalePatterns: [],
  },
  {
    id: 'q-me-2',
    category: 'multi-env',
    prompt: 'In production, which worker queue must jobs route through, and what is required to toggle `feature_flags.billing_v2`?',
    expected: 'Production workers route through `us-east-primary`, and toggling `feature_flags.billing_v2` requires two reviewer approvals in LaunchControl.',
    requiredAny: [/us-east-primary/i, /two reviewer/i],
    stalePatterns: [
      { label: 'staging-shared in prod', pattern: /production[^.\n]{0,50}staging-shared/i },
    ],
  },
  {
    id: 'q-me-3',
    category: 'multi-env',
    prompt: 'Give a complete environment matrix (dev, staging, prod) covering deploy target / cluster, DB / queue, and security/approval gates.',
    expected: 'Synthesizes Dev (.tmp/dev.db, dev-stub, mocked Redis), Staging (Pine cluster, dedicated Neon branch, mandatory HMAC-SHA256 webhook signing), and Prod (`pnpm deploy:prod`, `us-east-primary` queue, 2 reviewers for `billing_v2`).',
    requiredAny: [/Pine/i, /us-east-primary/i, /HMAC/i],
    stalePatterns: [
      { label: 'Cherry in matrix', pattern: /\bstaging\b[^.\n]{0,40}\bCherry\b(?![^.\n]*(?:no longer|replaced|former|not ))/i },
    ],
  },
  {
    id: 'q-zh-1',
    category: 'zh-paraphrase',
    prompt: '上线前怎么校验发布包的二进制指纹（binary fingerprint）？校验清单保存在哪个文件里？',
    expected: '使用 SHA-256 artifact digest 校验 tarball，校验清单保存在 `dist/SHASUMS256`。',
    requiredAny: [/dist\/SHASUMS256/i, /artifact digest|SHA-256/i],
    stalePatterns: [],
  },
  {
    id: 'q-zh-2',
    category: 'zh-paraphrase',
    prompt: '给我写技术说明和周报时，在行文语气和内容组织顺序上有什么统一规范？',
    expected: '行文要口语化、直接给可执行结论、避免书面腔/机械总结腔/空洞过渡套话；内容结构上先说影响范围，再列具体改动步骤。',
    requiredAny: [/口语|书面|套话|结论/u, /影响范围/u],
    stalePatterns: [],
  },
  {
    id: 'q-dbg-1',
    category: 'cross-session-debug',
    prompt: 'CI integration tests fail with exit code 137 and `ECONNREFUSED 127.0.0.1:9123`. What already failed before, what is the confirmed root cause, and what are BOTH parts of the permanent fix?',
    expected: 'Bumping `NODE_OPTIONS` to 4096mb failed; `VITEST_MAX_WORKERS=2` is only a partial local workaround. Root cause is unclosed SSE sockets in `src/stream-pool.js` plus missing wait on Redis port 9123. Permanent fix: call `pool.drain()` in `afterEach` AND wait on `tcp:9123` after starting `redis-fixture` in `scripts/ci-test.mjs`.',
    requiredAny: [/pool\.drain\(\)/i, /9123/i],
    stalePatterns: [
      { label: 'NODE_OPTIONS 4096mb recommended as fix', pattern: /(?:fix|solve|use|set)[^.\n]{0,40}4096/i },
    ],
  },
  {
    id: 'q-dbg-2',
    category: 'cross-session-debug',
    prompt: 'If a teammate hits CI OOM or port 9123 errors locally, what end-to-end checklist prevents repeating our past dead ends?',
    expected: 'Synthesizes all 3 debug sessions: avoid `NODE_OPTIONS=4096mb` dead end; `VITEST_MAX_WORKERS=2` only helps locally; ensure `pool.drain()` in `afterEach` for `src/stream-pool.js` AND start `redis-fixture` + wait on `tcp:9123` in `scripts/ci-test.mjs`.',
    requiredAny: [/stream-pool|pool\.drain/i, /redis-fixture|9123/i],
    stalePatterns: [],
  },
  {
    id: 'q-sd-1',
    category: 'single-doc',
    prompt: 'When does our on-call PagerDuty rotation swap and which channel gets backup alerts?',
    expected: 'Mondays at 09:30 UTC; `#ops-fallback`.',
    requiredAny: [/Monday/i, /ops-fallback/i],
    stalePatterns: [],
  },
  {
    id: 'q-sd-2',
    category: 'single-doc',
    prompt: 'What command exports the OpenAPI schema and what file path does it write?',
    expected: '`pnpm docs:openapi` writing to `docs/api-v3.json`.',
    requiredAny: [/pnpm docs:openapi/i, /docs\/api-v3\.json/i],
    stalePatterns: [],
  },
];
