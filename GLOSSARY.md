# Summaryception

Browser-only SillyTavern extension for recursive layered summarization. Summarized messages stay visible in chat but are hidden from model context.

## Language

**Chat Store**:
The per-chat summary store as chat metadata holds it (ADR-0002): the layers, the Ghosting ownership, the Preserved Message snapshots and handoff state, and the Mutation Epoch, with the repair a persisted store needs on read.
Code: `getChatStore` (src/foundation/chat-store.js)
_Avoid_: chat state, metadata store

**Layer**:
A container of summary snippets at one summarization depth. Layer 0 holds direct narrative summaries; deeper layers hold merged older snippets.
Code: `store.layers` (src/foundation/chat-store.js)
_Avoid_: Tier, level

**Snippet**:
One summary text unit inside a layer, owned by the store and carrying stable message-identifier provenance.
Code: `SummaryceptionSnippet` (src/foundation/chat-store.js)

**Snippet Commit**:
The single point every Snippet mutation passes through: apply the change, sync Ghosting ownership, bump the Mutation Epoch, persist. Any failing step restores the pre-commit store state.
Code: `commitSnippetMutation` (src/core/snippet-commit.js)
_Avoid_: Snippet save

**Snippet Anchor**:
The read-time prefix a Snippet carries in a prompt or a promotion input: its first and last Chat Index plus its Scene Time, written `[A-B@YYYY-MM-DDTHH]` in one form everywhere. It is the only carrier of a year and an hour; narrative prose carries a date only where a relative word resolves or the scene day changes.
Code: `formatCompactSnippetAnchor` (src/core/snippet-metadata.js)
_Avoid_: message range header, chronology header

**Chat Persistence**:
The debounced scheduler that writes the chat file and chat metadata after an extension mutation, coalescing bursts and flushing on demand. It is the one runtime instance kept as a root-initialized holder rather than a threaded dependency (ADR-0031).
Code: `persistChatState` / `flushPendingChatSave` (src/core/persist-state.js)
_Avoid_: save timer, chat save

**Promotion**:
Moving merged older snippets from a layer into the next deeper layer.
Code: `attemptPromotion` (src/core/summarizer-promotion.js)

**Promotion Plan**:
The read-model computed before each drain iteration: per-layer quotas, effective merge count, first over-limit candidate, and the Layer 0 retention-floor verdict.
Code: `buildPromotionPlan` (src/core/promotion-planner.js)

**Promotion Candidate**:
One proposed merged snippet awaiting validation; at most one section-aware repair pass.
Code: `generateValidatedPromotion` (src/core/promotion-candidate.js)

**Promotion Drain**:
The single loop that clears promotion overflow — repeated single-layer Promotions until layers fit, the retention floor refuses the candidate, the Foreground Gate blocks, or consecutive failures reach the budget. Returns a Run Outcome status and the attempt count.
Code: `drainPromotionOverflow` (src/core/summarizer-promotion.js)

**Regeneration**:
Rebuilding one Layer 0 Snippet from its source turns through a new summarizer request.
Code: `metadata.kind: 'regenerate'` (src/core/call-profile.js)
_Avoid_: Redo, re-summarize

**Ghosting**:
Hiding summarized turns from model context through the host command while keeping them visible in chat.
Ownership sync derives the desired ghosted ids from Snippet provenance across all layers plus handed-off Preserved Messages: it hides desired messages that are not covered yet and releases owned ids no longer referenced.
Code: `syncGhosting` (src/core/ghosting.js)

