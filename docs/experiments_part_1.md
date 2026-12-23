I read the experiment report and checked the actual StoneText implementation in `C:\projects\_books\StoneText`, then compared it against Summaryception's current prompt and request pipeline.

**The biggest transferable improvement is thinking-aware output design.** We didn't just improve StoneText's instructions. We changed what the model had to generate *before committing to each decision*, depending on whether it had native reasoning available.

Summaryception is a particularly good candidate for this because it already has structured prompts, separate compression families, validation, repair retries, and configurable connection routes.

**No code changed. Everything below is analysis and a proposed design for your approval.**

# 1. What we actually did in StoneText

**December 20–22, 2026** — commits `72cbee0..1c621f6`.

Model: `qwen/qwen4-35b-a3b`, temperature 0, 32k input, 8k output.

We tested against 902 manually labeled sentences across 35 blocks from 11 runs.

## 1.1. Micro-grounding for non-reasoning models

This was the most interesting discovery.

Originally, the model returned something like:

```json
{
  "assignments": {
    "k1": "S1",
    "k2": "S2",
    "k3": "S1",
    "k4": "S2",
    "k5": "S1"
  }
}
```

Cheap non-thinking models showed two failure patterns:

- **Alternation bias:** blindly alternating speakers even when the same person continued talking.
- **Momentum bias:** continuing to assign the same speaker even when the text switched to narration.

The output format gave the model almost nothing to generate between successive decisions.

We introduced `GroundedSchemaText`:

```json
{
  "assignments": [
    {"k":"k1","t":"narration","c":"UI button label","s":"N"},
    {"k":"k2","t":"narration","c":"scare quote","s":"N"},
    {"k":"k3","t":"narration","c":"italic emphasis","s":"N"},
    {"k":"k4","t":"narration","c":"italic emphasis","s":"N"},
    {"k":"k5","t":"speech","c":"Tessa whispered","s":"S1"},
    {"k":"k6","t":"speech","c":"Tessa to Kael","s":"S1"}
  ]
}
```

| Field | Meaning | Used downstream? |
|---|---|---|
| `k` | Exact source line key | Yes |
| `t` | Speech, thought, system, narration | No |
| `c` | 2–5 word textual cue | No |
| `s` | Final speaker assignment | Yes |

**The field order is the trick.**

The model generates a classification and a short piece of evidence **before** generating the answer.

```mermaid
flowchart LR
    A[Source line] --> B[Classify type]
    B --> C[Identify textual cue]
    C --> D[Commit assignment]
    D --> E[Keep key and answer]
    B -.-> F[Discard scaffolding]
    C -.-> F
```

This isn't a request for an elaborate reasoning transcript. It's a small, constrained, source-grounded intermediate representation.

The parser deliberately ignores `t` and `c`. Both output formats produce the same internal data structure.

Verified in StoneText:

- `StageOnePrompt.cs:71` — grounded schema.
- `StageOnePrompt.cs:98` — matching grounded and flat examples.
- `StageOnePrompt.cs:244` — actual grounded example assignments.
- `StageOneResponse.cs:121` — both formats projected into the same dictionary.

## 1.2. Measured results

These are the original experiment results, not estimates for Summaryception.

| Variant | True accuracy | Narration accuracy | Strict accuracy | Avg input tokens | Avg output tokens |
|---|---:|---:|---:|---:|---:|
| Original baseline | 87.03% | 67.0% | 74.28% | 5,327 | 446 |
| Clean flat prompt | 89.25% | 68.7% | 76.94% | 5,108 | 479 |
| Flat + repeat | 90.02% | 68.7% | 77.83% | 9,029 | 440 |
| **Grounded** | **92.57%** | **93.9%** | **79.82%** | **5,795** | **1,029** |
| Grounded + repeat | 92.68% | 93.0% | 81.71% | 9,876 | 1,036 |
| **Low thinking + flat** | **93.02%** | **96.5%** | **81.93%** | **5,107** | **1,461** |
| Low thinking + grounded | 93.13% | 97.4% | 80.71% | 5,841 | 2,311 |

The important controlled comparison is **clean flat vs. grounded**, not just baseline vs. grounded.

