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
| `--models` | `astra`. Use `astra,opus` for both |
| `--old-rule`, `--new-rule` | None. Files added to the Opus prompt |
| `--cases`, `--reps` | All six, 2 |
| `--cap` | 10 (USD). No new pair starts once reached. Running sessions can exceed it |

`--out` must be new or empty. An interrupted run resumes with the same
command and keeps its original commits, even if a branch has moved.

If you use a global Opus rule file, pass it in both `--old-rule` and
`--new-rule`. It can decide whether Opus delegates regardless of this
extension's guidance.

Sessions run in a sandbox with a copy of the project and temporary home, but
they can use the network and read the mounted sign-in files. Keep `--out`
private: it holds full transcripts. The mounted extension includes later
solutions, so a session with a command that names its path is scored as
incorrect. Models and child settings are at the top of `run.ts`.

## Read the results

Each model passes separately, with all 24 sessions: at least 11 of 12 correct on
the new guidance, no fewer correct than on the old, and no child for `known`.
Anything smaller is `INCOMPLETE`, as is a run with a killed session or a
damaged transcript. To repeat a session, delete its folder under `runs/` and
run `live` again. Two runs per case only show large effects.

- **missed / needless**: no child where expected, or one where unwanted.
- **whileRunning**: parent searches while any child was running.
- **repeated**: parent searches after a launch where at least half of the terms
  were already in a child's searches. An estimate: some are legitimate checks.
- **cutOff**: child reports that were truncated.
- **cost**: parent and children, from Pi's estimates.
- **contextGrowth**: last minus first parent request input, in tokens.

The `search`, `known` and `review` checks match text. Read the answer or edit
before trusting a close result.
