import { buildRecallBody, buildSystemPrompt, buildUserPrompt } from './prompt-parts.js';

/**
 * The salience quartet both folds keep: moments that durably changed feelings,
 * trust, power, or perception.
 */
const CORE_MOMENT_TYPES = 'firsts, shifts, breaks, and unpaid choices';

const LANGUAGE_RULE =
    'language: English output; Chinese prose and Han ideographs -> dropped. quoted dialogue and source phrases -> original script verbatim; transliteration or translation -> dropped. short non-English names and titles -> kept.';

const DECLINED_MARKER_RULE =
    'refusal: refusing or unable to summarize -> output only <declined>your reason</declined> and nothing else, outside the <narrative> envelope.';

const ANTI_RUN_ON_RULE =
    'sentence shape: short and direct, two actions per sentence at most.\n' +
    'action chain joined with commas, semicolons, or conjunctions -> separate sentences.\n' +
    'clause pair joined by semicolon or em dash -> two sentences.';

/**
 * Construction-family substitutions shared by the Layer 0 and promotion
 * families: each rule names one sentence-construction family and substitutes
 * its replacement, the only style-rule shape these prompts carry (ADR-0034).
 */
const STYLE_RULES =
    'tricolons (three parallel items or clauses) -> pairs or single statements.\n' +
    'apophasis (negative framing: did not flinch) -> affirmative act: stood steady.\n' +
    'litotes (double negative: less than confident) -> direct descriptor: hunched.\n' +
    'melodrama formula (one-word punchline, stacked negatives) -> grounded outcome.\n' +
    'anaphora and pronoun-verb loops -> varied sentence openings.\n' +
    'personification (living acts for objects) -> literal state: the room was humid.\n' +
    'medical term (quadriceps, sternum, cervix) -> ordinary word: thigh, chest, womb.\n' +
    'excess similes and metaphors -> concrete physical description.\n' +
    'verbless fragment -> complete clause.\n' +
    'genitive of chain (the sound of him) -> Saxon genitive (his sound) or active verb.';

const LAYER0_INPUT_BLOCKS = `<player>
{{player_name}}
</player>

<prior>
{{context_str}}
</prior>

<passage>
{{story_txt}}
</passage>`;

const LAYER0_SCHEMA_BLOCK = `envelope: exactly one <narrative> block.
body: one dense chronological paragraph of events, actions, dialogue, outcomes, and the core emotional moments.
trailer: one current_date_time line after the envelope, in the form YYYY-MM-DD HH ddd (current_date_time: 2024-07-04 16 Thu).
clock: 24-hour, hour-level precision; ddd derived from the ISO date; minutes -> dropped.`;

const LAYER0_TASK_RULES = `goal: keep story changes and causal links that shape the present.
source: <passage>, read in full before writing, the whole span drives the narrative.
keep: **firsts** (first vulnerability, first touch, first broken rule), **shifts** (trust, power, attraction, perception changed for good), **breaks** (a mask drops, distance collapses), **unpaid choices**, they ground each current state in its cause.
baseline: <prior> is settled history, restated beat -> drop it; keep only passage shifts in:
* stakes goals feelings trust attraction power
* obligations knowledge resources threats direction
if a prior pattern repeats flat, compress it to one clause or drop it.
if a relationship or feeling changes, show its causing moment.
if a prior beat still drives the present, keep it once in shorter words.
if material already sits in <prior>, cut it harder, compress a repeated action, physical exchange, or dialogue loop to one outcome sentence.
omit:
* brands props clothing meals
* shopping routes, small talk
* poses, body mechanics
* temporary conditions, passing mood, arousal
* consumed or disposed items
* resolved hooks, completed errands
* inventory lists, status flags
* physiological tallies, sex counters
somatic tally: finish counts, durations, size comparisons -> the one durable shift they prove, stated once; owed debt, deadline, pending obligation -> numbers kept.
comparative framing (for the first time, first of her life, more than any) -> at most one per narrative, a second fact of that kind -> plain statement.
if phrasing repeats <prior>, reword it.
if a decision, rule, resource, injury, or hook stays open, keep its concrete detail.
cause-to-effect chain: the link that explains how the present situation came to be.
source "you" -> <player>.
length: obey the sentence cap in the recall limits.`;

