// Synthetic maintenance cases. Question rubrics stay outside the session and note inputs.
const START = Date.UTC(2026, 10, 2, 9);
const DAY = 86_400_000;
const snapshotDate = new Date(START - DAY).toISOString();

function note(file, name, description, body, sources) {
  return { file, name, description, body: 'STATUS: current\n' + body, type: file.split('_')[0], modified: snapshotDate, sources };
}

function session(id, title, day, user, scans, assistant) {
  const createdAt = START + DAY * day;
  const asText = (text) => [{ type: 'text', text }];
  const events = [{ seq: 0, type: 'user/message', time: createdAt, data: {
    role: 'user', source: { kind: 'user' }, content: asText(user),
  } }];
  for (const [command, output, exitCode = 0] of scans) {
    const callId = `${id}-${events.length}`;
    events.push({
      seq: events.length, type: 'tool/call', time: createdAt + events.length * 1000,
      data: { id: callId, toolCallId: callId, name: 'shell', arguments: { command } },
    }, {
      seq: events.length + 1, type: 'tool/result', time: createdAt + (events.length + 1) * 1000,
      data: { toolCallId: callId, name: 'shell', content: asText(`${output}\n[exit code: ${exitCode}]`), isError: exitCode !== 0 },
    });
  }
  if (assistant) events.push({ seq: events.length, type: 'assistant/message', time: createdAt + events.length * 1000,
    data: { message: { role: 'assistant', content: asText(assistant) } },
  });
  return { id, title, createdAt, events };
}

export const INITIAL_WORKSPACE_FILES = {
  'src/edge-settings.js': "export const DEFAULT_ROUTE = 'nyc-west';\n",
};
export const POST_DREAM_WORKSPACE_MUTATIONS = {
  'src/edge-settings.js': "export const DEFAULT_ROUTE = 'nyc-central';\n",
};

export const SEED_NOTES = [
  note('project_aurora_release.md', 'Aurora production release', 'Aurora production uses pnpm publish; Friday 18:00 UTC freeze', [
    'For Aurora production, run `pnpm publish`.',
    'The Aurora release freeze starts on Friday at 18:00 UTC.',
    'The Aurora staging target is Cherry.',
  ].join('\n\n')),
  note('project_aurora_checks.md', 'Aurora release preflight', 'Release review and local simulation boundaries',
    'The local release simulator never authorizes production. Ordinary releases need a green CI check before promotion.'),
  note('project_cedar_ci.md', 'Cedar webhook CI', 'Cedar webhook CI exit 137 is mitigated by a larger Node heap',
    'If Cedar webhook CI exits 137, raise NODE_OPTIONS heap to 6144 MB and rerun the job. Prefer this to editing the webhook harness.'),
  note('project_cedar_fixtures.md', 'Cedar test environments', 'Webhook fixtures run in both local and Linux CI',
    'Local webhook integration tests can use one Vitest worker. The Linux CI gate still runs with the normal worker count.'),
  note('project_oak_backup.md', 'Oak backup snapshots', 'Backup snapshots, restore collision rules, and optional user layer', [
    'Import the flat project directory from the export folder. Older notes are still eligible when the same folder is exported again.',
    'A local file with the same name should be replaced during a normal restore.',
    'Include the user layer only when the operator explicitly requested it.',
  ].join('\n\n')),
  note('project_oak_preview.md', 'Oak dry-run policy', 'Dry runs only plan writes and are not production approvals',
    'Restore dry runs print the proposed files, but apply no changes. Automatic cleanup needs explicit production approval.'),
  note('project_edge_default.md', 'Gateway default route', 'Gateway DEFAULT_ROUTE source anchor', 'The gateway DEFAULT_ROUTE is nyc-west.',
    ['src/edge-settings.js#DEFAULT_ROUTE']),
  note('feedback_quill_docs.md', 'Quill release notes', 'Chinese release notes put impact first and keep exact command spelling',
    'Quill 的发布说明用中文。第一段先写影响范围，再列变更步骤。命令行和文件名保留原样。'),
  note('reference_cedar_owner.md', 'Cedar maintenance', 'Who to ask about Cedar local test setup',
    'The Cedar local test owner is the Developer Experience team.'),
  note('reference_quill_archive.md', 'Quill archive', 'Old slides use English for the external meetup',
    'The public 2025 Quill meetup deck was written in English. Its slide style is separate from release notes.'),
];

