# Child model comparison

**Snapshot: 2026-12-28 (UTC)** · [Artificial Analysis Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1)

Use these results to shortlist a **Model** and **Thinking** level in `/pi-child`.
Artificial Analysis runs terminal tasks with mini-swe-agent, not Pi. Try the
settings on your own tasks before relying on the scores, costs or times.

## Pass rate, cost and estimated time

Each cell shows **pass rate / average cost (USD)** with **estimated minutes**
below, all per benchmark task. A dash (—) means no result was listed.

A task passes only if all its tests pass. The [methodology](https://artificialanalysis.ai/methodology/intelligence-benchmarking#terminal-bench-v4-1)
averages pass@1 over three runs per task across 66 tasks.

| Thinking | GPT-6.1 Terra | GPT-6.2 Sol | GPT-6 Luna | GPT-6.3 Astra | Gemini 4 Neon | Gemini Helium | Grok 4.7 |
|---|---:|---:|---:|---:|---:|---:|---:|
| None | 26.8% / $0.379<br>4.0 min | — | 1.5% / $0.046<br>2.1 min | — | — | — | — |
| Minimal | — | — | — | — | — | 7.1% / $0.196<br>1.0 min | — |
| Low | 15.2% / $0.107<br>1.9 min | 37.9% / $0.350<br>2.5 min | 0.0% / $0.005<br>0.5 min | 48.5% / $0.551<br>1.6 min | 32.8% / $1.581<br>4.7 min | 9.6% / $0.304<br>1.4 min | 16.2% / $7.576<br>18.1 min |
| Medium | 31.8% / $0.276<br>4.6 min | 53.5% / $0.677<br>4.9 min | 2.5% / $0.078<br>6.4 min | 60.6% / $1.257<br>3.4 min | 55.1% / $5.122<br>9.3 min | 39.4% / $1.302<br>4.4 min | — |
| High | 42.9% / $0.438<br>7.5 min | 58.1% / $0.771<br>6.7 min | 5.1% / $0.132<br>10.2 min | 64.1% / $2.390<br>5.9 min | 63.6% / $4.920<br>16.2 min | 58.6% / $2.418<br>8.7 min | 25.8% / $18.468<br>38.3 min |
| Xhigh | 46.5% / $0.657<br>11.3 min | 55.1% / $0.934<br>7.8 min | 8.1% / $0.251<br>13.5 min | 66.7% / $3.096<br>9.0 min | 65.2% / $9.255<br>24.0 min | 62.1% / $3.833<br>14.2 min | 25.3% / $25.066<br>45.4 min |
| Max | 56.6% / $1.485<br>23.0 min | 60.1% / $1.294<br>11.4 min | 12.6% / $0.308<br>17.3 min | 66.2% / $5.667<br>16.6 min | — | — | — |
| Persistent | — | — | — | 63.6% / $26.256<br>34.8 min | — | — | — |

| Thinking | Muse Ember 1.1 | Haiku 5.5 | Sonnet 5.6 | Opus 5.6 | Fable 5.2 |
|---|---:|---:|---:|---:|---:|
| Low | — | 12.6% / $0.412<br>5.4 min | 46.0% / $0.733<br>3.2 min | 64.6% / $1.460<br>4.7 min | 54.5% / $4.340<br>8.3 min |
| Medium | — | 15.2% / $0.766<br>8.1 min | 52.0% / $1.002<br>4.2 min | 66.2% / $1.550<br>5.0 min | 55.6% / $4.885<br>9.6 min |
| High | 41.9% / $0.104<br>7.3 min | 22.7% / $1.439<br>12.3 min | 57.1% / $1.632<br>6.5 min | 67.7% / $2.066<br>6.6 min | 60.1% / $13.469<br>24.6 min |
| Xhigh | 45.5% / $0.120<br>9.3 min | 28.8% / $2.062<br>16.2 min | 61.6% / $2.805<br>10.5 min | 68.7% / $3.323<br>10.3 min | 62.1% / $20.812<br>40.6 min |
| Max | 54.0% / $0.141<br>9.6 min | 34.3% / $2.935<br>22.6 min | 62.6% / $7.219<br>21.3 min | 73.7% / $10.331<br>28.2 min | 62.1% / $31.905<br>58.2 min |

Thinking levels vary by provider. **None** means non-reasoning.
**Persistent** is a benchmark setting, not a pi-child option. Artificial
Analysis labels the Sonnet, Opus and Fable runs “Default Fallback”.

The parent waits for the child, so speed matters. Artificial Analysis estimates
time from output tokens and output speed. These are **not measured Pi runtimes**
and do not predict whether a child will hit the timeout set in `/pi-child`
(10 minutes by default).

## Updating this snapshot

Match each model version and thinking level in the [chart data](https://artificialanalysis.ai/api/evaluations/terminalbench-4-1/models).
Use `score × 100` for pass rate, `evalCost.total ÷ 66` for USD per task and
`evalTimePerTask ÷ 60` for minutes. Round percentages and minutes to one
decimal place and costs to $0.001. Update the date after checking both tables.
