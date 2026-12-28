# Background work

How the parent starts children, gets results and stops them, and what each child receives.

## Commands

With **Direct tools**, the parent calls `pi_child({ task, cwd?, tier? })`.
Supply the context the child needs. Omit `tier` for the default or choose
`"standard"` or, when configured, `"light"`. The tool returns the task ID
and tier immediately. `pi_child_wait({})` waits for results or a notice;
repeat after a notice. `pi_child_wait({ cancel: 4 })` stops child #4 without
waiting for siblings or rolling back edits.

With **CLI**, Pi Child gives the parent a session-specific command in its instructions.
It uses a private local socket (a named pipe on Windows), not a global install
or a change to `PATH`. The shell needs Node.js and access to Pi's local temp
directory. In Codemode, call the shell tool with the same command.

For example, with the **current session’s path** in place of the sample path:

```sh
node '/tmp/pi-child-ABC123/pi-child.cjs' run 'Run the unit tests and summarize failures'
node '/tmp/pi-child-ABC123/pi-child.cjs' run --standard --cwd ../fix 'Debug the flaky test'
node '/tmp/pi-child-ABC123/pi-child.cjs' wait
node '/tmp/pi-child-ABC123/pi-child.cjs' cancel 4
```

- `run [--standard] [--cwd DIR] TASK` accepts one quoted task. Use `--` before a
  task starting with a dash. The default is Light if configured, otherwise
  Standard. The CLI returns a task ID and tier immediately, even if queued.
  Supply context: the child doesn't see the parent conversation.
- `wait` blocks until the outstanding children finish or an activity notice is
  ready. Pi puts the reports in the wait tool result. Wait again after a
  notice before relying on unfinished work. The parent is told to give `wait` a
  shell timeout longer than the child timeout. If it still times out, children
  keep running and the parent can wait again.
- `cancel ID` stops only that child, without waiting for siblings. It **does
  not undo edits**. Check partial work before spending another launch.
- The CLI prints a receipt, not the reports themselves. Pi replaces it in
  the top-level tool result, after shell output limits apply. If a wait is
  interrupted or its output is discarded, reports remain available for
  automatic delivery at turn boundaries. These `pi-child` messages wrap
  untrusted child output in `<untrusted-child-output>` tags.
  The same applies when a Codemode script discards, shortens or throws away
  what `pi_child_wait` returned.
- The CLI only accepts commands during an active parent turn. Don't reuse a
  previous session's path.

## Lifecycle

If the parent answers early, Pi waits for outstanding children and gives the
parent another turn with their results before settling. Aborting the parent
or closing the session cancels running and queued children. If the parent is
killed outright, its workers stop within about three seconds. Answers that
finished before an abort stay in the session without restarting the parent.

If a worker fails, is killed or is too blocked to stop its own shell commands,
Pi Child kills them before reporting the failure or cancellation. On Linux it finds
them by an inherited environment variable or the live worker's process tree, so
background processes are included. It can miss a process that has left the tree
and cleared or hidden its environment (`env -i`), and needs a `/proc` that
matches its PID namespace. On macOS it has only the tree, so any command can
outlive a killed worker, and detached background processes a blocked one.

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
not in the parent’s prompt. Light workers are asked to give concise findings with
`file:line` references or exact errors and aim for at most 1,600 characters.
Parents are told to request Light reports under 3,000 characters. If an answer
exceeds 5,000 characters for Light or 50,000 for Standard, the worker is asked once
to rewrite it under 3,000 or 37,500 without tools. Pi Child skips this after a
wrap-up request or with too little time left (2 minutes for Light, 6¼ for Standard).
If the rewrite fails, the original is used. An answer still over the limit is
truncated with the path to the full transcript. The rewrite adds to the child’s
time and cost.