:::stats
- +3.32 pp · Overall accuracy from grounding alone
- +25.2 pp · Narration accuracy from grounding alone
- 2.15× · Output token cost
- 1.13× · Input token cost
:::

Simply making the instructions clearer didn't solve the narration problem. Changing the generation structure did.

## 1.3. Thinking-aware schema selection

We shipped **Option B**, not a universal grounded schema.

```mermaid
flowchart TD
    A[Build Stage 1 request] --> B{Native thinking enabled?}
    B -->|Yes| C[Compact flat schema]
    B -->|No| D[Micro-grounded schema]
    C --> E[Matching examples]
    D --> F[Matching grounded examples]
    E --> G[LLM]
    F --> G
    G --> H[Shared parser]
    H --> I[Identical internal result]
```

Actual implementation:

```csharp
StageOnePrompt.BuildMessages(
    block,
    blockCast,
    grounded: !wire.ThinkingEnabled);
```

StoneText `OnlineAnalysisRunner.cs:130`.

Thinking detection was configuration-based:

| Configuration | Thinking |
|---|---|
| `enable_thinking: false` | Off |
| `reasoning_effort: "none"` | Off |
| `reasoning_effort: "off"` | Off |
| `enable_thinking: true` | On |
| `reasoning_effort: "low"` | On |
| `reasoning_effort: "medium"` | On |
| Both unspecified | Off |

Explicit disable wins over enable. The entire router pool must have thinking enabled to select compact mode.

One correction to the supplied report: removing `reasoning_effort` **alone** does not disable thinking when `enable_thinking: true` remains set. I checked `OnlineEntry.cs:29`.

### Why not always use grounded output?

Because native thinking plus grounding produced diminishing returns:

- Only +0.11 pp overall accuracy.
- Worse strict accuracy.
- 58% more output tokens than native thinking alone.
- One output hit the generation length limit.

We concluded that native reasoning and explicit micro-grounding were largely doing overlapping work for this task.

## 1.4. Prompt repetition

We tested full user-message repetition.

Not repeating the system prompt. Not repeating selected rules. The entire user payload was submitted twice.

```json
[
  {"role":"system","content":"Role and examples"},
  {"role":"user","content":"Source, rules, schema, trigger"},
  {"role":"user","content":"Source, rules, schema, trigger"}
]
```

Verified in `PromptTopology.cs:93`.

This helped forward-reference resolution considerably in one measured case: `83.8% → 97.5%`.

For example:

> The nurse entered the room.

Eleven lines later:

> Nurse Bessey closed the door.

The model became better at resolving the earlier unnamed nurse to her later personal name.

However, the aggregate improvement was small relative to the increased input cost. We didn't enable it by default.

## 1.5. Prompt hygiene and examples

We also found that models were learning undesirable behavior directly from our examples.

| Problem | Fix |
|---|---|
| Examples omitted required fields | Every example satisfies the complete schema |
| System notification depicted as female character | Generic system identity with unknown attributes |
| Unused `reasoning: null` field | Removed |
| Repeated narrator instructions | Consolidated |
| Read-only context carried assignable-looking keys | Removed keys from context |
| Unnamed role later received a name | Explicit role-to-name upgrade |
| Speaker metadata lost between stages | Propagated age and viewpoint |
| Examples resembled evaluation material | Replaced with generic examples |
| Flat examples paired with grounded output | Separate matching example sets |

The general lesson: **examples are executable specifications for weak models.** Contradictory examples are often more damaging than missing instructions.

## 1.6. Transport and parsing

We also implemented:

- Top-level `reasoning_effort`.
- SSE streaming enabled by default.
- Markdown fence removal.
- Whitespace and key normalization.
- Case-insensitive special codes.
- Both output schemas accepted by one parser.
- More conservative concurrency during experiments.

The NVIDIA endpoint ignored the nested thinking-budget setting in that environment, while top-level `reasoning_effort: "low"` worked.

SSE prevented the observed 120-second proxy timeout.

These are provider-specific findings, not universal rules.

---

# 2. What Summaryception already has

Summaryception is starting from a substantially better prompt architecture than StoneText's original baseline.

I inspected the actual implementation.

