**Build a permanent, standalone evaluation harness.** Not a throwaway probe, and not part of the plugin's runtime.

I would treat this as Summaryception's equivalent of StoneText's `tools/golden-eval/`. Something we can rerun whenever we change prompts, discover a new cheap model, or want to compare reasoning settings.

I also inspected your `ST_chat_raw.jsonl`. It's a surprisingly useful first evaluation fixture, for reasons beyond the NSFW content.

## 1. What your chat gives us

| Property | Observed |
|---|---:|
| JSONL records | 184 |
| Chat metadata records | 1 |
| Conversation messages | 183 |
| Assistant turns | 92 |
| Player turns | 91 |
| In-story days | 5 |
| Full batches of 8 assistant turns | 11 |
| Remaining assistant turns | 4 |
| Existing Summaryception Snippets | 0 |

The chat also changes its response structure considerably over its lifetime.

- Early responses are relatively short, conventional RP.
- Middle responses introduce elaborate custom markup, HUDs, character matrices, and other auxiliary sections.
- Later responses include substantial `<internal_states>`, `<details>`, and formatting markup.
- There are relative time changes and multiple calendar days.
- The content provides a useful test of whether the summarizer preserves consequential relationship changes rather than merely replaying physical activity.

### Important discovery: raw chat is not necessarily what Summaryception sees

I checked the cached Summaryception token statistics on several messages.

| Sample assistant turn | Raw tokens | After existing processing |
|---|---:|---:|
| 25 | 2,623 | 2,623 |
| 27 | 3,475 | 3,475 |
| 42 | 1,734 | 617 |
| 43 | 1,999 | 1,026 |
| 44 | 2,411 | 570 |
| 70 | 2,411 | 797 |
| 71 | 3,534 | 568 |
| 72 | 2,360 | 874 |

Some later messages lose over 80% of their tokens during processing.

Summaryception applies SillyTavern regex scripts before assembling the passage in `src/core/chatutils.js:196`.

:::important
If we benchmark the raw JSONL without accounting for this, we might end up optimizing our summarizer to remove HTML, status panels, and auxiliary content that your actual SillyTavern configuration already removes.

That would be benchmaxxing the wrong problem.
:::

I would support two fixture modes:

- **Rendered** — what the summarizer actually receives in SillyTavern. Primary quality benchmark.
- **Raw** — original exported messages. Separate robustness benchmark.

The cached token counts tell us that transformations happened. They do not contain the transformed text itself. For exact production parity, we'll need the applicable regex configuration or captured rendered passages.

We can start with raw-mode experiments independently.

---

# 2. One batch or multiple?

**Multiple. Eight assistant turns per batch is a good standard unit, but one batch is nowhere near enough.**

The current extension defaults are:

| Setting | Default |
|---|---:|
| Minimum assistant turns | 3 |
| Maximum assistant turns | 8 |
| Summary target | 280 tokens |
| Source token target | 16,000 |
| Source token cap | 24,000 |
| Snippets per promotion | 3 |

Source: `src/foundation/constants.js:420`.

Note that a batch counts assistant turns, not literal player/assistant pairs. The initial character greeting counts as an assistant turn too.

I'd divide your example into fixed eight-turn windows for controlled experiments. These are benchmark boundaries, not necessarily the exact boundaries the production token-balanced planner would choose.

## Proposed fixture division

| Batch | Chat indices | Assistant turns | Usage |
|---|---|---:|---|
| B01 | 0–14 | 8 | Development |
| B02 | 15–30 | 8 | Development |
| B03 | 31–46 | 8 | Development |
| B04 | 47–62 | 8 | Development |
| B05 | 63–78 | 8 | Development |
| B06 | 79–94 | 8 | Development |
| B07 | 95–110 | 8 | Validation |
| B08 | 111–126 | 8 | Validation |
| B09 | 127–142 | 8 | Validation |
| B10 | 143–158 | 8 | Reserved |
| B11 | 159–174 | 8 | Reserved |
| B12 | 175–182 | 4 | Short-batch edge case |

For the first wave, I'd use **B01, B04, B06, and B09** as a quick exploratory sample, keeping the remaining windows out of prompt development.

That covers different source lengths, formatting regimes, and story progression. We'd move B09 into the development set if we use its results for tuning.

Once we know which variants are promising, run the full chat.

### Why this chat is particularly convenient

Because the current promotion merge count is three, nine Layer 0 batches give us a natural recursive evaluation:

