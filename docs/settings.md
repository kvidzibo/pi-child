# Settings

What children do, where settings are saved and how the parent delegates.

## What children do

Children start with `--tools read,bash`. They search, audit, brainstorm, run
checks and report; the parent makes source edits. This is guidance, not
enforcement: `bash` can still write files.

When a task needs searching, the parent is told not to search first itself. It
starts with one child to locate the relevant code, tests and docs, and launches
more for independent searches. It skips this only when the request already names
the exact place to change. The parent also states the deliverable and report
length. Once the launch budget runs out, it finishes the work directly.

**Upgrading to 0.49:** Light and Standard are now one child type. If a Light
model was saved, its model, thinking level and Pi Context preset replace the
Standard ones. `--standard` and the `tier` parameter are gone.

**Children run with your permissions, not in a sandbox.** Only delegate trusted
work. Child transcripts are saved separately, even when using `--no-session`.

## Models and scope

In the terminal, the model setting uses Pi's `/model` picker. Type to search and press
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

A launcher can choose the child model for one Pi process with `PI_CHILD_LAUNCH`:

```sh
PI_CHILD_LAUNCH='{"model":"provider/large","thinking":"high"}' pi
```

Both keys are optional; an omitted one uses the default role or saved setting.
With a default role, they apply only to children launched without a role, until
you change that role or choose a default in this Pi's `/pi-child`. The choices act
as session overrides and also apply after `/new`, `/resume` and forks in that
process. With an invalid value, Pi Child warns and does not start until you
relaunch Pi without it. It also does not start if the model or thinking level is
unavailable.

`/pi-child` reads the latest settings when you open it. If another session edits
the file while the menu is open, unrelated changes are preserved. If an edit
conflicts or the file needs repair, reopen `/pi-child` to review it.
Once you save a valid model and thinking level or default role, Pi Child starts immediately
and automatically in every parent session, including after `/new`, `/resume`,
forks and reloads. Child sessions get neither delegation interface nor the menu.

## Roles

A role is a named model, thinking level and [Pi Context](pi-context.md) preset.
Add roles such as `reviewer` under **/pi-child → Roles**, then ask for one:
"Use a reviewer child to check the locking". The parent only passes a role when
you ask for it.

All other children use **Default role**, which appears once you add a role. With
**No role**, they use the separate **Model**, **Thinking** and **Pi Context**
settings instead. These are hidden while a default role makes them unused. Removing the
default role switches back to **No role**.

Roles are saved in `pi-child.json`:

```json
{
  "defaultRole": "scout",
  "roles": {
    "scout": { "model": "provider/small", "thinking": "low", "contextPreset": "Light Worker" },
    "reviewer": { "model": "provider/large", "thinking": "high", "contextPreset": "Reviewer" }
  }
}
```

A role without `contextPreset` uses the general **Pi Context** setting. If the
default role is missing, Pi Child refuses to launch children without a role.

**Upgrading to 0.52:** Named models are now roles. Saved ones are kept and use
the general preset. `--model` and the `model` parameter are now `--role` and `role`.

## Agent interface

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
