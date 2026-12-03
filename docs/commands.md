# Command reference

Run these in a DeepSeek Harness session. Run bare `/memory` to see the current status and command usage. Browsing, editing, deleting, rules, toggles, backups, and trash management live in the **Memory** panel and its HTTP API.

## Everyday

| Command | What it does |
|---|---|
| `/remember [--type=user\|feedback\|project\|reference] [--force] <text>` | Save one note. A duplicate or a contradiction of an existing note is refused unless you add `--force`; related notes are listed so you can check them |
| `/memory` | Show status: plugin/auto-memory/auto-dream state, index size, entry count, per-conversation flags, archive candidates, pending Dream status, and health warnings |
| `/memory status` | Same as bare `/memory` |
| `/memory search <query> [--type=...] [--limit=10]` | Search names, descriptions, and current bodies |
| `/memory undo` | Undo the most recent Dream switch (restoring touched notes and moving newly created notes to trash) |
| `/memory session [status]` | Show whether this conversation loads memory (`use`) and is learned from (`learn`) |
| `/memory session use on\|off` | `off`: this conversation loads no memory and recalls nothing |
| `/memory session learn on\|off` | `off`: auto-extract skips this conversation and Dream leaves it out; `memory_save` still works |

## Moving memories

| Command | What it does |
|---|---|
| `/memory import <path>` | Import a Claude Code memory folder (`~/.claude/projects/<project>/memory`, or the project folder). Keeps `name`, `description` and `type`, skips files that already exist, and runs the secret scan. Quote a path that contains spaces |
| `/memory export <path>` | Write this project's notes into that layout under `<path>/memory` |

## Dream

| Command | What it does |
|---|---|
| `/memory dream status [runId]` | Show the review queue with proposal IDs and files, recent run status, or one specific run |
| `/memory dream run [--focus "<topic>"] [--memory-only] [--wait]` | Start Dream in a private run directory. Completed proposals wait for review while future runs continue. `--wait` waits for completion |
| `/memory dream estimate [--memory-only]` | Estimate input tokens without calling the model or changing memory; actual total usage can be higher |
| `/memory dream resume <runId> [--wait]` | Continue a paused Dream run from its saved checkpoint |
| `/memory dream cancel [runId]` | Stop a running Dream run and discard its work |
| `/memory dream diff <file> [--run <proposalId>]` | Show the proposed edits, sources and prior rejections. Specify the proposal ID when several proposals cover the same file |
| `/memory dream switch [--run <proposalId>] [--reject <file,...>] [--defer <file,...>] [--confirm <file,...>]` | Apply a proposal and back it up for `/memory undo`. Cite the proposal ID when several are pending. Related files are reviewed together. `--confirm` explicitly approves changes flagged for review |
| `/memory dream discard [--run <proposalId>]` | Defer a proposal and leave its sources eligible for a later run. Specify the proposal ID when several are pending |

With `autoDreamEnabled: true`, an observed recovery or explicit correction can trigger Dream as soon as the turn ends. It reviews the triggering conversation and related sessions when available, then sends its changes through the usual proposal queue. Existing `autoDreamMode` settings can be removed. A snapshot shows a verification reminder when recalled. Supply the current environment in `memory_read`'s optional `context` to get a scope verdict for that task.

The model has four tools of its own: `memory_save`, `memory_update`, `memory_read`, and `memory_search`.

Configuration options are in the [manual](manual.zh.md) (Chinese).