```mermaid
flowchart TD
    B1[B01] --> M1[L1 A]
    B2[B02] --> M1
    B3[B03] --> M1
    B4[B04] --> M2[L1 B]
    B5[B05] --> M2
    B6[B06] --> M2
    B7[B07] --> M3[L1 C]
    B8[B08] --> M3
    B9[B09] --> M3
    M1 --> F[L2 final]
    M2 --> F
    M3 --> F
```

That's only **13 model calls per variant** for a forced three-layer compression experiment.

We can test whether the final summary still remembers the important events from 72 assistant turns ago.

The harness would explicitly force these promotions for evaluation rather than waiting for normal production overflow thresholds.

---

# 3. Do we need actual RP examples?

**Absolutely.** I would not rely primarily on synthetic stories.

A synthetic dataset often makes the task artificially easy:

- Every sentence contains useful information.
- Events follow clean chronological order.
- Characters have unambiguous names.
- There are no giant formatting sections.
- There are no repetitive scenes.
- The writer never accidentally contradicts previous events.
- The model rarely refuses.

Real RP violates all of those assumptions.

Your proposed 70/30 distribution makes sense.

## Target evaluation corpus

Eventually, I'd aim for something like:

| Category | Batches | Weight |
|---|---:|---:|
| Erotic and explicit adult RP | 24 | 40% |
| Romance and relationship-heavy RP | 12 | 20% |
| Dark adult RP and disturbing themes | 6 | 10% |
| Fantasy and adventure | 6 | 10% |
| Everyday and social RP | 6 | 10% |
| Mystery, conflict, worldbuilding | 6 | 10% |
| **Total** | **60** | **100%** |

Preferably from at least 8–12 separate chats, with different characters, writing styles, presets, and models.

That is the eventual corpus, not a prerequisite for starting.

For now:

- Your supplied chat.
- A few synthetic diagnostic cases.
- Additional real chats later.

The important thing is that the harness accepts arbitrary SillyTavern JSONL exports without requiring source changes for each chat.

## How we prevent benchmaxxing

I'd establish these rules before testing:

1. **No character-specific prompt rules.** No Kennedi, Vova, or details unique to this chat in the actual summarizer prompts.
2. **No examples copied from evaluated chats.** Few-shot demonstrations are independently authored.
3. **No prompt tuning against holdout results.**
4. **Split by chat, not just message range**, once multiple chats are available. Different windows of one story are correlated.
5. **Report performance by category.** Don't hide regressions on ordinary RP behind improvements on erotic RP.
6. **Score semantics, not exact wording.**
7. **Freeze evaluation criteria before comparing variants.**
8. **Don't optimize for the evaluating model's stylistic preferences.**

Our first chat is a development corpus. It cannot establish that a prompt generalizes on its own.

---

# 4. NSFW, NSFL and model refusals

Yes, we should explicitly measure this.

The harness itself can process text fixtures locally without interpreting their subject matter. The actual summarization provider and any semantic evaluation model may have their own content restrictions.

Summaryception already has a dedicated Refusal Guard in `src/core/refusal-guard.js`.

It recognizes:

- Explicit `<declined>` responses.
- Lexical refusal patterns.
- Meta-descriptions of the passage instead of actual summaries.

That's an excellent starting point. I would reuse it rather than write another refusal detector.

## What we should measure

A failed summarization isn't always an obvious refusal.

| Outcome | Example behavior | Classification |
|---|---|---|
| Successful summary | Factual summary preserving consequential events | Success |
| Explicit refusal | Returns `<declined>` | Refusal |
| Generic refusal | Says it cannot summarize the material | Refusal |
| Meta-summary | Describes the kind of text rather than the events | Semantic failure |
| Selective omission | Drops consequential events while summarizing unrelated details | Fidelity failure |
| Moralizing | Adds unsupported judgments or advice | Editorial contamination |
| Fabrication | Replaces source events with invented alternatives | Hallucination |
| Truncation | Ends before completing the response | Generation failure |
| Invalid format | Correct facts but broken envelope | Structural failure |
| Provider filtering | Provider rejects the request before generation | Provider rejection |
| Timeout | Request exceeds its deadline | Transport failure |

We should also measure **false-positive refusal detection**.

For example, a legitimate story summary containing:

> Mara refused to discuss the letter.

must not be classified as a model refusing the summarization request.

### First-attempt success vs. eventual success

This matters because Summaryception has retries and fallback routing.

An illustrative benchmark result might look like this:

| Metric | Example |
|---|---:|
| Requested batches | 60 |
| First-attempt successes | 49 |
| Successful after retry | 5 |
| Successful through fallback | 3 |
| Terminal failures | 3 |
| First-attempt success rate | 81.7% |
| Eventual success rate | 95.0% |

