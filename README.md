# Mentor mode for Claude Code

Hand a task back to yourself without losing the agent. Say `/mentor-mode` or "let me work on this task" and Claude:

1. Splits the task into small steps.
2. Writes the tests to the spec, plus any stubs they need to compile.
3. Opens a local mentor window with your tasks, graded hints, a "Run tests" button and a chat box for questions.
4. Watches your files and reviews your diffs as you go. It wakes up when you ask a question, say you're stuck, run the tests, ask for review, or pause after editing.

While a step is yours, Claude is blocked from editing its files, so it can coach but not take over. Ask it to take a step back and it hands ownership to itself first.

## Install for local use

```sh
claude --plugin-dir ~/Documents/GitHub/claude-mentor-mode
```

Or add the folder as a local marketplace and run `/plugin install`.

Needs Node 18 or later and git. Nothing is installed from npm.

## The panel

The mentor window is a narrow panel built to sit to the right of your editor. On macOS it opens as a plain app window (no tabs or address bar) in Chrome, Brave or Edge, snapped to the right-hand edge of the screen at full height. Put your editor on the left and they sit side by side. The first time, macOS asks whether to allow controlling the browser; that permission is what moves the window into place. Without a Chromium browser it opens as a normal tab.

File paths and `file:line` references in the panel open in your editor: Zed if it's installed, otherwise Cursor or VS Code.

| Setting | Default | What it does |
| --- | --- | --- |
| `MENTOR_PANEL_WIDTH` | `440` | Panel width in pixels |
| `MENTOR_EDITOR` | detected | Command that opens `path:line`, e.g. `zed` or `code -g` |

## How it fits together

| Part | Where | Job |
| --- | --- | --- |
| MCP server | `server/index.mjs` | Tools for the agent (`mentor_journal`, `mentor_start`, `mentor_activity`, `mentor_say`, `mentor_update_task`, `mentor_run_tests`, `mentor_final_checks`, `mentor_complete`, `mentor_stop`). Serves the window on `127.0.0.1` and watches the repo. |
| Panel | `server/ui.html`, `server/desktop.mjs` | The narrow side panel: steps, chat and activity. `desktop.mjs` opens and snaps it, and opens files in your editor. |
| Hooks | `hooks/hook.mjs` | Blocks agent edits to your files, marks agent edits so the feed can tell them apart from yours, and tells the agent about unread activity when you type in the terminal. |
| Wait command | `bin/mentor-wait.mjs` | The agent runs it in the background. It exits, waking the agent, when you need a reply. |
| Skill | `skills/mentor-mode/SKILL.md` | The teaching workflow. |

Session state and an event log live in `~/.claude/mentor/`, never in your repo. The window needs a per-session token and only answers on `127.0.0.1`.
