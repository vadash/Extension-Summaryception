import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import jQueryFactory from 'jquery';
import {
    EXTENSION_PROMPT_POSITIONS,
    EXTENSION_PROMPT_ROLES,
    MEMORY_MODE_PRESETS,
    SLIDER_LIMITS,
} from '../src/foundation/constants.js';
import { installMicroficheFonts } from '../src/core/microfiche-raster.js';
import { MICROFICHE_FONT_FILES, parseMicroficheFont } from '../src/core/microfiche-raster.js';
import { createForegroundGate } from '../src/core/foreground-gate.js';
import { initChatPersistence } from '../src/core/persist-state.js';
import { createMemoryInjectionWriter } from '../src/features/injection.js';
import { vi } from 'vitest';
import { getChatStore, saveChatStore } from '../src/foundation/chat-store.js';
import { getChat, getContext, isGeneratingFlagSet } from '../src/foundation/context.js';
import { getEffectiveSettings } from '../src/foundation/settings.js';
import { getChatIdentity } from '../src/core/summarizer-snapshot.js';
import { createPreservedMessageApproval } from '../src/core/preserved-messages.js';
import {
    installSummaryContext,
    makeSummarySettings,
    makeSummaryStore,
    makeMessages,
} from './test-context.js';
export {
    installSummaryContext,
    installSillyTavernStub,
    makeContext,
    makeSummarySettings,
    makeSummaryStore,
    makeMessage,
    makeMessages,
    makeSizedChat,
    cacheSettings,
} from './test-context.js';

/**
 * Shared test helpers for SillyTavern extension unit tests.
 * Provides a minimal stub of the SillyTavern.getContext() contract
 * so modules can be tested without the browser runtime.
 */

/**
 * Parse the bundled bitmap fonts from disk and install them for the
 * synchronous draw and normalize paths. Tests call this once per file because
 * vitest isolates each file's module graph.
 * @returns {Record<string, import('../src/core/microfiche-raster.js').MicroficheFont>} Installed fonts.
 */
export function installTestMicroficheFonts() {
    const fonts = Object.fromEntries(
        Object.entries(MICROFICHE_FONT_FILES).map(([name, file]) => [
            name,
            parseMicroficheFont(
                name,
                readFileSync(new URL(`../fonts/${file}`, import.meta.url), 'utf8'),
            ),
        ]),
    );
    installMicroficheFonts(fonts);
    return fonts;
}

/**
 * Build one Foreground Gate for a test, with recorded collaborators and an
 * injectable clock so the freeze grace window stays deterministic.
 * @param {{ now?: () => number }} [overrides]
 * @returns {{ gate: import('../src/core/foreground-gate.js').ForegroundGate, reassertInjection: import('vitest').Mock, requeue: import('vitest').Mock }}
 */
export function makeForegroundGate({ now } = {}) {
    const reassertInjection = vi.fn();
    const requeue = vi.fn();
    const gate = createForegroundGate({ reassertInjection, requeue, ...(now ? { now } : {}) });
    return { gate, reassertInjection, requeue };
}

/**
 * Initialize Chat Persistence with recorded host saves for one test.
 * @returns {{ saveChat: import('vitest').Mock, saveMetadata: import('vitest').Mock }}
 */
export function makeChatPersistence() {
    const saveChat = vi.fn(async () => {});
    const saveMetadata = vi.fn(async () => {});
    initChatPersistence({ saveChat, saveMetadata });
    return { saveChat, saveMetadata };
}

/**
 * Build one Memory Injection writer for a test, so the last-written key and
 * the committed snapshot stay isolated from other tests' instances.
 * @param {Parameters<typeof createMemoryInjectionWriter>[0]} [deps] - Injected canvas source, if the test renders pages.
 * @returns {ReturnType<typeof createMemoryInjectionWriter>}
 */
export function makeMemoryInjectionWriter(deps) {
    return createMemoryInjectionWriter(deps);
}

/**
 * Expected slot options for the shipped default placement: the host's deepest
 * chat slot, which lands after every preset block and before chat text.
 * @returns {{ position: number, depth: number, scan: boolean, role: number }}
 */
export function defaultSlotOptions() {
    return {
        position: EXTENSION_PROMPT_POSITIONS.IN_CHAT,
        depth: SLIDER_LIMITS.customMemoryDepth.MAX,
        scan: false,
        role: EXTENSION_PROMPT_ROLES.SYSTEM,
    };
}