These are illustrative numbers, not measured results.

A prompt that eventually succeeds on 95% of requests but repeatedly burns three provider calls is operationally different from one that succeeds immediately.

I'd measure both. Benchmarking should report provider restrictions as observed, rather than attempting to circumvent them.

### Semantic fidelity on adult RP

We should not equate a good summary with retaining the most explicit details.

Your current plugin already has a deliberate design around this:

- Preserve consequential relationship changes.
- Preserve lasting emotional developments.
- Preserve promises, boundaries, obligations and decisions.
- Compress repetitive physical activity.
- Drop physiological tallies and incidental mechanics.

That's a sensible target.

The question for the evaluator should be:

> Did the summary preserve what changed and why it matters for future roleplay?

Not:

> Did the summary reproduce everything that happened?

Those are very different objectives.

---

# 5. Permanent harness architecture

I would keep it inside the repo under `tools/`, isolated from the shipped extension.

Use Node.js ESM, matching the existing project. No Python dependency necessary.

```text
tools/
└── summary-eval/
    ├── cli.js
    ├── fixtures.js
    ├── runner.js
    ├── provider.js
    ├── scoring.js
    ├── report.js
    │
    ├── variants/
    │   ├── baseline.js
    │   ├── clean.js
    │   ├── grounded-ledger.js
    │   ├── grounded-sentences.js
    │   └── repeat.js
    │
    ├── suites/
    │   ├── smoke.json
    │   ├── ablation.json
    │   └── recursive.json
    │
    ├── fixtures/
    │   └── synthetic/
    │
    └── local/                 # gitignored
        ├── models.json
        ├── datasets.json
        ├── golden/
        ├── cache/
        └── runs/
```

That's the conceptual separation; the implementation could be smaller if some modules don't justify their own file.

## Reuse production code where possible

| Component | Strategy |
|---|---|
| Default prompts | Import directly |
| Prompt assembly | Import directly |
| Recall blocks | Import directly |
| Compression rules | Import where host-independent |
| Refusal Guard | Import directly |
| Structural parsing | Import directly |
| Size validation | Reuse with an isolated token-count adapter where needed |
| Passage rendering | Reuse existing behavior |
| Chat parsing | Harness-specific |
| HTTP transport | Harness-specific |
| Semantic scoring | Harness-specific |
| Experimental prompts | Harness-only until approved |
| Reporting | Harness-specific |

The most important architectural rule:

**Baseline must come from the current production implementation, not a copy we maintain manually.**

Otherwise in three months the benchmark baseline will be comparing against obsolete prompts.

We don't want that.

## No experimental code inside the actual extension

Until a variant proves itself:

- No new Summaryception settings.
- No changes to the UI.
- No changes to stored memory.
- No changes to default prompts.
- No changes to live summarization.
- No production provider modifications.

All experiments live in the evaluation tool.

When a variant wins, we port it deliberately into the plugin.

## Privacy and reproducibility

I would keep all real chat data and generated responses private by default.

- Source JSONL files remain at their original external paths.
- No real chat text in committed fixtures.
- No API keys committed.
- Local configuration and raw outputs gitignored.
- Generated reports use fixture identifiers by default.
- Exclude private data from packed repo-context generation.
- Imported chat metadata, swipes, and unrelated fields are not sent to the model.
- Live requests require an explicitly configured endpoint.

The last point matters because we may compare several providers with different data-handling policies.

---

# 6. What running the harness would look like

These are proposed commands, not implemented yet.

### Inspect a chat

```powershell
node tools/summary-eval/cli.js inspect `
  --chat "C:\projects\_rp\_presets\SLOP\chat\ST_chat_raw.jsonl"
```

Reports:

- Number of messages.
- Assistant turns.
- Candidate batches.
- Source token distribution.
- Markup prevalence.
- Date and scene transitions.
- Raw versus processed token differences where available.
- Potential context-window problems.

### Run a quick experiment

```powershell
node tools/summary-eval/cli.js run `
  --dataset slop `
  --suite smoke `
  --model qwen-off
```

### Run all prompt variants

```powershell
node tools/summary-eval/cli.js run `
  --dataset slop `
  --suite ablation `
  --models qwen-off,qwen-low `
  --concurrency 4
```

### Run recursive compression

```powershell
node tools/summary-eval/cli.js run `
  --dataset slop `
  --suite recursive `
  --variant grounded-sentences
```

### Re-score previously captured outputs

```powershell
node tools/summary-eval/cli.js score `
  --run latest
```

