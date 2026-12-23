# Child model comparison

**Snapshot: 2026-12-23 (UTC)** · [Artificial Analysis Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1)

Use these results to shortlist a **Model** and **Thinking** level in `/pi-child`.
Artificial Analysis runs terminal tasks with mini-swe-agent, not Pi. Try the
settings on your own tasks before relying on the scores, costs or times.

## Pass rate and cost

Each cell shows **pass rate (%) / average USD per benchmark task**.
A task passes only if all its tests pass. The [methodology](https://artificialanalysis.ai/methodology/intelligence-benchmarking#terminal-bench-v4-1)
averages pass@1 over three runs per task across 66 tasks. A dash (—) means
no result was listed, not a zero score.

| Thinking | GPT-6.1 Terra | GPT-6.2 Sol | GPT-6 Luna | GPT-6.3 Astra | Gemini 4 Neon | Grok 4.7 |
|---|---:|---:|---:|---:|---:|---:|
| None | 26.3 / $0.379 | — | 1.5 / $0.046 | — | — | — |
| Low | 15.2 / $0.107 | 37.9 / $0.350 | 0.0 / $0.005 | 48.5 / $0.551 | 32.8 / $1.581 | 16.2 / $6.432 |
| Medium | 31.8 / $0.276 | 53.5 / $0.677 | 2.5 / $0.078 | 60.6 / $1.257 | 55.1 / $2.924 | — |
| High | 42.9 / $0.438 | 58.1 / $0.771 | 5.1 / $0.132 | 64.1 / $2.390 | 63.6 / $4.920 | 24.7 / $11.356 |
| Xhigh | 46.5 / $0.657 | 55.1 / $0.934 | 8.1 / $0.251 | 66.7 / $3.096 | 65.2 / $6.697 | 24.2 / $20.442 |
| Max | 56.6 / $1.485 | 60.1 / $1.294 | 12.6 / $0.308 | 66.2 / $5.303 | — | — |
| Persistent | — | — | — | 63.6 / $17.872 | — | — |

| Thinking | Muse Ember 1.1 | Haiku 5.5 | Sonnet 5.6 | Opus 5.6 | Fable 5.2 |
|---|---:|---:|---:|---:|---:|
| Low | — | 12.6 / $0.412 | 46.0 / $0.733 | 64.6 / $1.460 | 54.5 / $4.340 |
| Medium | — | 15.2 / $0.766 | 52.0 / $1.002 | 66.2 / $1.550 | 54.5 / $5.251 |
| High | 41.9 / $0.105 | 22.7 / $1.439 | 57.1 / $1.632 | 67.7 / $2.066 | 60.1 / $13.469 |
| Xhigh | 44.9 / $0.123 | 28.8 / $2.062 | 61.6 / $2.805 | 68.7 / $3.323 | 61.6 / $20.812 |
| Max | 54.0 / $0.139 | 33.3 / $2.990 | 62.6 / $7.219 | 73.2 / $10.310 | 61.6 / $31.590 |

Thinking levels vary by provider. **None** means non-reasoning.
**Persistent** is a benchmark setting, not a pi-child option. Artificial
Analysis labels the Sonnet, Opus and Fable runs “Default Fallback”.

## Estimated minutes per benchmark task

The parent waits for the child, so speed matters. Artificial Analysis estimates
time from output tokens and output speed. These are **not measured Pi runtimes**
and do not predict whether a child will hit its ten-minute execution limit.

| Thinking | GPT-6.1 Terra | GPT-6.2 Sol | GPT-6 Luna | GPT-6.3 Astra | Gemini 4 Neon | Grok 4.7 |
|---|---:|---:|---:|---:|---:|---:|
| None | 4.9 | — | 2.0 | — | — | — |
| Low | 2.1 | 2.9 | 0.5 | 1.6 | 4.5 | 17.2 |
| Medium | 5.3 | 5.5 | 5.8 | 3.5 | 8.7 | — |
| High | 8.3 | 7.5 | 9.4 | 6.0 | 15.0 | 30.5 |
| Xhigh | 13.1 | 8.8 | 13.4 | 8.8 | 21.0 | 39.9 |
| Max | 26.4 | 13.8 | 16.7 | 16.5 | — | — |
| Persistent | — | — | — | 35.9 | — | — |

| Thinking | Muse Ember 1.1 | Haiku 5.5 | Sonnet 5.6 | Opus 5.6 | Fable 5.2 |
|---|---:|---:|---:|---:|---:|
| Low | — | 5.1 | 3.2 | 4.4 | 8.1 |
| Medium | — | 7.8 | 4.2 | 4.6 | 9.9 |
| High | 7.1 | 12.1 | 6.3 | 5.9 | 24.5 |
| Xhigh | 9.2 | 16.0 | 10.2 | 9.3 | 39.5 |
| Max | 9.8 | 22.4 | 21.4 | 26.7 | 57.7 |

## Updating this snapshot

Match each model version and thinking level in the [chart data](https://artificialanalysis.ai/api/evaluations/terminalbench-4-1/models).
Use `score × 100` for pass rate, `evalCost.total ÷ 66` for USD per task and
`evalTimePerTask ÷ 60` for minutes. Round percentages and minutes to one
decimal place and costs to $0.001. Update the date after checking both sections.
