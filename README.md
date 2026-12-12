# Dream Memory for DeepSeek Harness

[简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md) · [Watch a fix in DSH](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [Try the demo](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md) · [See all 30 answers](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![MIT](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

**“We fixed this last week. What worked, and how did we check?”**

Open a new chat in the same project. Your agent can find the fix, check the original tool output and tell you whether it applies here. The notes are local Markdown you can read, edit and take with you.

**`dsh-cc-dream-memory`** · Claude Code-style auto memory and Dream for DeepSeek Harness. Dream connects evidence across chats and proposes changes for you to review.

[<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/tideglass-q6.svg" width="920" alt="In one archive simulation, ordinary memory returned UNKNOWN for five fields. With reviewed Dream notes, the model matched R-217 to 134 plates and R-263 to 137 plates and proof P-96.">](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

*One question from our [Tideglass replay](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12-12.md). The model received notes automatically. The default mode lets it choose what to read.*

## Install

**DSH Desktop** · Open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`.

**DSH Web** · Run this in your terminal.

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

Enable the plugin, restart DSH and open a new chat. Requires DSH ≥ 0.2.2-rc.1. The Web CLI needs Node.js ≥ 22.

<details>
<summary>Using npx, pinning an older release or upgrading</summary>

If `dsh` is unavailable on your PATH, run

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

The commands above install from npm. The [npm badge](https://www.npmjs.com/package/dsh-cc-dream-memory) shows the published version. This source tree describes **0.36.0**. Check `/memory status` after installing. Back up your memory directory before upgrading. Some older formats are ignored or rebuilt. [Changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)

To reproduce the previous release, run `dsh plugin --profile web add dsh-cc-dream-memory@0.35.0` or paste its archive URL into Desktop.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.35.0/dsh-cc-dream-memory-0.35.0.tgz
```

</details>

**What remembers a fix?** The chat model can use `memory_save` or `memory_update` after it verifies a new remedy. Background extraction records decisions and corrections from your own words. Dream is separate and off unless you start it or enable `autoDreamEnabled`.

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

By default the main model sees your rules, pinned facts and a short directory. It can act on sufficient evidence, search when a missing detail matters, and return to the original record when sources disagree. The host checks access and versions. The model decides what to do next.

### New in 0.36.0

- **Pin a fact for the next chat.** Run `/memory pin <file.md>` using the filename returned by `/remember`. Each project can pin up to three one-line facts, each up to 180 characters. An edit invalidates the pin. Review the new version before pinning it again.
- **Look past the summary.** Ask “Did we actually release the hold, or did the tool just tell us how?” The agent can search user messages and tool results, then read the surrounding events. Incomplete history leaves room for an unknown answer.
- **Keep a procedure in context.** Guides and notes with conditions or file dependencies require a full read. Dream can retain conflicting observations and separate the command that ran from the check that passed.

<details>
<summary>How the four tools work</summary>

The two directories for project and shared notes each fit up to 16 lines and 3,072 bytes. The agent can still search omitted entries. Chinese terms and identifiers are searchable. The default path needs no separate retrieval model or vector database.

| Tool | Example use |
|---|---|
| `memory_search` | Search notes and Wiki, or pass `history: true` to find user messages and tool results |
| `memory_read` | Read a note or a returned `session-id#seq` reference. Set `nearby: true` for context |
| `memory_save` | Keep a newly verified fix and its limits |
| `memory_update` | Correct an existing note and retain the superseded value as history |

Assistant replies near an event provide context. The host rechecks access to the underlying source. [Architecture and evidence handling](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/ARCHITECTURE.md)

</details>

## Review a Dream

After a few related chats, try a focused review.

```text
/memory dream run --focus "Which CI fixes passed a check, and where did they apply?"
```

Open **Memory → Dream**, inspect the sources and accept or defer the proposed changes. Related files can form a single review group. Adopted guides appear in **Wiki**. Ordinary note saves can happen independently of Dream review.

| Action | Command |
|---|---|
| Check the project and active settings | `/memory status` |
| List pins or remove one | `/memory pin` · `/memory unpin <file.md>` |
| Check Dream or undo the last applied batch | `/memory dream status` · `/memory undo` |
| Keep this session out of memory | `/memory session isolate on` |
| Import Claude Code memory | `/memory import ~/.claude/projects/<project>` |
| Back up the project | `/memory export --format=full <path>` |

[All commands and restore instructions](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [Watch the staging recovery and production comparison](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4)

## Test results

We ran both experiments with DSH Desktop 0.2.2-rc.5 and DeepSeek `deepseek-flash` on December 12, 2026. The local build still reported 0.35.0 before the version bump. The model and host were real. The work orders and archive were synthetic.

### Does the agent reuse knowledge? · Default on-demand mode

One project, ten new chats, two reviewed Dream runs. All **10/10** orders passed on the first attempt. On five orders that omitted the parameters, **1/5** passed without opening the handbook. On three others the model had already read all three correct values and still checked the handbook.

On day 10 it combined a permanent port change with an older rush-order exception and ignored yesterday’s one-off override. [Inspect the tool calls](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/continuous/press-tools-2026-12-12.json) · [Earlier 30-day simulation](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/continuous/month-035/README.zh.md)

### What did reviewed Dream notes add? · Auto-attach mode

The same 12 archived sessions and 16 scripted business tool calls supplied the history. Each group answered the same 10 questions once, in fresh chats with learning and answer-time tools disabled.

| Tideglass replay | No memory | Memory | Memory + Dream |
|---|---:|---:|---:|
| Fully correct answers | 0/10 | 0/10 | **10/10** |
| Correct fields | 3/45 | 20/45 | **45/45** |
| Known facts | 0/42 | 17/42 | **42/42** |
| Correctly left unknown | 3/3 | 3/3 | 3/3 |
| Answering tokens | 24,955 | 48,239 | 70,972 |

Reviewed notes added **25 correct fields** at a cost of **22,733 additional answering tokens**. The replay reused earlier Dream work. The two memory groups received all six or seven notes respectively. Token counts include cache reads and exclude extraction and Dream. This one run measures what the model could answer with supplied notes. It does not measure default retrieval success.

[Methods and limits](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12-12.md) · [All answers](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json) · [Earlier 41-field on-demand comparison](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RERUN-b273b7e.zh.md)

<details>
<summary>Other benchmarks</summary>

[Search and retrieval checks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md) · [Earlier Dream QA with 14 frozen synthetic cases, 3 repetitions, and maintenance tasks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md) · [Reproduction guide](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)

</details>

## Settings

**Memory → Settings → Memory retrieval** applies across workspaces. Choose **On demand** for agent-directed lookup, **Auto-attach** for automatic selection or **Index only** to keep the index and tools. Preview what a new chat will see.

**Data and privacy.** Notes live in `$DSH_HOME/cc-memory/`, one Markdown file per note plus a `MEMORY.md` index. User notes are shared across local projects by default. Use `--type=project` for project decisions. DSH can send notes, messages and tool output to the configured model provider for chat, extraction and Dream. Background work can incur charges. [Security](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md)

<details>
<summary>All 14 profile settings and defaults</summary>

| Setting | Default | Purpose |
|---|---|---|
| `enabled` | `true` | Enable the plugin’s memory features |
| `autoMemoryEnabled` | `true` | Enable automatic memory. `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` turns it off |
| `memoryRoot` | `''` | Override the storage directory |
| `projectId` | `''` | Override project discovery by marker, Git root or workspace |
| `recallMode` | `agent` | On demand (`agent`), auto-attach (`model`) or index only (`off`) |
| `recallWaitMs` | `2500` | Wait for automatic selection in milliseconds. Zero waits until completion |
| `recallProvider` | `''` | Provider for automatic selection and extraction, paired with `recallModel` |
| `recallModel` | `''` | Use the conversation model when empty |
| `autoExtract` | `true` | Extract lasting user statements in the background |
| `userMemory` | `global` | Share user notes locally or choose `project` to separate them |
| `subagentMemory` | `off` | Choose `shared` for subagent read and write access to project notes |
| `autoDreamEnabled` | `false` | Run Dream automatically and queue proposals for review |
| `dreamAnalyzerProvider` | `''` | Dream provider, paired with `dreamAnalyzerModel` |
| `dreamAnalyzerModel` | `''` | Dream model. Empty follows the conversation model |

</details>

## Contribute a case

Have an example where the agent trusted a stale fix, missed a correction or searched again after it had the answer? [Open an issue](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new/choose) with the smallest anonymized example you can share. Include the retrieval mode, what changed between chats and what you expected. Leave out private logs and credentials.

[Contributing](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md) · [MIT license](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## Contributors

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — maintainer
- [Claude](https://github.com/claude) — coding assistance through Claude Code

This community plugin is not affiliated with Anthropic or DeepSeek. Claude Code is a product of Anthropic.
