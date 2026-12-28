# Pi Context

Use Pi Context presets to trim what children load.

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
