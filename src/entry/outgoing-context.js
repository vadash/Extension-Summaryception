import { getActiveModelName, getChat } from '../foundation/context.js';
import { getEffectiveSettings } from '../foundation/settings.js';
import { EXTENSION_PROMPT_POSITIONS, EXTENSION_PROMPT_ROLES } from '../foundation/constants.js';
import { isGuardMaskModelSupported } from '../core/guard-mask.js';
import { expandMicroficheContent } from '../core/microfiche-transport.js';

/**
 * @typedef {object} OutgoingSlotFacts
 * @property {string} text - Last committed slot text.
 * @property {{ position: number, depth: number, scan: boolean, role: number } | null | undefined} [options] - Committed placement.
 * @property {boolean} [hasSlot] - Whether the committed copy occupies the prompt.
 * @property {string} [lastInjectionKey] - Key of the last host write.
 */
/**
 * @typedef {(pageIndex: number, region?: import('../core/microfiche-transport.js').MicroficheRegion) => ({ dataUrl: string, text: string } | undefined)} MicrofichePageReader
 */

/**
 * @typedef {object} OutgoingContextWriter
 * @property {() => OutgoingSlotFacts} [getSlotFacts] - Read-only committed slot facts.
 * @property {MicrofichePageReader} [resolveMicrofichePage] - Writer page reader.
 */

/**
 * @typedef {object} OutgoingContextOptions
 * @property {OutgoingContextWriter | null} [writer] - Shared writer.
 * @property {Partial<ExtensionSettings> | null} [settings] - Effective settings override.
 * @property {unknown} [chat] - Live chat override.
 * @property {unknown} [modelName] - Active model name override.
 * @property {MicrofichePageReader} [resolvePage] - Expansion reader override.
 */

/**
 * Build the frozen core context for one outgoing rewrite. Entry owns every
 * host read here so the core stays host-free: effective settings, the model
 * verdict behind the active model name, the chat-tail anchor, and the
 * structural slot identity. The prompt assembly and Microfiche expansion stay
 * outside; this module only matches the assembled messages.
 * @param {Array<Record<string, unknown>> | unknown} messages - Assembled prompt messages.
 * @param {OutgoingContextOptions} [options] - Writer and fact overrides; overrides keep tests host-free.
 * @returns {import('../core/outgoing-rewrite.js').OutgoingFrozenContext} Frozen context.
 */
export function buildOutgoingContext(messages, options = {}) {
    const facts = captureEntryFacts(options);
    const coreSettings = projectCoreSettings(facts.settings);
    const slot = resolveSlotIdentity(messages, facts.slotFacts, {
        resolvePage: facts.resolvePage,
        settings: facts.settings,
    });

    return Object.freeze({
        ...coreSettings,
        guardEnabled: resolveGuardVerdict(facts.settings, facts.modelName),
        chatTailAnchor: readChatTailAnchor(facts.chat),
        slot: Object.freeze(slot),
    });
}

/**
 * Capture every host-owned fact in one place so the builder stays flat.
 * @param {OutgoingContextOptions} options - Writer and overrides.
 * @returns {{ settings: Partial<ExtensionSettings>, modelName: string, chat: unknown, resolvePage: MicrofichePageReader, slotFacts: OutgoingSlotFacts | null }} Captured facts.
 */
function captureEntryFacts(options) {
    const writer = options.writer ?? null;
    return {
        settings: readSettings(options),
        modelName: readModelName(options),
        chat: readChat(options),
        resolvePage: readResolvePage(options, writer),
        slotFacts: readSlotFacts(writer),
    };
}

/**
 * Project the core-owned settings slice without verdict or anchor facts.
 * @param {Partial<ExtensionSettings>} settings - Effective settings.
 */
function projectCoreSettings(settings) {
    return {
        enabled: Boolean(settings?.enabled),
        stripChineseIdeographs: Boolean(settings?.stripChineseIdeographs),
        maskUserRoleAsAssistant: Boolean(settings?.maskUserRoleAsAssistant),
        maskUserRoleMode:
            typeof settings?.maskUserRoleMode === 'string' ? settings.maskUserRoleMode : undefined,
        guardMaskMemory: Boolean(settings?.guardMaskMemory),
        guardMaskCotMode:
            typeof settings?.guardMaskCotMode === 'string' ? settings.guardMaskCotMode : undefined,
        guardMaskCotCount:
            typeof settings?.guardMaskCotCount === 'number'
                ? settings.guardMaskCotCount
                : undefined,
    };
}

