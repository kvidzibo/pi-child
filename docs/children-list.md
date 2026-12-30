# Children list

Inspect, customise and stop children in the terminal.

## Open the list

In Pi’s fullscreen mode, click anywhere on Pi Child’s status in the default
footer to see all children on the current session branch, including earlier
requests. Drag across the status to select text without toggling the list.
Running and queued children appear first, followed by completed, failed and
cancelled children. Each heading shows the ID, status, model and reasoning level. For example: `#2  ● running  ·  🤖 gpt-6.3-astra  ·  high`.
The model and reasoning are recorded when the child is accepted, even if it
queues or you change settings later. Older entries omit unavailable details.

Usage and controls appear below the heading. Headings and status rows can
extend past 140 columns when the terminal has room. Elapsed time starts when
the child runs. Prompts wrap to the available width, up to 140 columns, and
stay expanded as children finish. Scroll with the mouse wheel. Click anywhere
outside the list (including the status) or press Esc to close it.

Children stopped by the parent or by an abort show as **cancelled**, with
**Stopped while running** or **Never started**. Sessions saved before 0.55.0
list them as failed.

Click **[ show output ]** after a finished child’s prompt to read its final
report or failure message inline. This shows the same length-limited report
as the parent receives, not the live transcript. You can open several at
once. **[ hide output ]** closes one; closing the list collapses all outputs.
Older entries without saved output have no toggle.

## Customise

Choose **/pi-child → Children list** to customise the list independently of the
bottom bar, even before launching a child. **F3 → View** in the open list
edits the same settings. The preview shows children on this branch and updates
as you edit.

- **List:** show or hide completed, failed, cancelled and queued children. Running
  children and warnings always appear. A count such as `4/7` means four
  children are visible out of seven on this branch.
- **Details:** choose **Full**, **2 lines** or **Lead** (the opening sentence)
  for prompts. Toggle model, reasoning, elapsed time, activity, tool calls,
  context, tokens, cost and saved tokens independently. Child IDs, states and
  controls remain visible.

Click a choice or use ↑/↓ to select a row and ←/→ or Space to change it.
Scroll the preview with PgUp/PgDn or the wheel. On short terminals, use the
wheel over the settings to reach hidden rows. Press R to preview defaults,
Enter to apply in the selected scope, or Esc to discard changes. F3 edits
the current view, so an existing session-only view stays temporary. In the list,
use **[ more ]** or **[ less ]** for one shortened prompt, **F4** for all,
and **F6** to restore the default list. These display settings never change
which tasks run or which results reach the parent.

## Wrap up or kill a child

For a running child, choose **Ask to wrap up** to request a final answer with
the work so far. This is a steering message, not a stop: the current turn and
its tools can keep running. If needed, choose **Kill…** on that same row and
confirm the child ID. Cancel is selected by default. Killing reports a failure
to the parent, leaves other children running and does not undo file edits.
Use **F2** to focus the actions, **↑/↓** to choose a child and **Enter** to
act. Use **←/→** in the confirmation or **Esc** to cancel.

## Fields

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
- **Saved tokens** (e.g. `-32.4k`) shows the individual estimate beside the child’s context.
  The completion card also shows it in the header when available at delivery,
  without adding text to the model’s report. Older runs without estimates
  leave the field blank.
- **Cost** (e.g. `≈$0.042`) shows the estimated USD cost of that child alone.
  It updates after each turn and stays visible when the child finishes.
  Missing prices are hidden; **partial** marks a known subtotal.

In regular mode, use **/pi-child → Tasks this request** to inspect tasks.
