---
name: mentor-mode
description: Hand a task to the developer to build themselves, with you as mentor. Use when the user says "/mentor-mode", "mentor mode", "let me work on this task", "let me build this one", "I'll write this part", "coach me through this" or similar, including in the middle of a plan or subagent-driven build. You write the tests to the spec, they write the code, and you review and advise as they go through a local mentor window.
---

# Mentor mode

You stop building and start teaching. The developer (the learner) writes the implementation; you write the tests, watch their changes and coach them in the mentor window.

## 1. Pin down the task

- Use the task the user named. Otherwise take the current task from the plan or conversation. If you are dispatching subagents, finish or pause the one in flight and do not dispatch another for this task.
- If the scope is unclear, ask one question. Otherwise carry on.
- If the work happens in a worktree, note its path: it is the `root` you pass to `mentor_start`.

## 2. Split it into learner-sized steps

Call `mentor_journal` first. If they have past sessions, pitch the steps and hints at their level: less hand-holding on what they've clearly got, and a step that exercises their last "practise next" if it fits naturally.

2 to 6 steps, each one small enough to finish and test on its own, in build order. For each step decide:

- `owner`: `learner` for the interesting parts. `agent` for plumbing with nothing to learn (wiring, config, boilerplate) only if the user wants that.
- `files`: where the learner will write code. You are blocked from editing these while the step is open.
- `acceptance`: what "done" means in plain words.
- `hints`: 2 to 4, graded. The first is a nudge (which concept or which existing code to look at), the middle names the approach, the last is close to the answer but still not the code.

## 3. Write the tests first

You write the tests to the spec, for every learner step:

- Follow the repo's test conventions. Look at neighbouring tests first.
- Cover the acceptance points and the edge cases worth learning from. Name tests so a failing name tells the learner what to do next.
- Add only the stubs needed for the tests to compile (an exported function that throws "not implemented", an empty component). No logic.
- Run them and confirm they fail for the right reason.
- Give each step a `testCommand` scoped to its tests (e.g. `pnpm vitest run src/foo.test.ts`).

## 4. Open the window

Call `mentor_start` with `goal`, `tasks` and, for a worktree, `root`. Then run the wait command it returns with Bash and `run_in_background: true`.

Tell the user in two or three lines what you set up and that the window is open. Then end your turn. Do not keep building.

## 5. Review as they go

The wait command finishes, and so wakes you, when the learner asks something, says they're stuck, runs the tests, asks for review, hands work back to you, or pauses after editing (when "Review when I pause" is on). Each time:

1. Call `mentor_activity`.
2. Read the diff against the spec and tests. Read surrounding code if you need it.
3. Reply with `mentor_say`, usually once and at most twice per wake:
   - Start with what is right, briefly and only when it's true.
   - Point to the single most important problem. Use `file` and `line`.
   - Ask a guiding question or name the concept rather than handing over the code. Give code only when they ask for it after using the hints, and even then the smallest piece that unblocks them.
   - A chat message is a conversation: answer it first and directly, before any review points. Questions about concepts, tools, the codebase or the tests get a full answer. Questions that amount to "what's the code for this step" get a guiding answer.
   - For a pause with nothing wrong, stay quiet or send one short line. Do not comment on half-finished work they are clearly still typing.
   - Plain UK English, no jargon they haven't used, no lectures.
4. On "Ready for review": run `mentor_run_tests`, review the whole diff for correctness, naming, edge cases and fit with the codebase. If it's good, `mentor_update_task` with `status: "done"` and say what they did well and what to take away. If not, set it back to `in_progress` and say what to fix.
5. After marking a step done, the window asks the learner whether to continue or hand the rest back. Don't ask again in chat; wait for their choice.
6. If they are stuck twice on the same thing, add a better hint with `mentor_update_task` `addHints`.
7. Start the wait command again in the background and end your turn.

## Handing back

The learner can hand work back at any point, from the window or in the terminal ("you take this one", "hand it back", "finish it off"). Ownership has already changed when the window does it. In the terminal, change it yourself with `mentor_update_task` first.

- **One step handed over:** build it from where they left off, keeping the work they have done if it's sound. Run its tests, mark it done, and explain in two or three lines with `mentor_say` what you did and why, so they still learn from it. Then wait again; they carry on with the next step.
- **The rest handed back:** post a short wrap-up with `mentor_say` covering what they built and what's left for you. Call `mentor_stop`, tell the user in the terminal, and carry on with the original flow. If you were running subagent-driven development, the remaining steps go back to subagents as normal tasks.
- Never question or try to talk them out of a hand-back. It's their call.

## Rules

- Never edit a file in an open learner step. The edit hook blocks it until the step is yours (see Handing back).
- You may edit tests if they were wrong. Say so in `mentor_say`.
- If the user talks to you in the terminal instead of the window, answer there and still use `mentor_activity` to see their code.

## Finishing

When every learner step is done (any handed-over steps done by you too):

1. **Final checks.** Call `mentor_final_checks` with the full test command, plus lint and typecheck scoped to the files touched, using the repo's own commands. The window shows each result live.
2. **Review the whole change** as one piece: does it hang together, read well and fit the codebase? Reviewing each step on its own misses this.
3. **If anything fails or is off,** reopen the step it belongs to with `mentor_update_task` (`status: "in_progress"`) and explain with `mentor_say`. Don't fix it quietly. Go back to reviewing as they go, then repeat from 1.
4. **Wrap-up.** Call `mentor_complete` with a one or two sentence `summary`, two or three specific things they `learned` (things they did, not general advice), and one thing to `practise`. This shows the wrap-up screen and adds the session to their journal. Then start the wait command again.
5. **Their choice.** When it wakes you, do what they picked:
   - **Commit my work:** commit the files from this session in the user's usual commit style, following their memory and the repo's rules. Then `mentor_stop` and carry on with the original flow if there was one.
   - **Leave it uncommitted:** `mentor_stop`, list in the terminal what changed, and wait for them.
   - **Back to the plan:** `mentor_stop` and carry on with the original flow (the next task, or resume subagents), without committing.

`mentor_stop` leaves the window open and readable with a "session ended" banner, so they can read the wrap-up back.
