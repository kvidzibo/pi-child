# Children list

Inspect, customise and stop children in the terminal.

## Open the list

Open **/pi-child → Show children** to see all children on the current session
branch, including earlier requests. This works in fullscreen and regular mode:

| Key | Action |
| --- | --- |
| ↑/↓ | Choose a child |
| Enter | Open its [report](#read-a-report), or its whole prompt while there is no report |
| PgUp/PgDn | Scroll |
| W, then K | [Ask it to wrap up, then kill it](#wrap-up-or-kill-a-child) |
| Esc | Close |

In Pi’s fullscreen mode you can also click anywhere on Pi Child’s status in the
default footer. The list then opens above the prompt, so you can keep typing.
Drag across the status to select text without toggling the list. Click anywhere
outside the list (including the status) or press Esc to close it.

Running and queued children appear first, followed by completed, failed and
cancelled children. Each heading shows the ID, status, model and thinking level. For example: `#2  ● running  ·  🤖 gpt-6.3-astra  ·  high`.
The model and thinking level are recorded when the child is accepted, even if it
queues or you change settings later. Older entries omit unavailable details.

Usage and controls appear below the heading. Headings and status rows can
extend past 140 columns when the terminal has room. Elapsed time starts when
the child runs. Prompts wrap to the available width, up to 140 columns, and
stay expanded as children finish. Scroll with the mouse wheel, at the speed set in Pi.
When a child starts or finishes while you read further down, the list keeps your place.

## How a child ended

- **Failed** children show the first line of the error in red.
- **Cancelled** children say why: **Killed by you**, **Stopped while running** (by
  the parent or by an abort) or **Never started**.
- **Wrapped up** marks a completed child that was asked to finish early.

Sessions saved before 0.55.0 list children stopped by the parent as failed, and
those saved before 0.57.0 do so for children you killed.

## Read a report

Click **[ read report ]** after a finished child’s prompt, or press Enter in the
dialog. The final report or failure message opens in place of the prompt, with
the child’s heading always in view. This is the same length-limited report as the
parent receives, not the live transcript. Use ←/→ for the next child, ↑/↓, PgUp/PgDn or the
wheel to scroll, P to switch to the prompt and Esc to go back to the same place
in the list. Older entries without saved output have no report.

Reports that arrive by themselves also appear in the chat as a card with the child’s
number, state, time and task. Expand long ones with Pi’s key for tool output
(Ctrl+O by default).

## Customise

Choose **/pi-child → Children list** to customise the list independently of the
bottom bar, even before launching a child. **F3 → View** in the list above the
prompt opens the same editor. The preview shows children on this branch and updates
as you edit.

- **List:** show or hide completed, failed, cancelled and queued children. Running
  children and warnings always appear. A count such as `4/7` means four
  children are visible out of seven on this branch.
- **Details:** choose **Full**, **2 lines** or **Lead** (the default) for prompts.
  Lead shows the first sentence that no other child in the list has, after
  a `…` if it skipped any. Toggle model, thinking, elapsed time, activity, tool calls,
  context, tokens, cost and saved tokens independently. Child IDs, states and
  controls remain visible.

Click a choice or use ↑/↓ to select a row and ←/→ or Space to change it.
Scroll the preview with PgUp/PgDn or the wheel. On short terminals, use the
wheel over the settings to reach hidden rows. Press R to preview defaults,
Enter to apply in the selected scope, or Esc to discard changes. F3 edits
the current view, so an existing session-only view stays temporary. In the list,
use **[ more ]** or **[ less ]** for one shortened prompt and **F4** for all.
These display settings never change
which tasks run or which results reach the parent.

## Wrap up or kill a child

For a running child, choose **Ask to wrap up** to request a final answer with
the work so far. This is a steering message, not a stop: the current turn and
its tools can keep running. If needed, choose **Kill…** on that same row and
confirm the child ID. Cancel is selected by default. Killing reports a failure
to the parent, leaves other children running and does not undo file edits.

In the list above the prompt, use **F2** to focus the actions, **↑/↓** to choose a child and **Enter** to
act. Use **←/→** in the confirmation or **Esc** to cancel. If the child ends by
itself before you press Enter, Pi Child ignores that Enter instead of sending a
half-written message.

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