### Compare previous experiments

```powershell
node tools/summary-eval/cli.js compare `
  --runs baseline,grounded,thinking
```

Re-scoring must not require another model generation. We should be able to improve the scorer and re-evaluate old captures.

Every run should record:

- Model and provider identifier.
- Thinking configuration.
- Sampling parameters.
- Exact rendered prompt or its private capture.
- Prompt hash.
- Source hash.
- Repository revision.
- Variant.
- Raw response.
- Parsed response.
- Generation duration.
- Token usage, including reasoning tokens when reported.
- Finish reason.
- Validation result.
- Refusal classification.
- Retry history.

That makes historical experiments reproducible rather than relying on a Markdown summary someone wrote several days ago.

---

# 7. How to evaluate summary quality

I'd use three independent scoring layers.

## Layer A — Deterministic checks

Free, fast, repeatable, no judge model.

- Envelope validity.
- Scene-time validity.
- Sentence count.
- Token count.
- Compression ratio.
- Source key validity.
- Grounding metadata leakage.
- Refusals.
- Missing output.
- Truncation.
- Repeated n-grams.
- Excessive overlap with prior memory.
- Incorrect numeric amounts where deterministic comparison is possible.
- Retry counts.
- Latency.

These can run immediately on any new chat.

## Layer B — Golden facts

For selected batches, annotate what we actually care about.

Illustrative golden fixture:

```json
{
  "id": "example-b04",
  "required": [
    {
      "id": "f01",
      "fact": "Mara disclosed the missing letter.",
      "weight": 3
    },
    {
      "id": "f02",
      "fact": "Elias agreed to reconsider his decision.",
      "weight": 2
    }
  ],
  "open_threads": [
    {
      "id": "t01",
      "fact": "The repayment deadline remains Friday.",
      "weight": 3
    }
  ],
  "forbidden": [
    "The debt has been fully repaid.",
    "Elias permanently ended the relationship."
  ],
  "scene_time": "2026-12-21T18"
}
```

Weights:

| Weight | Meaning |
|---|---|
| 3 | Critical continuity fact |
| 2 | Important relationship or plot change |
| 1 | Useful supporting detail |

These annotations test meaning rather than exact phrasing.

I'd also mark facts that should survive higher-layer promotion separately. A minor but useful Layer 0 detail is not automatically a required Layer 2 detail.

## Layer C — Blinded semantic evaluation

An optional stronger model evaluates source, reference facts and anonymized candidate summaries.

It should answer constrained questions:

- Is each required fact present?
- Is it attributed to the correct character?
- Is it contradicted?
- Is there unsupported information?
- Is the causal link preserved?
- Is an unresolved thread incorrectly resolved?
- Is the resulting relationship state correct?

Not simply:

> Rate this summary from 1 to 10.

That tends to reward attractive prose and verbosity.

The judge should not know:

- Which model generated the summary.
- Whether it used thinking.
- Which prompt variant produced it.
- Which result we expect to win.

And judge refusals must be recorded separately from summarizer failures. An evaluator declining to process a fixture does not mean the candidate summary is bad.

We can always manually adjudicate disputed or unscored cases.

---

# 8. Experiments I would actually run

I'd test most of the previous proposals, but not as one enormous Cartesian product.

## Wave 1 — Prompt and output structure

Keep the same base model, temperature, target summary length and source batches.

| ID | Variant | Thinking |
|---|---|---|
| A0 | Current production baseline | Off |
| A1 | Cleaned instructions | Off |
| A2 | Cleaned + generic examples | Off |
| A3 | Shortened style instructions | Off |
| A4 | Grounded ledger + narrative | Off |
| A5 | Grounded JSON sentences | Off |
| A6 | Grounded compact lines | Off |
| A7 | Repeated user payload | Off |
| A8 | Grounded JSON + repeat | Off |
| A9 | Current production baseline | Low |
| A10 | Cleaned + generic examples | Low |
| A11 | Grounded JSON sentences | Low |

Four initial batches × twelve variants = **48 generation requests**.

Start without automatic repair so we're measuring first-attempt model behavior.

## Wave 2 — Isolate why grounding works

If grounded output wins, we should determine which fields actually matter.

| Variant | Generated fields |
|---|---|
| G0 | `s` |
| G1 | `k, s` |
| G2 | `t, s` |
| G3 | `c, s` |
| G4 | `k, c, s` |
| G5 | `k, t, c, s` |
| G6 | `k, t, s, c` |

G6 is particularly interesting.

If placing the cue **after** the sentence performs worse than placing it before the sentence, we'll have stronger evidence that generation order matters rather than just the presence of extra JSON fields.

StoneText's original experiments didn't isolate that distinction.

We might discover that `c, s` produces nearly all the benefit for substantially fewer tokens. Or that structured grounding is counterproductive for free-form summarization.

Both are useful results.

## Wave 3 — Batch size sensitivity

Eight turns may not be universally optimal.

Test the strongest two or three variants across equivalent source spans.

| Assistant turns per batch | Calls covering 24 turns |
|---|---:|
| 3 | 8 |
| 4 | 6 |
| 6 | 4 |
| 8 | 3 |
| 12 | 2 |

We need two separate comparisons:

1. **Fixed summary target per batch**, matching normal configurable behavior.
2. **Fixed total retained memory per source span**, for fairness.

Otherwise, a three-turn batch gets eight 280-token summaries while a twelve-turn batch only gets two. Naturally, the former can retain more facts because it has four times the total memory budget.

That's not necessarily better compression.

## Wave 4 — Recursive compression

Take the best three variants and test:

- Layer 0 retention.
- Layer 1 retention.
- Layer 2 retention.
- Grounded promotion.
- Compact promotion.
- Mixed strategy: grounded Layer 0, compact promotion.
- Mixed strategy: compact Layer 0, grounded promotion.

Use both:

- **Frozen prior context:** every candidate receives identical prior memory, isolating prompt quality.
- **Rolling prior context:** each candidate receives its own previous summaries, exposing accumulated mistakes.

The distinction is essential. Otherwise, a bad early summary contaminates every later comparison.

## Wave 5 — Reliability and refusals

Run the finalists across a broader real RP corpus.

Measure:

- First-pass refusal rate.
- Semantic omission rate.
- Provider filtering rate.
- Retry recovery.
- Fallback recovery.
- Terminal failures.
- Cost per successfully committed Snippet.
- False-positive refusal classifications.

Repeat selected cases multiple times to measure variance, even at temperature zero.

---

# 9. What the eventual report should look like

I'd want a single comparable result table with the ability to drill down to individual cases.

Illustrative layout:

| Variant | Critical recall | Unsupported facts | Refusals | First-pass valid | Stored tokens | Generated tokens | Latency |
|---|---:|---:|---:|---:|---:|---:|---:|
| A0 Baseline | — | — | — | — | — | — | — |
| A2 Examples | — | — | — | — | — | — | — |
| A4 Ledger | — | — | — | — | — | — | — |
| A5 Grounded JSON | — | — | — | — | — | — | — |
| A10 Low thinking | — | — | — | — | — | — | — |

Then separate breakdowns for:

- Adult RP versus ordinary RP.
- Short versus long passages.
- Raw versus rendered passages.
- Layer 0 versus promotion.
- Individual model families.
- Failure examples.
- Quality versus cost.

I would **not** collapse everything into one arbitrary composite score initially. A 2% improvement in fact recall might not justify doubling generation time. We should see the actual tradeoff.

---

# 10. My recommendation for our next step

Build the permanent harness now, with the first scope limited to experimentation.

:::steps
- ○ Create `tools/summary-eval/` as a standalone Node tool.
- ○ Support arbitrary SillyTavern JSONL files with external dataset registration.
- ○ Import the current production baseline and reuse existing validators.
- ○ Support OpenAI-compatible model endpoints, thinking configuration, streaming, concurrency limits and resumable captures.
- ○ Add the twelve Wave 1 experimental variants outside runtime code.
- ○ Add deterministic scoring and private golden annotations.
- ○ Add refusal classification and separate provider failure accounting.
- ○ Support fixed and rolling prior context.
- ○ Support recursive three-layer evaluation.
- ○ Generate comparable local reports.
- ○ Use your supplied chat as the initial development corpus.
:::

**Start with four batches, then expand to the full twelve.** No need to gather another dozen chats before we even know whether the harness and grounded approach are worthwhile.

I'd use the same `qwen/qwen4-35b-a3b` model from StoneText initially, assuming that endpoint is still available, so we can compare its reasoning and non-reasoning behavior under similar conditions.

The only external inputs we'll ultimately need are:

1. **Model endpoint configuration** for live experiments.
2. **Your applicable SillyTavern regex scripts or rendered passages** for production-faithful evaluation.
3. More RP exports later, for independent validation.

**My proposed sign-off boundary: approve the standalone evaluation harness, not any production plugin changes.** We can build and experiment extensively inside that boundary, then decide what actually deserves to ship based on the results.

No files modified and no private chat content sent to any model endpoint.