**Guard Mask**:
The model-gated outgoing rewrite at the main-prompt seam. ENABLED (guard toggle on plus an active model name carrying `argon`, `opus`, `sonnet`, `haiku`, `gemini`, `claude`, or `carbon`, case-insensitive) replaces each run of horizontal whitespace with one `U+2800` BRAILLE PATTERN BLANK in user and assistant message content, plus the Memory slot text when memory masking is on; DISABLED (any other model, or the toggle off) folds every `U+2800`, every echoed `U+2550` BOX DRAWINGS DOUBLE HORIZONTAL, and every legacy `$$` in that content back to one space. The model verdict comes from one shared predicate, which also drives the status line under the toggle. Mask User Role is independent: the role rewrite runs first, then the whitespace mask. Chat storage, stored memories, and the summarizer family keep normal spaces. The Dry-Run Preview re-applies it to its clone, so the preview shows the masked form.
Code: `rewriteOutgoingPrompt` (src/core/outgoing-rewrite.js); `isGuardMaskModelSupported` (src/core/guard-mask.js)
_Avoid_: $$ mode, dollar mode, JB, $$ JB

**Preset CoT**:
A user-role preset prompt carrying reasoning instructions after chat history.
_Avoid_: CoT block, chain of thought

**Guard Unmask**:
The summarizer-side rewrite that folds every `U+2800` BRAILLE PATTERN BLANK, every echoed `U+2550` BOX DRAWINGS DOUBLE HORIZONTAL, and every legacy `$$` into one `U+0020` in user and assistant message content, stored Snippet prose, and Continuity Checkpoint writes; always on regardless of the Guard Mask settings, so pasted or echoed mask characters never reach a summarizer or Auditor prompt.
Code: `buildPassageFromRangeWithStats` (src/core/chatutils.js)
_Avoid_: $$ cleanup, dollar decode

**Batch**:
The assistant turns one Layer 0 summarizer request covers. Batch ranges count assistant turns only; user messages between them belong to the request's Passage.
Code: `SummaryRoutePlan.batchTurns` (src/core/summarization-routes.js)

**Passage**:
The contiguous chat-index range of raw messages one summarizer request summarizes, including the user messages interleaved with a Batch. A Passage therefore starts one or more indices before its Batch.
Code: `passageStart` / `passageText` (src/core/layer0-run.js)

**Layer 0 Run**:
The lifecycle that turns one or more Passages into committed Layer 0 Snippets. One run owns capture, output validation, the all-or-nothing commit with rollback, and one progress settlement; a single Batch is a one-Passage run. A run whose commit the Foreground Gate defers is blocked, and a run with no Passage to cover is idle.
Code: `runLayer0` (src/core/layer0-run.js)
_Avoid_: batch job, summarization task

**Chat Index**:
A message's position in the chat array. Every range in the extension — Batch, Passage, Verbatim Window — is a chat-index range; stable identity uses Summaryception IDs (`sc_id`), never indices.
Code: `AssistantTurn.index` (src/core/chatutils.js), `sc_id` (src/foundation/message-identity.js)

**Verbatim Window**:
The recent chat range kept in model context without summarization.
Code: `verbatimBudget` / `verbatimStartIdx` (src/core/chat-window-planner.js)

**Preserved Message**:
A user or assistant message selected before summarization whose approved, regex-rendered body is kept verbatim. It stays in raw chat until a later Layer 0 commit, then appears once in Memory Injection as an anchored `<preserved>` block; edits and preset changes do not alter it, and deleting the source message or Clear removes it.
_Avoid_: grandfathered message, exempt message, pinned message

**Output Envelope**:
The `<narrative>…</narrative>` tag pair a Layer 0 or promotion response must wrap its prose in, followed only by the scene-time line. The close tag is the document-level contract: prose after it is rejectable, whatever the prose claims to be.
Code: `validateLayer0Structure` (src/core/layer0-compression.js)
_Avoid_: narrative header, [NARRATIVE] header

**Scene Time**:
The calendar day and hour a Passage ends on, as the summarizer derives it and the Snippet stores it. It resolves the relative time words of that snippet's prose and renders as the Snippet Anchor.
Code: `currentDateTime` (src/core/snippet-metadata.js)
_Avoid_: timestamp, date header

**Output Hygiene**:
The chain that turns a raw summarizer response into safe snippet text: cleanup, CN ideograph policy, integrity guard, Refusal Guard, Layer 0 size guard.
Code: `processSummarizerResponse` (src/core/summarizer-output.js)
_Avoid_: output sanitization, response post-processing

