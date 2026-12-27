# pi-child

Delegate a task to a fresh [Pi](https://pi.dev) agent in the background.
The parent can keep working while children read files, make changes or run
tests. Results come back automatically within the same request. Children
don't receive the parent conversation.

Use **pi-child** to parallelize work or keep verbose check output out of the parent’s context.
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

1. Open `/pi-child`. In the terminal, use ↑/↓ to see what each setting does and
   Enter to open it. Choose **Model (Standard)** and a supported **Thinking** level.
   To make a cheaper worker the default, set **Light model** and confirm its thinking level.
2. Optionally change **Max concurrent children** (3), **Max launches per request** (8)
   or **Child timeout (minutes)** (10).
3. With [Pi Context](#pi-context), save a local copy of **Bundled · Worker** in
   **/pi-context → Presets**. Select the copy under **/pi-child → Pi Context**.
   For Light, save a separate copy of **Bundled · Light Worker** (Pi Context 0.39.0+)
   and choose it under **Light Pi Context**.
4. Close the menu and ask Pi to delegate a self-contained task:

> Use a child to find the test command in this repository, run the tests and
> summarize any failures. Do not edit files.

### Choosing a tier

Once the launch budget runs out, finish the work directly.

- **Light** is the default once configured. Light children cost less than the
  parent's own context, so when a task needs searching, the parent is told not
  to search first itself. It starts with one Light child to locate the relevant
  code, tests and docs. Launch more for independent searches. Use their findings
  to read the relevant code instead of repeating broad searches. Skip this only
  when the request already names the exact place to change.
  Delegate broad searches, cross-repo lookups and summarization of large outputs,
  even without parallel work. Batch related checks.
  Light starts with `--tools read,bash` and reports evidence and blockers
  rather than editing source or fixing failures.
- **Standard** keeps the usual tools, including Codemode or MCP when available.
  With Light configured, use Standard only to split large hard tasks into
  independent parallel workstreams.
  Without Light, Standard remains the default and the parent is asked to
  delegate only when parallelism clearly saves time.

Both tiers share the queue, limits and usage totals. A missing model or preset
does not trigger a fallback to the other tier. **Remove Light** clears the
Light settings after confirmation. Accepted tasks retain their original tier.

**Children run with your permissions, not in a sandbox.** Only delegate trusted
work. Child transcripts are saved separately, even when using `--no-session`.

In the terminal, both model settings use Pi's `/model` picker. Type to search and press
Tab to switch between scoped and all models when a scope is configured.
Enter or Ctrl+S opens **Thinking**. Confirm a level to set the child model
without changing the parent or Pi's default. RPC uses a plain selection list.

In `/pi-child`, press Enter on **Apply changes to** to switch between:

- **Saved settings** (initial default): edits are saved immediately to
  `pi-child.json` in Pi's agent directory.
- **This session only**: edits take effect in this parent without changing
  saved values. They survive `/reload`, but not quitting, starting a new
  session, resuming a session or forking.

Pi Child remembers the last scope globally as `settingsScope`. Switching
scopes doesn't copy or discard overrides. For example, you can lower
**Max concurrent children** to 2 for this session and still see the saved
limit of 3. Editing the saved limit replaces its override without affecting
other temporary settings.

`/pi-child` reads the latest settings when you open it. If another session edits
the file while the menu is open, unrelated changes are preserved. If an edit
conflicts or the file needs repair, reopen `/pi-child` to review it.
Once you save a valid model and thinking level, Pi Child starts immediately
and automatically in every parent session, including after `/new`, `/resume`,
forks and reloads. Child sessions get neither delegation interface nor the menu.

Choose **/pi-child → Agent interface** to change how the parent delegates.
If Pi Child is already running, use `/reload` to switch. A saved
`agentInterface` also applies to new sessions.
Until then the parent and Pi Context preview keep the current interface.

- **CLI** (`"cli"`, default) uses `bash` or `powershell`. Allow at least one.
- **Direct tools** (`"tools"`) exposes `pi_child` and `pi_child_wait` instead.
  Allow both tools. The parent doesn't need a shell.

For print mode, use `pi -p "Use a child to review the tests"`.
If the saved settings are missing or unusable, Pi warns and continues without
Pi Child. Open `/pi-child` to repair malformed JSON. Choose **Save repaired
settings** to replace the file or Esc to leave it untouched.

## Background work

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

With the default bottom bar, the **Indicator** (`∴`) is visible
before the first child starts. Click it in fullscreen to open the empty list.
While children run, the first slot doubles as the indicator. For example,
`🪶🤖🪶 🪶 5 🤖 3  ≈$1.284  ≈45.6k saved  #5 1:23  ◕ 🤖 1  ✔ 3  ✘ 1` means five Light and three
Standard children on the current session branch. Three are running at a limit
of three, one is queued, three completed and one failed or was cancelled.
Zero counts are hidden.

<details>
<summary>See the bottom bar in real Pi sessions</summary>

These captures use a local test provider and shorter warning thresholds.
The costs and timings are examples. In these older sessions, the footer
shows `partial` instead of ⚠ and includes the child ID in stall warnings.

![Pi Child bottom bar showing task progress, queues, outcomes, warnings, retries and layout options](docs/bottom-bar.svg)

</details>

**Cost** (`≈$1.284`) is the estimated USD total for all children on this
branch across requests, separate from Pi’s parent cost. It updates after
worker turns and includes recorded usage from retries, failures and
cancellations. Queued children don’t add cost. When a worker confirms it
rejected a prompt before the first model request, the child still shows as
failed. That attempt adds $0 unless an extension recorded startup usage.
A missing transcript alone doesn’t establish zero cost.

Pi uses provider totals when available and model rates otherwise. This is
not an invoice: subscriptions and models configured with zero rates may not
reflect actual charges.

The amount stays hidden until a price is available. A ⚠ after the amount
(`≈$1.284 ⚠`) marks a subtotal when some prices are missing, including on
older sessions. Pi Child also marks the subtotal if the final transcript
scan is still pending one second after a child finishes.
In a tight footer the gaps shrink before Pi clips the right edge.

The indicator shows the timed child’s tier: 🪶 Light, 🤖 Standard or ∴ unknown.
**Running → Short** shows one icon per running child in start order, then
empty slots (`▫`). For example, `🪶🤖🪶▫▫` means two Light and one Standard child
are running with two slots free. Above 12 slots, or if you lower the limit
below the number already running, the bar groups counts by tier instead.
**Long** adds the exact ratio (`3/5 running`). When **Running** is the first
enabled row, the meter stays visible while idle (`▫▫▫` or `▫▫▫ 0/3 running`).
A pinned **Short** meter reserves two terminal cells per slot, empty or occupied,
for limits up to 12. Click it in fullscreen to open the list, even before the first launch.
Otherwise the meter hides while idle. Counts after the clock (`◕`) are
waiting children grouped by tier.

Child #5 has been running the longest: 1 minute and 23 seconds, excluding queue
time. With just one child, the timer omits the ID. Once all children stop, the
footer keeps the last child’s runtime. The indicator, task ID and timer use the
theme’s accent while running, then switch to the success or error colour for
the last child to finish. The **Total** icons stay neutral and count each tier
separately. `∴` counts children whose tier is unknown on older branches.
Completed and failed counts accumulate across messages.

After a run with children settles, Pi Child saves the totals, finished prompts,
final reports or errors, runtimes, costs, token counts, parent context savings
and final child context readings in the parent session, outside the model’s context. `/reload` and
`/resume` restore the current branch’s history and continue task numbering.
`/new` starts fresh.

In the terminal, open **/pi-child → Bottom bar** to customise the indicator,
task ID, elapsed time, total time, activity, warnings, cost, saved tokens and
each count. Select a row with
↑/↓ and use ←/→ to choose **Off**, **Short** or **Long**. For example,
**Total** can appear as `🪶 5 🤖 3` or `🪶 5 🤖 3 total`. Use Alt+↑/↓ to move a row.
The list runs from left to right in the footer; hidden rows keep their place.

**Total time** starts **Off** after **Cost**. Set it to **Short** (`Σ 4:23`) or
**Long** (`Total time 4:23`) to add up child runtimes across requests on this
branch. Two children running together for one minute add two minutes. Queue
time doesn’t count. A ⚠ marks a subtotal when older history is missing child
records. **Elapsed time** still shows just one child. All other rows start **Short**.

**Saved tokens** estimates how much parent context delegation avoided across
finished children on this branch. **Short** (the default) shows `≈45.6k saved`.
**Long** shows `≈45.6k parent tokens saved (17.8%)` for a 256k parent window.
This compares the cumulative estimate with the current window size, not free
space, so it can exceed 100%. A ⚠ marks missing estimates. Existing custom
bar layouts keep this field **Off** until you enable it.

Pi Child uses Pi’s token estimator on tool calls, tool results and intermediate
assistant text once each. It subtracts the direct tool call or a representative shell launch, the
acknowledgement, notices and the report sent to the parent. It excludes the
child’s prompt, private reasoning, repeated inputs and final answer. Shell
quoting, batching and separate wait commands aren’t tracked exactly. If the
overhead outweighs the work, `≈400 extra` counts **against** the total. This
is an estimate of doing the same work inline, not a reduction in billed tokens.
Even a rejected launch or a cancellation in the queue uses parent context.

The bar skips **Warnings** when deciding which row stays visible while idle.
If **Indicator** comes first, individual running slots appear together there.
Move **Indicator** after another enabled statistic to display the fields
separately and hide the idle icon. Turn **Running** off to keep
just the timed child’s icon, or **Indicator** off to show only the slots.
For an aligned bar, enable **Running → Total → Cost → Elapsed time** in that
order, all **Short**, with optional **Activity** and **Warnings** after them.
The bar aligns counts to two digits per tier and reserves five cells for time
and seven for cost, even before the first price arrives. In narrow panes it
hides the price before sacrificing elapsed time; activity uses spare room
after warnings. A subtotal and its ⚠ are shown together or not at all.
The examples show sample values while the footer previews live data.
Press Enter to apply in the selected scope or Esc to discard changes.

In Pi’s fullscreen mode, click anywhere on Pi Child’s status in the default
footer to see all children on the current session branch, including earlier
requests. Drag across the status to select text without toggling the list.
Running and queued children appear first, followed by completed and
failed children. Each heading shows the ID, status, tier (🤖 Standard or 🪶 Light),
model and reasoning level. For example: `#2  ● running  ·  🤖 gpt-6.3-astra  ·  high`.
The model and reasoning are recorded when the child is accepted, even if it
queues or you change settings later. Older entries omit unavailable details.

Usage and controls appear below the heading. Headings and status rows can
extend past 140 columns when the terminal has room. Elapsed time starts when
the child runs. Prompts wrap to the available width, up to 140 columns, and
stay expanded as children finish. Scroll with the mouse wheel. Click anywhere
outside the list (including the status) or press Esc to close it.

Click **[ show output ]** after a finished child’s prompt to read its final
report or failure message inline. This shows the same length-limited report
as the parent receives, not the live transcript. You can open several at
once. **[ hide output ]** closes one; closing the list collapses all outputs.
Older entries without saved output have no toggle.

Choose **/pi-child → Children list** to customise the list independently of the
bottom bar, even before launching a child. **F3 → View** in the open list
edits the same settings. The preview shows children on this branch and updates
as you edit.

- **List:** show or hide completed, failed and queued children. Running
  children and warnings always appear. A count such as `4/7` means four
  children are visible out of seven on this branch.
- **Details:** choose **Full**, **2 lines** or **Lead** (the opening sentence)
  for prompts. Toggle model, reasoning, elapsed time, activity, tool calls,
  context, tokens, cost and saved tokens independently. Child IDs, states, tier icons and
  controls remain visible.

Click a choice or use ↑/↓ to select a row and ←/→ or Space to change it.
Scroll the preview with PgUp/PgDn or the wheel. On short terminals, use the
wheel over the settings to reach hidden rows. Press R to preview defaults,
Enter to apply in the selected scope, or Esc to discard changes. F3 edits
the current view, so an existing session-only view stays temporary. In the list,
use **[ more ]** or **[ less ]** for one shortened prompt, **F4** for all,
and **F6** to restore the default list. These display settings never change
which tasks run or which results reach the parent.

For a running child, choose **Ask to wrap up** to request a final answer with
the work so far. This is a steering message, not a stop: the current turn and
its tools can keep running. If needed, choose **Kill…** on that same row and
confirm the child ID. Cancel is selected by default. Killing reports a failure
to the parent, leaves other children running and does not undo file edits.
Use **F2** to focus the actions, **↑/↓** to choose a child and **Enter** to
act. Use **←/→** in the confirmation or **Esc** to cancel.

- **Tool calls** count Pi’s tool execution starts, including unsuccessful
  calls and calls still in progress. The count stays in the list when the
  child finishes. Older sessions without recorded counts omit them.
- **Context** (e.g. `ctx 18k/128k (14%)`) shows Pi’s estimate of how much of
  the child’s context window is in use. It updates after each turn and stays
  visible when the child finishes. After compaction, it disappears until Pi
  can estimate usage again.
- **Tokens** appear after completion when available. This cumulative count
  includes input, output, cache reads and cache writes across the child’s
  session, as in Pi’s `/session`.
- **Saved tokens** shows the individual estimate beside the child’s context.
  The completion card also shows it in the header when available at delivery,
  without adding text to the model’s report. Older runs without estimates
  leave the field blank.
- **Cost** (e.g. `≈$0.042`) shows the estimated USD cost of that child alone.
  It updates after each turn and stays visible when the child finishes.
  Missing prices are hidden; **partial** marks a known subtotal.

In regular mode, use **/pi-child → Tasks this request** to inspect tasks.

In Kitty with true color and graphics enabled, the footer draws icons in the
theme’s colours. Other terminals, tmux and screen use text and emoji instead.
Open `/pi-child` to see task summaries.
Each accepted call reserves one launch, including queued, cancelled and failed
calls. New user requests reset the launch budget, not individual model turns.
Reloading or navigating the session tree restores the selected branch’s
consumed launches. Children still running when you steer remain tracked. For queued
input Pi omits the source on delivery, so only a matching user submission resets
the budget. If Pi Child cannot distinguish queued user input from automation,
the entire ambiguous group shares the previous budget. This can include genuine
steers or follow-ups. New inputs can reset the budget again once all outstanding
submissions have been delivered. A handled or withdrawn input can leave the
group ambiguous until the run settles. Messages still queued after an abort,
or still being processed by an extension, can carry over to the next run,
even across a reload.
A delayed automated prompt also shares the current budget if it starts while
Pi is idle.

Jobs queue in arrival order. The timeout (`timeoutMinutes` in `pi-child.json`) starts when
execution begins, not while queued. It defaults to 10 minutes. Enter a whole
number from 1 to 35,791. Changes apply to newly submitted tasks.

Light and Standard children see their remaining execution time in the system
prompt, separate from the shell timeout. With two minutes left, Pi Child
asks the worker to wrap up and report partial results on its next model
request, even with stall detection off. It never forces an extra turn. A worker that
starts or retries with two minutes or less gets the guidance in its prompt
instead. Neither the reminder nor a retry extends the deadline.

Child Bash and PowerShell commands default to **60 seconds**, including
commands called through `codemode`. Change **/pi-child → Stall detection →
Default command timeout (seconds)** (`stalls.commandTimeout` in `pi-child.json`).
Set **0** to disable the default. An explicit tool `timeout` always takes
precedence. On timeout Pi stops the command and returns an error to the same
child so it can check partial results and continue.

The default applies to new submissions even with stall detection off. It
does not change the child deadline, parent commands or warning thresholds.

## Stall detection

Open **/pi-child → Stall detection** to change the defaults below. By default,
**Activity** shows the longest-running child's current phase beside its timer.
The **Warnings** row comes first and shows the stalled phase and its duration.
A count such as `+1` indicates additional stalled children.
If the warning already shows that child's phase, Activity doesn't repeat it.

In **/pi-child → Bottom bar**, move or hide either row without changing
**Elapsed time**. **Long** adds the phase duration to Activity and the child's
timeout to Warnings. Hiding footer warnings doesn't affect stall detection,
warnings in the Children list or parent notices.

| Clock | UI warning | Parent notice or action |
| --- | --- | --- |
| Startup / restart | 30s | At 60s, stop and retry once if safe; otherwise fail |
| Model turn | 60s | At 120s, retry once if safe; otherwise notify the parent |
| Retried model turn | 60s | Notify after 60s; fail at 120s if still awaiting the response |
| Tool call | 60s | Notify at 180s and escalate at 300s. Notices do not stop tools |
| Total execution time | 50% of timeout | Notify at 80% and 90%. The hard timeout still applies |

**Starting** means Pi Child hasn't observed the first model turn or tool yet.
The parent times startup, including preset and provider checks, extension
loading and worker initialization. Queue time doesn't count. If startup
times out, the parent can retry before spawning a worker or once the worker
has confirmed that tools are blocked until the parent acknowledges startup.
Without that confirmation, the task fails rather than risking duplicate edits.

With retries enabled, the first tool waits up to five seconds for the parent
to acknowledge startup before it can run. An older parent may not send this
acknowledgement after an extension update. If you see **Child startup
acknowledgement missing**, run `/reload` in the parent session before trying
again. This check doesn't delay answers that use no tools or limit how long
a tool can run.

Startup and model stalls share **one retry** and the original child deadline.
**Restarting** gets a fresh startup clock, not a fresh task budget. A second
startup timeout fails the task.

The model clock runs from turn start through the assistant response. Streaming
tokens don't reset it. The worker must confirm that no tool has started and
block late calls before Pi Child retries. A retry starts a fresh worker with
the same task, model and deadline, in the same slot and launch. This may cost
additional inference and repeats worker startup, including extension hooks.
After any tool starts, a slow model turn can only warn, never replay the task.

Tool timing starts at Pi's execution preflight. Concurrent calls are tracked
separately; the oldest active call is shown. A warning means a threshold was
crossed, **not** that a worker has hung. If the child timeout comes before a
tool threshold, that notice can't fire, but the 80% and 90% runtime notices
still name the active tool. Activity reports include tool names
and, for common shell commands, a program name, not arguments or output.

Notices reach the parent at turn boundaries or during a wait. They don't
interrupt other parent tools. Overlapping warnings are combined; the parent
only hears about recovery if it received the warning. Completion or failure
supersedes pending notices.

Set an individual warning to **0** to disable it. Enabled thresholds must
increase within each clock. Startup timeout and model retry must be positive.
**Notify parent** controls notices. **Retry startup/model stalls** controls
automatic retry; turning it off makes a startup timeout fail immediately
without retrying. **Enabled** turns the entire monitor off or on.
**Restore defaults** resets this submenu only. Changes apply to new submissions
and never change the independent child timeout.

## Pi Context

[Pi Context](https://github.com/kvidzibo/pi-context) is optional. With version
0.36.0+ loaded in the parent, open **/pi-child → Pi Context** to choose a saved
local copy of a preset such as **Bundled · Worker**. In the saved scope, Pi Child
stores its exact name as `contextPreset` in `pi-child.json`. Choose **Default**
to follow the child model's assignment, or use normal discovery if there is none.

In CLI mode Pi Child shares the parent’s delegation instructions through the
`system-prompt:preview-v1` event. Pi Context 0.48.0+ uses it at startup.
The preview shows `<session-dir>/pi-child.cjs` until the first run creates the
session CLI, then shows its actual path. In Direct tools mode Pi Context uses
the active tool definitions instead.

`context:sources-v1` supplies UI labels for the parent’s CLI instructions and
automatic child reports, and for the worker’s execution budget and notices.
It shares no message or prompt content. Explicit waits remain tool results.

**Light Pi Context** is independent: the Light model, thinking level and
optional preset are stored together in `light` as `model`, `thinking` and
`contextPreset`. Light does not inherit Standard’s preset. Pi Child skips duplicate
Light scope and reporting instructions when Pi Context advertises the matching
bundled rules. Missing rules and older presets keep the built-in guidance.

**Breaking change:** Update Pi Context to 0.36.0 or later and update all its
consumers together. Old role assignments are ignored. Before launching any
children, manually reselect your saved local preset in **/pi-child → Pi Context**.
Until you do, an unset `contextPreset` behaves exactly like **Default**.

If Pi Context takes more than half a second to list presets, `/pi-child`
opens without the list. Editing other settings keeps your saved preset.
Reopen the menu to retry discovery.

Each child resolves its preset when it leaves the queue. A saved name other
than **Default** requires Pi Context 0.36.0+ and a matching preset; otherwise
the launch fails. Without Pi Context, **Default** and an unset preference
allow normal discovery.

Enable Pi Context and the child's provider in user settings. When the preset
filters extensions, only the selected user extensions and built-ins load
alongside the child guard. Project extensions are not added as trusted CLI
paths. If multiple responders reply, resolution fails, or the assigned preset
changes or fails to load, the child fails before sending the task to the model.

**Upgrading to 0.15:** external launch commands are no longer supported.
If `pi-child.json` contains `launchArgsCommand`, Pi Child stays disabled until
you review the preset and choose **Save repaired settings** in `/pi-child`.
This removes the old command without running it. Other custom launcher
arguments and environment variables are not migrated.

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
