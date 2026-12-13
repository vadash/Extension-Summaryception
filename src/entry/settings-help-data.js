export const selectorFor = (id) => `label[for="${id}"]`;
export const controlFor = (id) => `#${id}`;

export const basicHelp = ({ selector, title, short, controls, controlsText, when, risk }) => ({
    selector,
    title,
    short,
    detail: `${controlsText} ${when} ${risk}`,
    controls,
});

const sliderHelp = ({ selector, title, short, meaning, higher, lower, defaultText, controls }) => ({
    selector,
    title,
    short,
    detail: `${meaning} Higher ${higher} Lower ${lower} Default ${defaultText}`,
    controls,
});

const MEMORY_MODE_HELP = Object.freeze({
    balanced: {
        title: 'Default',
        short: 'Keeps recent chat near the useful range and summarizes overflow as it arrives.',
        controlsText: 'Uses the 22k rolling verbatim window with continuous summaries.',
        when: 'Use it when prompt caching is unavailable, weak, or not worth planning around.',
        risk: 'The changing prompt may be billed at full input price on every turn.',
    },
    prefix_cache: {
        title: 'Prefix Cache',
        short: 'For normal caches that can reuse the unchanged start of a prompt even when the tail changes.',
        controlsText: 'Lets live chat grow to 32k before flushing older chat in one commit.',
        when: 'Use it when cached input is cheaper and your provider can reuse a partial prompt prefix.',
        risk: 'The prompt is larger, and a summary flush starts a new cache prefix. Normal lorebooks need no changes.',
    },
    microfiche: {
        title: 'Microfiche',
        short: 'Renders retained context as images instead of text.',
        controlsText:
            'Keeps the Prefix Cache 32k retention budgets and images memory without a toggle. Older chat can image too through Old Chat Photos.',
        when: 'Use it when the host can inline images and the geometry has curated readers.',
        risk: 'Custom geometry has no curated readers and blocks the mode instead of falling back to text.',
    },
});

const memoryModeHelp = ({ selector, controls, mode }) =>
    basicHelp({
        selector,
        controls,
        ...MEMORY_MODE_HELP[mode],
    });

const CONNECTION_GROUPS = [
    {
        key: 'layer0',
        label: 'Layer 0',
        route: 'main raw-chat summarizer route used for new Layer 0 memories and Layer 0 regeneration.',
        sourceId: 'summaryception_connection_source',
        responseLengthId: 'sc_summarizer_response_length',
        requestTimeoutId: 'sc_request_timeout',
        profileId: 'summaryception_connection_profile',
        sourceRisk: 'A weak or misconfigured route makes every new summary worse.',
        responseDefault: '0 uses the selected provider default.',
    },
    {
        key: 'merge',
        label: 'Merge',
        route: 'optional Layer 1+ promotion route used when lower memories are merged into deeper memory.',
        sourceId: 'summaryception_merge_connection_source',
        responseLengthId: 'sc_merge_summarizer_response_length',
        requestTimeoutId: 'sc_merge_request_timeout',
        profileId: 'summaryception_merge_connection_profile',
        sourceRisk: 'A mismatched merge route can rewrite stable memory in a different style.',
        responseDefault: '0 uses the selected provider default.',
    },
    {
        key: 'fallback',
        label: 'Fallback',
        route: 'backup summarizer route used only after retryable primary failures.',
        sourceId: 'summaryception_fallback_connection_source',
        responseLengthId: 'sc_fallback_summarizer_response_length',
        requestTimeoutId: 'sc_fallback_request_timeout',
        profileId: 'summaryception_fallback_connection_profile',
        sourceRisk: 'It is ignored if it matches the primary route.',
        responseDefault: '0 uses the selected provider default.',
    },
    {
        key: 'auditor',
        label: 'Auditor',
        route: 'dedicated Continuity Auditor route used for background audit calls.',
        sourceId: 'summaryception_auditor_connection_source',
        responseLengthId: 'sc_auditor_summarizer_response_length',
        requestTimeoutId: 'sc_auditor_request_timeout',
        profileId: 'summaryception_auditor_connection_profile',
        sourceRisk: 'A stalled Auditor route leaves the continuity state stale until it recovers.',
        responseDefault: '0 uses the selected provider default.',
    },
];

const CONNECTION_ENTRY_BUILDERS = [
    connectionSourceHelp,
    responseLengthHelp,
    requestTimeoutHelp,
    profileHelp,
];

export const CONNECTION_HELP_ENTRIES = CONNECTION_GROUPS.flatMap((group) =>
    CONNECTION_ENTRY_BUILDERS.map((build) => build(group)).filter(Boolean),
);

