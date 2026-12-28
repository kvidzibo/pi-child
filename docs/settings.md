# Tiers and settings

Choose Light or Standard, where settings are saved and how the parent delegates.

## Choosing a tier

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

## Models and scope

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

A launcher can choose child models for one Pi process with `PI_CHILD_LAUNCH`:

```sh
PI_CHILD_LAUNCH='{"model":"provider/large","thinking":"high","light":{"model":"provider/small","thinking":"low"}}' pi
```

Every key is optional; omitted ones use the saved settings. If Light is not set
up, give both its model and thinking level. The choices act as session overrides
and also apply after `/new`, `/resume` and forks in that process. With an invalid value,
Pi Child warns and does not start until you relaunch Pi without it. A worker
whose model or thinking level is unavailable can't be used; if neither worker is
usable, Pi Child does not start.

`/pi-child` reads the latest settings when you open it. If another session edits
the file while the menu is open, unrelated changes are preserved. If an edit
conflicts or the file needs repair, reopen `/pi-child` to review it.
Once you save a valid model and thinking level, Pi Child starts immediately
and automatically in every parent session, including after `/new`, `/resume`,
forks and reloads. Child sessions get neither delegation interface nor the menu.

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
