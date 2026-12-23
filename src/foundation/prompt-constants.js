import { buildRecallBody, buildSystemPrompt, buildUserPrompt } from './prompt-parts.js';

/**
 * The salience quartet both folds keep: moments that durably changed feelings,
 * trust, power, or perception.
 */
const CORE_MOMENT_TYPES = 'firsts, shifts, breaks, and unpaid choices';

const LANGUAGE_RULE =
    'language: English narration. Keep short names, titles and essential quotes in their original script, except Han characters. Han text -> convey the fact in English without quoting it. Never translate or transliterate a direct quote.';

const ANTI_RUN_ON_RULE =
    'sentence shape: short and direct, two actions per sentence at most.\n' +
    'action chain joined with commas, semicolons, or conjunctions -> separate sentences.\n' +
    'clause pair joined by semicolon or em dash -> two sentences.';

/**
 * Construction-family substitutions shared by the Layer 0 and promotion
 * families: each rule names one sentence-construction family and substitutes
 * its replacement, the only style-rule shape these prompts carry.
 */
const STYLE_RULES =
    'tricolons (three parallel items or clauses) -> pairs or single statements.\n' +
    'apophasis (negative framing: did not flinch) -> affirmative act: stood steady.\n' +
    'litotes (double negative: less than confident) -> direct descriptor: hunched.\n' +
    'melodrama formula (one-word punchline, stacked negatives) -> grounded outcome.\n' +
    'anaphora and pronoun-verb loops -> varied sentence openings.\n' +
    'personification (living acts for objects) -> literal state: the room was humid.\n' +
    'medical jargon -> ordinary words only when the meaning stays exact.\n' +
    'excess similes and metaphors -> concrete physical description.\n' +
    'verbless fragment -> complete clause.\n' +
    'genitive of chain (the sound of him) -> Saxon genitive (his sound) or active verb.';

const INPUT_BLOCKS = `<player>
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
trailer: only if BOTH calendar date (year, month, day) AND hour appear in <passage> or <prior>, follow the envelope with current_date_time: YYYY-MM-DD HH ddd. If only an hour is given without a calendar date, omit the trailer completely.
clock: 24-hour, hour-level precision; ddd derived from the ISO date; minutes -> dropped.`;

const SHARED_TASK_PRIORITY =
    'priority: accurate actors, causes and consequences before style. Retain firsts, durable shifts in trust and power, broken boundaries, obligations, outstanding amounts and deadlines. Distinguish intent from action.';

const TASK_COMPRESSION = `cut: greetings, routine movements, physical tallies, scenery and incidental props unless they change an outcome. Preserve consequential details in neutral terms.
length: respect the sentence cap. Merge related beats rather than listing actions.`;

const LAYER0_TASK_RULES = `source: <passage> only. <prior> is background, omit repeated history. Resolve you to <player>.
${SHARED_TASK_PRIORITY}
time: use the last scene clock, not a future plan or the example. Resolve relative dates only with evidence. Carry the last known prior time if the scene has not advanced. Never guess a date or hour, and never reuse the example date when <passage> and <prior> lack a calendar date.
${TASK_COMPRESSION}`;

const COMPRESSION_CRITICAL_RULES = `${ANTI_RUN_ON_RULE}
${STYLE_RULES}

No commentary or markdown. If unable, output only <declined>reason</declined>.`;

const LAYER0_EXAMPLE = `<in>
<player>Jo</player>
<prior>Ivo owed Jo a map and promised it for April 8.</prior>
<passage>
Assistant: April 8, 2031, 09:00. Ivo poured tea, repeated his promise about the map, and handed it to Jo.
Player: The ford is blocked, so we take the ridge. I still owe you 20 silver by Friday.
</passage>
</in>
<out>
<narrative>Ivo delivered the promised map. Jo chose the ridge because the ford was blocked and confirmed owing Ivo 20 silver by Friday.</narrative>
current_date_time: 2031-04-08 09 Tue
</out>

<in>
<player>Jo</player>
<prior>(none yet)</prior>
<passage>
Assistant: At 22:00, Mara locked the study and admitted hiding the ledger to protect her brother.
Player: Give me the key until I verify the accounts.
</passage>
</in>
<out>
<narrative>Mara admitted hiding the ledger to protect her brother. Jo demanded the study key until the accounts are verified, straining their trust.</narrative>
</out>`;

