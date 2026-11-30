# pi-smart-compaction

A [Pi](https://pi.dev) extension that compacts a long session **at the moment you
resume it**, instead of letting the first turn of the resumed burst re-read the
whole context at full price.

It is deliberately *reactive*: it never compacts while you are actively working,
and it never compacts a session just because it went idle. It waits until new
input arrives, checks that the prompt cache has expired, and only then pays for a
summary — so a session you never return to never pays for one.

## The problem

Sessions kept open for hours or days accumulate a large context. Prompt caches
expire, so when you come back and send a small follow-up — fix a PR comment,
answer a review — the first request re-reads the entire context at the full
input price, and every later turn of that burst keeps carrying the same
inherited context.

Compacting before that first turn replaces the inherited context with a summary,
so the whole resumed burst runs on a much smaller prompt. On this machine's
history (619 sessions over ~5 months) that is worth roughly **$11–19**, best
estimate **~$16** — about **17% of the paid-provider spend** in the window.

That win depends on the cache being *actually cold*. It is not, on every
provider: see [Long-lived caches](#long-lived-caches-deepseek-waits-a-day).

## Why reactive-only (and not "compact while the cache is warm")

Pi's summarization request uses its own `SUMMARIZATION_SYSTEM_PROMPT` and sets
`cacheRetention: "none"` (`dist/core/compaction/compaction.js`). It therefore
**cannot hit the conversation's prompt cache**. A compaction always pays one
full-price read of the context, whenever it runs.

That has two consequences:

1. **Proactive compaction buys nothing.** Compacting at idle onset costs the same
   full-price read as compacting at resume — but it wastes a summary on every
   session you never return to. Reactive is strictly better.
2. **The win is the burst, not the first read.** The savings come from the turns
   *after* the resume no longer re-reading the inherited context. Resumes
   followed by a single turn are slightly net-negative; the value lives in the
   long bursts, which are the common case (median ~40 turns per resumed burst in
   the historical data).

See [`docs/analysis.md`](docs/analysis.md) for the full method and numbers, and
[`scripts/analyze-sessions.py`](scripts/analyze-sessions.py) to reproduce them
against your own `~/.pi/agent/sessions`.

## Behaviour

On every user input, while the session is idle, the extension compacts first if
**all** of these hold:

| Condition | Default | Source |
| --- | --- | --- |
| Extension enabled | `true` | config |
| Input is a real user prompt while idle | — | not streaming, not extension-injected |
| Projected context | `≥ 60,000` tokens | `contextFloorTokens`, or `contextFloorPercent` of the window |
| Time since the last request | `≥` cache lifetime | see [idle threshold](#the-idle-threshold) |
| Something for the summary to replace | more message tokens than pi keeps | `compaction.keepRecentTokens`, see [below](#what-pi-would-summarize) |

Compaction itself is pi's own default path — the extension does not override the
summarizer, keep-window, or summary format. The automatic input gate skips
`copilot-fusion/standard`: Fusion has not selected a physical model when this
gate runs, so compacting there could discard context unnecessarily, and it skips
one-shot runs (`-p`, `--mode json`): they exit as soon as the prompt they were
given is handled, and a resume followed by a single turn is the case a summary
is not worth anyway (see [the analysis](docs/analysis.md)). Explicit
`/smart-compaction force` and `/compact` remain available.

The prompt that triggered compaction is handed back to pi once compaction (or its
failure) settles, and the extension reports the input as handled. pi drops that
prompt on its own: `prompt()` snapshots the session's abort counter before it runs
the `input` handlers, and `ctx.compact()` aborts the session on its way in, so the
counter has moved by the time this handler returns and pi treats the prompt as
aborted. Without the hand-back a resumed session compacts and then sits idle,
waiting for the message the user already typed.

A transcript notice is written when it runs:

```
[smart-compaction] idle 4.2h · 312k→20k tokens
```

and the footer shows `smart-compact armed · ≥60k · idle≥5m`, then the result of
the last compaction.

### The context floor

Two keys set the minimum context worth compacting, and the percentage wins when
both are present:

- `contextFloorPercent` — a share of the model's *current* context window, e.g.
  `15`. Your model set spans ~200k to 1M windows, and a fixed token floor is a
  very different policy at each end: 60k is 30% of a 200k window but 6% of a 1M
  one. A percentage keeps the gate equally strict wherever it lands.
- `contextFloorTokens` (default `60000`) — the flat floor. It is used when no
  percentage is configured, and as the fallback for a model that declares no
  context window, since a share of an unknown window cannot be computed.

The footer and `/smart-compaction` print which one is in force:
`≥157k (15% of 1.0M)` for a relative floor, `≥60k` for the flat default.

### What pi would summarize

The floor is measured on the *whole* prompt — system prompt and tool schemas
included, which is a large fixed prefix in a tool-heavy session (72k tokens in
this config). That is the right quantity for the cost question, but it is not
what a compaction works on: pi always keeps the recent tail
`compaction.keepRecentTokens` (20k, or 5% of the window on a 1M model) and
summarizes only what sits before it.

So a session can clear the floor while there is nothing to summarize — a 200k
window model at a 15% floor clears 30k on its system prompt alone. Pi refuses
that compaction **before any extension hook runs**, with
`Nothing to compact (session too small)`, and the interactive UI paints the
refusal as a red error line that no `onError` handler can suppress. Asking
anyway would therefore spray errors on every resume of a short session.

The gate now asks first: it projects the branch with pi's own
`buildSessionProjection`/`estimateTokens`, counts the message tokens a
compaction could shorten, and reads `keepRecentTokens` from pi's settings
manager — so project settings and per-model `compaction.modelOverrides` are
already resolved. It declines when those tokens fit inside the kept tail, or when
the branch's newest entry already is a compaction (pi's `Already compacted`),
and the footer says `nothing to compact yet` instead. A host that cannot answer
either question falls back to asking pi blind, as before.

The kept tail also moves with the model: 20k below a 400k window, 5% of the
window above it. `/smart-compaction` shows it as
`compactable: 31k of 20k pi keeps`.

### The idle threshold

Resolved from the most authoritative source first:

1. `idleThresholdMs` from the config file (global override);
2. a matching `idleThresholdByModel` entry;
3. the model's declared `promptCache.short` (what Anthropic models carry);
4. a **built-in model policy** — GitHub Copilot's `gpt-*` models: **30 minutes**;
5. a **built-in provider policy** — DeepSeek: **24 hours**; DeepInfra: **2 hours**;
   direct OpenAI: **30 minutes**;
6. the 5-minute fallback that matches pi's own cache-stats assumption.

Step 5 keys on the provider that actually served the last turn, not on
`ctx.model.provider` — see [Routing virtual models](#routing-virtual-models).

When the model is a routing selection *and* the serving side is unknown, steps 3-6
are capped at **2 hours**, the shortest lifetime among the sides it can forward to.
A known side keeps its own policy, and steps 1-2 are never capped.

## Long-lived caches: DeepSeek waits a day

DeepSeek enables [Context Caching on Disk](https://api-docs.deepseek.com/guides/kv_cache/)
for every request and clears an unused prefix only after "a few hours to a few
days". Its cache-hit rate is roughly **1/50** of the miss rate (`cacheRead`
0.006 vs `input` 0.3 per 1M tokens on `deepseek-flash`) and **cache writes are
free**.

So on DeepSeek a resume ten minutes — or ten hours — later is an ordinary cheap
cache read, not a cold start. The old 5-minute fallback had it exactly backwards:
it paid a full-price summary *and* threw away the cached prefix, because the
summary begins a new prefix. The provider policy is therefore 24h: conservative
within DeepSeek's "hours to days" window, and still compacting a session you
actually left overnight plus a day.

OpenAI prompt caches last 30 minutes, so OpenAI resumes are treated as warm until
that threshold passes. This includes `gpt-*` models served through the
`github-copilot` provider; other Copilot model families are not classified as
OpenAI. Use `idleThresholdByModel` to tune it for one model
(`{"deepseek/deepseek-v4-pro": 43200000}` for 12h) or to teach the extension about
another provider.

## DeepInfra's cache is short, and it shrinks with the context

DeepInfra resells the same `DeepSeek-V4.1-Flash-1017` checkpoint with a
*best-effort, memory-resident* cache rather than DeepSeek's on-disk one, and two
separate measurements distinguish them.

**Lifetime.** Across this machine's DeepInfra traffic the resume distribution is
bimodal — the cache is either almost entirely there or entirely gone. Every
resume under ~1.5h was a near-total hit (miss share under 1%); from ~2h20m on,
`cacheRead` was `0` and the whole prompt was re-billed. `PROVIDER_TTL_MS.deepinfra`
is therefore **2 hours**. The 5-minute fallback that used to apply here compacted
DeepInfra sessions roughly 24x too eagerly, paying for a summary to replace a
cache read that was still warm.

**Size.** Holding the gap under 60 seconds — so elapsed time cannot explain it —
DeepInfra's miss rate is indistinguishable from DeepSeek's up to ~65K tokens and
then diverges, while DeepSeek's *improves* as the prompt grows:

| prompt size | DeepSeek | DeepInfra |
| --- | --- | --- |
| 0–65K | 1 per 29 | 1 per 29 |
| 65K–131K | 1 per 115 | 1 per 97 |
| 131K–262K | 1 per 386 | 1 per 172 |
| 262K–524K | 1 per 840 | 1 per 316 |
| 524K–1M | 1 per 1675 | 1 per 85 |

A long prompt is mostly one fixed prefix being replayed, and DeepSeek's disk
cache holds that far better than a cache that has to stay resident in GPU
memory. The consequence for this gate is that a large DeepInfra context costs
more per turn than its cache-read rate suggests, so a resumed burst repays a
summary sooner. That is the router's arithmetic, not this gate's — the floor
stays a size policy, and the provider is priced where the request is routed.

## Routing virtual models

`deepseek/deepseek-flash-auto` is a virtual model: `ctx.model.provider` is
`deepseek`, while any given request may have been served by DeepInfra. Because
the two providers' cache lifetimes differ by 12x, keying the idle policy on the
model alone would apply DeepSeek's 24h to a DeepInfra context and never compact
it. The gate reads the provider off the last assistant turn on the branch (and
tracks it live from `message_end`), falling back to `ctx.model.provider` only
when the branch carries no such turn.

That fallback is the one place a router can still mislead: before the first turn,
or on a resume whose branch carries no assistant message, `ctx.model.provider`
names DeepSeek and nothing more. So for a routing selection whose serving side is
unknown, the threshold is capped at the **shortest side** — 2 hours for
`deepseek-flash-auto` — rather than the 24h its provider would claim. A side the
gate does know keeps its real policy: routing is sticky per turn, so the side that
just answered is the best prediction, and capping it would compact a
DeepSeek-served session whose cache is provably warm for another 22 hours.

`cache-keepalive` in this config caps the same model at the same 2 hours
(`ROUTED_TTL_CAP_SECONDS` there, `ROUTED_TTL_CAP_MS` here): a refresh it schedules
has to work whichever side answers next, so it can promise only the shortest side.
The two must not drift.

## Configuration

Optional file at `~/.config/pi-smart-compaction/config.json`:

```json
{
  "enabled": true,
  "contextFloorPercent": 15,
  "contextFloorTokens": 60000,
  "idleThresholdMs": null,
  "idleThresholdByModel": {
    "deepseek/deepseek-v4-pro": 43200000
  },
  "notify": true,
  "status": true
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. |
| `contextFloorPercent` | `null` | Minimum projected context as a share of the model's window, e.g. `15`. `null` uses `contextFloorTokens`. Takes precedence when the model declares a window. |
| `contextFloorTokens` | `60000` | Minimum projected context worth compacting, when no percentage is set. |
| `idleThresholdMs` | `null` | Global idle threshold in ms. `null` uses the model/provider lifetime below. |
| `idleThresholdByModel` | `null` | Per-model idle thresholds in ms. Keys match `provider/modelId`, a bare model id, or a provider id; `*` is a wildcard (`deepseek/*`, `*`). The most specific match wins. |
| `notify` | `true` | Write the durable transcript notice and toast. |
| `status` | `true` | Show the footer status line. |

The file is read fresh on each decision, so edits apply without `/reload`.

## Command

`/smart-compaction` prints the current status (including which model and which
threshold source the gate is using, and how much of the context pi could
summarize); `/smart-compaction force` compacts immediately regardless of the
gate. Force still cannot make pi summarize a session that fits in the tail it
keeps: it says `Nothing to compact yet: … compaction.keepRecentTokens …` as a
warning instead of triggering the red error.

## Install

Part of [pi-config](https://github.com/nplez1/pi-config) as the
`plugins/pi-smart-compaction` submodule. To use it standalone:

```sh
pi install /path/to/pi-smart-compaction
```

## Tests

```sh
npm test
```

The pure gate (`decision.ts`), the pi bridge (`pi-state.ts`) and the
registered-handler wiring (`test/extension.test.mjs`) are all covered; no model
calls are made. `test/stubs/` stands in for the two host packages the extension
imports from, and `piHost` in the `pi-coding-agent` stub is the knob for
`compaction.keepRecentTokens` and for a branch that cannot be projected.

## Limitations

- The gate cannot know how many turns a resumed burst will contain. It uses a
  context floor (a percentage of the window, or a flat token count) rather than
  predicting burst length, which is why very short resumes lose the summary cost
  (a few tenths of a cent).
- The built-in policies cover DeepSeek at 24h (a conservative estimate for its
  documented "few hours to a few days"), direct OpenAI at 30m, and `gpt-*`
  models served by GitHub Copilot at 30m. A model that declares its own
  `promptCache` lifetime overrides them, and `idleThresholdByModel` tunes them.
- Only the session's own model cache lifetime is used for the idle threshold; a
  model that declares no `promptCache` on an unfamiliar provider falls back to
  pi's 5-minute assumption.
- Compaction is triggered through `ctx.compact()`, so it uses pi's global
  compaction settings (`keepRecentTokens`, `reserveTokens`) unchanged. The gate
  reads `keepRecentTokens` only to know whether pi would have anything to
  summarize; it never changes it.