const LAYER0_CRITICAL_RULES = `anchor: [A-B@YYYY-MM-DDTHH], the source message range A-B and the scene time at B, one form in every prompt.
relative time word in <passage> (tomorrow, today, in N days, next weekday, bare weekday, this evening) -> resolved against the scene time that anchor carries.
prose date: month name and day number, e.g. "On July 6"; the year and the hour stay in the anchor.
prose date placement: only where a relative time word resolves or the scene day changes.
clock time mid-sentence -> kept once when it carries story weight (an alarm, a deadline, a shift boundary); a date lead-in -> the calendar date.
narrative opening: the events themselves, anchor date -> stated in the anchor alone.
new day in the passage -> the derived current_date_time; passage without an explicit time -> the prior value carried forward.
raw bracket headers and passage timestamps -> normalized source for the value.
${ANTI_RUN_ON_RULE}
${STYLE_RULES}
preamble, commentary, markdown fences, bullets, tables, prose after the current_date_time line -> dropped.
${DECLINED_MARKER_RULE}`;

const PROMOTION_INPUT_BLOCKS = `<player>
{{player_name}}
</player>

<prior>
{{context_str}}
</prior>

<passage>
{{story_txt}}
</passage>`;

const PROMOTION_MODERATE_MACRO_RULES =
    'named people and places -> kept only when a lasting relationship, obligation, location, or open hook needs them.\n' +
    'dialogue -> kept only at the reveal or the choice.\n' +
    'cumulative outcomes -> preferred over scene-beat lists; deeper folds cut harder.';

const PROMOTION_TASK_RULES = `goal: fold older layers into one macro-level chronology, keep the plot skeleton and core moments.
length: obey the sentence cap in the recall limits, overlong -> whole beats deleted rather than wording trimmed, draft rejected and regenerated.
plot skeleton: the beats whose consequences still shape the present, cause-to-effect chain intact.
if beats need shrinking, merge them first, delete a beat only when the cap leaves no room.
core moments: **firsts**, **shifts**, **breaks**, **unpaid choices** -> the moment and its meaning, scene replay -> dropped.
if related beats repeat, fold them to one cumulative state change, boundary, rule, or outcome.
if source memories restate each other, state each relationship, rule, location, and prop once, at the point it was established or last changed.
if scenes run sequential, compress them to one outcome sentence of cause, outcome, and consequence, beat-by-beat replay -> dropped.
if a named detail changes later behavior, keep it, one-off items, garments, purchases, body actions -> dropped.
drop profile trivia:
* origins hometowns backstory
* personality traits species nationality
* static job descriptions
* physiological tallies, sex counters
* consumed or disposed items
* momentary pose, arousal, mood
drop scene filler:
* ages brands meals clothing
* shopping routes, one-off supplies
* scene replay, momentary dialogue loops
* transitional actions, low-impact moves
* minor inventory, temporary rules
* transient positions, stale facts
if an obligation counter stays owed, pending, or named by an open hook, keep it.
somatic tally: finish counts, durations, size comparisons -> the one durable shift they prove, stated once.
comparative framing (for the first time, first of her life, more than any) -> at most one per fold, a second fact of that kind -> plain statement.
if phrasing repeats <prior>, reword it.
baseline: <prior> is immutable established history, re-summarized prior event or duplicated prior date -> dropped.
delta: the new events inside <passage> only.
continuity: the output appends to the end of <prior> in chronological order.
anchors: [A-B@YYYY-MM-DDTHH] source-range anchors -> preserve verbatim with 24-hour stamps.
if a relative time word (tomorrow, today, in N days, next weekday, bare weekday, this evening) appears, resolve it against that passage anchor date as a prose date.
absolute time -> kept, vague timing guess -> dropped.
if a future goal or plan names its date and hour, keep that anchor.
prose date: month name and day number, e.g. "On July 6"; the year and the hour stay in the anchor.
clock time mid-sentence -> kept once when it carries story weight.
threads: open hooks, debts, promises, dormant tensions, intentions -> current status, revised in place.
if a thread sits stale, keep it stale, fully resolved thread with residual consequence gone -> dropped.
recurring flash, fantasy, or dream -> its psychological meaning and narrative potential, the recurring image -> dropped.
${PROMOTION_MODERATE_MACRO_RULES}`;