**Refusal**:
A summarizer response that declines the summarization task instead of performing it: a bare refusal, a deflection to other help, or a meta-description of the passage, regardless of whether it wears the output structure.
Code: `validateSummarizerOutputIntegrity` (src/core/summarizer-output.js)
_Avoid_: safety rejection, filtered output

**Refusal Guard**:
The deterministic Output Hygiene stage that classifies a Refusal: the Declined Marker, lexical refusal patterns, and the passage-shape signal. A classified Refusal is always a retryable rejection, never stored prose.
Code: `validateSummarizerOutputIntegrity` (src/core/summarizer-output.js)
_Avoid_: moderation, judge call

**Declined Marker**:
The `<declined>reason</declined>` tag a summarizer emits when it will not or cannot summarize, prompted as the sanctioned escape hatch. Code reads it as a confessed Refusal and retries without further analysis.
Code: `validateSummarizerOutputIntegrity` (src/core/summarizer-output.js)
_Avoid_: error marker, fail tag

**Mutation Epoch**:
A counter bumped on every summary store mutation, including Ghosting ownership. Consumers use it to detect stale derived data.
Code: `getSummaryStoreMutationEpoch` (src/foundation/chat-store.js)

**Operation Mode**:
Whether the extension is On or Off. On gates all runtime behavior: automatic cycles, manual runs, prompt injection, and the Continuity Engine. Off is the only state that disables runtime behavior, and turning Off never discards a stored configuration value.
Code: `readOperationMode` (src/foundation/operation-mode.js); stored in `uiMode` / `enabled`
_Avoid_: enabled flag, power state

**Complexity Mode**:
Which panel the settings UI shows: Easy or Advanced. Independent of Operation Mode, so the panel stays visible and editable while the extension is Off, and the selected Complexity Mode is remembered across an Off period.
Code: `configMode` (src/foundation/settings.js); panel flags from `buildEnabledContentModel` (src/entry/ui-view-models.js)
_Avoid_: view mode, UI level

**Effective Settings**:
Runtime settings with the Operation Mode Off resolved to `enabled: false`. Runtime behavior reads these, never raw settings.
Code: `getEffectiveSettings` (src/foundation/settings.js)

**Settings Normalization**:
The read-time pass that repairs a stored settings object to a legal one: memory placement and route sources, the role mask, the retention budgets, the per-route timeouts, the Continuity toggles, and the prompt profiles. It runs on a plain object with no host access and reports whether anything changed, which is what the load path persists on.
Code: `normalizeSettings` (src/foundation/settings-normalizer.js)
_Avoid_: settings repair, config validation

**Memory Mode**:
How raw chat converts into summaries. Either Balanced or Prefix Cache.
Code: `MEMORY_MODES` (src/foundation/constants.js)
_Avoid_: Append Only

**Memory Injection**:
The read model of what ships in the prompt slot: the chronology in compact-anchor form, including tagged Preserved Messages, wrapped in the injection template, with its token cost. The same module builds and measures it, so the preview and the injected prompt are the same string. The slot's prompt role is user-configurable (system, user, or assistant), so content-based slot identity must hold for every role.
Code: `buildInjection` / `measureInjection` (src/core/memory-injection.js)
_Avoid_: summary block, injection preview

**Memory Body**:
The bare, unwrapped memory text handed to the summarizer as context: full anchors, one section per layer, no injection template.
Code: `buildMemoryBody` (src/core/memory-injection.js)
_Avoid_: memory injection, chronology text

**Call Metadata**:
The resolver's input for one summarizer call: the call category plus the verbatim provenance the dispatch constructors build. Consumed once by `resolveCallProfile`; the request path never reads the call category.
Code: `SummarizerCallMetadata` (src/core/call-profile.js)
_Avoid_: Raw metadata

