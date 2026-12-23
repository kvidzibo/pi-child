# pi-child

Delegate a task to a fresh [Pi](https://pi.dev) agent in the background.
The parent can keep working while children read files, make changes or run
tests. Results come back automatically within the same request. Children
don't receive the parent conversation.

Use **pi-child** for parallel work that must finish before the parent settles.
For named roles and independent jobs, see [pi-delegate](https://github.com/kvidzibo/pi-delegate).

## Install

Requires Node.js 22.19+, Pi 1.10.0+ on PATH, Git and a configured model.

```sh
pi install git:github.com/kvidzibo/pi-child
```

Start a new session or run `/reload`. To try it without adding it to your
settings, use `pi -e git:github.com/kvidzibo/pi-child` instead.

## Usage

Choosing a child model? [Compare pass rates, costs and estimated times by thinking level](https://github.com/kvidzibo/pi-child/blob/main/MODEL-COMPARISON.md)
on Terminal-Bench 4.1. These are benchmark results, not measured Pi runs.

1. Open `/pi-child`. Choose **Model** and a supported **Thinking** level.
2. Optionally change **Max concurrent children** (3), **Max launches per request** (8)
   or **Child timeout (minutes)** (10).
3. Close the menu and ask Pi to delegate a self-contained task:

> Use a child to find the test command in this repository, run the tests and
> summarize any failures. Do not edit files.

Pi Child encourages Pi to delegate substantial, independent
subtasks that benefit from running in parallel. You don't need to ask explicitly.
Pi is instructed to keep simple or tightly coupled work local.

**Children run with your permissions, not in a sandbox.** Only delegate trusted
work. Child transcripts are saved separately, even when using `--no-session`.

In the terminal, **Model** uses Pi's `/model` picker. Type to search and press
Tab to switch between scoped and all models when a scope is configured.
Enter or Ctrl+S opens **Thinking**. Confirm a level to save the child model
without changing the parent or Pi's default. RPC uses a plain selection list.

Preferences are saved immediately to `pi-child.json` in Pi's agent directory.
Once you save a valid model and thinking level, Pi Child starts immediately
and automatically in every parent session, including after `/new`, `/resume`,
forks and reloads. Child sessions never load the delegation tools or command.

For print mode, use `pi -p "Use a child to review the tests"`.
If using a tool allowlist, include both `pi_child` and `pi_child_wait`.
If the saved settings are missing or unusable, Pi warns and continues without
Pi Child. Open `/pi-child` to repair malformed JSON or an invalid launch
command. In repair mode, edits stay in memory until you choose **Save repaired
settings**. Esc leaves the original file untouched. Review the launch command
before saving: an invalid command is cleared in the draft.

## Background work

- `pi_child({ task, cwd? })` returns a task ID as soon as the child is accepted,
  even if it is queued. **Since 0.9, this is not the child's answer.**
- At each turn boundary, Pi delivers completed answers and failures to the
  parent as `pi-child` messages, identified by task ID.
- `pi_child_wait({})` waits for all outstanding children and returns their
  results directly instead. Already delivered results aren't repeated.

If the parent answers early, Pi waits for outstanding children and gives the
parent another turn with their results before settling. Aborting the parent
or closing the session cancels running and queued children. Answers that
finished before an abort stay in the session without restarting the parent.

Each child runs in a fresh Pi process with normal project instructions, tools and
extensions, not the parent's conversation. The default directory is the parent's
working directory. Use separate worktrees for concurrent edits to the same files.
The parent model sees the current concurrency, launch limit and child timeout
in the tool description, even after you change them in `/pi-child`.
The tool does not accept model, thinking or limit overrides.

Each launch starts a new session. Pi saves child transcripts separately from
the normal `/resume` list, even if the parent uses `--no-session`. The default path is
`~/.pi/agent/pi-child/sessions/<parent-session-id>/<timestamp>_<child-session-id>.jsonl`
under the active Pi agent directory. Transcripts can contain prompts, file contents
and command output. Successful results include the child session ID and absolute
path alongside the answer.

By default, the footer shows a static `∴` whenever Pi Child is enabled. The timer appears
beside it once a child starts.
`∴ #5 1:23  3/3  ◕ 1  ✔ 3  ✘ 1` means three running at a limit of three, one
queued, three completed and one failed or cancelled. Zero counts are hidden.
Child #5 has been running the longest: 1 minute and 23 seconds, excluding queue
time. With just one child, the timer omits the ID. Once all children stop, the
footer keeps the last child’s runtime. The indicator, task ID and timer use the
theme’s accent while running, then switch to the success or error colour for
the last child to finish. Completed and failed counts accumulate across
messages. After a run with children settles, Pi Child saves the totals,
finished task prompts and runtimes in the parent session, outside the model’s
context. `/reload` and `/resume` restore the current branch’s statistics and
continue task numbering. `/new` starts fresh.

In the terminal, open **/pi-child → Bottom bar** to customise the indicator,
task ID, elapsed time and each count. Select a row with ↑/↓ and use ←/→ to
choose **Off**, **Short** (the default) or **Long** (with a label). For example,
running children can appear as `3/3` or `3/3 running`. Use Alt+↑/↓ to move a
row. The list runs from left to right in the footer; hidden rows keep their
place. The examples show sample values while the footer previews live data.
Press Enter to save in `pi-child.json` or Esc to discard changes.

In Pi’s fullscreen mode, click anywhere on Pi Child’s status in the default
footer to see each running child’s full prompt and elapsed time above the editor.
Prompts wrap automatically. Scroll with the mouse wheel to read longer prompts.
Click again or press Esc to close. The live list closes when all children stop.
Click the status to review the prompts and final runtimes of all children
that started during the request, including those that failed. If none have
started in the current request, the status opens the last finished child.
In regular mode, use **/pi-child → Tasks this request** to inspect tasks.

In Kitty with true color and graphics enabled, the footer uses a three-dot icon,
a clock for queued tasks, and check and X marks. Other terminals, tmux and
screen keep the original text icons. Open `/pi-child` to see task summaries.
Each accepted call reserves one launch, including queued, cancelled and failed
calls. New user requests reset the launch budget, not individual model turns.
Children still running when you steer remain tracked. For queued
input Pi omits the source on delivery, so only a matching user submission resets
the budget. If a later extension rewrites or handles input, Pi Child may not
be able to distinguish a user submission from automation. Ambiguous deliveries
share the previous budget. Jobs queue
in arrival order. The timeout (`timeoutMinutes` in `pi-child.json`) starts when
execution begins, not while queued. It defaults to 10 minutes. Enter a whole
number from 1 to 35,791. Changes apply to newly submitted tasks.

## Optional launch command

By default children use normal Pi discovery. Open **/pi-child → Launch command**
to edit `launchArgsCommand` in `pi-child.json`. Enter a JSON array, not a shell
command. For example, with the pi-context 0.19+ CLI on PATH:

```json
["pi-context", "launch", "--role", "pi-child"]
```

Choose a child model and thinking level first. **Enter runs the command** in
the current directory with those settings and saves it only if its output is
valid. This test does not start a child or use a launch. On failure, Pi shows
the error and reopens your draft. In the terminal, **Esc** stops a running
test and returns to the draft. **Esc** in the editor discards your changes.
Submit a blank editor to restore normal discovery without running anything.

Each new task runs the saved command again in its own working directory.
If it fails, Pi shows you the error and returns it to the parent agent.
You can fix or clear the command without restarting Pi.

**Migrating from 0.3:** automatic pi-context integration is gone. Use the
command above with role `pi-child` to keep your existing agent assignment.
Enable pi-context in the child's user settings and assign the role in
**/pi-context → Presets → Agent assignments**. If Pi installed the package
without a PATH entry, use `["node", "/absolute/path/to/pi-context/bin/pi-context.js", "launch", "--role", "pi-child"]`.

Any trusted executable can implement the same contract. Pi Child runs the
array directly (no shell). It supplies `PI_CHILD_MODEL` (provider/id), `PI_CHILD_THINKING`,
`PI_CODING_AGENT_DIR` and `PI_PACKAGE_DIR`. The command and worker receive the
parent's absolute agent directory. The command does not receive the task.
Parent `PI_*_ROLE` and `PI_*_FINGERPRINT` values are not inherited by the
command or child. Set them explicitly in the command's output if needed.
Use an absolute executable/script path or a trusted PATH, not project-relative
code: the agent chooses the working directory.

Print one JSON object on stdout, e.g.
`{"args":["--no-extensions","-e","/absolute/worker.ts"],"env":{"ROLE":"reviewer"}}`.
Supply either or both fields. Use string arguments and string environment
values. The command can load code with your permissions. Keep the child's
provider enabled. If the parent uses a registered provider, the worker must
also register it, even with normal discovery. A matching model in `models.json`
alone is not enough. Model, thinking, session, output mode and guard settings
belong to Pi Child. Do not supply prompts or @files. Diagnostics go to stderr.
Invalid output, nonzero exit, cancellation, a 15-second timeout or output over
256 KiB per stream stops the launch without falling back to normal discovery.

## Boundaries

Children can write files and run shell commands with your permissions. The depth
marker disables this extension in children, and a PATH shim blocks accidental
nested `pi` commands on POSIX. These safeguards are not a sandbox: absolute
paths, other agent tools or environment changes can bypass the shim. Only
delegate trusted work. Cancellation does not roll back file changes.

## Development

```sh
npm ci
npm run check
npm test
```

The integration test uses real Pi RPC and print processes with an isolated agent
directory and local HTTP model fixture. It does not need credentials.

## Publishing

Pushes to `main` run the Node 22 and 24 test matrix, then publish
`@kvidzibo/pi-child` with npm provenance if the version is new. Registry errors
stop the release. To release a new version, bump `package.json` and
`package-lock.json` together in a PR. No Git tag or npm token secret is needed.

One-time setup:

1. Before merging the workflow, approve the staged public release on npm or,
   if none is staged, run `npm ci --ignore-scripts` and `npm publish --access public`
   from the initial release checkout.
2. After merging the workflow, configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
   for GitHub Actions in the package settings. Use owner `kvidzibo`, repository
   `pi-child`, workflow `publish.yml`, no environment, and allow direct `npm publish`.
3. Merge the next version bump within npm's two-day validation window.