/**
 * The model gate lives here so the core never reads the host model name; the
 * supported-family match comes from the shared Guard Mask predicate.
 * @param {Partial<ExtensionSettings>} settings - Effective settings.
 * @param {string} modelName - Active model name.
 */
function resolveGuardVerdict(settings, modelName) {
    return Boolean(settings?.guardMask) && isGuardMaskModelSupported(modelName);
}

/**
 * @param {OutgoingContextOptions} options
 * @returns {Partial<ExtensionSettings>} Effective settings or an empty fallback.
 */
function readSettings(options) {
    if (options.settings !== undefined && options.settings !== null) {
        return options.settings;
    }
    try {
        return getEffectiveSettings();
    } catch {
        return {};
    }
}

/**
 * @param {OutgoingContextOptions} options
 */
function readModelName(options) {
    if (options.modelName !== undefined) {
        return String(options.modelName ?? '');
    }
    try {
        return String(getActiveModelName() ?? '');
    } catch {
        return '';
    }
}

/**
 * @param {OutgoingContextOptions} options
 */
function readChat(options) {
    if (options.chat !== undefined) {
        return options.chat;
    }
    try {
        return getChat();
    } catch {
        return null;
    }
}

/**
 * @param {OutgoingContextOptions} options
 * @param {OutgoingContextWriter | null} writer
 * @returns {MicrofichePageReader} Expansion reader.
 */
function readResolvePage(options, writer) {
    if (typeof options.resolvePage === 'function') {
        return options.resolvePage;
    }
    if (writer && typeof writer.resolveMicrofichePage === 'function') {
        return writer.resolveMicrofichePage;
    }
    return () => undefined;
}

/**
 * @param {OutgoingContextWriter | null | undefined} writer
 * @returns {OutgoingSlotFacts | null} Committed facts or null when missing.
 */
function readSlotFacts(writer) {
    try {
        const facts = writer?.getSlotFacts?.();
        if (!facts || typeof facts !== 'object') {
            return null;
        }
        return facts;
    } catch {
        return null;
    }
}

/**
 * The trailing Preset CoT window anchors on the live chat tail. The core keeps
 * the anchoring policy; entry only supplies the captured text.
 * @param {unknown} chat - Live chat array.
 */
function readChatTailAnchor(chat) {
    if (!Array.isArray(chat) || chat.length === 0) {
        return null;
    }
    const last = chat[chat.length - 1];
    const anchor = readAnchorText(last);
    const trimmed = String(anchor ?? '').trim();
    return trimmed ? String(anchor) : null;
}

/**
 * @param {unknown} last
 */
function readAnchorText(last) {
    if (!last || typeof last !== 'object') {
        return '';
    }
    const record = /** @type {{ mes?: unknown, content?: unknown }} */ (last);
    if (typeof record.mes === 'string') {
        return record.mes;
    }
    if (typeof record.content === 'string') {
        return record.content;
    }
    if (Array.isArray(record.content)) {
        const parts = /** @type {Array<unknown>} */ (record.content);
        return parts
            .map((part) => {
                if (!part || typeof part !== 'object') {
                    return '';
                }
                const entry = /** @type {{ text?: unknown }} */ (part);
                return typeof entry.text === 'string' ? entry.text : '';
            })
            .join('');
    }
    return '';
}
/**
 * Match the assembled prompt against the committed slot copy. A placed slot
 * needs one unique structural match with the committed role; zero or several
 * matches stay unresolved so the core over-masks instead of skipping the wrong
 * message. Repeated template placeholders already collapsed into the committed
 * text, so one message still counts as one logical slot.
 * @param {Array<Record<string, unknown>> | unknown} messages - Assembled prompt.
 * @param {OutgoingSlotFacts | null} slotFacts - Committed writer facts.
 * @param {{ resolvePage?: MicrofichePageReader, settings?: Partial<ExtensionSettings> }} [deps] - Expansion reader and settings.
 * @returns {import('../core/outgoing-rewrite.js').OutgoingSlotIdentity} Structural identity.
 */
