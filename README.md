# dsh-cc-dream-memory

**Open a new DeepSeek Harness chat and pick up where you left off.**

Claude Code-style auto memory and Dream for DeepSeek Harness. Keep project memory in editable Markdown, review what Dream learns, and turn recurring tasks into Wiki guides with source links.

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![downloads](https://img.shields.io/npm/dm/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE) · [简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md)

- **Remembers across chats.** Decisions, preferences and verified fixes live in Markdown. The agent can find them from a short directory, search notes or check past evidence.
- **Nothing changes behind your back.** Dream reads past chats and proposes merges and corrections. You accept what you want, and `/memory undo` rolls back.
- **Warns before stale memory is used.** If a file a note cites has changed, the chat says so before the note affects the answer.
- **Brings your Claude Code memory along.** `/memory import ~/.claude/projects/<your-project>` reads an existing Claude Code memory folder.

**What remembers “the fix that worked”?** By default, the chat model itself: its recording rule tells it to call `memory_save` with a procedure note (the failure signature, the action that worked, when it applies, how it was verified) once a fix is verified. No Dream run is needed for that. Background auto-extract (`autoExtract`, on by default, every few turns) is narrower: it records only what you said yourself (preferences, decisions, corrections), never a fix it read from tool output. Dream is separate and off unless you start it (`autoDreamEnabled` is false by default): it reads past chats afterwards to find lessons that span sessions, merge or correct existing notes, and write Wiki guides, and you review its proposals before anything changes. If the model never saves a note, the fix is not remembered until a Dream run proposes one.

## Try your first recall in about a minute

In DSH Desktop, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. For DSH Web, run the following command.

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

After setup, import two sample Cedar CI records into a demo workspace and ask what fixed the recurring failure in a new chat. DSH recalls the current fix, the verification command and the incident excerpt. [Download the demo workspace](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true) · [Step-by-step demo](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md)

See the Cedar example run in DSH Web with DeepSeek Flash. [First-recall recording](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.mp4)

## On-demand recall in 0.35.0

The default `agent` mode gives the main model your rules and a short directory for each available scope, up to 16 lines and 3,072 bytes each. It prioritizes a few preference and correction links. Use project rules for standing requirements, since the model can miss a note. Search still reaches notes omitted from the directory.

The agent can use `memory_search({query: "error code", history: true})` for past tool results and decision excerpts, then `memory_read({file: "session-id#seq"})` for an individual record. Access is checked again on read. The automatic recall demos below use the compatibility setting `recallMode: model`.

**Choose a retrieval mode in Memory → Settings.** On demand, Auto-attach and Index only apply across workspaces. Expand the opening preview to inspect project and personal directories separately.

**Upgrading** · Back up your memory directory first. Some legacy formats are no longer read. See the [changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md).

### Execution-time recall in action

In this synthetic DSH release fixture, the adopted note helps the agent recover from `HERON-503` in staging. The same error in production leaves the staging repair out of context. The demo illustrates observed behavior from the fixture. [Watch the MP4](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [Reproduce the evaluation](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/execution-recall-demo.gif" alt="22-second DSH demo comparing a staging retry with a recalled verified repair and showing production scope protection">

## Install

Requires DeepSeek Harness 0.2.2-rc.1 or newer. The Web CLI uses Node 22 or newer.

Run the following command if `dsh` is unavailable on your PATH.

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

To pin the 0.35.0 release on npm, use `dsh plugin --profile web add dsh-cc-dream-memory@0.35.0`.

In the desktop app, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. You can also paste the GitHub release archive URL for 0.35.0.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.35.0/dsh-cc-dream-memory-0.35.0.tgz
```

Enable the plugin, restart DeepSeek Harness and open a new chat.

## Use it

- Save a decision with `/remember --type=project Release notes live in docs/releases.md`. The **Memories** tab lets you read and edit saved notes. Recall attachments appear in chat.
- Start `/memory dream run --focus "CI diagnosis and verification"`. Review the evidence and accept the changes you want in **Dream**. Open accepted guides in **Wiki**. Use `/memory undo` to roll back the last switch.
- Use `/memory session isolate on` to turn off memory use, learning and memory tools for that chat.
- Add your own guidance under **Memory → Settings → What to remember**, like a CLAUDE.md for memory. The built-in rules are always on, and you can read them there.
- Run `/memory export <path> --format=full` to back up plugin data, then `/memory import <path>` to restore. New backups include the curated index and withdrawals for sessions referenced by exported notes. Use `/memory import ~/.claude/projects/<your-project>` to import a Claude Code memory folder.
- This version reads only the formats it writes: there is no migration and no compatibility reader, and a file it cannot read is ignored or rebuilt.

Notes are stored under `$DSH_HOME/cc-memory/`. With model features enabled, recall sends candidate text and Dream sends selected session and note text to the configured provider. Automatic Dream is off by default.

### Check memory maintenance

- In **Memory → Settings → Dream model**, use the conversation model or choose a model configured in DSH. The saved setting applies to new manual and automatic Dream runs across projects.
- Open **Dream** or run `/memory status` to see recent settled corrections and outstanding work. When an edit is committed and the old value is archived, the plugin checks for active notes that still use that value in the same environment before starting follow-up.
- When a later turn selects a note or Wiki guide, automatic recall checks its recorded sources. If a source changed or cannot be confirmed, the chat shows a warning before the note can affect the answer. Notes can remain usable even after a long gap.
- With automatic Dream enabled, an observed recovery or explicit correction can trigger Dream at the end of the turn, ahead of the regular review schedule. The same Dream can compare related sessions and propose a note with when the procedure applies, what went wrong, what to do and how to verify it. After adoption, the note is eligible for recall in similar tasks.

## Settings

Set these in the plugin's profile entry. Other values are internal and a profile cannot change them.

| Setting | Default | What it does |
|---|---|---|
| `enabled` | `true` | Master switch for all memory features. The plugin stays loaded, so you can turn it back on from the UI. |
| `autoMemoryEnabled` | `true` | Load memory into new chats and save what is worth remembering. `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` turns it off. |
| `memoryRoot` | `''` | Where notes are stored. Empty means `$DSH_HOME/cc-memory`. |
| `projectId` | `''` | A fixed project identity. Empty uses the workspace marker, then the git root, then the workspace. |
| `recallMode` | `agent` | `agent` gives the main model a short directory and on-demand tools. `model` keeps automatic attachments and a selector for larger stores. `off` keeps the original index and manual tools without automatic selection. |
| `recallWaitMs` | `2500` | How long a new message waits for recall. A later result is attached at the next step. `0` waits for the whole selection. |
| `recallProvider` | `''` | Provider for recall and background extraction. Set it together with `recallModel`; empty uses the conversation model. |
| `recallModel` | `''` | Model for recall and background extraction. |
| `autoExtract` | `true` | Save notes in the background at the end of turns. |
| `userMemory` | `global` | `global` shares user notes across projects on this machine. `project` keeps them per project. |
| `subagentMemory` | `off` | `off` gives subagents no memory. `shared` lets them read and write the project's notes. |
| `autoDreamEnabled` | `false` | Run Dream in the background. Its proposals still wait for your review. |
| `dreamAnalyzerProvider` | `''` | Provider for Dream. Set it together with `dreamAnalyzerModel`, or choose it in **Memory → Settings → Dream model**. |
| `dreamAnalyzerModel` | `''` | Model for Dream. Empty uses the conversation model. |

## FAQ

**Where are my notes, and what leaves my machine?** Notes are plain Markdown under `$DSH_HOME/cc-memory/`, one file per note plus a `MEMORY.md` index. Recall sends candidate text, and Dream sends the sessions and notes it reads, to the model provider you configured in DSH. Automatic Dream is off by default.

**How does this relate to Claude Code?** It follows the layout of Claude Code's auto memory: a `MEMORY.md` index, one Markdown file per note and the same four note types (user, feedback, project, reference). It runs inside DeepSeek Harness, not inside Claude Code, and it can import a Claude Code memory folder.

**Why is the "What to remember" box empty?** It holds only your own additions. The built-in rules are always sent; open **Built-in rules** in the same card to read them.

**Can I keep one chat out of memory?** Run `/memory session isolate on` in that chat. It stops recall, background saving and memory tools for that chat only.

## Test results

### Cross-session questions with Dream

On December 11, 2026, we reran two experiments with plugin 0.35.0 (`b273b7e`), DSH Desktop 0.2.2-rc.5 and `deepseek-flash` through DeepSeek’s API. Both used the same 12 synthetic Tideglass sessions, 16 scripted tool executions and previously reviewed Dream notes. Each question started a fresh session with learning disabled.

**Default mode with on-demand retrieval.** The model could search and read notes. With Dream, fully correct answers rose from **8/10 to 9/10**, correct fields rose from **38/41 to 40/41**, and answering tokens fell from 384,324 to 270,902. The one missed field required a rejection code alone. The model returned the whole error message, including the correct code.

**Compatibility mode with the original 45 fields.** With `recallMode: model`, the plugin attached material automatically and the model could not call tools while answering. Both memory groups received identical excerpts of past tool results. The Dream group also received all seven consolidated notes on every question.

| Metric | No memory | Plain memory | Plain memory + Dream |
|---|---:|---:|---:|
| Fully correct answers | 0/10 | 2/10 | **10/10** |
| Correct fields | 3/45 | 23/45 | **45/45** |
| Field accuracy | 6.7% | 51.1% | **100%** |
| Correct fields with known answers | 0/42 | 20/42 | **42/42** |
| Unknowns correctly identified | 3/3 | 3/3 | 3/3 |
| Answering tokens | 24,813 | 65,241 | 67,381 |

Each group ran once. Token totals cover ten questions, including cache reads and excluding extraction and Dream consolidation. The two experiments used different questions and tool permissions. The perfect score applies only to this run with automatic attachments.

[Methods and all four retrieval groups](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RERUN-b273b7e.zh.md) · [41-field answers](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/recall-arms-b273b7e.json) · [45-field answers](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-b273b7e.json) · [Original 0.34.1 experiment](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/TIDEGLASS.zh.md)

### Regression tests and other evaluations

`npm test` passed **1,122 tests**, with **0 failures** and **1 existing skip**. The suite covers memory isolation, note and Wiki provenance, Dream review and undo, import and export, recall, and simulated DSH host integration. `npm run verify` checks the client bundle, repository structure, syntax and serial tests.

| Evaluation | Observed result |
|---|---|
| Search and opening recall · 57 notes, 20 diagnostic queries | First search result **9/14 → 14/14** on answerable queries. First live attachment **18/28 → 28/28** over two passes. No-answer queries received **0/12** attachments in either version. [Method and results](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md) |
| Wiki retrieval · mixed-language notes and a held-out set | On 23 held-out positive queries, first search result **16/23 → 21/23**, and first selector candidate **17/23 → 20/23**, before tuning on those queries. The original deterministic recall gate stayed at **40/40**, and a separate live positive set stayed at **27/30**. [Wiki retrieval and controls](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md#wiki-层题集2026-12-06) |
| Dream QA · 14 frozen synthetic cases, 3 repetitions | Hard cases **12/33 with plain memory, 32/33 with Dream**. Basic cases **9/9** in both. Average end-to-end tokens per trial **4,211 → 49,526**, including Dream and scoring. [Paired run details](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md#dream-qa) |
| Historical maintenance · 6 tasks, 2 runs per condition | Original checks passed **8/12, 9/12, 7/12** with memory off, automatic memory, and automatic memory plus reviewed Dream. Functional review counted **10/12** in all three. The sample did not show a completion-rate gain. [Scope and scoring](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md#historical-maintenance) |
| Live DSH host · synthetic workflows | Heron staging recovered and verified exit code 0 with failure-triggered recall. Production received no staging repair. The Pollen retest covered a proposal surviving a host restart, explicit adoption and recall in a fresh chat. [Host runs and reproduction](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#执行期失败召回对照) |

Search and attachment scores measure evidence delivery. The Dream QA results come from frozen fixtures. Historical maintenance replays selected source material. Each experiment answers a narrower question than general task completion.

[Evaluation commands and historical reports](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/README.md) · [Historical Wiki adoption checks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/RESULTS-0.29.0.md)

## More

[Command reference](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [Manual in Chinese](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/manual.zh.md) · [Security](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md) · [MIT license](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## Contributors

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — maintainer.
- [Claude](https://github.com/claude) — AI coding assistance through Claude Code.

This independent community plugin is not affiliated with Anthropic or DeepSeek. Claude Code is a product of Anthropic.
