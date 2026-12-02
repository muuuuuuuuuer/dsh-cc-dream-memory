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

## What’s new in 0.30.0

- **Finish corrections before starting Dream.** Committed corrections can settle locally. Dream follows up on active copies of a superseded value and can open the original conversation when extraction missed a correction.
- **Check sources when a note is about to be used.** If the source of a selected note or Wiki guide changed, chat shows a verification warning. A unique exact identifier can recover an empty recall selection.
- **Learn from repeated work.** Dream can pair a failed check with a later success in another conversation. It proposes a procedure with its scope, pitfalls and verification results for review and later recall. Runs record actual usage and can resume from a checkpoint.

[Full changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md#0300-2026-12-02)

## Running in DeepSeek Harness

Open **Memory → Wiki** in a chat to see when a guide applies, how to verify the fix and which notes it cites. [Wiki screenshot](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-wiki-0.29.0.png) · [Plugin enabled and running in DSH Web](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/dsh-plugins-0.29.0.png)

## Install

Requires DeepSeek Harness 0.2.2-rc.1 or newer. The Web CLI uses Node 22 or newer.

Run the following command if `dsh` is unavailable on your PATH.

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

To request this version explicitly, use `dsh plugin --profile web add dsh-cc-dream-memory@0.30.0`.

In the desktop app, open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`. You can also paste this GitHub release archive URL.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.30.0/dsh-cc-dream-memory-0.30.0.tgz
```

Enable the plugin, restart DeepSeek Harness and open a new chat.

## Use it

- Save a decision with `/remember --type=project Release notes live in docs/releases.md`. The **Memories** tab lets you read and edit saved notes. Recall attachments appear in chat.
- Start `/memory dream run --focus "CI diagnosis and verification"`. Review the evidence and accept the changes you want in **Dream**. Open accepted guides in **Wiki**. Use `/memory undo` to roll back the last switch.
- Use `/memory session isolate on` to turn off memory use, learning and memory tools for that chat.
- Run `/memory export <path> --format=full` to back up plugin data, then `/memory import <path>` to restore. Use `/memory import ~/.claude/projects/<your-project>` to import a Claude Code memory folder.

Notes are stored under `$DSH_HOME/cc-memory/`. With model features enabled, recall sends candidate text and Dream sends selected session and note text to the configured provider. Automatic Dream is off by default.

### Check memory maintenance

- Open **Dream** or run `/memory status` to see recent settled corrections and outstanding work. When an edit is committed and the old value is archived, the plugin checks for active notes that still use that value in the same environment before starting follow-up.
- When a later turn selects a note or Wiki guide, automatic recall checks its recorded sources. If a source changed or cannot be confirmed, the chat shows a warning before the note can affect the answer. Notes can remain usable even after a long gap.
- With automatic Dream enabled, a new turn can bring an earlier failure and a later successful check together across sessions. Dream can propose a note with when the procedure applies, what went wrong, what to do and how to verify it. After adoption, the note is eligible for recall in similar tasks.

## Test results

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
