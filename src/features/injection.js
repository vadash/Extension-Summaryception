import {
    EXTENSION_PROMPT_POSITIONS,
    EXTENSION_PROMPT_ROLES,
    MEMORY_POSITIONS,
    MEMORY_ROLES,
    MODULE_NAME,
} from '../foundation/constants.js';
import { getChat, registerMacro, setExtensionPrompt } from '../foundation/context.js';
import { getChatStore, getSummaryStoreMutationEpoch } from '../foundation/chat-store.js';
import { getEffectiveSettings } from '../foundation/settings.js';
import { debug, isDebugEnabled, warn } from '../foundation/logger.js';
import { buildInjection } from '../core/memory-injection.js';
import { countTextTokens, formatTokenCount } from '../core/token-count.js';
import { createMicrofichePageSource } from '../core/microfiche-pages.js';

// ─── Injection via setExtensionPrompt ────────────────────────────────

const MEMORY_MACRO_NAME = 'summaryception_memory';

/**
 * @typedef {object} MemoryInjectionWriterState
 * @property {string} lastInjectionKey - Key of the last prompt written.
 * @property {string | null} activeInjectionSnapshot - Last committed slot text.
 * @property {{ position: number, depth: number, scan: boolean, role: number } | null} activeInjectionOptions - Options committed with that text.
 * @property {boolean} memoryMacroRegistered - Whether ST accepted the macro registration.
 * @property {import('../core/microfiche-pages.js').MicrofichePageSource} pageSource - Sealed Microfiche page source, which owns the Raw Seal.
 */

/**
 * Build the Memory Injection writer: one instance owns the prompt slot's
 * last-written key, its committed snapshot, and the macro registration flag.
 * The composition root constructs it once (ADR-0031). The instance holds the
 * Microfiche page source: tab memory only, sealed per Mutation Epoch, and
 * cleared on epoch or geometry drift. A chat switch clears it explicitly
 * because each chat's epoch starts at zero and can repeat the sealed one. The
 * same instance owns the slot markers for image-backed memory and frozen
 * raw-chat pages (ADR-0042); its page source seals the raw-chat slice per
 * Mutation Epoch (ADR-0040).
 * @param {{ canvasFactory?: ((width: number, height: number) => { canvas: { width: number, height: number, toDataURL: (mime?: string) => string }, ctx: { fillStyle: string, fillRect: (x: number, y: number, w: number, h: number) => void } }) | null, host?: { imageBudget?: unknown } | null }} [deps] - Injected canvas source and host image budget.
 * @returns {{
 *   update: (options?: { logMemoryStatus?: boolean }) => void,
 *   reassert: () => void,
 *   registerMacro: () => Promise<boolean>,
 *   options: (settings?: ExtensionSettings) => { position: number, depth: number, scan: boolean, role: number },
 *   resolveMicrofichePage: (pageIndex: number, region?: 'memory' | 'raw') => { dataUrl: string, text: string } | undefined,
 *   resetMicrofichePages: () => void,
 *   getSealedPlans: () => import('../core/microfiche-pages.js').MicroficheSealedPlans | null,
 *   getSlotFacts: () => { text: string, options: { position: number, depth: number, scan: boolean, role: number }, hasSlot: boolean, lastInjectionKey: string },
 * }}
 */
export function createMemoryInjectionWriter({ canvasFactory = null, host = null } = {}) {
    /** @type {MemoryInjectionWriterState} */
    const state = {
        lastInjectionKey: '',
        activeInjectionSnapshot: null,
        activeInjectionOptions: null,
        memoryMacroRegistered: false,
        pageSource: createMicrofichePageSource({ canvasFactory }),
    };

    return {
        update: (updateOptions) => updateMemoryInjection(state, updateOptions, host),
        reassert: () => reassertMemoryInjection(state),
        registerMacro: () => registerMemoryMacro(state),
        options: getMemoryInjectionOptions,
        resolveMicrofichePage: (pageIndex, region) =>
            resolveMemoryMicrofichePage(state, pageIndex, region),
        resetMicrofichePages: () => resetMemoryMicrofichePages(state),
        getSealedPlans: state.pageSource.getSealedPlans,
        getSlotFacts: () => getMemorySlotFacts(state),
    };
}

/**
 * @param {MemoryInjectionWriterState} state - Writer state.
 * @param {{ logMemoryStatus?: boolean }} [updateOptions] - Diagnostic logging options.
 * @param {{ imageBudget?: unknown } | null} host - Host image budget passed to Microfiche policy.
 * @returns {void}
 */