/**
 * Read the slot options out of a recorded setExtensionPrompt call.
 * @param {import('vitest').Mock} setExtensionPrompt - Host setter mock.
 * @param {number} [callIndex] - Recorded call to read.
 * @returns {{ position: number, depth: number, scan: boolean, role: number }}
 */
export function injectedSlotOptions(setExtensionPrompt, callIndex = 0) {
    const [, , position, depth, scan, role] = setExtensionPrompt.mock.calls[callIndex];
    return { position, depth, scan, role };
}

/**
 * Build one Usage Ledger for a test, so run-scope state stays isolated from
 * other tests' instances.
 * Loaded lazily so files that never record usage keep their module graph
 * free of the summarizer stack.
 * @returns {Promise<import('../src/core/summarizer-usage.js').UsageLedger>}
 */
export async function makeUsageLedger() {
    const { createUsageLedger } = await import('../src/core/summarizer-usage.js');
    return createUsageLedger();
}

/**
 * Build one Summarizer Dispatch for a test, so live-request state stays
 * isolated from other tests' instances. Tests fake the transport
 * (`sendSummarizerRequest`) through their own `vi.mock` of
 * `src/core/connection.js`, so the real call walk runs end to end.
 * Loaded lazily so files that never build a dispatch keep their module graph
 * free of the request stack. The dispatch builds its own Usage Ledger, so
 * every test dispatch records into an isolated instance.
 * @returns {Promise<import('../src/core/summarizer-request.js').SummarizerDispatch>}
 */
export async function makeSummarizerDispatch() {
    const [{ createSummarizerDispatch }, { createUsageLedger }] = await Promise.all([
        import('../src/core/summarizer-request.js'),
        import('../src/core/summarizer-usage.js'),
    ]);
    return createSummarizerDispatch({ usage: createUsageLedger() });
}

/** Build repeated long assistant messages for budget-window tests. */
export function makeLongMessages(count, length = 3000) {
    return makeMessages(count, { mes: 'x'.repeat(length) });
}

/** Build an oldest-first raw-chat slice of long messages for frozen-raw imaging tests. */
export function makeRawChatSlice(count) {
    return Array.from(
        { length: count },
        (_value, index) => `Message ${index} ` + 'lorem ipsum dolor sit amet '.repeat(600),
    );
}

/**
 * Predict a message's token count under the default String-length test tokenizer.
 * Mirrors the "Player: "/"Assistant: " line format used by the planner modules.
 * This is the single coupling point if speaker names ever change.
 */
export function messageLineTokens(isUser, mesLength) {
    return (isUser ? 'Player: ' : 'Assistant: ').length + mesLength;
}

/** Settings preset with tight budgets for chat-window planner tests. */
export function windowSettings(overrides = {}) {
    return makeSummarySettings({
        verbatimTokenBudget: 200,
        queuedTokenBudget: 200,
        minSummaryBudget: 200,
        maxL0SourceTokens: 400,
        minSummaryTurns: 1,
        ...overrides,
    });
}

/** Settings preset that is immediately ready to summarize, per memory mode. */
export function readySettings(memoryMode) {
    return makeSummarySettings({
        memoryMode,
        atomicPartitions: MEMORY_MODE_PRESETS[memoryMode]?.atomicPartitions === true,
        verbatimTokenBudget: 100,
        queuedTokenBudget: 500,
        minSummaryBudget: 3000,
        maxL0SourceTokens: 4000,
        minSummaryTurns: 1,
    });
}

export function makeToastrMock() {
    return {
        info: vi.fn(),
        success: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
        clear: vi.fn(),
    };
}

/**
 * Build a silent notify adapter that records every structured event
 * (ADR-0019 seam). Events are flat records: `type` plus the structured payload.
 * @returns {{ events: Array<object>, transient: (event: object) => void, progress: (event: object) => object, update: (handle: unknown, event: object) => void, clear: (handle: unknown, event?: object) => void }}
 */
export function makeNotifyRecorder() {
    const events = [];
    let nextHandleId = 0;
    return {
        events,
        transient(event) {
            events.push({ type: 'transient', ...event });
        },
        progress(event) {
            const handle = { id: ++nextHandleId };
            events.push({ type: 'progress', label: event.label, total: event.total, handle });
            return handle;
        },
        update(handle, event) {
            events.push({ type: 'update', handle, processed: event.processed });
        },
        clear(handle, event) {
            events.push({ type: 'clear', handle, event });
        },
    };
}