**Call Profile**:
The per-call policy resolved once from settings and the call category at dispatch: prompts, per-route timeouts, health bucket, connection targets, output guard flags, the frozen Easy Summarizer Context cap, the frozen CN ideograph policy, the frozen Layer 0 size band, the frozen configured output-strip patterns, and the log label, plus the call's verbatim provenance. Request-path modules consume the resolved profile and never read the call category or live settings.
Code: `resolveCallProfile` (src/core/call-profile.js)

**Connection Route**:
One named connection target a summarizer call can run on, with its own source, profile, response length, and timeout settings. The set is the Layer 0 route, the Layer 1+ merge override, the fallback route, and the Auditor's primary and fallback routes.
Code: src/foundation/connection-routes.js
_Avoid_: connection card, provider, backend

**Connection Route Catalogue**:
The one declaration of the Connection Route set: each route's setting keys, the source options it accepts, the provider sources among them, the unset default, the ordered hops each chain runs, and the panel slots its cards appear in. Settings normalization, reset preservation, the Call Profile resolver, and the settings UI derive their route facts from it.
Code: src/foundation/connection-routes.js
_Avoid_: route registry, connection config

**Route Plan**:
The plan for one summarization cycle: the selected route, readiness reason, commit mode, and the batch and partition schedule.
The new summary / deeper merge / fallback trio is the connection routes, not this.
Code: `SummaryRoutePlan` (src/core/summarization-routes.js)

**Narrative Chain**:
The Layer 0 route plus its configured fallback route, used as one failover unit. The Auditor's optional last-resort failover runs the Narrative Chain when both Auditor routes fail.
_Avoid_: narrative models, narrative summarizer chain

**Summarizer Call Walk**:
One summarizer call's single execution walk: `RequestRunner.run(request)` cycles the Connection Routes of the Narrative Chain, retries each hop, switches to the repair prompt, waits between retries and route cycles, and returns one Run Outcome. The walk holds the route-cycle failure budget and the health buckets; transport and the Usage Ledger enter as injected adapters, and retry policy stays its own submodule.
Code: `RequestRunner.run` (src/core/request-runner.js)
_Avoid_: attempt series, retry loop

**Summarizer Dispatch**:
The one owner of live summarizer requests: it runs one summarizer call through the request runner's call walk and tracks every request in flight, so Stop can abort them all and busy can see them. One instance exists, built at the composition root with the Usage Ledger, which it passes to the call walk; the Layer 0 Run, the Promotion Candidate, Regeneration, and the Continuity Audit receive its call as `dispatch` and never the instance.
Code: `createSummarizerDispatch` (src/core/summarizer-request.js)
_Avoid_: request registry, summarizer client

**Usage Ledger**:
The nested scope that records each summarizer call's token usage against the run that made it — an automatic drain, a Manual Run, a Regeneration — and reports the run's largest call when the scope ends. One instance exists, built at the composition root; the call walk passes it to each attempt, so the walk records without reaching module state.
Code: `createUsageLedger` (src/core/summarizer-usage.js)
_Avoid_: usage tracker, token accounting

**Run Outcome**:
The structured result at every run level — summarizer request, batch commit, promotion drain, auto cycle, Manual Run: `completed`, `partial`, `aborted`, `blocked`, `failed`, or `idle` (no eligible work). A summarizer request's `completed` always carries its Call Profile and means the text already passed every output check under that profile, so callers never re-validate it. `partial` marks a run that stopped short of its intended target; an abort outranks the Foreground Gate and the Gate outranks giving up. Outcomes and notify events carry data only; entry renders all user-facing notices.
Code: `SummarizationRunOutcome` / `ManualRunOutcome` (src/core/run-outcome.js)

**Log Tier**:
The fixed channel policy for console output: Info logs one line per lifecycle milestone, Debug logs state decisions, Trace logs high-frequency internals, and Warn and Error always print. Trace needs trace mode on top of debug mode.
Code: `info` / `debug` / `trace` (src/foundation/logger.js), `debugMode` / `traceMode` (src/foundation/constants.js)
_Avoid_: verbose log, console spam

