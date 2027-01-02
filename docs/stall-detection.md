# Stall detection

Warnings, parent notices and automatic retries for slow children.

Open **/pi-child → Stall detection** to change the defaults below. The selected
row explains itself at the bottom. By default,
**Activity** shows the longest-running child's current phase beside its timer.
The **Warnings** row comes first and shows the stalled child, its phase and the
duration, such as `⚠ #1 Model response 2:08 +1`. Here `+1` means that one more
child is stalled.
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

Completed and failed results of a retried child include `retry` in the
[result metadata](background-work.md#reports-and-transcripts), not in the report
sent to the parent:

- `cause`: `startup` or `model`.
- `elapsedMs`: time from the child's start until the retry.
- `firstSessionId`: the first attempt's session ID, which is part of its
  transcript filename. Absent if no worker was launched. A worker that stalls
  during startup may not have saved a transcript.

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

To change a number, type a new one; Enter on the empty field keeps the current one.
Set an individual warning to **0** to disable it. Enabled thresholds must
increase within each clock. Startup timeout and model retry must be positive.
**Notify parent** controls notices. **Retry stalled children** controls
automatic retry; turning it off makes a startup timeout fail immediately
without retrying. **Enabled** turns the entire monitor off or on.
**Restore defaults** resets this submenu only. Changes apply to new submissions
and never change the independent child timeout.