function connectionSourceHelp(group) {
    return [
        `${group.key}_source`,
        basicHelp({
            selector: selectorFor(group.sourceId),
            title: `${group.label} Source`,
            short: getConnectionSourceShort(group),
            controls: [controlFor(group.sourceId)],
            controlsText: `Controls the ${group.route}`,
            when: getConnectionSourceWhen(group),
            risk: group.sourceRisk,
        }),
    ];
}

function responseLengthHelp(group) {
    return [
        `${group.key}_response_length`,
        basicHelp({
            selector: selectorFor(group.responseLengthId),
            title: `${group.label} Response Length`,
            short: 'Maximum response length for default/profile routes.',
            controls: [controlFor(group.responseLengthId)],
            controlsText: `Controls the response length cap for the ${group.route}`,
            when: 'Use it if a provider rejects large non-streaming limits or you need shorter summaries.',
            risk: `Setting it too low can cut off summaries. ${group.responseDefault}`,
        }),
    ];
}

function requestTimeoutHelp(group) {
    return [
        `${group.key}_request_timeout`,
        basicHelp({
            selector: selectorFor(group.requestTimeoutId),
            title: `${group.label} Request Timeout`,
            short: 'Per-attempt timeout in seconds before the request is aborted and retried.',
            controls: [controlFor(group.requestTimeoutId)],
            controlsText: `Controls how long a single ${group.label} summarizer attempt waits before giving up.`,
            when: 'Raise it for slow local models that legitimately exceed the default. Lower it to fail over faster.',
            risk: 'Too low aborts valid slow responses; too high stalls the chat on a hung backend.',
        }),
    ];
}

function profileHelp(group) {
    return [
        `${group.key}_profile`,
        basicHelp({
            selector: selectorFor(group.profileId),
            title: `${group.label} Profile`,
            short: 'Saved SillyTavern connection profile for this route.',
            controls: [controlFor(group.profileId)],
            controlsText: `Controls which saved SillyTavern Connection Profile powers the ${group.route}`,
            when: 'Use it if you selected Connection Profile as the source.',
            risk: 'Profile formatting and model choice can change summary quality.',
        }),
    ];
}

function getConnectionSourceShort(group) {
    if (group.key === 'auditor') {
        return 'Dedicated route for Continuity Auditor audit calls.';
    }
    if (group.key === 'fallback') {
        return 'Backup route after retryable primary failures.';
    }
    if (group.key === 'merge') {
        return 'Optional route for deeper memory merges.';
    }
    return 'Route used for raw chat to Layer 0 summaries.';
}

function getConnectionSourceWhen(group) {
    if (group.key === 'auditor') {
        return 'Use it when the default route is not the best auditor, or when the Auditor keeps failing over.';
    }
    if (group.key === 'fallback') {
        return 'Only use it if you have a second working route. Leave it disabled otherwise.';
    }
    if (group.key === 'merge') {
        return 'Use it if deeper memory merges need a different or stronger model.';
    }
    return 'Use it when the default route is not the best summarizer.';
}

function defineHelpMap(entries) {
    const result = {};
    const seen = new Set();
    for (const [key, entry] of entries) {
        if (seen.has(key)) {
            throw new Error(`Duplicate Summaryception settings help key: ${key}`);
        }
        seen.add(key);
        result[key] = entry;
    }
    return Object.freeze(result);
}