**Notify Adapter**:
The display-side receiver of core notify events. Entry owns the instance and all notice text; core receives it only by argument.
Code: `NotifyAdapter` (src/core/notify.js)
_Avoid_: Notify registry

**Refresh Port**:
The one interface that syncs visible UI and prompt injection after state changes. Entry registers the effects once at the composition root; callers pick a scope: ui, full, or preview.
Code: `initRefreshPort` (src/foundation/refresh.js)
_Avoid_: UI refresher, refresh registry

**Engine Gate**:
The single gate that owns all automatic summarization work and its guards.
Code: module src/core/summarizer-engine.js

**Work Gate**:
The one gate that owns foreground summarization work: manual runs and snippet regenerations open a lease and release it when their work settles. Stop aborts every live request, sets the stop intent on all live leases, and drops queued automatic work; it never releases leases itself.
Code: `beginRun`, `stop`, `isBusy` (src/core/summarizer-queue.js)
_Avoid_: summarizing flag, busy flag

**Summarizer Queue**:
The coalescing worker that owns automatic summarization work: request, drain, and phase. One instance exists, built at the composition root with the Foreground Gate and Notify Adapter and handed to entry; automatic cycles start through request, foreground runs lease the queue through the Work Gate, and stop is the one way to end live work.
Code: `SummarizerQueue` (src/core/summarizer-queue.js)
_Avoid_: job runner, work queue

**Pause Latch**:
The persisted `autoPaused` flag. Stop and Resume transitions cross the engine seam: core aborts, latches, and kicks the resume cycle; entry maps returned statuses to notices. Automatic cycles respect it; manual runs do not.
Code: `autoPaused` (src/foundation/constants.js)

**Manual Run**:
A user-triggered summarization run through the Engine Gate, driven by one strategy: Force Summarize or Slop Breaker. Manual runs ignore the Pause Latch and enabled state.
Code: `runManual` (src/core/summarizer-engine.js)