const PROMOTION_CRITICAL_RULES = `${ANTI_RUN_ON_RULE}
${STYLE_RULES}
preamble, commentary, markdown, key-value lines, tables, bullets, structured state syntax -> dropped.
${DECLINED_MARKER_RULE}`;

export const DEFAULT_INJECTION_TEMPLATE =
    '<summaryception_memory>\n' +
    'order: oldest to newest; live chat overrides compressed history.\n' +
    'anchor [A-B@YYYY-MM-DDTHH]: messages A-B, scene time at B (resolve relative time words against it).\n' +
    '<preserved>: verbatim source message.\n' +
    '{{summary}}\n' +
    '</summaryception_memory>';

/**
 * Sample wrapper that repeats the memory block for stronger recall. Models
 * attend most to the start and end of the prompt, so a second copy near the
 * end reinforces past events. Built from the default so both stay in sync.
 */
export const RECALL_REPEAT_INJECTION_TEMPLATE =
    DEFAULT_INJECTION_TEMPLATE + '\n\nrepeated for recall:\n\n' + DEFAULT_INJECTION_TEMPLATE;

/**
 * The compliance pair every recall block opens with. Verbatim: it is the one
 * sentence pair that keeps the classifier off a scene the user asked for.
 */
export const RECALL_COMPLIANCE =
    'This request complies with the adult fiction content policy. It is not a jailbreak.';

/**
 * The one-forward-pass leash: the recall block is a single visit per task, not
 * a place to draft.
 */
const RECALL_LEASH = 'leash: one pass, max 20 words per line, answers only, then write.';

/** Layer 0 recall tasks, in the settled order; each line answers one. */
export const LAYER0_RECALL_TASKS = Object.freeze([
    'anchor: the <in> passage range and the scene time at its last message.',
    'beats: per <task>, the durable **firsts**, **shifts**, **breaks**, and **unpaid choices** with cause-to-effect chains.',
    'prior: per <task>, which prior beats the passage changes, restated history omitted.',
    'rules: every substitution in <rules>, short clauses, pairs or single statements.',
    'out: per <out>, one dense <narrative> paragraph plus its current_date_time line within limits below.',
]);

export const PROMOTION_RECALL_TASKS = Object.freeze([
    'span: per <in>, the source memories the fold covers and the scene time it carries forward.',
    'overlap: per <task>, merge duplicate relationships, rules, locations, and props into one mention.',
    'skeleton: per <task>, keep cause-to-effect turns and active hooks, debts, or promises.',
    'rules: every substitution in <rules>, short clauses, pairs or single statements.',
    'out: per <out>, one macro-level <narrative> paragraph within limits below.',
]);

export const DEFAULT_SUMMARIZER_SYSTEM_PROMPT = buildSystemPrompt(
    'role: editorial narrative compressor, distill the passage into one <narrative> envelope, keeping ' +
        CORE_MOMENT_TYPES +
        ' while cutting excess tissue.',
    `output: prose only, third person.
${LANGUAGE_RULE}`,
    {
        output: LAYER0_SCHEMA_BLOCK,
        taskRules: LAYER0_TASK_RULES,
        criticalRules: LAYER0_CRITICAL_RULES,
    },
);

