# dsh-cc-dream-memory

**Open a new DeepSeek Harness chat and pick up where you left off.**

Claude Code-style auto memory and Dream for DeepSeek Harness. Keep project memory in editable Markdown, review what Dream learns, and turn recurring tasks into Wiki guides with source links.

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) · [简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md)

## Try your first recall in about a minute

In DSH Desktop, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. For DSH Web, run the following command.

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

After setup, import two sample Cedar CI records into a demo workspace and ask what fixed the recurring failure in a new chat. DSH recalls the current fix, the verification command and the incident excerpt. [Download the demo workspace](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.zip?raw=true) · [Step-by-step demo](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md)

<img src="https://raw.githubusercontent.com/muuuuuuuuuer/dsh-cc-dream-memory/main/assets/ci-recall-demo.gif" alt="Live DSH Web recording showing a new chat recall the current Cedar CI fix and open the source excerpt">

Recorded with the published npm package and DeepSeek Flash in DSH Web. [Full-size recording](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/ci-recall-demo.mp4)

## What’s new in 0.29.0

- **Review Dream changes with their evidence.** The diff distinguishes a matching source quote, user confirmation and a check against current repository files. An unsupported claim can be held separately when the rest of an existing note has an independent, supported edit. Reversing a rule or changing its scope requires explicit confirmation. A switch is backed up and can be undone.
- **Use Wiki as a project handbook.** Dream writes a guide for a recurring task that draws on several records. Find it by when it applies, then follow the steps, exceptions and verification. Source changes hold a guide out of automatic recall. Editing another part of the guide no longer clears that hold.
- **Recall the relevant passage and see what happened.** Candidate selection also uses note text and common query variants. Recall keeps applicability and caveats with a clipped passage when they fit, and retries truncated selector output once within the original deadline. Turning on session isolation also blocks a selection already in flight.
- **Back up and restore plugin data.** Full snapshots include project notes, Wiki, source versions, verification records, rules and the configured global user layer. The default import preserves existing files, including case-only name collisions on Windows. Explicit replacement uses the backup's source metadata.
- **Keep unfinished work visible.** When auto-extract saves only part of a user correction, the rest remains eligible for Dream. A Dream with a token budget can pause and resume from its checkpoint.

[Full changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0290-2026-12-01)

## Running in DeepSeek Harness

Open **Memory → Wiki** in a chat to see when a guide applies, how to verify the fix and which notes it cites. [Wiki screenshot](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-wiki-0.29.0.png) · [Plugin enabled and running in DSH Web](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-plugins-0.29.0.png)

## Install

Requires DeepSeek Harness 0.2.2-rc.1 or newer. The Web CLI uses Node 22 or newer.

Run the following command if `dsh` is unavailable on your PATH.

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

To request this version explicitly, use `dsh plugin --profile web add dsh-cc-dream-memory@0.29.0`.

In the desktop app, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. You can also paste this GitHub release archive URL.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.29.0/dsh-cc-dream-memory-0.29.0.tgz
```

Enable the plugin, restart DeepSeek Harness and open a new chat.

## Use it

- Save a decision with `/remember --type=project Release notes live in docs/releases.md`. The **Memories** tab lets you read and edit saved notes. Recall attachments appear in chat.
- Start `/memory dream run --focus "CI diagnosis and verification"`. Review the evidence and accept the changes you want in **Dream**. Open accepted guides in **Wiki**. Use `/memory undo` to roll back the last switch.
- Use `/memory session isolate on` to turn off memory use, learning and memory tools for that chat.
- Run `/memory export <path> --format=full` to back up plugin data, then `/memory import <path>` to restore. Use `/memory import ~/.claude/projects/<your-project>` to import a Claude Code memory folder.

Notes are stored under `$DSH_HOME/cc-memory/`. With model features enabled, recall sends candidate text and Dream sends selected session and note text to the configured provider. Automatic Dream is off by default.

## Test results

The live synthetic test used ten questions, a shared extraction snapshot and DeepSeek Flash.

| Metric | Notes only | Notes + Dream | Notes + Dream + Wiki |
|---|---:|---:|---:|
| Correct answers | 3/10 | 9/10 | 9/10 |
| Wiki guides proposed / accepted | — | — | 2 / 0 |
| Questions with automatic Wiki recall / direct Wiki reads | — | — | 0 / 0 |
| Average `memory_read` calls per question | 1.80 | 1.50 | 1.50 |
| Average query tokens (recall and answering) | 7,655 | 5,647 | 6,067 |

Both guides were deferred in the full run. After the last citation fix, a separate check on the same ordinary notes accepted **2 guides** and answered **3/3** selected questions. Two received Wiki text automatically and all three opened a guide. [Per-question results and evaluation scope](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/wiki-benefit/RESULTS-0.29.0.md)

Release CI passed on Windows and Ubuntu with Node 22 and 24. [CI results](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/runs/46809054986)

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