function updateMemoryInjection(state, { logMemoryStatus = false } = {}, host = null) {
    try {
        const store = getChatStore();
        const settings = getEffectiveSettings();
        const chat = getChat();
        const epoch = getSummaryStoreMutationEpoch(store);
        const rawTexts = state.pageSource.sealRaw({
            chat,
            store,
            settings,
            epoch,
        });
        const injection = buildInjection(store.layers, settings, host, {
            rawTexts,
            chat,
            preservedMessages: store.preservedMessages,
            sealPlans: (plans) =>
                state.pageSource.update({
                    plan: plans.microfiche,
                    rawPlan: plans.microficheRaw,
                    epoch,
                }),
        });
        const nextInjection = buildDirectInjectionText(settings, injection);
        const nextOptions = getMemoryInjectionOptions(settings);
        state.activeInjectionSnapshot = nextInjection;
        state.activeInjectionOptions = nextOptions;

        const nextKey = getInjectionKey(nextInjection, nextOptions);
        if (nextKey === state.lastInjectionKey) {
            return;
        }

        setExtensionPrompt(MODULE_NAME, nextInjection, nextOptions);
        state.lastInjectionKey = nextKey;

        if (logMemoryStatus) {
            queueMemoryStatusLog(nextInjection, store.layers);
        }
    } catch (e) {
        warn('memory injection update error:', e);
    }
}

/**
 * Read one rendered Microfiche page for the transport expansion seam.
 * Memory pages are the default region; raw markers pass `'raw'`.
 * Unrendered indexes stay undefined.
 * @param {MemoryInjectionWriterState} state - Writer state.
 * @param {number} pageIndex - Page index within the sealed region plan.
 * @param {'memory' | 'raw'} [region] - Page region; memory by default.
 * @returns {import('../core/microfiche-pages.js').MicrofichePage | undefined} Rendered page or undefined.
 */
function resolveMemoryMicrofichePage(state, pageIndex, region = 'memory') {
    try {
        return state.pageSource.readPage(pageIndex, region);
    } catch (e) {
        warn('memory injection microfiche read error:', e);
        return undefined;
    }
}

/**
 * Drop the sealed Microfiche plans, their pixels, and the Raw Seal. A chat
 * switch calls this because the next chat's epoch can equal the sealed one
 * and would otherwise reuse this chat's pages and raw slice.
 * @param {MemoryInjectionWriterState} state - Writer state.
 * @returns {void}
 */
function resetMemoryMicrofichePages(state) {
    state.pageSource.reset();
}
/**
 * Read-only view of the slot the writer last committed. The text and options
 * are the exact values passed to the host, so entry can match the live prompt
 * without re-reading settings. The existing injection key identifies the last
 * write, which keeps freshness on the committed copy. No host write happens here.
 * @param {MemoryInjectionWriterState} state - Writer state.
 * @returns {{ text: string, options: { position: number, depth: number, scan: boolean, role: number }, hasSlot: boolean, lastInjectionKey: string }} Frozen facts.
 */
function getMemorySlotFacts(state) {
    try {
        const text =
            typeof state.activeInjectionSnapshot === 'string' ? state.activeInjectionSnapshot : '';
        const baseOptions = state.activeInjectionOptions ?? getMemoryInjectionOptions();
        const options = {
            position: baseOptions.position,
            depth: baseOptions.depth,
            scan: baseOptions.scan,
            role: baseOptions.role,
        };
        const hasSlot = text !== '' && options.position !== EXTENSION_PROMPT_POSITIONS.NONE;
        return Object.freeze({
            text,
            options: Object.freeze({ ...options }),
            hasSlot,
            lastInjectionKey: state.lastInjectionKey,
        });
    } catch (e) {
        warn('memory injection slot facts error:', e);
        return Object.freeze({
            text: '',
            options: Object.freeze({
                position: EXTENSION_PROMPT_POSITIONS.NONE,
                depth: 0,
                scan: false,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            }),
            hasSlot: false,
            lastInjectionKey: '',
        });
    }
}

/**
 * Reapply the last committed injection snapshot without reading pending changes.
 * @param {MemoryInjectionWriterState} state - Writer state.
 * @returns {void}
 */
function reassertMemoryInjection(state) {
    try {
        const text = state.activeInjectionSnapshot ?? buildDirectInjectionText();
        const options = state.activeInjectionOptions ?? getMemoryInjectionOptions();
        state.activeInjectionSnapshot = text;
        state.activeInjectionOptions = options;

        setExtensionPrompt(MODULE_NAME, text, options);
        state.lastInjectionKey = getInjectionKey(text, options);
    } catch (e) {
        warn('memory injection reassert error:', e);
    }
}

/**
 * @param {MemoryInjectionWriterState} state - Writer state.
 * @returns {Promise<boolean>} Whether ST accepted the macro registration.
 */