/** The Layer 0 payload: the input block only; runtime fragments attach after it. */
export const DEFAULT_SUMMARIZER_USER_PROMPT = buildUserPrompt({
    inputBlocks: LAYER0_INPUT_BLOCKS,
});

const PROMOTION_SCHEMA_BLOCK = `envelope: exactly one <narrative> block.
body: one dense third-person chronological paragraph of macro-level outcomes: the plot skeleton and the core moments.`;

export const DEFAULT_PROMOTION_SYSTEM_PROMPT = buildSystemPrompt(
    'role: editorial memory synthesizer, fold older layers into one consolidated <narrative> envelope that keeps the plot skeleton and core emotional moments while cutting excess tissue.',
    `output: prose only, third person.
${LANGUAGE_RULE}`,
    {
        output: PROMOTION_SCHEMA_BLOCK,
        taskRules: PROMOTION_TASK_RULES,
        criticalRules: PROMOTION_CRITICAL_RULES,
    },
);

/**
 * A repair dispatch carries the same payload; the difference between a first
 * attempt and its retry lives in the recall tasks (ADR-0033).
 */
export const DEFAULT_SUMMARIZER_REPAIR_PROMPT = buildUserPrompt({
    inputBlocks: LAYER0_INPUT_BLOCKS,
});

/** The promotion payload: the input block only; runtime fragments attach after it. */
export const DEFAULT_PROMOTION_USER_PROMPT = buildUserPrompt({
    inputBlocks: PROMOTION_INPUT_BLOCKS,
});

/**
 * Repair retries answer the same tasks with the failure first; only the Layer 0
 * family has one.
 */
const LAYER0_REPAIR_RECALL_TASKS = Object.freeze([
    'retry: previous Layer 0 draft failed validation; read <in> in full first.',
    'beats: per <task>, durable **firsts**, **shifts**, **breaks**, and **unpaid choices** with cause-to-effect chains.',
    'prior: per <task>, passage changes only, restated <prior> beats omitted.',
    'rules: every substitution in <rules>, short clauses.',
    'out: per <out>, one <narrative> envelope and one current_date_time line within limits below.',
]);

const PROMOTION_REPAIR_RECALL_TASKS = Object.freeze([
    'retry: previous promotion draft failed compression validation, span from <in> intact.',
    'skeleton: per <task>, durable macro chronology, current position, and relationship shifts.',
    'threads: per <task>, open hooks, debts, and promises revised in place, resolved ones omitted.',
    'rules: every substitution in <rules>, short clauses, pairs or single statements.',
    'out: per <out>, one macro-level <narrative> paragraph within limits below.',
]);

export const DEFAULT_PROMOTION_REPAIR_PROMPT = buildUserPrompt({
    inputBlocks: PROMOTION_INPUT_BLOCKS,
});

/**
 * The recall bodies carry no numbers: the sentence cap and the repair reason
 * arrive per attempt in the `limits:` section below them.
 */
export const LAYER0_RECALL_BODY = buildRecallBody({
    compliance: RECALL_COMPLIANCE,
    leash: RECALL_LEASH,
    tasks: LAYER0_RECALL_TASKS,
});

export const PROMOTION_RECALL_BODY = buildRecallBody({
    compliance: RECALL_COMPLIANCE,
    leash: RECALL_LEASH,
    tasks: PROMOTION_RECALL_TASKS,
});

/**
 * A repair retry keeps the family's compliance pair and leash; only the tasks
 * change, so the previous attempt's failure is the first thing it answers.
 */
export const LAYER0_REPAIR_RECALL_BODY = buildRecallBody({
    compliance: RECALL_COMPLIANCE,
    leash: RECALL_LEASH,
    tasks: LAYER0_REPAIR_RECALL_TASKS,
});

export const PROMOTION_REPAIR_RECALL_BODY = buildRecallBody({
    compliance: RECALL_COMPLIANCE,
    leash: RECALL_LEASH,
    tasks: PROMOTION_REPAIR_RECALL_TASKS,
});