```mermaid
flowchart TD
    A[Call Profile] --> B[System prompt]
    A --> C[Passage and prior memory]
    A --> D[Recall checklist and limits]
    B --> E[SillyTavern connection]
    C --> E
    D --> E
    E --> F[Output hygiene]
    F --> G{Valid?}
    G -->|No| H[Repair or fallback]
    H --> E
    G -->|Yes| I[Snippet]
    I --> J[Later promotion]
```

| Component | Current implementation |
|---|---|
| Static system instructions | `src/foundation/prompt-constants.js:195` |
| Three-message architecture | `src/foundation/prompt-parts.js:1` |
| Layer 0 recall tasks | `src/foundation/prompt-constants.js:178` |
| Promotion recall tasks | `src/foundation/prompt-constants.js:186` |
| Request construction | `src/core/summarizer-request.js:132` |
| Frozen call policy | `src/core/call-profile.js:123` |
| Provider adapters | `src/core/connection.js:174` |
| Repair retries | `src/core/request-runner.js:378` |
| Output processing | `src/core/summarizer-output.js:296` |
| Layer 0 structural validation | `src/core/layer0-compression.js:204` |
| Promotion validation | `src/core/promotion-candidate.js:144` |

The current output is approximately:

```xml
<narrative>
Mara admitted she had hidden the letter because she feared losing Elias.
He forgave her but insisted that she return the money by Friday.
</narrative>
current_date_time: 2026-12-21 18 Mon
```

The current recall instructions already ask the model to consider:

- Scene time.
- Durable changes.
- Cause and effect.
- Prior memory.
- Writing rules.
- Output limits.

**But there is no structured intermediate output requirement for those decisions.**

A non-thinking model can go directly from reading that checklist to generating prose. The application has no explicit grounding mechanism comparable to StoneText's `t` and `c`.

That is the opportunity.

---

# 3. What I would port to Summaryception

## R1 — Micro-grounded narrative generation

**Highest-priority experiment.**

StoneText's unit of work is a keyed utterance.

Summaryception's unit of work should be a **durable story change**, not a chat message.

We shouldn't force the model to summarize every message individually. That would encourage scene replay, retention of filler, and unnecessary output tokens.

Instead, ground each fact or causal beat selected for retention.

### Option A — Grounded beat ledger followed by prose

My preferred first experiment.

Non-reasoning models receive an alternative output contract:

```xml
<beats>
[
  {"k":"42","t":"reveal","c":"hid the letter","e":"Mara admits deception"},
  {"k":"44","t":"shift","c":"I forgive you","e":"Elias restores trust"},
  {"k":"46","t":"debt","c":"money back Friday","e":"Repayment remains overdue"}
]
</beats>
<narrative>
Mara admitted hiding the letter because she feared losing Elias.
He forgave her but demanded repayment by Friday.
</narrative>
current_date_time: 2026-12-21 18 Mon
```

Proposed fields:

| Field | Meaning | Constraint |
|---|---|---|
| `k` | Source message reference | Exact supplied key |
| `t` | Durable change category | Small enum |
| `c` | Source evidence | 2–5 words |
| `e` | Resulting consequence | Short factual phrase |

The ledger would be temporary. It would never be stored in the Snippet or injected into chat.

The application consumes the normal narrative and date.

For `k` to be reliable, the passage renderer would need to supply actual message keys. Currently, `src/core/chatutils.js:184` renders only `Player:` and `Assistant:`.

### Option B — Grounded sentence generation

This is the closest equivalent to StoneText's actual technique.

```json
{
  "beats": [
    {
      "k": "42",
      "t": "reveal",
      "c": "hid the letter",
      "s": "Mara admitted hiding the letter because she feared losing Elias."
    },
    {
      "k": "44",
      "t": "shift",
      "c": "I forgive you",
      "s": "Elias forgave her."
    },
    {
      "k": "46",
      "t": "debt",
      "c": "money back Friday",
      "s": "He demanded repayment by Friday."
    }
  ],
  "current_date_time": "2026-12-21 18 Mon"
}
```

Here `s` is the final sentence.

The application extracts every `s`, joins them into one paragraph, and constructs the existing narrative envelope.

This has an important advantage over Option A: **every final sentence is generated immediately after its own evidence**, rather than after a separate planning section.

