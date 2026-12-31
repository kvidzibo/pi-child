# Background work

How the parent starts children, gets results and stops them, and what each child receives.

## Commands

With **Direct tools**, the parent calls `pi_child({ task, cwd?, role? })`.
Supply the context the child needs. The tool returns the task ID
immediately. `pi_child_wait({})` waits for results or a notice;
repeat after a notice. `pi_child_wait({ cancel: 4 })` stops child #4 without
waiting for siblings or rolling back edits.

With **CLI**, Pi Child gives the parent a command in its instructions. The
command is the same in every session; the shell’s environment leads it to the
session’s private local socket (a named pipe on Windows). `PATH` is not changed. The shell needs Node.js and access to Pi's local temp
directory. In Codemode, call the shell tool with the same command.

For example, with the install path in place of `<pi-child>`:

```sh
node '<pi-child>/src/pi-child.cjs' run 'Run the unit tests and summarize failures'
node '<pi-child>/src/pi-child.cjs' run --cwd ../fix 'Find out why the login test is flaky'
node '<pi-child>/src/pi-child.cjs' run --role opus 'Audit the lock handling'
node '<pi-child>/src/pi-child.cjs' wait
node '<pi-child>/src/pi-child.cjs' cancel 4
node '<pi-child>/src/pi-child.cjs' report 3 > report.md
```

- `run [--cwd DIR] [--role NAME] TASK` accepts one quoted task. Use `--` before a
  task starting with a dash. The CLI
  returns a task ID immediately, even if queued.
  Supply context: the child doesn't see the parent conversation.
- `--role` (or `role` with Direct tools) uses one of your
  [roles](settings.md#roles) for that child. Without it, the child uses the
  default role. An unknown role or unavailable model is rejected
  without using a launch.
- `wait` blocks until the outstanding children finish or an activity notice is
  ready. Pi puts the reports in the wait tool result. Wait again after a
  notice before relying on unfinished work. The parent is told to give `wait` a
  shell timeout longer than the child timeout. If it still times out, children
  keep running and the parent can wait again.
- `cancel ID` stops only that child, without waiting for siblings. It **does
  not undo edits**. Check partial work before spending another launch.
- `report ID` prints a finished child's report or error again, for example after
  the parent's context was compacted or the session was resumed. Unlike `wait`,
  it prints the text itself, so the output can be saved to a file. An unknown or
  unfinished ID fails with exit code 1. Each use counts as parent context in the
  [saved-tokens estimate](bottom-bar.md), even when the output goes to a file.
- For `wait`, the CLI prints a receipt, not the reports themselves. Pi replaces it in
  the top-level tool result, after shell output limits apply. If a wait is
  interrupted or its output is discarded, reports remain available for
  automatic delivery at turn boundaries. These `pi-child` messages wrap
  untrusted child output in `<untrusted-child-output>` tags.
  The same applies when a Codemode script discards, shortens or throws away
  what `pi_child_wait` returned.
- The CLI only accepts commands during an active parent turn.

## Lifecycle

If the parent answers early, Pi waits for outstanding children and gives the
parent another turn with their results before settling. Aborting the parent
or closing the session cancels running and queued children. If the parent is
killed outright, its workers stop within about three seconds. Answers that
finished before an abort stay in the session without restarting the parent.
One note lists the cancelled children and whether each had started. The parent
reads it on its next turn.

If a worker exits with an error, is killed, is cancelled or times out, Pi Child kills
everything it started, including background jobs, before reporting the result. If it
exits normally, its detached background jobs keep running. On Linux Pi Child finds
processes by an inherited environment variable or the live worker's process tree.
It can miss a process that has left the tree and cleared
or hidden its environment (`env -i`), and needs a `/proc` that matches its PID
namespace. On macOS it has only the tree, so any command can
outlive a killed worker, and commands wrapped in `timeout` and detached background
jobs can outlive a cancelled one.

## What a child receives

Each child starts fresh with its own project instructions, tools and extensions,
not the parent's conversation. Pi Child sends the task and a short addendum
covering scope, reporting, delegation and shell timeouts. Pi Context can trim
the prompt and tool descriptions independently. The default directory is the parent's
working directory. Use separate worktrees for concurrent edits to the same files.
The parent model sees the current concurrency, launch limit and child timeout
in the CLI instructions or tool description, refreshed on the next request
after changes in `/pi-child`. Neither interface accepts model, thinking or limit overrides.

Pi Child pins the configured **child** model’s API and exact base URL when
the parent accepts a task. At launch, it also checks the base URL resolved
by provider authentication. Before each model request it rechecks the route
and thinking level, so a later input handler cannot redirect the task. Automatic
compaction gets the same check. If the
endpoint differs or a required provider extension is missing, the child fails
before sending the task. Configure the same route in both directories.
These checks cover the routes Pi reports, not routing inside custom providers
or virtual models.

## Reports and transcripts

Pi Child reports only the worker’s final, completed answer, not raw output
from extensions or helper processes. If an extension appends context after
the answer, Pi Child delivers it once without repeating the task.

Each launch starts a new session. Pi saves child transcripts separately from
the normal `/resume` list, even if the parent uses `--no-session`. The default path is
`~/.pi/agent/pi-child/sessions/<parent-session-id>/<timestamp>_<child-session-id>.jsonl`
under the active Pi agent directory. Transcripts can contain prompts, file contents
and command output. Successful results keep the session ID and absolute path in
the automatic message’s `details` or the wait result’s `details.piChild` array,
not in the parent’s prompt. Workers are asked to give a
`path:line` reference for every factual claim about code, quote errors exactly and
follow the requested length. If an answer exceeds 50,000 characters, the worker is asked once to rewrite it under
37,500 without tools. Pi Child skips this after a wrap-up request or with under
6¼ minutes left.
If the rewrite fails, the original is used. An answer still over the limit is
truncated with the path to the full transcript. The rewrite adds to the child’s
time and cost.