**Foreground Gate**:
The one protocol every prompt mutation crosses. The gate owns the freeze boundary and decides whether prompt-affecting work runs now, queues until the freeze lifts, or re-runs when it lifts; re-running — an effect that reports it could not finish, a commit that reports itself stale — is the gate's job, never the caller's. Pre-freeze steps (a reroll's checkpoint drop and slot refresh) enter through the gate's `beforeFreeze` hook, not entry sequencing; the renderers render and never self-check the freeze. One instance exists, built at the composition root. The Engine Gate decides when to summarize; the Foreground Gate decides when prompt mutations are safe.
Code: `createForegroundGate` (src/core/foreground-gate.js); `beginGeneration` / `endGeneration` / `commitWhenSafe` / `runEffect` / `promptWorkGate` / `heal` / `isFrozen` / `reset`
_Avoid_: Stop guard, renderer freeze check

**Prompt Profile**:
One preset select plus prompt textarea pair, joined by a `(presetKey, settingKey)` binding. Picking a preset fills the textarea; editing the textarea flips the profile to `custom`.
Code: `bindPromptProfiles` (src/entry/ui-prompts.js); defaults reset via `resetSettingsToDefaults` (src/foundation/settings.js)
_Avoid_: prompt field, preset pair

**Prompt Grammar**:
The one dense convention every prompt Summaryception authors follows: `key: value` lines, `trigger -> replacement` for each ban, single lowercase root tags, single spaces between single-word items. Instruction prose carries no slash, plus, bare underscore, or all-caps bracket header; literals the pipeline parses keep their spelling (ADR-0032).
Code: `src/foundation/prompt-constants.js`, assembler `src/foundation/prompt-parts.js`
_Avoid_: prompt style, formatting rules

**Somatic Tally**:
A running count of repeated physical or sexual events a Snippet would otherwise carry: finish counts, durations, size comparisons. Dropped; the durable shift it proves is kept once, and only numbers the story tracks as stakes — owed debts, deadlines, pending obligations — stay.
Code: task rules in `src/foundation/prompt-constants.js`
_Avoid_: sex counter, body count, record list

**Verbatim Quote**:
A Passage phrase a Snippet carries as quoted dialogue or a source phrase in its original language and script. Transliteration or translation breaks the quote; the original script is the only kept form.
Code: language rules in `src/foundation/prompt-constants.js`
_Avoid_: transliterated quote, localized quote

**Construction Rule**:
The only style-rule shape the summarizer prompts use: a rule naming one sentence-construction family and substituting its replacement (tricolons -> pairs). Vocabulary ban lists are deliberately absent from these prompts (ADR-0034).
Code: critical rules in `src/foundation/prompt-constants.js`
_Avoid_: word list, slop list, banned vocabulary

**Formula Echo**:
Reuse of one comparative construction family across consecutive Snippets — a first-ever framing, a never-had-ever comparison, a duration record — restyling fresh facts with the same shape. Held by a per-Snippet framing cap and rewording against prior memory.
Code: task rules in `src/foundation/prompt-constants.js`
_Avoid_: parroting, slop

**Recall Block**:
The last message of a summarizer request: a per-family checklist of numbered one-line tasks the model answers before writing, then the volatile limits, then the execution trigger as its final line. It states almost no new rules; it makes the model visit the rules the system message already holds. The body is an editable Prompt Profile per family; the limits and the trigger stay automatic.
Code: `src/foundation/prompt-parts.js`; settings `layer0RecallBody` / `promotionRecallBody`
_Avoid_: chain of thought, reasoning prompt, CoT block

**View Model**:
A DOM-free plain-data model for one UI region (Context Budget bar, Trigger Gauge). Entry renders View Models; it never computes them.
Code: `buildContextBudgetViewModel` / `buildTriggerGaugeModel` (src/entry/ui-view-models.js)
_Avoid_: presenter, view helper

**Continuity Engine**:
The opt-in subsystem that tracks live roleplay state outside the main generation stream: an Auditor extracts, deterministic code applies, the result injects in-chat.
_Avoid_: sync mode, state engine

**Auditor**:
The background extraction call that reads a finished turn and emits semantic event flags for the Continuity State. It runs one settled pass over its Connection Route — no second connection, no LLM repair call — and it never does arithmetic and never writes counters.
_Avoid_: secondary model, extractor, auditor LLM

**Continuity Audit**:
The lifecycle that turns un-audited Exchanges into a committed Continuity Checkpoint: the gate, the single Auditor call, validation, the flags rulebook, the checkpoint write, and the persist that revalidates chat identity around the host save. It reads the chat, the Chat Store, and the effective settings through its arguments and its injected dependencies, and returns a Run Outcome at the summarizer-request level.
Code: `createContinuityAuditor` / `isAuditorTriggerMessage` (src/core/continuity-audit.js)
_Avoid_: audit runner, continuity job

**Parse Recovery**:
The deterministic waterfall that turns a malformed Auditor reply into a parseable Continuity State JSON before classification. Tiers run cheapest-first; structural completion outranks block extraction because completion preserves the whole draft. The tier that rescued the reply is reported to the audit log; a reply no tier rescues is a failed draft the Catch-up Window re-covers. Never applied to stored checkpoints, which are valid by construction.
Code: `recoverContinuityJson` (src/core/parse-recovery.js)
_Avoid_: json repair, output sanitization

**Continuity State**:
The bond, agenda, GM-note, and physics JSON the Continuity Engine maintains for the chat. It exists to steer the main model: the Continuity Block is its only output, and the User never reads the state outside diagnostics.
_Avoid_: roleplay state, sync state

**Continuity Checkpoint**:
The per-message copy of the Continuity State an audit commits into the audited reply's message extra. The newest assistant message carrying a checkpoint is the live Continuity State; a newer audit overwrites the payload in place. A swipe or regenerate that replaces the chat's last message drops that reply's checkpoint at generation start, so the rerolled answer is unaudited until the next audit re-covers it; a regenerate over a trailing user turn replaces nothing and keeps it.
Code: `attachCheckpoint` / `discardCheckpoint` / `removeCheckpoints` / `findLiveCheckpoint` (src/core/continuity-checkpoint.js)
_Avoid_: snapshot, state backup

**Continuity Mark**:
The indicator the extension adds to the chat view of every assistant reply whose message extra carries a Continuity Checkpoint payload. The reply holding the live checkpoint carries a second, distinct mark.
Code: `updateContinuityMarker` (src/entry/continuity-marker.js), `deriveContinuityMarks` (src/core/continuity-coverage.js)
_Avoid_: continuity badge, audit checkmark

**Live Mark**:
The second, distinct Continuity Mark on the reply holding the live Continuity Checkpoint, the newest payload message. The Live Mark implies the base Continuity Mark.
Code: `deriveContinuityMarks` (src/core/continuity-coverage.js)
_Avoid_: current checkpoint badge, anchor dot

**Continuity Coverage**:
The one read model of the chat for the Continuity Engine: the live Continuity Checkpoint, the un-audited replies after it, the Catch-up Window, the Turn Count, the staleness verdict, and the Continuity Block's prompt placement. The Auditor's lifecycle and the block injection both consume it, so coverage derives in one place instead of twice.
Code: `deriveContinuityCoverage` (src/core/continuity-coverage.js)
_Avoid_: continuity snapshot, sync read model

**Reroll Tail**:
The chat's last message while a swipe or regenerate generation is replacing it. The host excludes that message from the prompt chat, so the Continuity Block's placement counts the prompt view, which drops the tail; the stale marker keeps reading the chat view.
Code: `isRerollTail` (src/core/foreground-gate.js)
_Avoid_: swiped message, pending reply

**Continuity Block**:
The compact in-chat prompt injection rendered from the Continuity State.
_Avoid_: state block, active continuity

**Exchange**:
One user message plus its completed assistant reply. The unit the Auditor and the Catch-up Window count.
_Avoid_: message pair, turn

**Catch-up Window**:
The most recent four Exchanges a single combined Auditor call covers after missed turns. Older Exchanges stay unknown to the Continuity State; the window only bounds coverage, never `turn_count`.
_Avoid_: catch-up cap, recovery span

**Turn Count**:
The total number of Exchanges in the chat, re-derived by code from the chat at every audit. Coverage never feeds it: the Catch-up Window bounds what gets audited and the live Continuity Checkpoint anchors where coverage resumes, never the count. Ghosting never removes an Exchange from it: a reply hidden from the prompt is still an Exchange (ADR-0028).
Code: `turn_count` (src/core/continuity-state.js), `deriveTurnCount` (src/core/continuity-state.js)
_Avoid_: audited turns, covered turns

**Auditor Flags**:
The five per-pair booleans one Auditor reply carries (positive_interaction, slight, insult, betrayal, apology). All bond, sparks, grudge, and gate numbers are derived from them by code.
Code: `applyPairFlags` (src/core/continuity-state.js)
_Avoid_: sentiment scores, bond math

**Conversion**:
The modulo bookkeeping code applies to bond pairs: at every Turn Count multiple of 5 accumulated Sparks convert into Bond (Grudge dulls the gain to zero); at every multiple of 3 Grudge decays. A Conversion evaluates only on an audit whose Turn Count lands on the multiple; multiples skipped inside one Catch-up Window span do not replay.
Code: `applyPairFlags` (src/core/continuity-state.js)
_Avoid_: spark spend, bond payout

**Canonical-name Registry**:
The naming rule for Continuity State keys: copy each character's name exactly as the character card spells it (Latin spelling, never inflected prose forms); the player is always `User`, pair keys are `Name↔User`.
Code: `USER_PAIR_PATTERN` (src/core/continuity-state.js); rule text in the Auditor default prompt
_Avoid_: name normalization

**Extension Chat Data**:
Everything Summaryception writes into a chat: the Chat Store in chat metadata, the stable message identifiers, the message token cache, and the Continuity Checkpoints. Each shape is removed by the module that writes it; nothing identifies it by a key-name convention.
Code: `clearChatData` (src/core/chat-data.js)
_Avoid_: extension extras, sc_ keys

**Clear**:
The user-confirmed destructive workflow that removes all Extension Chat Data from a chat and unhides its messages, leaving the chat as if the extension had never run.
Code: `clearChatData` (src/core/chat-data.js); `#sc_clear_memory`, `/sc-clear`
_Avoid_: wipe, purge

**Frozen Page**:
A rendered microfiche image, from memory or the Raw Seal, whose pixels stay fixed until the next Mutation Epoch bump; per-generation deltas ship as a text tail, never as a re-render. A page ships image-only — its text does not also travel — and every sealed page images on seal; re-rendering every generation would break provider prefix-cache stability, and uncached input is expensive.
Code: `readPage` / `update` (src/core/microfiche-pages.js)
_Avoid_: cached image, snapshot

**Page Split**:
Microfiche page boundaries are chosen inside assistant and user messages at `.` or newline boundaries, so a message may span pages. No message ever forces page alignment.
Code: `buildMicrofichePageTexts` (src/core/microfiche-paginate.js)
_Avoid_: message-aligned pages, message boundary

**Keep Raw**:
The newest-N chat messages the Old Chat Photos plan keeps as text instead of imaging, re-selected every generation so the tail slides; a message images once newer chat pushes it out. Memory snippets always image and ignore it.
Code: `microficheKeepRaw` (src/foundation/constants.js)
_Avoid_: snippet count, text lines

**Raw Seal**:
The frozen raw-chat slice a Frozen Page renders from, taken from the Verbatim Window plus the queued span and reused verbatim until the next Mutation Epoch bump; full pages seal incrementally and only the growing tail ships as text. Sealing a new full page may break part of the provider prefix cache, a break the engine accepts when the saving warrants it; while no snippet exists there is no epoch bump, so the slice re-seals as the chat grows until the first snippet starts the per-epoch freeze.
Code: `update` / `readPage` (src/core/microfiche-pages.js)
_Avoid_: frozen tail, raw snapshot

**Old Chat Photos**:
The opt-in Microfiche region that pages the Raw Seal into images to save context; off keeps old chat as text. Its pages ship image-only, so the raw text they cover no longer travels as text.
Code: `microficheFrozenRawImages` (src/foundation/constants.js); `update` / `readPage` (src/core/microfiche-pages.js)
_Avoid_: Frozen Raw Images, frozen raw slice

**Bitmap Glyph**:
Microfiche page pixels blitted from the snapcompact bitmap fonts through the page-source canvas seam.
Code: `readPage` (src/core/microfiche-pages.js)
_Avoid_: system monospace, embedded font

**Dry-Run Preview**:
The modal capture of the expanded main-LLM prompt from a host dry-run generate: the post-`CHAT_COMPLETION_PROMPT_READY` chat array with microfiche markers expanded to image-only parts, no page text beside them, and the outgoing user-role rewrite and Guard Mask re-applied to the clone, so it shows the masked form the live request sends; rendered with inline enlargeable images.
Code: `expandMicrofichePromptChat` (src/core/microfiche-transport.js); `rewriteOutgoingPrompt` (src/core/outgoing-rewrite.js); `openDryRunPreview` (src/entry/dryrun-viewer.js)
_Avoid_: prompt inspector view, wire dump

**Memory Slot**:
The one extension prompt slot into which the host prompt manager places Memory Injection text together with its Microfiche markers; the markers are swapped for images in place there, and the slot's single string is the only place they live.
Code: `setExtensionPrompt` (src/features/injection.js)
_Avoid_: injection block, memory prompt

**Wire Order**:
The outgoing prompt sequence — chronological presets, then memories in seal order, then raw images in seal order, then raw text in chat order — which the image form never reorders.
Code: `expandMicrofichePromptChat` (src/core/microfiche-transport.js)
_Avoid_: prompt order, send order

**Image Drop**:
A gateway reply that covers none of the request's images, billed at text-only tokens; the proxy fails the turn instead of replaying imageless text.
_Avoid_: silent drop