async function registerMemoryMacro(state) {
    if (state.memoryMacroRegistered) {
        return true;
    }

    state.memoryMacroRegistered = await registerMacro(
        MEMORY_MACRO_NAME,
        () => buildEnabledMemoryText(),
        'Returns the current Summaryception memory block.',
    );
    return state.memoryMacroRegistered;
}

/**
 * @param {ExtensionSettings} [settings]
 * @returns {{ position: number, depth: number, scan: boolean, role: number }}
 */
function getMemoryInjectionOptions(settings = getEffectiveSettings()) {
    if (settings.customMemoryPosition === MEMORY_POSITIONS.MACRO_ONLY) {
        return {
            position: EXTENSION_PROMPT_POSITIONS.NONE,
            depth: 0,
            scan: false,
            role: EXTENSION_PROMPT_ROLES.SYSTEM,
        };
    }

    return {
        position: mapMemoryPosition(settings.customMemoryPosition),
        depth:
            settings.customMemoryPosition === MEMORY_POSITIONS.IN_CHAT
                ? settings.customMemoryDepth
                : 0,
        scan: false,
        role: mapMemoryRole(settings.customMemoryRole),
    };
}
/**
 * Macro-only placement serves memory through the macro, so this builds
 * text only for standard placements.
 * @param {ExtensionSettings} [settings]
 * @param {{ text: string } | null} [injection] - Already-built injection, if the caller has one.
 * @returns {string}
 */
function buildDirectInjectionText(settings = getEffectiveSettings(), injection = null) {
    if (!settings.enabled || settings.customMemoryPosition === MEMORY_POSITIONS.MACRO_ONLY) {
        return '';
    }
    return buildEnabledMemoryText(settings, injection);
}

/**
 * @param {ExtensionSettings} [settings]
 * @param {{ text: string } | null} [injection] - Already-built injection, if the caller has one.
 * @returns {string}
 */
function buildEnabledMemoryText(settings = getEffectiveSettings(), injection = null) {
    if (!settings.enabled) {
        return '';
    }
    if (injection !== null) {
        return injection.text;
    }
    const store = getChatStore();
    return buildInjection(store.layers, settings, null, {
        chat: getChat(),
        preservedMessages: store.preservedMessages,
    }).text;
}

function mapMemoryPosition(position) {
    if (position === MEMORY_POSITIONS.BEFORE_PROMPT) {
        return EXTENSION_PROMPT_POSITIONS.BEFORE_PROMPT;
    }
    if (position === MEMORY_POSITIONS.IN_CHAT) {
        return EXTENSION_PROMPT_POSITIONS.IN_CHAT;
    }
    return EXTENSION_PROMPT_POSITIONS.IN_PROMPT;
}

function mapMemoryRole(role) {
    if (role === MEMORY_ROLES.USER) {
        return EXTENSION_PROMPT_ROLES.USER;
    }
    if (role === MEMORY_ROLES.ASSISTANT) {
        return EXTENSION_PROMPT_ROLES.ASSISTANT;
    }
    return EXTENSION_PROMPT_ROLES.SYSTEM;
}

function getInjectionKey(text, options) {
    return JSON.stringify({ text, options });
}

/**
 * Queue a best-effort memory diagnostic without delaying prompt updates.
 * @param {string} text - Injection text
 * @param {unknown[]} layers - Summary memory layers
 * @returns {void}
 */
function queueMemoryStatusLog(text, layers) {
    if (!isDebugEnabled()) {
        return;
    }
    void logMemoryStatus(text, layers);
}

/**
 * @param {string} text - Injection text
 * @param {unknown[]} layers - Summary memory layers
 * @returns {Promise<void>}
 */
async function logMemoryStatus(text, layers) {
    try {
        const tokenCount = await countTextTokens(text);
        debug(
            `Memory updated: inject ${formatTokenCount(tokenCount)} tokens; ${formatLayerCounts(layers)}`,
        );
    } catch (e) {
        debug(`Memory updated: inject ? tokens; ${formatLayerCounts(layers)}`, e);
    }
}

function formatLayerCounts(layers) {
    if (!Array.isArray(layers) || layers.length === 0) {
        return 'layers L0=0';
    }

    const highestLayer = getHighestLayerIndex(layers);
    const parts = [];
    for (let i = 0; i <= highestLayer; i++) {
        const layer = layers[i];
        parts.push(`L${i}=${Array.isArray(layer) ? layer.length : 0}`);
    }
    return `layers ${parts.join(' ')}`;
}

function getHighestLayerIndex(layers) {
    for (let i = layers.length - 1; i >= 0; i--) {
        if (Array.isArray(layers[i]) && layers[i].length > 0) {
            return i;
        }
    }
    return 0;
}