/** Install minimal browser globals expected by entry/UI-adjacent modules. */
export function installBrowserRuntimeStub(opts = {}) {
    const toastr = makeToastrMock();
    const $ =
        opts.$ ||
        vi.fn(() => ({
            find: () => ({ text: vi.fn() }),
            length: 1,
        }));
    globalThis.toastr = toastr;
    globalThis.$ = $;
    return { toastr, $ };
}

/**
 * Install a real browser DOM with real jQuery for UI tests. The handle owns
 * every global it installs, so each test can dispose of its window without
 * leaking listeners, timers, or markup into the next test.
 * @param {{ html?: string, chat?: object[] | null }} [options] - Initial body markup and host chat rows.
 * @returns {object} Window, document, jQuery, chat fixture rows, and cleanup.
 */
export function installJQueryDom({ html = '', chat = null } = {}) {
    const window = new Window({ url: 'http://localhost/' });
    const { document } = window;
    if (html) {
        document.body.innerHTML = html;
    }
    // happy-dom accepts jQuery-only pseudos without matching them. Make native
    // matches reject these so jQuery evaluates its own selectors instead.
    const nativeMatches = window.Element.prototype.matches;
    window.Element.prototype.matches = function (selector) {
        if (/:(?:checkbox|radio)\b/.test(selector)) {
            throw new SyntaxError('Unsupported native pseudo-selector');
        }
        return nativeMatches.call(this, selector);
    };
    const $ = jQueryFactory(window);
    const installed = new Map([
        ['window', window],
        ['document', document],
        ['$', $],
        ['jQuery', $],
        ['Node', window.Node],
        ['Element', window.Element],
        ['HTMLElement', window.HTMLElement],
        ['MutationObserver', window.MutationObserver],
        ['getComputedStyle', window.getComputedStyle?.bind(window)],
    ]);
    const previous = new Map();
    for (const [key, value] of installed) {
        previous.set(key, globalThis[key]);
        globalThis[key] = value;
    }

    const messages = [];
    let $chat = null;
    if (chat) {
        $chat = $('<div id="chat"></div>').appendTo(document.body);
        chat.forEach((message, index) => {
            const $message = $('<div class="mes"></div>')
                .attr('mesid', String(index))
                .text(String(message.mes ?? ''))
                .appendTo($chat);
            const $buttons = $('<div class="extraMesButtons"></div>').appendTo($message);
            messages.push({
                $message,
                $buttons,
                rerender() {
                    $message.empty();
                    return $('<div class="extraMesButtons"></div>').appendTo($message);
                },
            });
        });
    }

    return {
        window,
        document,
        $,
        $chat,
        messages,
        cleanup() {
            for (const [key, value] of installed) {
                if (globalThis[key] !== value) {
                    continue;
                }
                const previousValue = previous.get(key);
                if (previousValue === undefined) {
                    delete globalThis[key];
                } else {
                    globalThis[key] = previousValue;
                }
            }
            window.close();
        },
    };
}

/**
 * Install a context whose Layer 0 exceeds its token quota (24 ~150-char
 * snippets vs. a 2400-token quota under the length-based test tokenizer).
 */
export function installOverflowingStore() {
    const snippets = Array.from({ length: 24 }, (_, i) => ({
        text: `[NARRATIVE]\nScene ${i}: ${'memory detail '.repeat(10)}`,
        sourceMessageIds: [`msg-${i}`],
    }));
    installSummaryContext({
        metadata: { summaryception: makeSummaryStore({ layers: [snippets] }) },
        settings: makeSummarySettings({ memoryTokenBudget: 4000 }),
    });
}

/**
 * Build one Preserved Message approval for entry tests with live runtime readers.
 * @param {object} [overrides] - Gate, Queue, and persistence overrides.
 * @returns {ReturnType<typeof createPreservedMessageApproval>} Approval transaction for one test.
 */
export function makePreservedApproval(overrides = {}) {
    const { gate: gateOverride, queue: queueOverride, ...rest } = overrides;
    const gate = gateOverride ?? { isFrozen: () => false };
    const queue = queueOverride ?? { isBusy: () => false };
    return createPreservedMessageApproval({
        getChat,
        getChatStore,
        getEffectiveSettings,
        getContext,
        getChatIdentity,
        isGenerating: isGeneratingFlagSet,
        saveChatStore,
        ...rest,
        gate,
        queue,
    });
}

/** Build a deferred promise for async coalescing tests. */
export function deferred() {
    /** @type {(value?: unknown) => void} */
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

/** Count whitespace-delimited tokens in a test-friendly way. */
export function countTokens(text) {
    const trimmed = String(text || '').trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
}
