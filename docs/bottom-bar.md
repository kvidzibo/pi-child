# Bottom bar

Read and customise Pi Child’s footer status.

## What it shows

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

![Pi Child bottom bar showing task progress, queues, outcomes, warnings, retries and layout options](bottom-bar.svg)

</details>

## Cost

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

## Running children and timer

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

## Customise

In the terminal, open **/pi-child → Bottom bar** to customise the indicator,
task ID, elapsed time, total time, activity, warnings, cost, saved tokens and
each count. Select a row with
↑/↓ and use ←/→ to choose **Off**, **Short** or **Long**. For example,
**Total** can appear as `🪶 5 🤖 3` or `🪶 5 🤖 3 total`. Use Alt+↑/↓ to move a row.
The list runs from left to right in the footer; hidden rows keep their place.

## Total time and saved tokens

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

## Layout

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

In Kitty with true color and graphics enabled, the footer draws icons in the
theme’s colours. Other terminals, tmux and screen use text and emoji instead.
Open `/pi-child` to see task summaries.
