import { defaultSettings, MEMORY_MODES } from '../src/foundation/constants.js';

let nextMessageId = 0;

export function makeMessage(options = {}) {
    const {
        isUser = false,
        isSystem = false,
        isHidden = false,
        mes = 'Hello, world.',
        name = 'Assistant',
        sendDate,
    } = options;
    const scId = Object.hasOwn(options, 'scId') ? options.scId : `message-${nextMessageId++}`;
    const message = {
        sc_id: scId,
        is_user: isUser,
        is_system: isSystem,
        is_hidden: isHidden,
        mes,
        name,
        extra: {},
    };
    if (sendDate !== undefined) {
        message.send_date = sendDate;
    }
    return message;
}

export function makeMessages(count, options = {}) {
    return Array.from({ length: count }, (_value, index) => {
        const messageOptions = typeof options === 'function' ? options(index) : options;
        return makeMessage({ scId: `message-${index}`, ...messageOptions });
    });
}

/** Build alternating user/assistant chat with fixed message sizes, ending on an assistant turn. */
export function makeSizedChat(turnCount, { userLength = 100, assistantLength = 100 } = {}) {
    return Array.from({ length: Math.max(0, turnCount) * 2 }, (_value, index) =>
        makeMessage({
            isUser: index % 2 === 0,
            mes: 'x'.repeat(index % 2 === 0 ? userLength : assistantLength),
        }),
    );
}

/** Settings preset for provider prefix-cache / stale-advice tests. */
export function cacheSettings(overrides = {}) {
    return makeSummarySettings({
        memoryMode: MEMORY_MODES.PREFIX_CACHE,
        atomicPartitions: true,
        cacheTtlMinutes: 30,
        minSummaryTurns: 3,
        ...overrides,
    });
}

export function makeSummarySettings(overrides = {}) {
    return {
        enabled: true,
        uiMode: 'advanced',
        memoryMode: 'balanced',
        atomicPartitions: false,
        customMemoryPosition: defaultSettings.customMemoryPosition,
        customMemoryRole: defaultSettings.customMemoryRole,
        customMemoryDepth: defaultSettings.customMemoryDepth,
        applyRegexScripts: false,
        hideNonTextMessages: true,
        maxSummaryTurns: 5,
        minSummaryBudget: 6000,
        verbatimTokenBudget: 16000,
        queuedTokenBudget: 6000,
        memoryTokenBudget: 10000,
        snippetsPerLayer: 24,
        snippetsPerPromotion: 3,
        ...overrides,
    };
}

export function makeSummaryStore(overrides = {}) {
    return { layers: [], ghostedMessageIds: [], mutationEpoch: 0, ...overrides };
}

export function makeContext({
    chat = [],
    metadata = {},
    settings = {},
    executeSlashCommandsWithOptions = async () => {},
    saveChat,
    setExtensionPrompt = () => {},
    getTokenCountAsync,
    ...rest
} = {}) {
    const ctx = {
        chat,
        chatMetadata: metadata,
        extensionSettings: { summaryception: settings },
        name1: 'Player1',
        saveSettingsDebounced: () => {},
        saveMetadata: async () => {},
        executeSlashCommandsWithOptions,
        setExtensionPrompt,
        ...rest,
    };
    if (saveChat) ctx.saveChat = saveChat;
    if (getTokenCountAsync) ctx.getTokenCountAsync = getTokenCountAsync;
    return ctx;
}

export function installSillyTavernStub(opts = {}) {
    const ctx = makeContext(opts);
    globalThis.SillyTavern = { getContext: () => ctx };
    return ctx;
}

export function installSummaryContext(opts = {}) {
    const { chat = [], metadata, settings = {}, getTokenCountAsync, ...rest } = opts;
    return installSillyTavernStub({
        chat,
        metadata: metadata || { summaryception: makeSummaryStore() },
        settings: makeSummarySettings(settings),
        getTokenCountAsync: getTokenCountAsync || (async (text) => String(text || '').length),
        ...rest,
    });
}
