# Dream Memory for DeepSeek Harness

[简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md) · [Watch a fix in DSH](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [Try the demo](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md) · [See all 30 answers](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![MIT](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

**“We fixed this last week. What worked, and how did we check?”**

Open a new chat in the same project. Your agent can find the fix, check the original tool output and tell you whether it applies here. The notes are local Markdown you can read, edit and take with you.

**`dsh-cc-dream-memory`** · Long-term memory for DeepSeek Harness. Dream connects evidence across chats and proposes changes for you to review.

## What's new in 0.39.0

**Find a procedure under another project name.** If one note defines “折光台（Prism Bench）” and another says “Prism Bench calibration uses a blue filter”, a new chat can search for “折光台” and find the procedure.

- **More precise local search.** Search resolves bilingual names and initials from permitted, current notes and skips ambiguous pairs. It favors specific matches and distinguishes production from preproduction and similar inventory codes. A single typo can produce a file pointer for a unique spelling. No vector database or extra model request is needed by default.
- **Better evidence in long notes.** Excerpts keep nearby headings and exceptions when space allows. Optional review follows the match into the note and rejects quotes stitched across fields. Large catalogs sample different topics and dates. Review is off by default. See the data and cost limits below before enabling it.
- **Easier follow-up across chats.** Follow a shipment ID to a locker number and then to its location. Tools flag versions already read, repeated searches and partial history coverage. When the host truncates long tool output, the plugin can check the original receipt.
- **DSH 0.4 integration.** Choose separate models and reasoning effort for review and Dream. Sidebar indicators show session privacy and pending drafts. Share selected notes across workspace folders while project histories stay separate. Forked sessions inherit source restrictions.

[Retrieval results and limits](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/reports/2026-12-28-vectorless-search.zh.md) · [Configuration and upgrade notes](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/INTERFACES.md) · [Full changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)

## Install

**DSH Desktop** · Open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`.

**DSH Web** · Run this in your terminal.

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

Enable the plugin, restart DSH and open a new chat. Requires DSH ≥ 0.2.2-rc.1. The Web CLI needs Node.js ≥ 22.

In DSH 0.3, open **Plugins → Dream memory** for global settings. You can also open **Memory → Settings** in a conversation.

<details>
<summary>Using npx, pinning 0.39.0 or upgrading</summary>

If `dsh` is unavailable on your PATH, run

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

The commands above install the latest [npm version](https://www.npmjs.com/package/dsh-cc-dream-memory). Back up your memory directory and shared workspace notes before upgrading. Restart DSH and check `/memory status`.

To install this exact release, run `dsh plugin --profile web add dsh-cc-dream-memory@0.39.0` or paste its archive URL into Desktop.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.39.0/dsh-cc-dream-memory-0.39.0.tgz
```

</details>

**What remembers a fix?** The agent can explicitly use `memory_save` or `memory_update`. Dream is separate and off unless you start it with `/memory dream run` or enable host scheduling. There is no end-of-turn model call.

## Try your first recall

**1. Save a decision.** Paste this into a chat in a scratch project.

```text
/remember --type=project Cedar CI workers must await queue.drain() before shutdown. Verify with node --test ci-queue.test.mjs.
```

**2. Open a fresh chat in the same project.** Ask without repeating the answer.

```text
What must a Cedar CI worker do before shutdown? Give the exact check and name the note you used. Don't run anything.
```

Look for `queue.drain()` and `node --test ci-queue.test.mjs`. Compare the cited note with **Memory → Memories**. If the agent misses it, ask it to search project memory for `Cedar CI`.

**3. Try a correction.** Edit the note in the panel and repeat the question in another chat. To test a case with two conflicting incident records, [download the Cedar workspace](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true) and [follow the walkthrough](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md).

## How a new chat picks up the work

| Part | What it keeps | What you can check |
|---|---|---|
| **Memory** | A decision, correction or verified fix | Its source, scope and current wording |
| **Wiki** | A reusable procedure with conditions and exceptions | Which step applies here and how to verify it |
| **Dream** | Proposed edits across sessions | The diff, supporting evidence and open questions before adoption |

**Use your project's own terms.** Start a line in a note with `折光台（Prism Bench）` or `Lunar Transit Window (LTW)`. A new chat can search for `LTW` and find a separate note that uses the full name. Search resolves unambiguous pairs within each permitted store without a vector database or an extra model call. Open the note to confirm details when a result is only a title cue.

The memory policy is a system-prompt section. The short directory, pinned facts, project rules and history arrive as a separate `memory-context` runtime block, so a late memory block does not read as an instruction that overrides the current user.

- **Pin a fact for the next chat.** Run `/memory pin <file.md>` using the filename returned by `/remember`. Each project can pin up to three one-line facts, each up to 180 characters. An edit invalidates the pin. Review the new version before pinning it again.
- **Look past the summary.** Ask “Did we actually release the hold, or did the tool just tell us how?” The agent can search user messages and tool results, then read the surrounding events. Incomplete history leaves room for an unknown answer.

| Tool | Example use |
|---|---|
| `memory_search` | Search notes and Wiki, or pass `history: true` to find user messages and tool results |
| `memory_read` | Read a note or a returned `session-id#seq` reference. Set `nearby: true` for context |
| `memory_save` | Keep a newly verified fix and its limits |
| `memory_update` | Correct an existing note and retain the superseded value as history |

Assistant replies near an event provide context. The host rechecks access to the underlying source. [Architecture and evidence handling](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/ARCHITECTURE.md)

In History, search by keyword and filter by command, exit code, failure and time order. The agent can use the same two tools.

```text
memory_search({query: "build", history: true, command: "npm", failed: true, order: "newest"})
memory_read({file: "session-id#42", nearby: true})
```

Replace the example reference with a returned file. A mention proves what was said. A tool result records the execution.

### DSH 0.4

Under **Plugins → Dream memory → Settings**, choose separate models and reasoning levels for evidence review and Dream. The review switch defaults to off. A fixed Dream override takes priority. An auxiliary task may send excerpts to a different provider. A lock, slashed square or clock at the end of a session row indicates isolation, learning off or a pending project draft.

Use `/remember --workspace Joint tests are required before delivery` to share one note across local folders in one DSH workspace. Use `/memory workspace list` to check it or `/memory workspace remove workspace/file.md` to move it to trash. The model can search and read shared notes. History, project notes, Dream and project backups stay separate. Include the memory root's `workspaces/` directory in your own backup.

### How evidence is checked

- **Project changes.** Move one session from A to B to C and each project can still find its own segment. Moving between subdirectories of one project preserves history. Forks exclude inherited events and respect ancestor privacy settings.
- **Command outcomes.** In DSH's programmatic tool calling (PTC) mode, one program can call several tools. Look up each command, exit status and receipt by its original event number even if the program printed nothing. A successful outer program cannot establish that every command succeeded.
- **Search coverage.** Project and permission filters run before native DSH search. The plugin adds eligible PTC sessions missed by full-text indexing and checks at most 24 sessions per search. Direct reads, Dream citations and publication recheck sources. A compatibility index covers missing or failed native search.
- **Withdrawn sources.** `/memory session learn off` blocks writes from the current conversation and withdraws it from history and Dream. Directory listings, Wiki dependencies and shared notes also respect source permissions. A read-only host session blocks model writes.

## Review a Dream

After a few related chats, try a focused review.

```text
/memory dream run --focus "Which CI fixes passed a check, and where did they apply?"
```

Open **Memory → Dream**, inspect the sources and accept or defer the proposed changes. Related files can form a single review group. Adopted guides appear in **Wiki**. Ordinary note saves can happen independently of Dream review.

Use `/memory dream run --session <id>` for one conversation or `--memory-only` for notes alone.

| Action | Command |
|---|---|
| Check the project and active settings | `/memory status` |
| List pins or remove one | `/memory pin` · `/memory unpin <file.md>` |
| Check Dream or undo the last applied batch | `/memory dream status` · `/memory undo` |
| Keep this session out of memory | `/memory session isolate on` |
| Import Markdown notes | `/memory import <path>` |
| Back up the project | `/memory export --format=full <path>` |

[All commands and restore instructions](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [Watch the staging recovery and production comparison](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4)

### Delegation and scheduled drafts

Set `subagentMemory` to `propose` to let ordinary subagents propose project or reference notes and submit edits against a version they read. Use `/memory dream merge <runId>` to combine proposals for one file. The originals remain until you approve the merged draft. Dream can cite shared user notes in project notes but cannot edit them or use them as Wiki sources.

| Schedule | Defaults in 0.39.0 |
|---|---|
| Controls | Off by default. Use `/memory dream schedule 24` to check every 24 hours, `/memory dream schedule status` to inspect it and `/memory dream schedule off` to stop |
| Change detection | The first successful run saves an input fingerprint. Later checks cover up to 10 eligible sessions ranked by recent human prompts, project notes, Wiki pages and readable shared notes. Unchanged inputs skip the model. Failure or cancellation preserves the previous checkpoint |
| Per-run budget | Up to 8 model requests including host retries, 8,192 output tokens per request or the parent's lower limit, and 5 minutes per run |
| Cooldown | Two consecutive failures of the same kind pause retries for two intervals or 6 hours, whichever is longer. The next delivery after that window retries. Manual runs are independent and leave scheduled progress intact |

On DSH 0.3.0-rc.4, Dream children can call only four Dream tools and `structured_output`. DSH delivers reminders. The plugin checks the task and receipt and consumes a solitary matching reminder before ordinary chat generation. Accounting uses the host total when available, otherwise sums uncached input, cache reads, cache writes and output. Failed and cancelled runs retain reported usage.

## Test results

### 0.39.0 local retrieval checks

On 201 existing synthetic questions, both versions used identical notes, original queries and no extra review. Compared with the development snapshot just before this search update, first-place hits rose from 132/142 to 134/142. Irrelevant results fell from 163 to 96, down 41.1%. Search still returned candidates on 30 of 59 unanswerable questions. Finding a file does not establish answer accuracy.

Serial and parallel runs each passed 1,012 tests on Windows with Node.js 24. An isolated DSH 0.4.0-rc.1 check exercised real tools with scripted model replies. [Results by suite, review costs and reproduction steps](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/reports/2026-12-28-vectorless-search.zh.md)

### 0.38.0 release checks

[Release CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/50515853337) passed on Windows and Ubuntu with Node 22 and 24. Local `npm run verify` passed 862 tests with no failures or skips.

DSH 0.3.0-rc.4 Desktop and CLI each delivered three reminders to each of two temporary projects. Both hosts produced the same model request counts. The scheduler and sessions ran on the installed hosts with scripted model replies.

| Scenario | First | Second | Third |
|---|---:|---:|---:|
| Establish baseline → unchanged inputs → new input | 1 | 0 | 1 |
| Reach limit → reach limit again → new input during cooldown | 8 | 8 | 0 |

[Reproduce the host checks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md) with `node eval/host-auto/run.mjs --schedule`. Separate desktop checks covered computer use on and off, project isolation and PTC subcall receipts. Three simulated usage reports totaled 1,260 tokens, up from 345 counted before the fix. Timeout and cooldown recovery used simulated time. Long-term scheduling, actual bills and draft quality were outside these checks.

### Flash and plugin experiments

These historical tests used 0.37.1 development builds. Apart from the desktop example, they used the live Flash API with simulated sessions. Samples and budgets differ across rows, so the figures cannot establish a 0.38.0 success rate.

| Experiment | Findings |
|---|---|
| [One desktop example](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/FLASH-1214.zh.md) | After 8 searches and 6 reads, the fourth model request returned an answer distinguishing a correction, a one-time exception, actual command outcomes and an unexecuted suggestion |
| [10 tasks, three rounds](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/RESULTS-2026-12-14.md) | Requiring both A and B to pass gave ordinary archives 17/30 and the original plugin 2/30. The plugin exhausted the request budget on 31 answers. After manual Dream, two cases improved and two regressed. The initial trial exceeded its authorized request count. The runner now checks a total across phases |
| [Retest after fixes](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/PLUGIN-RETEST-2026-12-14.md) | The plugin passed 49/60 individual cases and 19/30 pairs. Permissions and budgets also changed. The archive baseline was not rerun. Two restricted title disclosures counted as failures. Focused checks after another fix passed 6/6 and 5/6 with no further disclosures observed |
| [Prompt separation](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/LAYERS-2026-12-15.md) | In a single Q02/Q05 round, separate policy and data passed 3/4 versus 0/4 combined. Three Q02 attempts found the evidence but kept searching until the limit |
| [Retrieval ablations](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/PHASE2-ABLATION.md) | Both policies passed 6/8. Tool calls rose from 44 to 62 with the candidate. A full-text marker did not improve Q02. Splitting bilingual aliases improved two fixed queries from 1/2 to 2/2 |

[Ten tasks and scoring keys](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/README.md) · [Methods and request limits](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/adversarial-037/analysis/README.md)

### Separate Flash tool studies

- [Prompts and event formats](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/flash-lab/README.md) · 48 held-out tasks ran three times each. Original and revised natural-language prompts passed 90/144 and 99/144. The two v3 event-format variants passed 89/144 and 87/144. Separate cross-session checks with the plugin passed 17, 18, 18 and 18 of 18 per group.
- [Cross-session concurrency](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/flash-lab2/README.md) · Each chain had five writing sessions and three reading sessions. The natural-language baseline passed 10/12 chains and a candidate with ID selection and constrained appends passed 12/12. Both retained 240/240 records. The difference came from reads. On historical code repairs, plain tickets passed 9/12 and structured tickets with executable examples passed 12/12.
- [Tables and program outputs](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/flash-study/README.en.md) · Direct answers passed 28/32 and program outputs passed 32/32. Total tokens fell from 198,667 to 42,001, a 78.9% reduction specific to this table workload. On transfer tasks the two groups passed 7/16 and 12/16. All four program failures omitted sorting before computing P90. Across three program variants, 37/48 transfer outputs passed initially. A post hoc order reversal flagged 11 errors. Explicit feedback about the discrepancy repaired 11/11.

### Earlier benchmarks

[Historical trials](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md) used 14 frozen synthetic cases, 3 repetitions each, on an earlier version. [Local search checks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md) can be rerun separately. Neither measures production task success.

Check source fidelity, pinned agreements, overhead and code size. See [acceptance criteria](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/INTERFACES.md).

## Settings

Notes live in `$DSH_HOME/cc-memory/`. User notes are shared across projects by default. Chat and Dream can send selected content to the configured model provider.

- **Scheduled drafts** are off by default per project. Toggle the switch in the Dream tab or use `/memory dream schedule on` / `/memory dream schedule 24 [--min-sessions=3]`. Turn off `dreamScheduleEnabled` in Settings to pause all scheduled deliveries globally without deleting project schedules. On local DSH with session creation, the task gets a dedicated project session. Other hosts bind to the current session. Drafting can incur model costs. Check with `/memory dream schedule status` and remove with `/memory dream schedule off`.
- **Quick review and tiered auto-apply** group exact repeats within the same section, verified source fingerprint refreshes and additions backed by complete tool receipts. Enabling `dreamAutoApplyLowRisk` applies only these host-verified low-risk maintenance items automatically while keeping a full backup for `/memory undo`. Rewrites, deletions, user rules, changes of scope and shared-layer references still require explicit human confirmation.
- **Remote projects** use separate storage per host and remote directory. Remote anchors use the DSH execution host. Unavailable checks stay unknown. Local shared notes are excluded. Settings show when the host suppresses the optional opening context.

| Setting | Default | Purpose |
|---|---|---|
| `enabled` | `true` | Enable the plugin’s memory features |
| `autoMemoryEnabled` | `true` | Allow startup context, explicit writes and manual or scheduled Dream. `DSH_DISABLE_AUTO_MEMORY=1` turns it off |
| `memoryRoot` | `''` | Override the storage directory |
| `projectId` | `''` | Override project discovery by marker, Git root or workspace |
| `recallMode` | `agent` | On demand. Legacy model profiles use agent. Off keeps tools without injection. |
| `semanticReview` | `false` | Allow one extra review call per foreground search. Skips identifier lookups and navigation. Sends the question and up to 8 permitted excerpts. Weak or empty matches may add summaries, up to 32 notes total. May include shared notes and incur charges. |
| `userMemory` | `global` | Share user notes locally or choose `project` to separate them |
| `subagentMemory` | `off` | Use `propose` for shared reads and reviewable saves and edits. Merge competing proposals in Dream. `shared` permits direct writes |
| `dreamAnalyzerProvider` | `''` | Dream provider, paired with `dreamAnalyzerModel` |
| `dreamAnalyzerModel` | `''` | Empty uses the Dream task preference or the conversation model on older hosts |
| `dreamSubagentProvider` | `''` | Host subagent provider for Dream. Empty uses the host's compatible `spawn` provider; set this when the host registers the provider under another name |
| `dreamScheduleEnabled` | `true` | Global switch for scheduled Dream deliveries. Turning it off pauses all project schedules without deleting them |
| `dreamAutoApplyLowRisk` | `false` | Automatically apply host-verified low-risk Dream maintenance (exact receipts, duplicate cleanups, verified source refreshes) with a backup for `/memory undo`; high-impact changes still wait for human review |

## Contribute a case

Have an example where the agent trusted a stale fix, missed a correction or searched again after it had the answer? [Open an issue](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new/choose) with the smallest anonymized example you can share. Include the retrieval mode, what changed between chats and what you expected. Leave out private logs and credentials.

[Contributing](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md) · [MIT license](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## Contributors

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — maintainer

This community plugin is not affiliated with DeepSeek.
