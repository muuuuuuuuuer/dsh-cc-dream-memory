# Command reference

Run these in a DeepSeek Harness session. Run bare `/memory` to see the current status and command usage. Browsing, searching, editing, deleting, rules, toggles, backups, and trash management live in the **Memory** panel and its HTTP API; the model searches with the `memory_search` tool. Dream proposals are reviewed and applied in the panel's Dream tab.

## Everyday

| Command | What it does |
|---|---|
| `/remember [--type=user\|feedback\|project\|reference] [--force] <text>` | Save one note. Identical notes are reused unless you add `--force`. Related notes are listed for comparison |
| `/remember --workspace <text>` | Explicitly share one note across local directories of the current DSH workspace. A missing membership stops the save |
| `/memory workspace list` | Show shared filenames and summaries visible in this workspace |
| `/memory workspace remove workspace/<file.md>` | Move a shared note to workspace trash. Model tools have read access only |
| `/memory` | Show status: plugin and retrieval settings, index size, entry count, per-conversation flags, pending Dream status, and health warnings |
| `/memory status` | Same as bare `/memory` |
| `/memory pin` | List active opening pins in this project |
| `/memory pin <file.md>` | Include the current version of a short fact in the next chat in on-demand mode. Use the filename returned by `/remember` or prefix a shared filename with `user/` |
| `/memory unpin <file.md>` | Remove the project pin and keep the note |
| `/memory undo` | Undo the most recent eligible Dream publication or user correction. A new correction requires both the committed version and its original snapshot to match. Renaming a note to another file has no single-file undo |
| `/memory session [status]` | Show whether this conversation is learned from (`learn`) and isolated from memory (`isolate`) |
| `/memory session learn on\|off` | `off`: Dream and history search leave this conversation out, it is withdrawn as a source, and `memory_save`, `memory_update` and `/remember` refuse and write nothing |
| `/memory session isolate on\|off` | `on`: no opening memory or Dream and no memory tools for this conversation |

Each project can pin three facts. Choose a current, accessible note with one line of up to 180 characters. Editing it invalidates the pin. Read the revision before pinning it again. Notes with conditions or file dependencies and Wiki guides require a full read.

## Moving memories

| Command | What it does |
|---|---|
| `/memory import <path>` | Auto-detect a full backup or import Markdown notes from a folder or its `memory/` subfolder. Keeps `name`, `description` and `type`, skips files that already exist, and runs the secret scan. Quote a path that contains spaces |
| `/memory export <path>` | Write this project's notes into `<path>/memory` and any custom rules into `<path>/memory-rules.md`. Use `--format=markdown` to select this format explicitly on export or import. Importing notes does not activate rules. Subsequent exports remove unchanged notes recorded in this export directory's manifest when those notes leave the project. Files with external edits are preserved and reported |
| `/memory export --format=full <path>` | Export a plugin backup with timestamps, use conditions, citation IDs and session restrictions. When DSH supplies the session tree, the backup includes inherited restrictions for cited forks. Older readers ignore the optional project isolation field `isolatedSessions` |
| `/memory import --format=full [--overwrite] <path>` | Restore a plugin backup. The summary lists restored notes withheld from memory because a cited session is missing, withdrawn, or could not be checked. Restore the missing conversations in DSH to use notes that depend on them |

## Dream

| Command | What it does |
|---|---|
| `/memory dream status [runId]` | Show the review queue with proposal IDs and files, recent run status, or one specific run |
| `/memory dream run [--session <id> \| --memory-only] [--focus "<topic>"] [--wait]` | Review recent conversations, one selected conversation or only saved notes in a private draft |
| `/memory dream cancel [runId]` | Stop a running Dream run and discard its work |
| `/memory dream merge <runId>` | Ask Dream to combine same-file agent proposals with the current note. Inspect the resulting draft before confirming it |
| `/memory dream schedule <hours\|on> [--min-sessions=<n>]` | Enable scheduled Dream with a positive integer hourly interval (`on` defaults to 24h) and an optional minimum changed-session gate (`1–20`). Global `dreamScheduleEnabled` can pause all schedules without deleting them. Model usage may be billed |
| `/memory dream schedule status` | Inspect this project's next delivery, request limit, last check and active cooldown |
| `/memory dream schedule off` | Remove this project's task from DSH |

Dream starts manually by default. DSH can also deliver scheduled requests after explicit setup. Review the diff in the Dream tab before applying it. A cancelled run can be started again. Use `/memory undo` to restore the last accepted change when versions still match.

The model has four tools of its own: `memory_save`, `memory_update`, `memory_read`, and `memory_search`.

See [current settings](../README.md#settings) or the [Chinese guide](../README.zh.md#设置与隐私).
