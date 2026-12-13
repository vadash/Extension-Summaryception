import { defaultSettings } from '../src/foundation/constants.js';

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