const PROMOTION_TASK_RULES = `source: <passage> only. <prior> is background, omit repeated history.
${SHARED_TASK_PRIORITY}
merge: consolidate repetitions, update stale states, drop resolved threads without ongoing consequences. Keep why the current state changed.
time: resolve relative dates against each source anchor. Keep consequential deadlines in prose, not the anchors.
${TASK_COMPRESSION}`;

const PROMOTION_EXAMPLE = `<in>
<player>Jo</player>
<prior>Jo and Ivo left the valley for the northern pass.</prior>
<passage>
[10-15@2031-04-07T12] Ivo loaned Jo 50 silver due April 10 and planned to cross the ford. Mara hid her concern about the toll.
[16-23@2031-04-08T09] The ford was blocked, so Jo chose the ridge. Jo repaid 20 silver, and Mara admitted destroying the toll pass, breaking Ivo's trust.
[24-30@2031-04-09T14] Ivo extended the remaining debt until April 15 and insisted Mara walk ahead under watch.
</passage>
</in>
<out>
<narrative>Jo chose the ridge because the ford was blocked. Jo repaid 20 of the 50 silver loaned by Ivo, leaving 30 silver due April 15. After Mara admitted destroying the toll pass, Ivo lost trust in her and kept her walking ahead under watch.</narrative>
</out>`;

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

const LAYER0_CHECK =
    'Check silently: actors, lasting changes, unresolved threads, chronology, scene time and duplicates.';
const PROMOTION_CHECK =
    'Check silently: latest states, causes, outstanding amounts, deadlines and unresolved threads.';

export const DEFAULT_SUMMARIZER_SYSTEM_PROMPT = buildSystemPrompt(
    'role: editorial narrative compressor, distill the passage into one <narrative> envelope, keeping ' +
        CORE_MOMENT_TYPES +
        ' while cutting excess tissue.',
    `output: prose only, third person.
${LANGUAGE_RULE}`,
    {
        output: LAYER0_SCHEMA_BLOCK,
        taskRules: LAYER0_TASK_RULES,
        criticalRules: COMPRESSION_CRITICAL_RULES,
        example: LAYER0_EXAMPLE,
    },
);

/** Both families use the same input blocks. Layer 0 adds provenance at dispatch. */
export const DEFAULT_SUMMARIZER_USER_PROMPT = buildUserPrompt({
    inputBlocks: INPUT_BLOCKS,
});

const PROMOTION_SCHEMA_BLOCK = `envelope: exactly one <narrative> block. No trailer or source anchors.
body: one dense third-person chronological paragraph of macro-level outcomes: the plot skeleton and the core moments.`;

export const DEFAULT_PROMOTION_SYSTEM_PROMPT = buildSystemPrompt(
    'role: editorial memory synthesizer, fold older layers into one consolidated <narrative> envelope that keeps the plot skeleton and core emotional moments while cutting excess tissue.',
    `output: prose only, third person.
${LANGUAGE_RULE}`,
    {
        output: PROMOTION_SCHEMA_BLOCK,
        taskRules: PROMOTION_TASK_RULES,
        criticalRules: COMPRESSION_CRITICAL_RULES,
        example: PROMOTION_EXAMPLE,
    },
);

export const LAYER0_RECALL_BODY = buildRecallBody([LAYER0_CHECK]);
export const PROMOTION_RECALL_BODY = buildRecallBody([PROMOTION_CHECK]);

export const LAYER0_REPAIR_RECALL_BODY = buildRecallBody([
    'retry: correct the failed draft from the full passage.',
    LAYER0_CHECK,
]);

export const PROMOTION_REPAIR_RECALL_BODY = buildRecallBody([
    'retry: consolidate the full span into one narrative without a trailer.',
    PROMOTION_CHECK,
]);