function resolveSlotIdentity(messages, slotFacts, { resolvePage, settings } = {}) {
    const placement = classifyPlacement(slotFacts, settings);
    if (placement.kind !== 'ok') {
        return placement.slot;
    }
    if (!Array.isArray(messages)) {
        return unresolvedSlot('missing-prompt');
    }
    const prompt = /** @type {Array<Record<string, unknown>>} */ (messages);
    const expectedRole = roleString(placement.role);
    const reader = typeof resolvePage === 'function' ? resolvePage : () => undefined;
    const expansion = expandSlotExpectation(placement.text, reader);
    const expectedParts = expansion.kind === 'parts' ? expansion.expectedParts : null;
    const matches = collectCandidates(prompt, expectedRole, placement.text, expectedParts);
    return decideSlot(matches, placement.text, expectedParts);
}

/**
 * Settle the committed copy: disabled extensions and explicit absences (no
 * presence flag, empty text, or a macro-only placement) never occupy the
 * prompt; present text without a committed slot flag is contradictory facts.
 * @param {OutgoingSlotFacts | null} slotFacts - Committed writer facts.
 * @param {Partial<ExtensionSettings> | undefined} settings - Effective settings.
 * @returns {{ kind: 'ok', text: string, role: unknown } | { kind: 'settled', slot: import('../core/outgoing-rewrite.js').OutgoingSlotIdentity }}
 */
function classifyPlacement(slotFacts, settings) {
    if (!settings?.enabled) {
        return { kind: 'settled', slot: absentSlot() };
    }
    if (!slotFacts || typeof slotFacts !== 'object') {
        return { kind: 'settled', slot: unresolvedSlot('missing-facts') };
    }
    const text = typeof slotFacts.text === 'string' ? slotFacts.text : '';
    const position = slotFacts.options?.position;
    const explicitlyAbsent =
        slotFacts.hasSlot === false || text === '' || position === EXTENSION_PROMPT_POSITIONS.NONE;
    if (explicitlyAbsent) {
        return { kind: 'settled', slot: absentSlot() };
    }
    if (slotFacts.hasSlot !== true) {
        return { kind: 'settled', slot: unresolvedSlot('missing-facts') };
    }
    return { kind: 'ok', text, role: slotFacts.options?.role };
}

/**
 * Expand the committed text through the transport seam. Markers become an
 * image-opaque part list; anything else stays a plain string comparison.
 * @param {string} text - Committed slot text.
 * @param {MicrofichePageReader} resolvePage - Page reader.
 * @returns {{ kind: 'string' } | { kind: 'parts', expectedParts: Array<string | null> }} Expansion verdict.
 */
function expandSlotExpectation(text, resolvePage) {
    /** @type {{ swapped: number, content: Array<unknown> } | null} */
    let expanded = null;
    try {
        const result = expandMicroficheContent(text, resolvePage);
        if (isPartsExpansion(result)) {
            expanded = { swapped: result.swapped, content: result.content };
        }
    } catch {
        expanded = null;
    }
    if (!expanded) {
        return { kind: 'string' };
    }
    /** @type {Array<string | null>} */
    const expectedParts = /** @type {Array<string | null>} */ (
        /** @type {unknown} */ (
            Object.freeze(
                expanded.content.map((part) => {
                    if (!part || typeof part !== 'object') {
                        return null;
                    }
                    const entry = /** @type {{ text?: unknown }} */ (part);
                    return typeof entry.text === 'string' ? entry.text : null;
                }),
            )
        )
    );
    return { kind: 'parts', expectedParts };
}

/**
 * @param {unknown} expanded - Transport expansion result.
 * @returns {expanded is { swapped: number, content: Array<unknown> }} Whether markers resolved to a part list.
 */
function isPartsExpansion(expanded) {
    if (!expanded || typeof expanded !== 'object') {
        return false;
    }
    const record = /** @type {{ swapped?: unknown, content?: unknown }} */ (expanded);
    return (
        typeof record.swapped === 'number' && record.swapped > 0 && Array.isArray(record.content)
    );
}