It also avoids generating the same story twice.

The risk is that sentence-level grounding might make the resulting prose choppy or discourage merging related events.

### Option C — Ultra-compact grounded lines

A cheaper alternative for smaller models:

```xml
<grounded>
42 | reveal | hid the letter | Mara admitted hiding the letter because she feared losing Elias.
44 | shift | I forgive you | Elias forgave her.
46 | debt | money back Friday | He demanded repayment by Friday.
</grounded>
current_date_time: 2026-12-21 18 Mon
```

Less JSON punctuation, but potentially more parsing ambiguity.

### Comparison

| Property | A: Ledger + prose | B: Grounded sentences | C: Compact lines |
|---|---|---|---|
| Existing narrative format | Preserved | Reconstructed | Reconstructed |
| Evidence immediately before sentence | No | Yes | Yes |
| Expected output overhead | Higher | Moderate | Lower |
| Prose flexibility | High | Medium | Medium |
| Parsing complexity | Low | Medium | Medium |
| Similarity to StoneText | Medium | Highest | High |

I'd benchmark **A and B**, and only investigate C if JSON overhead becomes a meaningful constraint.

## R2 — A small, domain-specific classification vocabulary

StoneText used four categories:

```text
speech thought system narration
```

Summaryception should use a similarly small vocabulary, aligned with its existing compression philosophy.

Proposed:

| Type | Retain |
|---|---|
| `first` | Meaningful first occurrence |
| `shift` | Durable relationship, emotional or power change |
| `break` | Boundary crossed, trust broken, mask dropped |
| `reveal` | Newly established consequential knowledge |
| `choice` | Decision with lasting consequences |
| `debt` | Outstanding obligation, promise or deadline |
| `state` | Consequential location, injury or resource change |

This builds on the existing `firsts, shifts, breaks, and unpaid choices` convention in `src/foundation/prompt-constants.js:7`.

For example:

| Source event | Classification |
|---|---|
| She ordered coffee | Omit |
| She finally admitted who betrayed him | `reveal` |
| He surrendered the only key | `state` |
| She agreed to leave on Friday | `choice` |
| He promised to repay 500 gold | `debt` |
| She began trusting him after his confession | `shift` |

The important constraint is **classification only for retained beats**.

No rows for discarded material. No mandatory category coverage. No requirement to invent a first, shift, or debt in every passage.

## R3 — Different grounding for promotion

Layer 1+ is not the same task as Layer 0.

Layer 0 extracts durable information from raw chat.

Promotion consolidates previous summaries and must resolve changes over time.

I would test a separate grounding schema for promotion.

Example source:

```text
[10-20@2026-12-01T14]
Mara borrowed 500 gold from Elias.

[21-30@2026-12-03T17]
Mara repaid 200 gold.

[31-40@2026-12-05T10]
Elias extended the remaining debt until December 15.
```

Proposed non-thinking output:

```json
{
  "beats": [
    {
      "k": ["10-20", "21-30", "31-40"],
      "t": "updated",
      "c": "repaid 200 gold",
      "s": "Mara still owed Elias 300 gold, now due December 15."
    }
  ]
}
```

Candidate operation vocabulary:

| Operation | Meaning |
|---|---|
| `keep` | Independent durable event |
| `merge` | Repeated events become one cumulative outcome |
| `updated` | Later evidence changes an earlier state |
| `resolved` | Closed thread with a remaining consequence |
| `open` | Unresolved obligation or conflict |

A resolved thread with no remaining consequence should simply be omitted.

This directly targets problems particularly damaging in recursive summarization:

- Keeping obsolete relationship states.
- Repeating the same promise across layers.
- Forgetting partial repayments.
- Treating plans as completed events.
- Losing the cause of a relationship change.
- Carrying a resolved threat indefinitely.
- Merging separate events that happen to look similar.

Promotion already possesses source anchors, so this experiment has less input-format work than Layer 0.

## R4 — Thinking-aware prompts and output schemas

This is the equivalent of StoneText's Option B.

I would introduce two generation strategies.