const HELP_ENTRIES = [
    [
        'enabled',
        basicHelp({
            selector: selectorFor('sc_mode_easy'),
            title: 'Summaryception Mode',
            short: 'Choose Off, Easy, or Advanced operation.',
            controls: [
                controlFor('sc_mode_off'),
                controlFor('sc_mode_easy'),
                controlFor('sc_mode_advanced'),
            ],
            controlsText:
                'Lets you turn Summaryception off, run it with the safe Easy defaults, or open up all the Advanced settings.',
            when: 'Use it when you want this chat to keep layered memory.',
            risk: 'Off stops memory injection and background summarizing until another mode is picked.',
        }),
    ],
    [
        'apply_regex_scripts',
        basicHelp({
            selector: selectorFor('sc_apply_regex_scripts'),
            title: 'Apply Regex Scripts',
            short: 'Let summaries see text after your ST regex cleanup.',
            controls: [controlFor('sc_apply_regex_scripts')],
            controlsText:
                'Decides whether SillyTavern regex scripts run on the text before it reaches the summarizer.',
            when: 'Turn it on if your main model also sees the regex-cleaned text.',
            risk: 'Turn it off and summaries can end up remembering text your RP model never actually saw.',
        }),
    ],
    [
        'strip_chinese_ideographs',
        basicHelp({
            selector: selectorFor('sc_strip_chinese_ideographs'),
            title: 'Strip CN',
            short: 'Remove Han ideographs from summarizer replies.',
            controls: [controlFor('sc_strip_chinese_ideographs')],
            controlsText:
                'Decides whether summaries drop Han ideographs and throw out heavily contaminated replies.',
            when: 'Reach for it if your summarizer sometimes slips Chinese text into memory.',
            risk: 'Legit Chinese names and text get stripped from committed memory too.',
        }),
    ],
    [
        'guard_mask',
        basicHelp({
            selector: selectorFor('sc_guard_mask'),
            title: 'Braille Guard Mask',
            short: 'Masks whitespace runs as one U+2800 braille blank on argon, opus, sonnet, haiku, gemini, claude, and carbon models, restores spaces for anything else. Legacy $$ and echoed U+2550 input also fold. Storage and the summarizer keep normal text.',
            controls: [controlFor('sc_guard_mask')],
            controlsText:
                'Replaces each run of horizontal whitespace with one U+2800 braille blank in user and assistant chat text when the active model name carries argon, opus, sonnet, haiku, gemini, claude, or carbon, and folds the braille blank, echoed U+2550 double horizontal bars, and legacy $$ back to spaces for any other model. The mask never touches saved chat or any summarizer request.',
            when: 'Turn it on when your jailbreak expects the braille form in the main story prompt. The status line under the toggle names the active model and whether it is supported.',
            risk: 'The main request reaches the model with braille spacing, and the model may echo U+2800 or U+2550 in its reply.',
        }),
    ],
    [
        'guard_mask_memory',
        basicHelp({
            selector: selectorFor('sc_guard_mask_memory'),
            title: 'Braille Guard Mask for memory',
            short: 'Sends stored memories with the braille mask to the main story model. Needs the main toggle on. Preview shows the masked form.',
            controls: [controlFor('sc_guard_mask_memory')],
            controlsText:
                'Applies the same braille mask to the stored memory block inside the outgoing main story request, so the masked preview matches what the model receives. It does nothing while the main toggle is off, and its own setting is kept for later.',
            when: 'Turn it on when the jailbreak also needs the injected memories in masked form.',
            risk: 'The memory block reaches the model with braille spacing, which spends main model context on the mask.',
        }),
    ],
    [
        'mask_user_role_as_assistant',
        basicHelp({
            selector: selectorFor('sc_mask_user_role_as_assistant'),
            title: 'Mask User Role',
            short: "Send your turns as the AI's words so the model quits handing your character plot armor.",
            controls: [
                controlFor('sc_mask_user_role_as_assistant'),
                controlFor('sc_mask_user_role_mode'),
            ],
            controlsText:
                'This relabels your chat turns as the AI\'s own words before the request leaves, so the model quits handing your character plot armor. Chat-completion models are RLHF-trained to treat whatever sits in the user role as a real person to please and keep safe, which is why your character never truly loses. Flip your turns to the assistant role and the whole log reads like one narrator telling a story, so you become just another character who can get hurt, surprised, or told no. It only touches the outgoing request; your saved chat stays exactly as you wrote it. Works best when you roleplay in third person and edit your preset so it never says "user" or "you". The modes: marker first adds a throwaway user line at the top for APIs that demand one; no marker turns every turn into the AI (request-only, zero user messages); marker last puts that throwaway user line at the end; keep the final user block leaves your last message as user, which is handy when another extension such as Rabbit-Response-Team injects its instruction there. Role masking works independently of the Guard Mask: the role rewrite runs first and the whitespace mask runs after it, so either toggle works alone.',
            when: 'Reach for it when you want the model to stop shielding your character and just play the scene straight. It works independently of the Guard Mask: the role rewrite runs first, then any whitespace mask.',
            risk: 'providers may normalize or reject unusual role layouts or synthetic marker messages, and a no-marker request with zero user messages can be refused outright. That is exactly what the marker modes are for.',
        }),
    ],
    [
        'verbatim_token_budget',
        sliderHelp({
            selector: selectorFor('sc_verbatim_token_budget'),
            title: 'Recent Chat Budget',
            short: 'Recent raw chat kept live.',
            controls: [
                controlFor('sc_verbatim_token_budget'),
                controlFor('sc_verbatim_token_budget_val'),
            ],
            meaning:
                'Sets the recent raw-chat range kept word-for-word while older raw chat waits in the queued window.',
            higher: 'keeps more exact recent chat but uses more context.',
            lower: 'moves the recent boundary forward sooner.',
            defaultText: '22k in Balanced; mode presets may change it.',
        }),
    ],
    [
        'queued_token_budget',
        sliderHelp({
            selector: selectorFor('sc_queued_token_budget'),
            title: 'Queued Chat Budget',
            short: 'Older raw chat held for automatic summarization.',
            controls: [
                controlFor('sc_queued_token_budget'),
                controlFor('sc_queued_token_budget_val'),
            ],
            meaning:
                'Sets the queued older raw-chat range. Automatic summarization waits until Recent + Queued is full.',
            higher: 'lets more raw chat accumulate before a flush.',
            lower: 'flushes queued chat sooner after the recent window is full.',
            defaultText: '6k in Balanced; mode presets may change it.',
        }),
    ],
    [
        'memory_token_budget',
        sliderHelp({
            selector: selectorFor('sc_memory_token_budget'),
            title: 'Injected Memory Budget',
            short: 'Maximum memory block size that goes to the model.',
            controls: [
                controlFor('sc_memory_token_budget'),
                controlFor('sc_memory_token_budget_val'),
            ],
            meaning:
                'The maximum ceiling on committed Summaryception memory sent via direct injection or the macro; real usage can sit below it after compression and promotion cycles.',
            higher: 'holds more detailed memory before promotion pressure builds.',
            lower: 'promotes and compresses memory sooner, and 4k is the hard ceiling where consolidation turns aggressive.',
            defaultText: '10k.',
        }),
    ],
    [
        'advanced_model_context',
        sliderHelp({
            selector: selectorFor('sc_advanced_model_context'),
            title: 'Model Context',
            short: 'Summarizer capacity; auto-tunes batch sizes.',
            controls: [
                controlFor('sc_advanced_model_context'),
                controlFor('sc_advanced_model_context_val'),
            ],
            meaning: 'Sets the source cap and the batch trigger for Layer 0 summarizer calls.',
            higher: 'allows bigger batches on large-context models.',
            lower: 'keeps each summarizer request smaller.',
            defaultText: '48k; overrides live under Expert Tuning.',
        }),
    ],
    [
        'layer0_summary_token_target',
        sliderHelp({
            selector: selectorFor('sc_layer0_summary_token_target'),
            title: 'Narrative Target Size',
            short: 'Target size for each Layer 0 narrative section.',
            controls: [
                controlFor('sc_layer0_summary_token_target'),
                controlFor('sc_layer0_summary_token_target_val'),
            ],
            meaning:
                'The target size for the <narrative> section of a single Layer 0 summary. Auto-derived from Model context; override it here.',
            higher: 'preserves more chronological detail in each Layer 0 narrative.',
            lower: 'compresses each narrative harder and leaves more room in the memory budget.',
            defaultText: '200; auto-derived from Model context.',
        }),
    ],
    [
        'max_l0_source_tokens',
        sliderHelp({
            selector: selectorFor('sc_max_l0_source_tokens'),
            title: 'Max Source per Call',
            short: 'Hard cap on raw chat sent in one Layer 0 call.',
            controls: [
                controlFor('sc_max_l0_source_tokens'),
                controlFor('sc_max_l0_source_tokens_val'),
            ],
            meaning: 'Sets the maximum raw-chat source size sent in one Layer 0 summarizer call.',
            higher: 'allows bigger batches for models with more context.',
            lower: 'keeps each summarizer request smaller and safer.',
            defaultText: '24k; auto-derived from Model context.',
        }),
    ],
    [
        'min_summary_budget',
        sliderHelp({
            selector: selectorFor('sc_min_summary_budget'),
            title: 'Target Source per Call',
            short: 'Preferred raw-chat size for each balanced Layer 0 partition.',
            controls: [
                controlFor('sc_min_summary_budget'),
                controlFor('sc_min_summary_budget_val'),
            ],
            meaning:
                'Sets the preferred size of each balanced Layer 0 partition. Recent + Queued fullness controls automatic summarization.',
            higher: 'makes fewer, larger summarizer calls up to the source cap.',
            lower: 'creates smaller partitions and more summarizer calls.',
            defaultText: '16k; auto-derived from Model context.',
        }),
    ],
    [
        'min_summary_turns',
        sliderHelp({
            selector: selectorFor('sc_min_summary_turns'),
            title: 'Minimum Summary Turns',
            short: 'Fewest assistant turns needed before a batch can run.',
            controls: [controlFor('sc_min_summary_turns'), controlFor('sc_min_summary_turns_val')],
            meaning:
                'The minimum assistant-turn count before a budget-ready Layer 0 batch can run.',
            higher: 'waits for more conversation before summarizing.',
            lower: 'lets shorter batches get summarized.',
            defaultText: '3.',
        }),
    ],
    [
        'max_summary_turns',
        sliderHelp({
            selector: selectorFor('sc_max_summary_turns'),
            title: 'Maximum Summary Turns',
            short: 'Most assistant turns placed in one Layer 0 batch.',
            controls: [controlFor('sc_max_summary_turns'), controlFor('sc_max_summary_turns_val')],
            meaning: 'The maximum assistant-turn count in a single Layer 0 summary request.',
            higher: 'packs more chat into each summary call.',
            lower: 'keeps each summary request smaller and easier.',
            defaultText: '8.',
        }),
    ],
    [
        'cache_ttl',
        sliderHelp({
            selector: selectorFor('sc_cache_ttl'),
            title: 'Cache TTL',
            short: 'Minutes your provider keeps a cached prompt prefix alive.',
            controls: [controlFor('sc_cache_ttl'), controlFor('sc_cache_ttl_val')],
            meaning:
                'Used by Prefix Cache only. When the last turn is older than the TTL and the queue holds enough turns and at least 25% of its token budget, loading the chat suggests Force Summarize. This notice appears at most once every 24 hours in this browser, including after reloads. The next message pays full input price either way, so summarizing first avoids paying full price twice.',
            higher: 'waits longer before the early-summarize suggestion appears.',
            lower: 'suggests early summarizing sooner for short-lived caches.',
            defaultText: '30 minutes.',
        }),
    ],
    [
        'snippets_per_layer',
        sliderHelp({
            selector: selectorFor('sc_snippets_per_layer'),
            title: 'Max Memories per Layer',
            short: 'Count limit before a layer is pushed deeper.',
            controls: [
                controlFor('sc_snippets_per_layer'),
                controlFor('sc_snippets_per_layer_val'),
            ],
            meaning: 'The maximum snippets a layer should hold before promotion pressure kicks in.',
            higher: 'keeps more separate memories in each layer.',
            lower: 'merges memories down into deeper layers sooner.',
            defaultText: '24.',
        }),
    ],
    [
        'snippets_per_promotion',
        sliderHelp({
            selector: selectorFor('sc_snippets_per_promotion'),
            title: 'Snippets per Promotion',
            short: 'How many old memories are merged at once.',
            controls: [
                controlFor('sc_snippets_per_promotion'),
                controlFor('sc_snippets_per_promotion_val'),
            ],
            meaning:
                'How many of the oldest snippets get bundled together when a layer promotes memory deeper.',
            higher: 'makes fewer and larger promotion merges, which helps in 2000+ message chats.',
            lower: 'makes smaller promotion merges more often, better for shorter chats.',
            defaultText: '3.',
        }),
    ],
    [
        'memory_mode_balanced',
        memoryModeHelp({
            selector: selectorFor('sc_memory_mode_balanced'),
            controls: [controlFor('sc_memory_mode_balanced')],
            mode: 'balanced',
        }),
    ],
    [
        'memory_mode_prefix_cache',
        memoryModeHelp({
            selector: selectorFor('sc_memory_mode_prefix_cache'),
            controls: [controlFor('sc_memory_mode_prefix_cache')],
            mode: 'prefix_cache',
        }),
    ],
    [
        'memory_mode_microfiche',
        memoryModeHelp({
            selector: selectorFor('sc_memory_mode_microfiche'),
            controls: [controlFor('sc_memory_mode_microfiche')],
            mode: 'microfiche',
        }),
    ],
    [
        'microfiche_frozen_raw_images',
        basicHelp({
            selector: selectorFor('sc_microfiche_frozen_raw_images'),
            title: 'Old Chat Photos',
            short: 'Renders older chat as photos, even with no memory yet.',
            controls: [controlFor('sc_microfiche_frozen_raw_images')],
            controlsText:
                'Sends pages of the verbatim window and queued span as rendered microfiche images, oldest text first. Keep Raw leaves the newest whole messages as text, and the tail slides each turn. Image frames spend from the raw-chat token bucket.',
            when: 'Use it when the provider inlines images and older chat dominates the prompt.',
            risk: 'When the next full image would not fit, the engine runs a memory update instead. Off keeps older chat as text.',
        }),
    ],
    [
        'custom_memory_position',
        basicHelp({
            selector: selectorFor('sc_custom_memory_position'),
            title: 'Memory Position',
            short: 'Where Summaryception memory is placed in the ST prompt.',
            controls: [controlFor('sc_custom_memory_position')],
            controlsText:
                'Picks whether the combined memory block goes in directly or shows up as the {{summaryception_memory}} macro.',
            when: 'Use it when your prompt layout needs the memory in a specific spot.',
            risk: 'Memory placed too late, too early, or only inside an unused macro can get ignored by the model.',
        }),
    ],
    [
        'custom_memory_role',
        basicHelp({
            selector: selectorFor('sc_custom_memory_role'),
            title: 'Memory Role',
            short: 'Message role used when memory is injected as chat.',
            controls: [controlFor('sc_custom_memory_role')],
            controlsText: 'Sets the message role for custom memory when it is sent as chat.',
            when: 'Turn it on if a provider treats system, user, and assistant messages differently.',
            risk: 'The wrong role makes memory read like instructions, or like dialogue.',
        }),
    ],
    [
        'custom_memory_depth',
        basicHelp({
            selector: selectorFor('sc_custom_memory_depth'),
            title: 'Chat Depth',
            short: 'How far back memory is inserted when using In Chat.',
            controls: [controlFor('sc_custom_memory_depth')],
            controlsText:
                'Sets how far back from the latest turn the custom In Chat memory shows up.',
            when: 'Use it only when Memory Position is set to In Chat.',
            risk: 'A bad depth puts memory too close to or too far from the latest turn.',
        }),
    ],
    [
        'clear_memory',
        basicHelp({
            selector: controlFor('sc_clear_memory'),
            title: 'Clear Memory',
            short: 'Wipes all memory for this chat and unhides every ghosted message.',
            controls: [controlFor('sc_clear_memory')],
            controlsText:
                'This cannot be undone. To rebuild memory from scratch, run the recipe: 1. Click Clear Memory. 2. Hard-reload the page (Ctrl+F5). 3. Force Summarize with the browser console (F12) open to watch progress.',
            when: 'Use it when memory has drifted off the rails and a clean reprocess beats patching it.',
            risk: 'All summaries and stored memory for this chat are deleted and must be re-summarized from scratch.',
        }),
    ],
    ...CONNECTION_HELP_ENTRIES,
    [
        'easy_memory_mode_balanced',
        memoryModeHelp({
            selector: selectorFor('sc_easy_memory_mode_balanced'),
            controls: [controlFor('sc_easy_memory_mode_balanced')],
            mode: 'balanced',
        }),
    ],
    [
        'easy_memory_mode_prefix_cache',
        memoryModeHelp({
            selector: selectorFor('sc_easy_memory_mode_prefix_cache'),
            controls: [controlFor('sc_easy_memory_mode_prefix_cache')],
            mode: 'prefix_cache',
        }),
    ],
    [
        'easy_memory_mode_microfiche',
        memoryModeHelp({
            selector: selectorFor('sc_easy_memory_mode_microfiche'),
            controls: [controlFor('sc_easy_memory_mode_microfiche')],
            mode: 'microfiche',
        }),
    ],
    [
        'layer0_system_prompt_preset',
        basicHelp({
            selector: selectorFor('sc_summarizer_system_prompt_preset'),
            title: 'Layer 0 System Preset',
            short: 'Choose the Layer 0 system prompt source.',
            controls: [controlFor('sc_summarizer_system_prompt_preset')],
            controlsText:
                'Picks between the default Layer 0 system prompt and your own custom text.',
            when: 'Use it when you want to change the role instruction for Layer 0 summaries.',
            risk: 'Swapping system instructions can change how summaries are structured.',
        }),
    ],
    [
        'layer0_system_prompt',
        basicHelp({
            selector: selectorFor('sc_summarizer_system_prompt'),
            title: 'Layer 0 System Prompt',
            short: 'Instruction style for raw-chat summaries.',
            controls: [controlFor('sc_summarizer_system_prompt')],
            controlsText:
                'Sets the system instruction that goes out with raw chat summarization requests.',
            when: 'Turn it on if the summarizer needs a different role or a stricter output style.',
            risk: 'Too much instruction makes summaries verbose or inconsistent.',
        }),
    ],
    [
        'prompt_preset',
        basicHelp({
            selector: selectorFor('sc_prompt_preset'),
            title: 'Layer 0 User Preset',
            short: 'Choose the Layer 0 user-prompt template.',
            controls: [controlFor('sc_prompt_preset')],
            controlsText:
                'Picks between the default Layer 0 user prompt and your own custom version.',
            when: 'Use it when switching between the default narrative memory and your own custom prompt.',
            risk: 'Changing presets changes what future summaries end up keeping.',
        }),
    ],
    [
        'layer0_user_prompt',
        basicHelp({
            selector: selectorFor('sc_summarizer_user_prompt'),
            title: 'Layer 0 User Prompt',
            short: 'Template that turns raw chat into Layer 0 memory.',
            controls: [controlFor('sc_summarizer_user_prompt')],
            controlsText:
                'Sets the user prompt for raw-chat summaries; it can use the {{player_name}}, {{context_str}}, and {{story_txt}} variables.',
            when: 'Reach for it if the current preset keeps missing the facts you care about.',
            risk: 'Missing variables or a request for long output can break compact memory.',
        }),
    ],
    [
        'layer0_repair_prompt_preset',
        basicHelp({
            selector: selectorFor('sc_summarizer_repair_prompt_preset'),
            title: 'Layer 0 Repair Preset',
            short: 'Choose the Layer 0 repair prompt source.',
            controls: [controlFor('sc_summarizer_repair_prompt_preset')],
            controlsText:
                'Picks between the default and a custom repair prompt for Layer 0 validation retries.',
            when: 'Turn it on if invalid Layer 0 output needs stricter retry instructions.',
            risk: 'A weak repair prompt keeps failing output validation.',
        }),
    ],
    [
        'layer0_repair_prompt',
        basicHelp({
            selector: selectorFor('sc_summarizer_repair_prompt'),
            title: 'Layer 0 Repair Prompt',
            short: 'Template used after invalid Layer 0 output.',
            controls: [controlFor('sc_summarizer_repair_prompt')],
            controlsText:
                'Sets the user prompt for Layer 0 validation repair retries; it can use the {{player_name}}, {{context_str}}, and {{story_txt}} variables.',
            when: 'Use it if the default repair prompt is not strict enough for your summarizer.',
            risk: 'Missing section instructions can stop repair retries from succeeding.',
        }),
    ],
    [
        'injection_template',
        basicHelp({
            selector: selectorFor('sc_injection_template'),
            title: 'Injection Wrapper Template',
            short: 'Wrapper text around the combined memory block.',
            controls: [controlFor('sc_injection_template')],
            controlsText:
                'Sets the wrapper that goes around Summaryception memory, and it has to include the {{summary}} variable.',
            when: 'Reach for it if your model follows a different memory tag or framing better. You can also write {{summary}} twice so the memory block repeats near the end of the prompt, where models pay the most attention; the Recall-Repeat Sample button below the field drops in a ready-made example, and Restore Default puts the shipped wrapper back.',
            risk: 'Drop the {{summary}} variable and no memory text gets injected at all. A repeated block makes the Memory Block bar count each copy, so it can show over budget; that is display-only, because summarization triggers count every layer just once.',
        }),
    ],
    [
        'promotion_system_prompt_preset',
        basicHelp({
            selector: selectorFor('sc_promotion_system_prompt_preset'),
            title: 'Promotion System Preset',
            short: 'Choose the Layer 1+ system prompt source.',
            controls: [controlFor('sc_promotion_system_prompt_preset')],
            controlsText:
                'Picks between the default Layer 1+ system prompt and your own custom text.',
            when: 'Use it when you want to change the role instruction for deeper memory merges.',
            risk: 'Changing system instructions can affect promotion compression.',
        }),
    ],
    [
        'promotion_system_prompt',
        basicHelp({
            selector: selectorFor('sc_promotion_system_prompt'),
            title: 'Promotion System Prompt',
            short: 'Instruction style for deeper memory merges.',
            controls: [controlFor('sc_promotion_system_prompt')],
            controlsText:
                'Sets the system instruction used when Layer 1+ memories get merged together.',
            when: 'Turn it on if promoted memories need a different compression style.',
            risk: 'Bad merge instructions can erase durable facts.',
        }),
    ],
    [
        'promotion_prompt_preset',
        basicHelp({
            selector: selectorFor('sc_promotion_prompt_preset'),
            title: 'Layer 1+ User Preset',
            short: 'Choose the Layer 1+ merge user-prompt template.',
            controls: [controlFor('sc_promotion_prompt_preset')],
            controlsText:
                'Picks between the default Layer 1+ user prompt and your own custom version.',
            when: 'Use it when switching between the default promotion memory and your own custom prompt.',
            risk: 'Changing presets can change how deeper summaries preserve durable facts.',
        }),
    ],
    [
        'promotion_user_prompt',
        basicHelp({
            selector: selectorFor('sc_promotion_user_prompt'),
            title: 'Promotion User Prompt',
            short: 'Template that merges lower memory into deeper memory.',
            controls: [controlFor('sc_promotion_user_prompt')],
            controlsText:
                'Sets the user prompt for Layer 1+ promotion; it can use the {{player_name}}, {{context_str}}, and {{story_txt}} variables.',
            when: 'Reach for it if deeper memories keep too much detail or lose key state.',
            risk: 'Weak instructions create bloated or lossy meta-summaries.',
        }),
    ],
    [
        'promotion_repair_prompt_preset',
        basicHelp({
            selector: selectorFor('sc_promotion_repair_prompt_preset'),
            title: 'Layer 1+ Repair Preset',
            short: 'Choose the Layer 1+ repair prompt source.',
            controls: [controlFor('sc_promotion_repair_prompt_preset')],
            controlsText:
                'Picks between the default and a custom repair prompt for failed Layer 1+ compression.',
            when: 'Use it if promotion repair needs a different compression style.',
            risk: 'A weak repair prompt keeps promoted memories too large.',
        }),
    ],
    [
        'promotion_repair_prompt',
        basicHelp({
            selector: selectorFor('sc_promotion_repair_prompt'),
            title: 'Layer 1+ Repair Prompt',
            short: 'Template used for failed promotion compression repair.',
            controls: [controlFor('sc_promotion_repair_prompt')],
            controlsText:
                'Sets the user prompt for Layer 1+ promotion repair; it can use the {{player_name}}, {{context_str}}, and {{story_txt}} variables.',
            when: 'Turn it on if repaired promotions still keep too much detail.',
            risk: 'Bad repair instructions can erase durable continuity.',
        }),
    ],
    [
        'strip_patterns',
        basicHelp({
            selector: selectorFor('sc_strip_patterns'),
            title: 'Strip Patterns',
            short: 'Text patterns removed from summarizer responses.',
            controls: [controlFor('sc_strip_patterns')],
            controlsText:
                'Sets the one-per-line patterns that get stripped from generated summary text.',
            when: 'Use it if a summarizer keeps adding unwanted tags or thinking markers.',
            risk: 'Overbroad patterns can carve out useful memory text.',
        }),
    ],
    [
        'debug_mode',
        basicHelp({
            selector: selectorFor('sc_debug_mode'),
            title: 'Debug Mode',
            short: 'Show extra Summaryception console logs.',
            controls: [controlFor('sc_debug_mode')],
            controlsText: 'Turns verbose Summaryception diagnostic logging on or off.',
            when: 'Reach for it while troubleshooting behavior.',
            risk: 'The logs get noisy and may mention chat-derived state.',
        }),
    ],
    [
        'trace_mode',
        basicHelp({
            selector: selectorFor('sc_trace_mode'),
            title: 'Trace Mode',
            short: 'Show detailed flow logs when Debug Mode is on.',
            controls: [controlFor('sc_trace_mode')],
            controlsText: 'Turns on the most detailed Summaryception flow logging.',
            when: 'Use it only when Debug Mode is on and you need step-by-step behavior.',
            risk: 'Trace logs are very noisy.',
        }),
    ],
    [
        'prompt_input_log_mode',
        basicHelp({
            selector: selectorFor('sc_prompt_input_log_mode'),
            title: 'Log LLM Inputs',
            short: 'Print full final summarizer inputs to the console.',
            controls: [controlFor('sc_prompt_input_log_mode')],
            controlsText:
                'Decides whether the full final system and user prompt content sent to the summarizer gets logged.',
            when: 'Turn it on only when diagnosing prompt quality.',
            risk: 'The browser console may hold private chat text.',
        }),
    ],
    [
        'prompt_output_log_mode',
        basicHelp({
            selector: selectorFor('sc_prompt_output_log_mode'),
            title: 'Log LLM Outputs',
            short: 'Print cleaned summarizer replies to the console.',
            controls: [controlFor('sc_prompt_output_log_mode')],
            controlsText: 'Decides whether cleaned summarizer replies and errors get logged.',
            when: 'Use it only when diagnosing provider output or cleanup behavior.',
            risk: 'The browser console may hold private chat text.',
        }),
    ],
    [
        'continuity_state_log_mode',
        basicHelp({
            selector: selectorFor('sc_continuity_state_log_mode'),
            title: 'Log Continuity State',
            short: 'Print Continuity State audits in the F12 console.',
            controls: [controlFor('sc_continuity_state_log_mode')],
            controlsText: 'Prints every Continuity State audit in the F12 console.',
            when: 'Turn it on while checking how the Continuity State evolves.',
            risk: 'The console groups hold chat-derived state and stay on by default.',
        }),
    ],
    [
        'continuity_state_log_full_mode',
        basicHelp({
            selector: selectorFor('sc_continuity_state_log_full_mode'),
            title: 'Log Full Continuity State',
            short: 'Print the complete Continuity State JSON instead of the change summary.',
            controls: [controlFor('sc_continuity_state_log_full_mode')],
            controlsText:
                'Needs Log Continuity State on. Replaces the change summary with the full Continuity State JSON after each audit.',
            when: 'Use it when the change summary is not enough to debug the audit.',
            risk: 'The browser console may hold private chat text.',
        }),
    ],
];

/**
 * @type {Record<string, {selector: string, title: string, short: string, detail: string, controls?: string[]}>}
 */
export const SETTINGS_HELP = defineHelpMap(HELP_ENTRIES);