/**
 * Collect every prompt message that structurally matches the slot in either
 * form: string content equal to the committed text, or a part list equal to
 * the frozen expected part text (null standing for an image part). Both forms
 * are mutually exclusive, so one pass covers both.
 * @param {Array<Record<string, unknown>>} messages - Assembled prompt.
 * @param {string} expectedRole - Committed prompt role.
 * @param {string} text - Committed string text.
 * @param {Array<string | null> | null} expectedParts - Frozen part text, or null for a string-only slot.
 * @returns {{ strings: Array<Record<string, unknown>>, parts: Array<Record<string, unknown>> }} Matches by form.
 */
function collectCandidates(messages, expectedRole, text, expectedParts) {
    const strings = [];
    const parts = [];
    for (const message of messages) {
        if (!message || typeof message !== 'object') {
            continue;
        }
        const record = /** @type {{ role?: unknown, content?: unknown }} */ (message);
        if (record.role !== expectedRole) {
            continue;
        }
        if (record.content === text) {
            strings.push(message);
            continue;
        }
        if (expectedParts === null || !Array.isArray(record.content)) {
            continue;
        }
        const content = /** @type {Array<unknown>} */ (record.content);
        if (content.length !== expectedParts.length) {
            continue;
        }
        const partsMatch = content.every((part, index) => {
            const entry = /** @type {{ text?: unknown }} */ (part);
            const partText =
                part && typeof part === 'object' && typeof entry.text === 'string'
                    ? entry.text
                    : null;
            return partText === expectedParts[index];
        });
        if (partsMatch) {
            parts.push(message);
        }
    }
    return { strings, parts };
}

/**
 * Exactly one matching form places the slot; zero matches stay no-match and
 * several or mixed matches stay ambiguous so the core over-masks instead of
 * guessing.
 * @param {{ strings: Array<Record<string, unknown>>, parts: Array<Record<string, unknown>> }} matches - Matches by form.
 * @param {string} text - Committed string text.
 * @param {Array<string | null> | null} expectedParts - Frozen expected part text.
 * @returns {import('../core/outgoing-rewrite.js').OutgoingSlotIdentity} Slot identity.
 */
function decideSlot(matches, text, expectedParts) {
    const total = matches.strings.length + matches.parts.length;
    if (total === 0) {
        return unresolvedSlot('no-match');
    }
    if (total > 1) {
        return unresolvedSlot('ambiguous');
    }
    if (matches.strings.length === 1) {
        return placedStringSlot(matches.strings[0], text);
    }
    return placedPartsSlot(matches.parts[0], /** @type {Array<string | null>} */ (expectedParts));
}

/**
 * @returns {import('../core/outgoing-rewrite.js').OutgoingSlotIdentity} Absent identity.
 */
function absentSlot() {
    return { state: 'absent', message: null, expectedText: null, expectedParts: null };
}

/**
 * @param {string} reason - Unresolved classification.
 * @returns {import('../core/outgoing-rewrite.js').OutgoingSlotIdentity} Unresolved identity.
 */
function unresolvedSlot(reason) {
    return {
        state: 'unresolved',
        message: null,
        expectedText: null,
        expectedParts: null,
        reason,
    };
}

/**
 * @param {Record<string, unknown>} message - Exact slot reference.
 * @param {string} text - Frozen string text.
 * @returns {import('../core/outgoing-rewrite.js').OutgoingSlotIdentity} Placed string identity.
 */
function placedStringSlot(message, text) {
    return { state: 'placed', message, expectedText: text, expectedParts: null };
}

/**
 * @param {Record<string, unknown>} message - Exact slot reference.
 * @param {Array<string | null>} expectedParts - Frozen expected part text.
 * @returns {import('../core/outgoing-rewrite.js').OutgoingSlotIdentity} Placed multipart identity.
 */
function placedPartsSlot(message, expectedParts) {
    return { state: 'placed', message, expectedText: null, expectedParts };
}

/**
 * @param {unknown} role - Committed numeric role.
 */
function roleString(role) {
    if (role === EXTENSION_PROMPT_ROLES.USER) {
        return 'user';
    }
    if (role === EXTENSION_PROMPT_ROLES.ASSISTANT) {
        return 'assistant';
    }
    return 'system';
}