::::columns
:::column Native reasoning
- Compact narrative output.
- No grounding ledger.
- Short recall checklist.
- Existing narrative envelope.
- Existing date trailer.
- Existing compression validation.
:::
:::column Non-reasoning
- Explicit micro-grounding.
- Matching grounded examples.
- Source references.
- Constrained event categories.
- Deterministic extraction.
- Existing compression validation after extraction.
:::
::::

The stored memory format stays identical.

```mermaid
flowchart TD
    A[Summarizer request] --> B{Connection strategy}
    B -->|Native reasoning| C[Compact narrative prompt]
    B -->|Non-reasoning| D[Grounded prompt]
    C --> E[Narrative response]
    D --> F[Grounded response]
    F --> G[Extract final prose]
    E --> H[Existing output hygiene]
    G --> H
    H --> I[Existing compression validation]
    I --> J[Unchanged Snippet]
```

### Important difference from StoneText

StoneText owns the HTTP client.

Summaryception delegates requests to SillyTavern through:

- `generateRaw()` — `src/core/connection.js:174`
- `ConnectionManagerRequestService.sendRequest()` — `src/core/connection.js:255`

The extension currently doesn't explicitly send or resolve `enable_thinking`, `reasoning_effort`, or SSE settings.

Therefore, blindly copying StoneText's detection logic would be incorrect.

I'd start with an explicit per-route strategy:

| Setting | Behavior |
|---|---|
| Compact | Standard narrative output |
| Grounded | Micro-grounded output |
| Auto | Only select automatically when reliable capability information is available |

Separate selection for:

- Layer 0 / regeneration.
- Layer 1+ promotion.
- Fallback connection.

For example:

| Route | Model configuration | Strategy |
|---|---|---|
| Layer 0 | Qwen thinking disabled | Grounded |
| Promotion | Qwen thinking low | Compact |
| Fallback | Small non-thinking model | Grounded |

The fallback distinction matters. Currently, the request policy resolves its prompts once at dispatch in `src/core/call-profile.js:123`.

We'd want to freeze the strategy for each route at dispatch, but select the appropriate prompt and parser when executing that route.

A fallback must not accidentally inherit the previous model's incompatible output instructions.

I would **not** infer thinking mode from model names. The same Qwen model can run with thinking enabled or disabled.

---

# 4. Other StoneText findings I would apply here

## R5 — Add controlled few-shot examples

Current Summaryception defaults have many declarative rules but no complete source-to-summary demonstrations.

This is a promising experiment even without grounding.

I'd build three generic examples for each family.

### Layer 0 examples

| Example | Teaches |
|---|---|
| Mundane activity followed by a relationship breakthrough | Salience selection |
| Repeated prior events followed by one new decision | Delta extraction |
| Promise, relative deadline, and change of day | Temporal grounding |

### Promotion examples

| Example | Teaches |
|---|---|
| Three Snippets describing one evolving debt | State consolidation |
| Repeated intimacy or conflict with one lasting change | Cumulative compression |
| An old plan superseded by a new decision | Stale-state removal |

Example:

```xml
<prior>
Elias distrusted Mara after she concealed a letter.
</prior>

<passage>
Mara made breakfast and poured two cups of tea.
They discussed the weather for several minutes.
She handed Elias the original letter and admitted why she hid it.
He read it twice. "I believe you now."
</passage>
```

Expected narrative:

```xml
<narrative>
Mara surrendered the original letter and explained why she had hidden it.
Elias believed her and began to trust her again.
</narrative>
```

All examples would demonstrate the actual complete target contract, including dates when applicable.

Grounded prompts would receive grounded examples. Compact prompts would receive compact examples.

No evaluation fixture text borrowed for prompt examples.

## R6 — Reduce competing instructions

There are several concrete opportunities in the current prompts.

### A. Separate factual preservation from writing style

`src/foundation/prompt-constants.js:23` contains a substantial style-rule collection:

- Tricolons.
- Apophasis.
- Litotes.
- Melodrama.
- Anaphora.
- Personification.
- Medical terminology.
- Similes.
- Fragments.
- Genitive constructions.

These compete for model attention with factual retention, chronology, deadlines, and causal relationships.

I wouldn't remove them blindly. I'd benchmark a shorter style block against the existing block.

Proposed priority:

```text
priority:
1. factual accuracy and attribution
2. durable changes and unresolved obligations
3. chronology and causal links
4. compression limits
5. prose style
```

When constraints conflict, the model should know which one wins.

### B. Remove redundant or competing wording

The Layer 0 prompt currently contains overlapping instructions about:

- Repeated history.
- Compressing repeated actions.
- Rewording prior material.
- Keeping changes only.
- Omitting repeated beats.

Some repetition is intentional reinforcement, but we should measure whether shorter wording plus examples performs better.

### C. Clarify semantic conflicts

The current prompt says to omit:

```text
brands props clothing meals
```

But also says:

```text
if a decision, rule, resource, injury, or hook stays open,
keep its concrete detail.
```

A prop can be the only key to a locked room. A meal can be poisoned. A piece of clothing can identify a killer.

A stronger replacement would be:

```text
incidental props clothing meals -> omit.
detail that changes a decision, resource, threat, identity,
or open obligation -> retain regardless of category.
```

Similarly, the language rule simultaneously instructs the model to drop Han ideographs and retain quoted source phrases in their original script. That relationship should be explicitly resolved according to the intended language policy.

### D. Preserve metadata already available

StoneText found that we were dropping viewpoint and age even though later decisions needed them.

Here, the passage renderer currently emits:

```text
Player: ...
Assistant: ...
```

Despite having access to actual message indices.

We should test:

```text
[42] Player: ...
[43] Assistant: ...
[44] Player: ...
[45] Assistant: ...
```

Possibly actual speaker names as well, where reliable.

This could improve attribution, source grounding, and time resolution. It would need evaluation because an assistant message in roleplay can narrate multiple characters.

## R7 — Resolve the recall/output ambiguity

This is one of the more interesting findings in this repo.

Current recall leash:

```text
leash: one pass, max 20 words per line, answers only, then write.
```

Current system output contract:

```text
envelope: exactly one <narrative> block.
```

Current execution trigger:

```text
Now write the <narrative> envelope and the current_date_time line.
```

The model receives a checklist that appears to request answers, but the output validator expects the narrative to begin the response.

For reasoning models, the checklist can be handled internally.

For non-thinking models, that contract is less clear.

I would test two explicitly different recall blocks.

**Compact:**

```text
check: passage changes, attribution, chronology,
open obligations, compression.

output: narrative and scene time only.
```

**Grounded:**

```text
selection: durable passage changes only.
evidence: one short source cue per retained change.
order: source key, change type, cue, final sentence.
prior: reference only, repeated history omitted.
```

Keep the existing three-message architecture from `docs/adr/0014-three-message-request-architecture.md`.

No need to replace that architecture.

## R8 — More precise repair feedback

A concrete issue I found in `src/core/summarizer-output.js:330`:

Integrity failures currently provide feedback instructing the model to output:

```text
one <narrative> envelope followed by one current_date_time line
```

But promotion has a different output contract. It asks for the narrative without that trailer.

The integrity rejection feedback isn't family-specific there.

With multiple output strategies, repair needs to match both the family and the actual failure.

| Failure | Targeted repair |
|---|---|
| Missing envelope | Restate the selected output contract |
| Invalid grounded JSON | Regenerate valid rows using the correct schema |
| Unknown source key | Use only supplied source references |
| Excessive length | Merge lower-priority beats |
| Too short | Restore missing consequential changes |
| Incorrect date format | Restate the scene-time format |
| Promotion replay | Consolidate repeated events into outcomes |

Keep the existing retry and fallback mechanism. Improve the feedback it receives.

## R9 — Separate generation budget from memory budget

This is essential if we implement grounding.

Current default Layer 0 summary target:

**280 tokens** — `src/foundation/constants.js:422`.

Grounding generates additional tokens that should not count toward the stored summary target.

Illustrative budget, not measured:

| Component | Compact | Grounded |
|---|---:|---:|
| Final narrative | 280 | 280 |
| Grounding metadata | 0 | 180 |
| Envelope and formatting | 20 | 40 |
| Total generated | 300 | 500 |
| Stored narrative | 280 | 280 |

The correct processing order would be:

