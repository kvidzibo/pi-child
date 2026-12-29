# Launch budget and timeouts

How launches are counted and when children or their commands stop. For warnings about slow children, see [Stall detection](stall-detection.md).

## Launch budget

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

## Child timeout

Jobs queue in arrival order. The timeout (`timeoutMinutes` in `pi-child.json`) starts when
execution begins, not while queued. It defaults to 10 minutes. Enter a whole
number from 1 to 35,791. Changes apply to newly submitted tasks.

Children see their remaining execution time in the system
prompt, separate from the shell timeout. With two minutes left, Pi Child
asks the worker to wrap up and report partial results on its next model
request, even with stall detection off. It never forces an extra turn. A worker that
starts or retries with two minutes or less gets the guidance in its prompt
instead. Neither the reminder nor a retry extends the deadline.

## Command timeout

Child Bash commands default to **60 seconds**. Change **/pi-child → Stall detection →
Default command timeout (seconds)** (`stalls.commandTimeout` in `pi-child.json`).
Set **0** to disable the default. An explicit tool `timeout` always takes
precedence. On timeout Pi stops the command and returns an error to the same
child so it can check partial results and continue. On Linux Pi Child also stops
parts wrapped in GNU `timeout` and any background jobs the same command started.
Jobs from other commands keep running, and so does anything started with `setsid`.
On macOS, or without a `/proc` that matches the PID namespace, Pi stops only the
command's own process group, so a part wrapped in `timeout` can keep running.

The default applies to new submissions even with stall detection off. It
does not change the child deadline, parent commands or warning thresholds.
