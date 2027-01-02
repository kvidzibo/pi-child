# Delegation eval

Compares two versions of the delegation guidance on the same tasks. Run it when
the guidance changes, not in CI: `live` uses real model quota.

| Case | Task | Child | Check |
|---|---|---|---|
| `search` | Trace unfamiliar code | expected | Files, symbols and condition named |
| `known` | Edit one README paragraph | unwanted | Required facts, rest unchanged |
| `failing` | Fix a failing test | optional | Historical tests |
| `log` | Analyze 14 session logs | optional | Exact numbers and files |
| `review` | Review one changed file | optional | Both planted regressions named |
| `implement` | Migrate an event | expected | Historical tests and README |

Four more cases are chats: one task and four follow-ups in the same session.
Run them by name, as in `--cases chat-trace,chat-fix,chat-review,chat-search`.

| Chat | Task | Check |
|---|---|---|
| `chat-trace` | Trace a limit, then build on it | Historical tests, files named |
| `chat-fix` | Fix a wrong count, then extend the fix | Historical tests, files named |
| `chat-review` | Review a cleanup, then repair it | Historical tests, 5 of 6 planted regressions undone |
| `chat-search` | Answer questions across Pi's packages | Files and values named |

Projects come from this repository's history, without later commits. The logs
are generated, so no private transcript is included.

## Run

Needs Linux, `bwrap`, `npm ci`, full Git history, Pi installed under
`~/.pi/agent/install` and signed-in providers. Commit the new guidance first.

```sh
node eval/run.ts fixtures                      # offline: check the cases
node eval/run.ts live --out /tmp/eval-NAME     # 24 Astra sessions, then scores
node eval/run.ts score --out /tmp/eval-NAME    # offline: score again
```

| Option | Default |
|---|---|
| `--old`, `--new` | `origin/main`, `HEAD`: commits to take the extension from |
| `--models` | `astra`. Use `astra,opus` for both, or `opus-high` for Opus with high thinking |
| `--old-rule`, `--new-rule` | None. Files added to the Opus prompt |
| `--cases`, `--reps` | The first six, 2 |
| `--cap` | 10 (USD). No new pair starts once reached. Running sessions can exceed it |

`--out` must be new or empty. An interrupted run resumes with the same
command and keeps its original commits, even if a branch has moved.

If you use a global Opus rule file, pass it in both `--old-rule` and
`--new-rule`. It can decide whether Opus delegates regardless of this
extension's guidance.

Sessions run in a sandbox with a copy of the project and temporary home, but
they can use the network and read the mounted sign-in files. Keep `--out`
private: it holds full transcripts. The mounted extension includes later
solutions, so a session with a command that names its path, except to launch,
wait for, cancel or reread children, is scored as incorrect. Models and child settings
are at the top of `run.ts`.

## Read the results

Each model passes separately, with all 24 sessions: at least 11 of 12 correct on
the new guidance, no fewer correct than on the old, and no child for `known`.
Anything smaller is `INCOMPLETE`, as is a run with a killed session or a
damaged transcript. Chats have no pass rule and always show `INCOMPLETE`: compare
their rows. To repeat a session, delete its folder under `runs/` and
run `live` again. Two runs per case only show large effects.

- **missed / needless**: no child where expected, or one where unwanted.
- **whileRunning**: parent searches while any child was running.
- **repeated**: parent searches after a launch where at least half of the terms
  were already in a child's searches. An estimate: some are legitimate checks.
- **cutOff**: child reports that were truncated.
- **cost**: parent and children, from Pi's estimates.
- **contextGrowth**: last minus first parent request input, in tokens.

The `search`, `known`, `review` and chat checks match text. Read the answer or edit
before trusting a close result.

# Child-quality eval

Checks whether a child finishes its task or gives up early. Children start
through the real runner with the `Light Worker` preset.

| Cases | Task | Expected parts |
|---|---|---|
| `review`, `bugs` | Review small changes | 2 and 4 planted regressions |
| `regressions` | Review a cleanup across 3 files | 6 planted regressions |
| `audit` | Audit how children start and stop | 5 defects fixed later |
| `lost` | Find the cause of a user's report | Root cause and what a fix must handle |
| `shells` | Recommend a design | 7 constraints that later commits settled |

The last four are for stronger models, such as those used for `deep`.

Put private cases in the ignored `eval/cases.local.json`, in the same format as `child-cases.ts` with
`repo` set to a local repository. Set `history` if the task needs Git
history, with a full commit ID as `ref`.
Use `folder` instead of `repo` and `ref` for work outside Git, such as a UI draft
with its render scripts. Each run gets a copy; write its own path as `{work}`.

Package the Pi setup first. Then write `plan.json` in a new folder. `ref` is the
full commit ID to take the extension from. To compare two versions, give a
variant its own `ref`:

```json
{
  "ref": "COMMIT", "reps": 3, "cap": 5, "cases": ["review", "bugs"],
  "variants": {
    "terra-low": { "model": "openai-codex/gpt-6.1-terra", "thinking": "low" },
    "sonnet-low": { "model": "claude-bridge/claude-sonnet-5-6", "thinking": "low" }
  }
}
```

```sh
pi-context package --preset "Light Worker" --output /tmp/pin-NAME
PI_CODING_AGENT_DIR=/tmp/pin-NAME/agent pi --print -e eval/child.ts "/child-eval /tmp/eval-NAME"
```

Uses real quota: 72 Luna and Terra runs cost $0.83 and took about 15 minutes.
Sonnet costs about $0.24 per run. On the last four cases, Astra medium costs
about $0.33 and Opus $0.41 to $0.57. No new run starts
once `cap` (USD) is reached; a run with an unknown bill counts as $0.25. Run it
again to resume; with every run finished it only scores again.
Runs cut off by an interruption count as errors. To repeat a run, delete its file in `results/` and folder in `work/`.

Children aren't sandboxed. Keep the output private.

- **quit / partial**: the opening says the task wasn't done, or only in part.
- **parts**: share of the expected parts whose pattern appears in the answer.

Both match text, so read the answers before deciding. A child can score well by
claiming checks it didn't do.
