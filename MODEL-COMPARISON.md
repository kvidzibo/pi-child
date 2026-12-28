# Child model comparison

**Snapshot: 2026-12-28 (UTC)** · Artificial Analysis [Terminal-Bench 4.1](https://artificialanalysis.ai/evaluations/terminalbench-4-1)
and [Intelligence Index v5.1.1](https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index)

Use these results to shortlist a **Model** and **Thinking** level in `/pi-child`.
Terminal-Bench shows how well a model completes terminal tasks. The Intelligence
Index covers broader ability. Artificial Analysis does not run either in Pi.
Try the settings on your own tasks before relying on the scores, costs or times.

## Terminal-Bench: pass rate, cost and estimated time

Each cell shows **pass rate / average cost (USD)** with **estimated minutes**
below, all per benchmark task. A dash (—) means no result was listed.

Artificial Analysis runs these tasks with mini-swe-agent. A task passes only if
all its tests pass. The [methodology](https://artificialanalysis.ai/methodology/intelligence-benchmarking#terminal-bench-v4-1)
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

## Intelligence Index: score, cost and estimated time

Each cell shows **index score / average cost (USD)** with **estimated minutes**
below. The score is in index points, not a pass rate. Cost and time are weighted
averages per task across the index. A dash (—) means no result was listed.

The [index](https://artificialanalysis.ai/methodology/intelligence-benchmarking)
combines nine evaluations, weighted equally across knowledge work, coding,
science and general ability. Terminal-Bench 4.1 makes up 10% of it, so the two
sets of results are not independent.

| Thinking | GPT-6.1 Terra | GPT-6.2 Sol | GPT-6 Luna | GPT-6.3 Astra | Gemini 4 Neon | Gemini Helium | Grok 4.7 |
|---|---:|---:|---:|---:|---:|---:|---:|
| None | 28.3 / $0.269<br>2.9 min | — | 9.0 / $0.158<br>2.2 min | — | — | — | — |
| Minimal | — | — | — | — | — | 20.9 / $0.177<br>0.9 min | — |
| Low | 25.0 / $0.078<br>1.4 min | 35.9 / $0.220<br>1.9 min | 8.9 / $0.005<br>0.5 min | 38.6 / $0.408<br>1.2 min | 38.8 / $1.016<br>3.6 min | 25.1 / $0.265<br>1.2 min | 27.9 / $4.378<br>12.7 min |
| Medium | 33.7 / $0.204<br>3.3 min | 47.9 / $0.474<br>3.7 min | 16.3 / $0.052<br>3.3 min | 53.7 / $1.205<br>3.0 min | 50.5 / $3.581<br>7.9 min | 39.9 / $0.909<br>3.4 min | — |
| High | 37.9 / $0.312<br>5.1 min | 51.1 / $0.648<br>5.2 min | 18.8 / $0.106<br>5.6 min | 57.6 / $2.393<br>5.1 min | 56.8 / $4.364<br>14.3 min | 50.1 / $2.251<br>7.5 min | 33.7 / $13.132<br>27.2 min |
| Xhigh | 41.1 / $0.459<br>7.2 min | 51.8 / $0.733<br>6.0 min | 20.6 / $0.160<br>6.8 min | 58.9 / $3.376<br>7.8 min | 59.4 / $10.810<br>22.7 min | 55.3 / $3.798<br>12.5 min | 34.4 / $16.074<br>32.6 min |
| Max | 47.1 / $1.077<br>15.1 min | 53.8 / $1.142<br>9.4 min | 24.4 / $0.274<br>11.0 min | 61.5 / $8.705<br>16.5 min | — | — | — |
| Persistent | — | — | — | 60.7 / $30.528<br>29.6 min | — | — | — |

| Thinking | Muse Ember 1.1 | Haiku 5.5 | Sonnet 5.6 | Opus 5.6 | Fable 5.2 |
|---|---:|---:|---:|---:|---:|
| Low | — | 17.2 / $0.184<br>3.0 min | 45.9 / $0.556<br>2.6 min | 58.7 / $1.443<br>4.5 min | 50.6 / $3.740<br>7.2 min |
| Medium | — | 22.1 / $0.463<br>5.3 min | 49.1 / $0.741<br>3.4 min | 58.9 / $1.622<br>4.9 min | 53.6 / $4.575<br>8.7 min |
| High | 33.8 / $0.066<br>5.0 min | 26.3 / $0.836<br>8.1 min | 54.2 / $1.425<br>6.0 min | 61.2 / $2.198<br>6.4 min | 58.1 / $11.003<br>18.9 min |
| Xhigh | 35.7 / $0.080<br>6.2 min | 31.2 / $1.329<br>11.4 min | 57.4 / $2.842<br>10.5 min | 62.1 / $3.477<br>9.8 min | 59.0 / $18.223<br>31.0 min |
| Max | 37.4 / $0.093<br>6.7 min | 34.2 / $2.275<br>18.4 min | 59.3 / $7.962<br>21.9 min | 65.2 / $11.536<br>27.2 min | 61.9 / $32.671<br>51.4 min |

## Reading the results

Thinking levels vary by provider. **None** means non-reasoning.
**Persistent** is a benchmark setting, not a pi-child option. Artificial
Analysis labels the Sonnet, Opus and Fable runs “Default Fallback”.

The parent waits for the child, so speed matters. Artificial Analysis estimates
time from output tokens and output speed. These are **not measured Pi runtimes**
and do not predict whether a child will hit the timeout set in `/pi-child`
(10 minutes by default).

## Updating this snapshot

Match each model version and thinking level in the chart data, then round
percentages, scores and minutes to one decimal place and costs to $0.001.

| Value | [Terminal-Bench](https://artificialanalysis.ai/api/evaluations/terminalbench-4-1/models) | [Intelligence Index](https://artificialanalysis.ai/api/evaluations/artificial-analysis-intelligence-index/models) |
|---|---|---|
| Result | `score × 100` | `score` |
| USD per task | `evalCost.total ÷ 66` | `costPerTask.cost.total` |
| Minutes per task | `evalTimePerTask ÷ 60` | `timePerTask ÷ 60` |

Update the date after checking all tables, and the index version if it changed.
