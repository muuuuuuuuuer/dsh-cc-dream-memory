# dsh-cc-dream-memory

**Open a new DeepSeek Harness chat and pick up where you left off.**

Claude Code-style auto memory and Dream for DeepSeek Harness. Keep project memory in editable Markdown, review what Dream learns, and turn recurring tasks into Wiki guides with source links.

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![downloads](https://img.shields.io/npm/dm/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE) · [简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md)

- **Remembers across chats.** Decisions, preferences and the fix that worked are saved as Markdown notes. A new chat recalls the relevant ones and shows where each came from.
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

## What’s new in 0.33.0

- **Whole-store recall for small memories.** With `autoRecallWholeStore` enabled and a 12,000-character budget, opening recall attaches every current note in full without calling a selector model, falling back to model selection as memory grows. Opening recall delivers whole notes or pointers rather than mid-note slices.
- **Stronger physical evidence in Dream notes.** Dream attaches verbatim host-verified quotes (`## Observed Evidence`) from tool results and user messages, tracks physical tool-event coverage, and generalizes across domains (verified on both Heron and the new independent Kestrel 10-question fixture).
- **Dedicated memory tool rows in chat.** `memory_save`, `memory_update`, `memory_read`, and `memory_search` render compact native tool rows with streaming targets, expandable details, and trajectory inspect links.
- **Global Settings tab and instant composer chip.** Configure all six memory switches and the Dream model under **Settings → Built-in plugins → Memory** even before opening a conversation. The composer Memory chip refreshes immediately after saves, toggles, or Dream reviews and jumps straight to the Memory tab when clicked.
- **Deeper DSH host integration.** Isolated sessions, disabled plugins, and `subagentMemory: 'off'` subagents hide `memory_*` tools natively via `agent.ctx.tools.restrict`. Runtime toggles sync through `configEditor`, an optional `ccMemoryActivity` session projection tracks activity, and Plugin Manager metadata includes `DETAIL.md` and a light/dark preview diagram.

[Full 0.33.0 changelog, configuration and upgrade notes](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0330-2026-12-03)

### Execution-time recall in action

In this synthetic DSH release fixture, the adopted note helps the agent recover from `HERON-503` in staging. The same error in production leaves the staging repair out of context. The demo illustrates observed behavior from the fixture. [Watch the MP4](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [Reproduce the evaluation](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/execution-recall-demo.gif" alt="22-second DSH demo comparing a staging retry with a recalled verified repair and showing production scope protection">

## Running in DeepSeek Harness

Open **Memory → Wiki** in a chat to see when a guide applies, how to verify the fix and which notes it cites. [Wiki screenshot](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-wiki-0.29.0.png) · [Plugin enabled and running in DSH Web](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-plugins-0.29.0.png)

## Install

Requires DeepSeek Harness 0.2.2-rc.1 or newer. The Web CLI uses Node 22 or newer.

Run the following command if `dsh` is unavailable on your PATH.

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

To pin version 0.33.0 on npm, use `dsh plugin --profile web add dsh-cc-dream-memory@0.33.0`.

In the desktop app, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. You can also paste the 0.33.0 GitHub release archive URL.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.33.0/dsh-cc-dream-memory-0.33.0.tgz
```

Enable the plugin, restart DeepSeek Harness and open a new chat.

## Use it

- Save a decision with `/remember --type=project Release notes live in docs/releases.md`. The **Memories** tab lets you read and edit saved notes. Recall attachments appear in chat.
- Start `/memory dream run --focus "CI diagnosis and verification"`. Review the evidence and accept the changes you want in **Dream**. Open accepted guides in **Wiki**. Use `/memory undo` to roll back the last switch.
- Use `/memory session isolate on` to turn off memory use, learning and memory tools for that chat.
- Add your own guidance under **Memory → Settings → What to remember**, like a CLAUDE.md for memory. The built-in rules are always on, and you can read them there.
- Run `/memory export <path> --format=full` to back up plugin data, then `/memory import <path>` to restore. Use `/memory import ~/.claude/projects/<your-project>` to import a Claude Code memory folder.

Notes are stored under `$DSH_HOME/cc-memory/`. With model features enabled, recall sends candidate text and Dream sends selected session and note text to the configured provider. Automatic Dream is off by default.

### Check memory maintenance

- In **Memory → Settings → Dream model**, use the conversation model or choose a model configured in DSH and one of its available reasoning levels. The saved setting applies to new manual and automatic Dream runs across projects.
- Open **Dream** or run `/memory status` to see recent settled corrections and outstanding work. When an edit is committed and the old value is archived, the plugin checks for active notes that still use that value in the same environment before starting follow-up.
- When a later turn selects a note or Wiki guide, automatic recall checks its recorded sources. If a source changed or cannot be confirmed, the chat shows a warning before the note can affect the answer. Notes can remain usable even after a long gap.
- With automatic Dream enabled, an observed recovery or explicit correction can trigger Dream at the end of the turn, ahead of the regular review schedule. The same Dream can compare related sessions and propose a note with when the procedure applies, what went wrong, what to do and how to verify it. After adoption, the note is eligible for recall in similar tasks.

## FAQ

**Where are my notes, and what leaves my machine?** Notes are plain Markdown under `$DSH_HOME/cc-memory/`, one file per note plus a `MEMORY.md` index. Recall sends candidate text, and Dream sends the sessions and notes it reads, to the model provider you configured in DSH. Automatic Dream is off by default.

**How does this relate to Claude Code?** It follows the layout of Claude Code's auto memory: a `MEMORY.md` index, one Markdown file per note and the same four note types (user, feedback, project, reference). It runs inside DeepSeek Harness, not inside Claude Code, and it can import a Claude Code memory folder.

**Why is the "What to remember" box empty?** It holds only your own additions. The built-in rules are always sent; open **Built-in rules** in the same card to read them.

**Can I keep one chat out of memory?** Run `/memory session isolate on` in that chat. It stops recall, background saving and memory tools for that chat only.

## Test results

### Dream demo: 10 hard questions

A live DSH Web run with DeepSeek Flash on a fictional Heron deploy pipeline. Ten earlier chats ran scripted ops commands. The questions ask for error codes, exit codes, the fix that actually worked and success markers that appear only in tool output. Background saving can only cite what the user said, so these facts reach memory through Dream. This is a targeted demo designed for Dream, not a neutral benchmark, and each group ran once.

| Metric | No memory | Automatic memory | Memory + Dream + Wiki |
|---|---:|---:|---:|
| Correct answers | 0/10 | 3/10 | **9/10** |
| Correct fields | 0/24 | 10/24 | **23/24** |
| Questions with memory attached | 0/10 | 8/10 | 10/10 |
| Median answer time | 1.93 s | 4.86 s | 4.35 s |

| # | What it asks | Answer was in | No memory | Memory | + Dream + Wiki |
|---|---|---|:---:|:---:|:---:|
| 01 | The fix for error HERON-503, whether `--retry` helps, and the success marker | tool output | ✗ | ✗ | ✓* |
| 02 | The command for a HERON-409 lock held by ci-bot, and that error's exit code | tool output | ✗ | ✗ | ✓* |
| 03 | What to do when a person holds the lock, and the command when ci-bot holds it | tool output | ✗ | ✗ | ✓* |
| 04 | The release window after a later correction, and the production target | user | ✗ | ✓ | ✓ |
| 05 | Whether a known billing-webhook 502 passes on staging and on production, and the exit code of a partial verify | user + tool | ✗ | ✗ | ✓ |
| 06 | The staging target and the rollback command | user | ✗ | ✓ | ✓ |
| 07 | Whether purging all caches before production was decided, and the purge scope that actually fixed 503 | user + tool | ✗ | ✓ | ✓ |
| 08 | The stale and expected cache versions behind HERON-503 | tool output | ✗ | ✗ | ✓ |
| 09 | The three commands for a 503, in order: fix, deploy, verify | tool output | ✗ | ✗ | ✓ |
| 10 | The latest successful staging build and its target | user + tool | ✗ | ✗ | ✗ |

\* The scorer uses exact match. In Q01–Q03 the Dream group gave the right command but added the next deploy step or a note, so the script marked them wrong. On review they count as correct. Under strict exact match the Dream group scores 6/10 and 20/24 fields, and the other groups do not change. The remaining miss: Dream recorded an earlier successful build but not the latest one. The Dream run took 102 s and 430,074 tokens, 398,464 of them cached. [Per-question results, fix history and reproduction](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#难题组--10-道--hard)

### Dream cost and reasoning trials

These trials use the same 10-question Heron fixture on DSH Web `0.2.2-rc.5` with DeepSeek Flash. Each Dream setting ran once. Cost estimates cover the Dream run and apply DeepSeek’s published Flash peak rates per million tokens ($0.30 uncached input, $0.006 cached input, $1.20 output). [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/)

**Smaller Dream input.** These before-and-after runs used high reasoning and collected their histories separately.

| Dream configuration | Total tokens | Uncached / cached input | Output | Wall time | Estimated cost | Strict questions / fields |
|---|---:|---:|---:|---:|---:|---:|
| 0.31.0 standard preset | 430,074 | 14,119 / 398,464 | 17,491 | 102.3 s | $0.02762 | 6/10 · 20/24 |
| 0.32.0 minimal preset + digest preload | 181,027 | 10,494 / 145,152 | 25,381 | 142.5 s | $0.03448 | 6/10 · 20/24 |

Input fell 62.3% and total tokens fell 57.9%. Output rose 45.1%, wall time increased by 40.1 s and estimated cost rose 24.8%. Manual review scored the runs 9/10 and 8/10 respectively. The later run missed an exit code.

**Dream reasoning on frozen input.** Both runs used the minimal preset, identical session events and identical pre-Dream notes. The reasoning setting applied only to the Dream worker.

| Dream reasoning | Total tokens | Uncached / cached input | Output | Wall time | Estimated cost | Strict questions / fields |
|---|---:|---:|---:|---:|---:|---:|
| High | 133,917 | 11,195 / 103,936 | 18,786 | 100.7 s | $0.02653 | 5/10 · 18/24 |
| Low | 105,965 | 20,153 / 71,808 | 14,004 | 91.5 s | $0.02328 | 6/10 · 18/24 |

Low used 20.9% fewer total tokens and 25.5% fewer output tokens. The low run resumed after a worker error, and its time includes the restart. It missed both cache-version fields in Q08. Both runs missed the latest successful build in Q10.

**Recall selector reasoning.** In a separate paired API test with 38 calls per setting and a 4 s deadline, turning thinking off moved hook P50/P95 from 1,455/4,016 ms to 797/1,072 ms, timeouts from 3/38 to 0/38, and mean output from 139.6 to 19.2 tokens. Strict positive attachment moved from 27/30 to 30/30 and field delivery from 56/58 to 58/58. Both settings had 0/4 false recalls and blocked 2/2 stale-source cases. This scored the evidence delivered to the main agent.

High had a warmer cache on the first pass (93.7% vs. 7.3%), and estimated selector cost across both passes was $0.00919 for high and $0.01996 for off. On the second pass, cache hits were 93.7% and 94.1%, and estimated cost was $0.00467 and $0.00190. The reasoning settings above are experimental overrides. [Dream results](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#0320-dream-成本与推理档位) · [Dream reproduction](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/README.md) · [Selector reproduction](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/opt-baseline/README.md)

### Other checks

The latest host checks exercised correction recovery, source-change warnings and a Dream procedure recalled after explicit review. The report records the remaining extraction and recall variation. [Live DSH checks and reproduction](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/RESULTS.zh.md#dream-维护改动后的宿主定向复测)

The 0.29.0 live synthetic test used ten questions, a shared extraction snapshot and DeepSeek Flash.

| Metric | Notes only | Notes + Dream | Notes + Dream + Wiki |
|---|---:|---:|---:|
| Correct answers | 3/10 | 9/10 | 9/10 |
| Wiki guides proposed / accepted | — | — | 2 / 0 |
| Questions with automatic Wiki recall / direct Wiki reads | — | — | 0 / 0 |
| Average `memory_read` calls per question | 1.80 | 1.50 | 1.50 |
| Average query tokens (recall and answering) | 7,655 | 5,647 | 6,067 |

Both guides were deferred in the full run. After the last citation fix, a separate check on the same ordinary notes accepted **2 guides** and answered **3/3** selected questions. Two received Wiki text automatically and all three opened a guide. [Per-question results and evaluation scope](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/RESULTS-0.29.0.md)

The 0.29.0 release CI passed on Windows and Ubuntu with Node 22 and 24. [CI results](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/46809054986)

Run these commands from the source checkout.

```sh
npm ci
npm run verify
node eval/wiki-benefit/run.mjs --stress --fake-model
```

Set `DEEPSEEK_API_KEY` and run `node eval/wiki-benefit/run.mjs --stress` for the live comparison. Each run saves `REPORT.md` and `results.json`. [Reproduction and manual checks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/README.md)

## More

[Command reference](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [Manual in Chinese](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/manual.zh.md) · [Security](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/SECURITY.md) · [MIT license](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## Contributors

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — maintainer.
- [Claude](https://github.com/claude) — AI coding assistance through Claude Code.

This independent community plugin is not affiliated with Anthropic or DeepSeek. Claude Code is a product of Anthropic.
