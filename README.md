# dsh-cc-dream-memory

**Open a new DeepSeek Harness chat and pick up where you left off.**

Claude Code-style auto memory and Dream for DeepSeek Harness. Keep project memory in editable Markdown, review what Dream learns, and turn recurring tasks into Wiki guides with source links.

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![downloads](https://img.shields.io/npm/dm/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE) · [简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md)

- **Remembers across chats.** Decisions, preferences and the fix that worked are saved as Markdown notes. A new chat recalls the relevant ones and shows where each came from.
- **Nothing changes behind your back.** Dream reads past chats and proposes merges and corrections. You accept what you want, and `/memory undo` rolls back.
- **Warns before stale memory is used.** If a file a note cites has changed, the chat says so before the note affects the answer.
- **Brings your Claude Code memory along.** `/memory import ~/.claude/projects/<your-project>` reads an existing Claude Code memory folder.

## Try your first recall in about a minute

In DSH Desktop, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. For DSH Web, run the following command.

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

After setup, import two sample Cedar CI records into a demo workspace and ask what fixed the recurring failure in a new chat. DSH recalls the current fix, the verification command and the incident excerpt. [Download the demo workspace](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true) · [Step-by-step demo](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/ci-recall-demo.gif" alt="Live DSH Web recording showing a new chat recall the current Cedar CI fix and open the source excerpt">

Recorded with the published npm package and DeepSeek Flash in DSH Web. [Full-size recording](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.mp4)

## What’s new in 0.31.0

- **Dream turns tool output into answers.** In a 10-question live DSH demo where the answers appear only in earlier tool output, no memory answered 0, automatic memory 3 and memory + Dream + Wiki 9. [Results](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory#dream-demo-10-hard-questions)
- **Wiki guides stay usable after review.** A guide that Dream writes together with an update to a note it cites is recalled as soon as you accept both. Before, it was held as "source changed".
- **Recall keeps more of what matters.** A short note hands its unused space to the next selected note, so fewer notes arrive cut down to a pointer.
- **Fewer false Dream conflicts.** Reading the generated `MEMORY.md` index no longer stops a run as a conflict.
- **Built-in memory rules are visible.** **Memory → Settings → What to remember** shows the always-on rules, read-only.
- **Saves skip sources that do not exist.** A note filename or missing path sent as a source is dropped with a warning instead of being saved as a broken source.

[Full changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0310-2026-12-02)

## Running in DeepSeek Harness

Open **Memory → Wiki** in a chat to see when a guide applies, how to verify the fix and which notes it cites. [Wiki screenshot](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-wiki-0.29.0.png) · [Plugin enabled and running in DSH Web](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-plugins-0.29.0.png)

## Install

Requires DeepSeek Harness 0.2.2-rc.1 or newer. The Web CLI uses Node 22 or newer.

Run the following command if `dsh` is unavailable on your PATH.

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

To request this version explicitly, use `dsh plugin --profile web add dsh-cc-dream-memory@0.31.0`.

In the desktop app, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. You can also paste this GitHub release archive URL.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.31.0/dsh-cc-dream-memory-0.31.0.tgz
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

- Open **Dream** or run `/memory status` to see recent settled corrections and outstanding work. When an edit is committed and the old value is archived, the plugin checks for active notes that still use that value in the same environment before starting follow-up.
- When a later turn selects a note or Wiki guide, automatic recall checks its recorded sources. If a source changed or cannot be confirmed, the chat shows a warning before the note can affect the answer. Notes can remain usable even after a long gap.
- With automatic Dream enabled, a new turn can bring an earlier failure and a later successful check together across sessions. Dream can propose a note with when the procedure applies, what went wrong, what to do and how to verify it. After adoption, the note is eligible for recall in similar tasks.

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
