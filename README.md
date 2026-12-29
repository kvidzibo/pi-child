# pi-child

Delegate a task to a fresh [Pi](https://pi.dev) agent in the background.
The parent can keep working while children search, audit or run
tests. Results come back automatically within the same request. Children
don't receive the parent conversation.

Use **pi-child** to parallelize work or keep verbose check output out of the parent’s context.
Use [roles](docs/settings.md#roles) to give children different models and Pi Context presets.
For independent jobs, see [pi-delegate](https://github.com/kvidzibo/pi-delegate).

## Install

Requires Node.js 22.19+, Pi 1.10.0+ on PATH, Git and a configured model.

```sh
pi install git:github.com/kvidzibo/pi-child
```

Start a new session or run `/reload`. To try it without adding it to your
settings, use `pi -e git:github.com/kvidzibo/pi-child` instead.

## Usage

Choosing a child model? [Compare benchmark scores, costs and estimated times by thinking level](https://github.com/kvidzibo/pi-child/blob/main/MODEL-COMPARISON.md)
on Terminal-Bench 4.1 and the Artificial Analysis Intelligence Index. These are benchmark results, not measured Pi runs.

1. Open `/pi-child`. In the terminal, use ↑/↓ to see what each setting does and
   Enter to open it. Choose **Model (Standard)** and a supported **Thinking** level.
   To make a cheaper worker the default, set **Light model** and confirm its thinking level.
2. Optionally change **Max concurrent children** (3), **Max launches per request** (8)
   or **Child timeout (minutes)** (10).
3. With [Pi Context](docs/pi-context.md), save a local copy of **Bundled · Worker** in
   **/pi-context → Presets**. Select the copy under **/pi-child → Pi Context**.
   For Light, save a separate copy of **Bundled · Light Worker** (Pi Context 0.39.0+)
   and choose it under **Light Pi Context**.
4. Close the menu and ask Pi to delegate a self-contained task:

> Use a child to find the test command in this repository, run the tests and
> summarize any failures. Do not edit files.

Children get `read` and `bash`. They search, audit, run checks and report; the parent makes source edits.

If the parent answers early, Pi waits for outstanding children and gives it another turn with their results. Aborting the parent cancels them. In fullscreen, click the status in the footer to see every child, read reports, or ask one to wrap up.

## Boundaries

Children can write files and run shell commands with your permissions. The depth
marker disables this extension in children, and a PATH shim blocks accidental
nested `pi` commands on POSIX. These safeguards are not a sandbox: absolute
paths, other agent tools or environment changes can bypass the shim. Only
delegate trusted work. Cancellation does not roll back file changes.

## Topics

| Topic | Covers |
| --- | --- |
| [Settings](docs/settings.md) | What children do, saved or session-only settings, CLI or direct tools |
| [Background work](docs/background-work.md) | `run`, `wait` and `cancel`, what children receive, reports, transcripts |
| [Launch budget and timeouts](docs/limits.md) | Launches per request, queueing, child and command timeouts |
| [Stall detection](docs/stall-detection.md) | Warnings, parent notices, automatic retry |
| [Bottom bar](docs/bottom-bar.md) | Status fields, cost, saved tokens, layout |
| [Children list](docs/children-list.md) | Prompts, reports, fields, wrap up, kill |
| [Pi Context](docs/pi-context.md) | Child presets, breaking changes, upgrades |
| [Development and publishing](docs/development.md) | Tests and releases |
| [Model comparison](https://github.com/kvidzibo/pi-child/blob/main/MODEL-COMPARISON.md) | Benchmark scores, costs and times |
