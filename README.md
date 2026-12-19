# Dream Memory for DeepSeek Harness

[简体中文](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/README.zh.md) · [Watch a fix in DSH](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4) · [Try the demo](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/examples/ci-recall/README.md) · [See all 30 answers](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/host-auto/tideglass-2026-12-12.json)

[![npm](https://img.shields.io/npm/v/dsh-cc-dream-memory)](https://www.npmjs.com/package/dsh-cc-dream-memory) [![CI](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/actions/workflows/ci.yml) [![MIT](https://img.shields.io/npm/l/dsh-cc-dream-memory)](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

**“We fixed this last week. What worked, and how did we check?”**

Open a new chat in the same project. Your agent can find the fix, check the original tool output and tell you whether it applies here. The notes are local Markdown you can read, edit and take with you.

**`dsh-cc-dream-memory`** · Claude Code-style auto memory and Dream for DeepSeek Harness. Dream connects evidence across chats and proposes changes for you to review.

Use original tool results and pinned notes across sessions. Run `/memory dream run` manually to consolidate notes and review the diff before applying changes.

## Install

**DSH Desktop** · Open **Plugins → Add plugin** and enter `dsh-cc-dream-memory`.

**DSH Web** · Run this in your terminal.

```sh
dsh plugin --profile web add dsh-cc-dream-memory
```

Enable the plugin, restart DSH and open a new chat. Requires DSH ≥ 0.2.2-rc.1. The Web CLI needs Node.js ≥ 22.

In DSH 0.3, open **Plugins → Dream memory** for global settings. You can also open **Memory → Settings** in a conversation.

<details>
<summary>Using npx, pinning an older release or upgrading</summary>

If `dsh` is unavailable on your PATH, run

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-cc-dream-memory
```

The commands above install from npm. The [npm badge](https://www.npmjs.com/package/dsh-cc-dream-memory) shows the published version. This source tree describes **0.37.1**. Check `/memory status` after installing. Back up your memory directory before upgrading. Some older formats are ignored or rebuilt. [Changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md)

To reproduce the previous release, run `dsh plugin --profile web add dsh-cc-dream-memory@0.35.0` or paste its archive URL into Desktop.

```text
https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v0.35.0/dsh-cc-dream-memory-0.35.0.tgz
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
| Import Claude Code memory | `/memory import ~/.claude/projects/<project>` |
| Back up the project | `/memory export --format=full <path>` |

[All commands and restore instructions](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/commands.md) · [Watch the staging recovery and production comparison](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/assets/execution-recall-demo.mp4)

## Test results

[Historical trials](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/RESULTS-2026-12.md) used 14 frozen synthetic cases, 3 repetitions each, on an earlier version. [Local search checks](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/eval/retrieval/README.md) can be rerun separately. Neither measures production task success.

Check source fidelity, pinned agreements, overhead and code size. See [acceptance criteria](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/docs/INTERFACES.md).

## Settings

Notes live in `$DSH_HOME/cc-memory/`. User notes are shared across projects by default. Chat and Dream can send selected content to the configured model provider.

- **Scheduled drafts** are off by default. Choose an interval in the Dream tab or use `/memory dream schedule 24`. On local DSH with session creation, the task gets a dedicated project session. Other hosts bind to the current session. Drafting can incur model costs. Check with `/memory dream schedule status` and remove with `/memory dream schedule off`. Only a human can publish.
- **Quick review** groups exact repeats within the same section, verified source fingerprint refreshes and additions backed by complete tool receipts. Review any short model annotation alongside the original receipt. Rewrites, deletions, user rules, changes of scope and shared-layer references need individual confirmation. Use `/memory undo` to reverse an adoption.
- **Remote projects** use separate storage per host and remote directory. Remote anchors use the DSH execution host. Unavailable checks stay unknown. Local shared notes are excluded. Settings show when the host suppresses the optional opening context.

| Setting | Default | Purpose |
|---|---|---|
| `enabled` | `true` | Enable the plugin’s memory features |
| `autoMemoryEnabled` | `true` | Allow startup context, explicit writes and manual Dream. `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` turns it off |
| `memoryRoot` | `''` | Override the storage directory |
| `projectId` | `''` | Override project discovery by marker, Git root or workspace |
| `recallMode` | `agent` | On demand. Legacy model profiles use agent. Off keeps tools without injection. |
| `userMemory` | `global` | Share user notes locally or choose `project` to separate them |
| `subagentMemory` | `off` | Use `propose` for shared reads and reviewable saves and edits. Merge competing proposals in Dream. `shared` permits direct writes |
| `dreamAnalyzerProvider` | `''` | Dream provider, paired with `dreamAnalyzerModel` |
| `dreamAnalyzerModel` | `''` | Dream model. Empty follows the conversation model |
| `dreamSubagentProvider` | `''` | Host subagent provider for Dream. Empty uses the host's compatible `spawn` provider; set this when the host registers the provider under another name |

## Contribute a case

Have an example where the agent trusted a stale fix, missed a correction or searched again after it had the answer? [Open an issue](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues/new/choose) with the smallest anonymized example you can share. Include the retrieval mode, what changed between chats and what you expected. Leave out private logs and credentials.

[Contributing](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/CHANGELOG.md) · [MIT license](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/blob/main/LICENSE)

## Contributors

- [muuuuuuuuuer](https://github.com/muuuuuuuuuer) — maintainer

This community plugin is not affiliated with Anthropic or DeepSeek. Claude Code is a product of Anthropic.