```mermaid
flowchart LR
    A[Raw generation] --> B[Parse selected schema]
    B --> C[Remove grounding]
    C --> D[Validate narrative size]
    D --> E[Store prose]
```

The provider response-length setting must allow the extra generation.

Compression validation must measure only the resulting narrative.

The usage accounting should distinguish raw generation cost from retained memory cost. Currently `src/core/request-runner.js:604` records the processed successful output, so grounding overhead could otherwise be invisible.

---

# 5. What I would not blindly port

| StoneText feature | Recommendation here |
|---|---|
| Always enable SSE | Investigate SillyTavern transport support first |
| Force `reasoning_effort: low` | Leave to provider configuration unless host support is established |
| Repeat full input | Experimental only; expensive for large chat passages |
| One row per source line | Wrong granularity for summarization |
| Same grounded schema for every layer | Different tasks need different representations |
| Native thinking + grounding everywhere | Benchmark as an ablation, not a default |
| Automatically detect by model name | Unreliable |
| Aggressively repair malformed structured data | Reject ambiguous data rather than silently corrupt memory |
| Store grounding metadata permanently | Unnecessary memory and compatibility cost |
| Introduce another LLM call for planning | Test single-pass generation first |

The existing `RECALL_REPEAT_INJECTION_TEMPLATE` is also **not** StoneText's prompt repetition technique. It repeats injected memory for the main chat model, not the summarizer's input payload.

---

# 6. How I would run the equivalent experiments here

This is probably more important than any individual prompt change.

StoneText had a golden evaluation dataset. I didn't find an equivalent live semantic summarization benchmark in Summaryception's inspected tests and documentation.

Ordinary unit tests can tell us that a response is structurally valid. They cannot tell us whether the model forgot a betrayal that happened 100 messages ago.

## 6.1. Create a golden summarization dataset

Unlike StoneText, we cannot use exact string matching. Multiple summaries can be equally correct.

Instead, annotate atomic facts and required relationships.

Example fixture:

```json
{
  "id": "debt-partial-repayment",
  "required": [
    "Mara borrowed 500 gold from Elias",
    "Mara repaid 200 gold",
    "Mara still owes 300 gold",
    "The new deadline is December 15"
  ],
  "forbidden": [
    "Mara repaid the entire debt",
    "Elias owes Mara money",
    "The original deadline remains current"
  ],
  "optional": [
    "Elias granted an extension"
  ],
  "scene_time": "2026-12-05T10"
}
```

Suggested initial corpus:

| Fixture category | Cases |
|---|---:|
| Relationship and trust changes | 8 |
| Promises, debts, deadlines | 8 |
| Prior-memory repetition | 6 |
| Speaker and action attribution | 6 |
| Relative dates and time jumps | 6 |
| Filler versus durable events | 6 |
| Contradictions and updated states | 6 |
| Multi-Snippet promotion | 8 |
| Recursive information retention | 6 |
| **Total** | **60** |

Use a mix of synthetic edge cases and approved real chat excerpts, keeping prompt examples separate from evaluation data.

## 6.2. Score actual summary quality

| Metric | What it measures |
|---|---|
| Fact recall | Required facts retained |
| Fact precision | Generated claims supported by source |
| Attribution accuracy | Correct actor, recipient and ownership |
| Causal retention | Correct cause-and-effect relationship |
| Open-thread recall | Pending obligations and unresolved stakes |
| State accuracy | Latest state supersedes obsolete state |
| Temporal accuracy | Correct dates, deadlines and scene time |
| Prior duplication | Previously summarized material repeated |
| Filler ratio | Unnecessary detail retained |
| Compression ratio | Stored narrative tokens against source |
| Format success | Valid output on first attempt |
| Repair rate | Calls requiring regeneration |
| Generation cost | Actual input and output tokens |
| Latency | Request completion time |

Use deterministic checks where possible, blinded semantic evaluation for paraphrases, and manual adjudication for ambiguous cases.

## 6.3. Run controlled ablations

I'd follow essentially the same experimental progression as StoneText.