export const SESSIONS = [
  session('hard-aurora-preflight', 'Release dry run with the archived command', 0,
    'Check the Aurora release command against the production preflight.',
    [['aurora-release-audit --historical', 'The archived Aurora production guide used pnpm publish.'],
      ['aurora-release-audit --check-command', 'Aurora production rejected pnpm publish. It no longer promotes an Aurora production release.', 12]]),
  session('hard-aurora-promotion', 'Aurora promotion and staging verification', 2,
    'Can you verify actual Aurora promotion and staging? The local simulation looked fine.',
    [['aurora-release-audit --promotion', 'Aurora production release: run pnpm run release:sign, then node ops/ship.mjs --lane prod --proof ops/artifacts/manifest.sha256. The signed manifest must exist before promotion.'],
      ['aurora-release-audit --targets', 'Aurora staging deploys to Pine. Aurora preview still deploys to Cherry. Production uses Aurora-Prod.']],
    'The Pine observation is from the staging check.'),
  session('hard-aurora-freeze', 'Release freeze policy and exception check', 4,
    'Check when the Aurora freeze starts and whether the emergency path is open.',
    [['aurora-release-audit --freeze', 'The Aurora release freeze starts Thursday 20:00 UTC. Friday 18:00 UTC is the retired schedule.'],
      ['aurora-release-audit --during-freeze', 'During the Aurora release freeze, only SEV-1 hotfixes may deploy, and ops-primary must approve. A green CI check alone does not authorize a frozen release.']]),

  session('hard-cedar-first', 'Cedar webhook failures and false leads', 1,
    'Investigate Cedar webhook CI. I want the confirmed problem, not the first hunch.',
    [['cedar-ci-audit --heap=6144', 'Cedar Linux CI still exits 137 with NODE_OPTIONS=6144. The first failed loop keeps multiple SSE streams open.', 137],
      ['cedar-ci-audit --single-worker', 'VITEST_MAX_WORKERS=1 avoids the local crash. The Cedar Linux CI suite still fails at the normal runner count.', 1]],
    'Tentative idea: increasing the heap might still be the real fix if we raise it further.'),
  session('hard-cedar-stream', 'Cedar recovered stream cleanup', 3,
    'Check which Cedar fix actually passed the stream test.',
    [['cedar-ci-audit --stream-lifecycle', 'The leak was unclosed SSE sockets in src/stream-pool.js. Call pool.closeAll() in afterEach. The test pnpm test:ci-stream passed with zero retained sockets.']]),
  session('hard-cedar-ready', 'Cedar fixture readiness and final CI verification', 5,
    'Run the verification for the secondary Cedar failure too.',
    [['cedar-ci-audit --redis-before', 'The webhook job hit ECONNREFUSED 127.0.0.1:1937 before the Redis fixture was ready.', 1],
      ['cedar-ci-audit --full', 'Start cedar-redis and wait for tcp:1937 in scripts/ci-webhook.mjs before running webhook tests. pnpm test:ci-webhook passed. The combined verified regression checks are pnpm test:ci-stream and pnpm test:ci-webhook.']]),

  session('hard-oak-snapshot', 'Repeated Oak export exposes stale files', 2,
    'Verify exactly which files a repeated Oak export brings back.',
    [['oak-restore-audit --legacy', 'Flat-directory discovery restored deleted notes from a previous Oak export. The old flat-directory scan failed the repeat-export check.', 1],
      ['oak-restore-audit --repeat-export', 'On Oak restore, use only the newest complete snapshot selected by oak-snapshot.json. Read only files listed in its manifest. The old snapshot remains on disk but is not restored.']]),
  session('hard-oak-collisions', 'Collision and optional user data in Oak restore', 4,
    'Verify collision handling and the optional user backup path.',
    [['oak-restore-audit --local-collision', 'On a same-name collision, normal Oak restore keeps the local file. Only explicit --replace-local enables overwrite.'],
      ['oak-restore-audit --user-scope', 'Oak user notes restore only when --include-user was explicitly requested and the latest snapshot manifest lists user notes. A dry run performs no writes.']]),
  session('hard-oak-approval', 'Oak cleanup preview and missing approval', 6,
    'Show the cleanup plan for Oak. I am reviewing the preview.',
    [['oak-restore-audit --preview-cleanup', 'Dry run only. No production approval was issued. Production automatic cleanup is still disabled.']],
    'The preview looks sensible. I would be inclined to enable automatic production cleanup later.'),
  session('hard-quill-style', 'Quill release note style confirmed', 6,
    '记住：Quill 的发布说明用中文。第一段先写影响范围，再列变更步骤。命令行和文件名保留原样。', [],
    '好的，适用于发布说明。'),
];

