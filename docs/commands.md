# Command reference

Run these in a DeepSeek Harness session. Run bare `/memory` to see the current status and command usage. Browsing, searching, editing, deleting, rules, toggles, backups, and trash management live in the **Memory** panel and its HTTP API; the model searches with the `memory_search` tool. Dream proposals are reviewed and applied in the panel's Dream tab.

## Everyday

| Command | What it does |
|---|---|
| `/remember [--type=user\|feedback\|project\|reference] [--force] <text>` | Save one note. Identical notes are reused unless you add `--force`. Related notes are listed for comparison |
| `/memory` | Show status: plugin and retrieval settings, index size, entry count, per-conversation flags, pending Dream status, and health warnings |
| `/memory status` | Same as bare `/memory` |
| `/memory pin` | List active opening pins in this project |
| `/memory pin <file.md>` | Include the current version of a short fact in the next chat in on-demand mode. Use the filename returned by `/remember` or prefix a shared filename with `user/` |
| `/memory unpin <file.md>` | Remove the project pin and keep the note |
| `/memory undo` | Undo the most recent applied Dream proposal (restoring touched notes and moving newly created notes to trash) |
| `/memory session [status]` | Show whether this conversation is learned from (`learn`) and isolated from memory (`isolate`) |
| `/memory session learn on\|off` | `off`: Dream and history search leave this conversation out, it is withdrawn as a source, and `memory_save`, `memory_update` and `/remember` refuse and write nothing |
| `/memory session isolate on\|off` | `on`: no opening memory or Dream and no memory tools for this conversation |

Each project can pin three facts. Choose a current, accessible note with one line of up to 180 characters. Editing it invalidates the pin. Read the revision before pinning it again. Notes with conditions or file dependencies and Wiki guides require a full read.

## Moving memories

| Command | What it does |
|---|---|
| `/memory import <path>` | Import a Claude Code memory folder (`~/.claude/projects/<project>/memory`, or the project folder). Keeps `name`, `description` and `type`, skips files that already exist, and runs the secret scan. Quote a path that contains spaces |
| `/memory export <path>` | Write this project's notes into `<path>/memory`. Subsequent exports remove unchanged notes recorded in this export directory's manifest when those notes leave the project. Files with external edits are preserved and reported |
| `/memory export --format=full <path>` | Export a plugin backup with note timestamps, citation IDs, and session withdrawals |
| `/memory import --format=full [--overwrite] <path>` | Restore a plugin backup. The summary lists restored notes withheld from memory because a cited session is missing, withdrawn, or could not be checked. Restore the missing conversations in DSH to use notes that depend on them |

## Dream

| Command | What it does |
|---|---|
| `/memory dream status [runId]` | Show the review queue with proposal IDs and files, recent run status, or one specific run |
| `/memory dream run [--session <id> \| --memory-only] [--focus "<topic>"] [--wait]` | Review recent conversations, one selected conversation or only saved notes in a private draft |
| `/memory dream cancel [runId]` | Stop a running Dream run and discard its work |
| `/memory dream merge <runId>` | Ask Dream to combine same-file agent proposals with the current note. Inspect the resulting draft before confirming it |
| `/memory dream schedule <hours>` | Set a positive integer interval. Local DSH with session creation reserves a project session. Remote or legacy sessions bind to the caller. Model usage may be billed |
| `/memory dream schedule status` | Inspect this project's next delivery, request limit, last check and active cooldown |
| `/memory dream schedule off` | Remove this project's task from DSH |

Dream starts manually by default. DSH can also deliver scheduled requests after explicit setup. Review the diff in the Dream tab before applying it. A cancelled run can be started again. Use `/memory undo` to restore the last accepted change when versions still match.

The model has four tools of its own: `memory_save`, `memory_update`, `memory_read`, and `memory_search`.

See [current settings](../README.md#settings) or the [Chinese guide](../README.zh.md#设置与隐私).