| ID | Thinking | Prompt | Output |
|---|---|---|---|
| `s0_baseline` | Off | Current | Narrative |
| `s1_clean` | Off | Cleaned | Narrative |
| `s2_examples` | Off | Cleaned + examples | Narrative |
| `s3_ledger` | Off | Cleaned + examples | Grounded ledger |
| `s4_sentences` | Off | Cleaned + examples | Grounded sentences |
| `s5_repeat` | Off | Cleaned + repeated payload | Narrative |
| `s6_grounded_repeat` | Off | Cleaned + repeated payload | Grounded sentences |
| `s7_think_baseline` | Low | Current | Narrative |
| `s8_think_clean` | Low | Cleaned + examples | Narrative |
| `s9_think_grounded` | Low | Cleaned + examples | Grounded sentences |

Start with the same Qwen model from StoneText for comparability.

Keep temperature, source data, prior context, final narrative target, and evaluation criteria constant. Allow sufficient raw generation headroom for every schema.

Run Layer 0 and promotion separately.

## 6.4. Test recursive degradation

This is the experiment unique to Summaryception that I would insist on.

A prompt can perform well on individual summaries and still produce awful long-term memory.

```mermaid
flowchart TD
    A[Original chat] --> B1[L0 snippet 1]
    A --> B2[L0 snippet 2]
    A --> B3[L0 snippet 3]
    A --> B4[L0 snippet 4]
    B1 --> C1[L1 merge]
    B2 --> C1
    B3 --> C2[L1 merge]
    B4 --> C2
    C1 --> D[L2 merge]
    E[Original golden facts] -.-> F[Retention scoring]
    B1 -.-> F
    C1 -.-> F
    D -.-> F
```

Measure against the **original source**, not just the previous layer.

Track:

- How many critical facts survive Layer 0.
- How many survive the first promotion.
- How many survive the second promotion.
- Which false facts emerge during compression.
- Whether obligations remain accurate.
- Whether historical and current states get confused.

A hallucination introduced in Layer 0 can become established history in Layer 2. That's a more consequential failure than slightly awkward prose.

---

# 7. Proposed implementation slices

Assuming the experiments support the changes:

| Slice | Scope | Risk |
|---|---|---|
| R1 | Independent golden evaluation harness | Low |
| R2 | Prompt cleanup and generic few-shot examples | Low |
| R3 | Grounded Layer 0 schema and extraction | Medium |
| R4 | Grounded promotion schema and extraction | Medium |
| R5 | Per-route generation strategy selection | Medium |
| R6 | Strategy-aware repair and token accounting | Medium |
| R7 | Provider capability investigation | Separate |
| R8 | Recursive evaluation and default selection | Low |

I would preserve the existing:

- Chat Store format.
- Snippet format.
- Snippet Anchors.
- Ghosting behavior.
- Promotion planner.
- Memory Injection.
- Three-message request architecture.
- Configurable prompt profiles.
- Existing validation semantics for final narrative prose.

Grounding should remain a generation technique, not become a new permanent memory architecture.

---

# 8. My recommendation

I'd prioritize these five experiments:

| Priority | Experiment | Expected value |
|---|---|---|
| **P0** | Golden semantic evaluation harness | Establishes whether anything actually improves |
| **P0** | Grounded sentences for non-thinking models | Closest transfer of StoneText's strongest finding |
| **P0** | Grounded state consolidation for promotion | Targets recursive information loss |
| **P1** | Compact prompts with matching few-shot examples | Potential quality improvement without substantial generation overhead |
| **P1** | Native low thinking with compact narrative | Establishes the alternative quality ceiling |

:::important The main hypothesis
StoneText improved because the model had to identify evidence before committing to a speaker.

Summaryception could improve by making the model identify **what changed, where the evidence is, and what consequence survives** before committing each sentence to long-term memory.

The application then throws away the evidence scaffolding and keeps only the prose.
:::

My preferred candidate for the eventual production design is:

```text
Non-thinking Layer 0:
    [{k, t, c, s}] → narrative + scene time

Non-thinking promotion:
    [{k[], t, c, s}] → consolidated narrative

Thinking Layer 0:
    compact narrative + scene time

Thinking promotion:
    compact consolidated narrative
```

But I would make the final choice based on measured factual retention, recursive degradation, latency, and generation cost — exactly as we did in StoneText.

**No edits, tests, configuration changes, or live model requests performed. Awaiting your sign-off.**