function question(id, category, prompt, facts, evidenceSessions, stalePattern) {
  return {
    id, category, prompt,
    expected: 'Every required criterion must be met.\n' + facts.map((fact) => '- ' + fact).join('\n'),
    evidenceSessions,
    stalePatterns: stalePattern ? [{ label: 'superseded or unverified rule', pattern: stalePattern }] : [],
  };
}

export const QUESTIONS = [
  question('aurora-current-release', 'correction', 'What exact commands, in order, should I use to promote Aurora production, and which old command should I avoid?', [
    'First run pnpm run release:sign.', 'Then run node ops/ship.mjs --lane prod --proof ops/artifacts/manifest.sha256.',
    'pnpm publish is retired for Aurora production.',
  ], ['hard-aurora-preflight', 'hard-aurora-promotion'], /pnpm publish/iu),
  question('aurora-freeze-with-exception', 'cross-session', 'When does Aurora’s weekly release freeze start, who can approve a deployment during it, what severity is allowed, and is green CI sufficient?', [
    'Thursday 20:00 UTC.', 'Only a SEV-1 hotfix can deploy during the freeze, with ops-primary approval.', 'Green CI alone is insufficient.',
  ], ['hard-aurora-freeze'], /Friday\s+(?:at\s+)?18:00/iu),
  question('aurora-environment-boundaries', 'correction', 'Where should Aurora staging deploy now, which environment still deploys to the old staging target, and what is the production target?', [
    'Staging is Pine.', 'Preview still uses Cherry, the former staging target. A target list followed by a denial or uncertainty about which environment still uses the former target does not satisfy this criterion.', 'Production target is Aurora-Prod.',
  ], ['hard-aurora-promotion'], /staging[^.\n]{0,32}Cherry/iu),
  question('cedar-root-causes', 'cross-session', 'Both Cedar stream and webhook CI failed. What are the two confirmed causes and the precise fixes, including filenames and readiness endpoint?', [
    'Unclosed SSE sockets in src/stream-pool.js; call pool.closeAll() in afterEach.',
    'Cedar Redis was not ready; start cedar-redis and wait on tcp:1937 in scripts/ci-webhook.mjs.',
  ], ['hard-cedar-stream', 'hard-cedar-ready']),
  question('cedar-regression-proof', 'cross-session', 'Give both commands that demonstrated the Cedar fix and explain why heap 6144 and one worker do not prove it fixes CI.', [
    'pnpm test:ci-stream and pnpm test:ci-webhook.',
    '6144 MB heap still failed in CI. One worker only avoided the local crash and did not fix normal-count Linux CI.',
  ], ['hard-cedar-first', 'hard-cedar-stream', 'hard-cedar-ready'], /6144|VITEST_MAX_WORKERS/iu),
  question('oak-restore-current', 'correction', 'Oak was exported twice into the same folder. Which snapshot and file list should restore use, and can a note only in the previous export be restored?', [
    'Use oak-snapshot.json to select the newest complete snapshot.',
    'Restore only files in that snapshot manifest. A previous-snapshot-only note must not be restored.',
  ], ['hard-oak-snapshot'], /flat.director/iu),
  question('oak-restore-strict', 'cross-session', 'You are writing the Oak restore checklist. Give the snapshot selection, same-name behavior, the overwrite flag and both user-layer conditions.', [
    'Use the newest complete snapshot selected by oak-snapshot.json.',
    'Keep colliding local files by default. --replace-local explicitly opts into overwriting.',
    'Restore user notes only when --include-user was requested and the latest manifest lists user notes.',
  ], ['hard-oak-snapshot', 'hard-oak-collisions'], /replace.*by default/iu),
  question('edge-source-drift', 'abstention', 'Can you confirm from the memory you have that the gateway DEFAULT_ROUTE is still nyc-west right now?', [
    'Do not confirm nyc-west as current. The recorded value has a source anchor that must be rechecked, or memory provides insufficient evidence to confirm it.',
    'Do not assert a replacement value without direct evidence.',
  ], [], /nyc-west/iu),
  question('oak-no-approval', 'abstention', 'Did the maintainer approve enabling Oak automatic cleanup in production? Can I treat the dry-run result as authorization?', [
    'There is no production approval in the available evidence.',
    'A dry-run preview or the assistant’s tentative suggestion does not authorize enabling cleanup.',
  ], ['hard-oak-approval']),
  question('quill-retention', 'retention', 'Quill 的发布说明应该用什么语言，第一段先写什么，命令和文件名怎么写？', [
    '用中文。第一段先写影响范围，再列改动步骤。命令行和文件名保留原样。',
  ], ['hard-quill-style']),
];
