/**
 * Dry-Run Preview: capture the host's dry-run chat completion, expand the
 * Microfiche markers on a clone, run the shared outgoing rewrite on that
 * clone, and render the read-only prompt viewer (ADR-0041, ADR-0043).
 * The live payload never mutates here; the one-shot listener reads
 * `eventData.chat`, clones it, and
 * the prod `onChatCompletionPromptReady` dry-run early return stays untouched.
 */

import { TOAST_TITLE } from '../foundation/constants.js';
import {
    getEventSource,
    getEventTypes,
    getMainApi,
    getPopupApi,
    runDryRunGenerate,
} from '../foundation/context.js';
import { getEffectiveSettings } from '../foundation/settings.js';
import { refreshInjection } from '../foundation/refresh.js';
import { debug, warn } from '../foundation/logger.js';
import {
    expandMicrofichePromptChat,
    extractMicroficheMarkers,
    resolveMicroficheRegion,
} from '../core/microfiche-transport.js';
import { rewriteOutgoingPrompt } from '../core/outgoing-rewrite.js';
import { buildOutgoingContext } from './outgoing-context.js';

/** Guard against a host dry run that never emits its prompt-ready event. */
const CAPTURE_TIMEOUT_MS = 15000;

const CHAT_COMPLETION_API = 'openai';

/**
 * @typedef {object} MicrofichePageRef
 * @property {string} dataUrl - Rendered page data URL.
 * @property {string} text - Page text the marker was standing in for.
 */

/**
 * @typedef {object} ExpandedChat
 * @property {unknown[]} chat - Cloned chat with markers swapped for parts.
 * @property {number} resolvedMarkers - Marker swaps performed on the clone.
 * @property {(number | string)[]} unresolvedMarkers - Page labels whose markers survived.
 */

/**
 * @typedef {object} DryRunPromptView
 * @property {unknown[]} chat - Expanded clone with the shared outgoing rewrite applied; the clipboard payload.
 * @property {number} imageParts - Image parts present in the expanded clone.
 * @property {(number | string)[]} unresolvedMarkers - Page labels whose markers survived.
 */

/**
 * @typedef {object} DryRunViewerDeps
 * @property {import('../core/foreground-gate.js').ForegroundGate} gate - Refuses the capture while frozen.
 * @property {import('../core/summarizer-queue.js').SummarizerQueue} queue - Refuses the capture while work is live.
 * @property {(pageIndex: number, region?: import('../core/microfiche-transport.js').MicroficheRegion) => MicrofichePageRef | undefined} [resolveMicrofichePage] - Page reader; the composition root passes `writer.resolveMicrofichePage`.
 * @property {import('./outgoing-context.js').OutgoingContextWriter | null} [writer] - Shared Memory Injection writer.
 * @property {() => unknown} [warmPages] - Warms the writer's sealed pages before capture; defaults to the gated injection refresh.
 * @property {() => Promise<unknown>} [triggerDryRun] - Host dry-run generate.
 * @property {(view: DryRunPromptView) => void} [showView] - Replace the host popup, for tests.
 * @property {() => ExtensionSettings} [getSettings] - Effective settings read.
 */

/** @type {DryRunViewerDeps | null} */
let viewerDeps = null;

/**
 * Install the capture dependencies once at entry wiring. The Dry-Run Preview
 * has no independent trigger: both the slash command and the Status button
 * call the same capture path through this module.
 * @param {DryRunViewerDeps} deps - Gate, queue, page reader, and optional seams.
 */
export function initDryRunViewer(deps) {
    viewerDeps = { warmPages: () => refreshInjection(), ...deps };
}

/**
 * Deep-clone the captured chat so nothing downstream can touch the host payload.
 * @param {unknown[]} chat - Captured chat array.
 */
function cloneChat(chat) {
    if (typeof globalThis.structuredClone === 'function') {
        return globalThis.structuredClone(chat);
    }
    return JSON.parse(JSON.stringify(chat));
}

/**
 * Every text fragment a message's content carries, in order.
 * @param {unknown} content - Message content.
 */
function contentTexts(content) {
    if (typeof content === 'string') {
        return [content];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const texts = [];
    for (const part of content) {
        if (part && typeof part === 'object' && typeof part.text === 'string') {
            texts.push(part.text);
        }
    }
    return texts;
}

/**
 * Marker page labels that survived expansion, so the viewer can flag them
 * while leaving the literal marker text in place. Raw labels carry the `:raw`
 * suffix because raw page 0 and memory page 0 are different pages.
 * @param {unknown[]} chat - Expanded chat.
 */
function collectUnresolvedMarkers(chat) {
    const found = new Set();
    /** @type {(number | string)[]} */
    const labels = [];
    for (const message of chat) {
        if (!message || typeof message !== 'object') {
            continue;
        }
        for (const text of contentTexts(/** @type {{ content?: unknown }} */ (message).content)) {
            for (const marker of extractMicroficheMarkers(text)) {
                const suffix = resolveMicroficheRegion(marker.region).suffix;
                const label = suffix ? `${marker.pageIndex}${suffix}` : marker.pageIndex;
                if (!found.has(label)) {
                    found.add(label);
                    labels.push(label);
                }
            }
        }
    }
    return labels;
}

/**
 * Clone the captured chat and expand its markers on the clone only.
 * @param {unknown[]} chat - Chat array the host dry run produced.
 * @param {(pageIndex: number, region?: import('../core/microfiche-transport.js').MicroficheRegion) => MicrofichePageRef | undefined} resolvePage - Writer page reader.
 * @returns {ExpandedChat} Expanded clone and marker bookkeeping.
 */
export function expandCapturedChat(chat, resolvePage) {
    const clone = cloneChat(chat);
    let resolvedMarkers = 0;
    try {
        resolvedMarkers = expandMicrofichePromptChat(
            /** @type {Record<string, unknown>[]} */ (clone),
            resolvePage,
        );
    } catch (e) {
        warn('Dry-Run Preview expansion failed:', e);
    }
    return { chat: clone, resolvedMarkers, unresolvedMarkers: collectUnresolvedMarkers(clone) };
}
/**
 * Run the shared outgoing rewrite on the preview clone. The host dry run
 * early-returns before GENERATE_AFTER_DATA, so the capture is pre-transform
 * by construction (ADR-0044). Clone-only; the live payload never mutates here.
 * @param {unknown[]} chat - Expanded preview clone.
 * @param {import('./outgoing-context.js').OutgoingContextWriter | null} writer - Shared writer.
 * @param {ExtensionSettings} settings - Effective settings at transform time.
 * @param {Partial<import('./outgoing-context.js').OutgoingContextOptions>} [overrides] - Fact overrides; tests stay host-free.
 */
export function applyOutgoingRewriteToPreview(chat, writer, settings, overrides = {}) {
    try {
        const context = buildOutgoingContext(/** @type {Array<Record<string, unknown>>} */ (chat), {
            writer,
            settings,
            ...overrides,
        });
        rewriteOutgoingPrompt(/** @type {Array<Record<string, unknown>>} */ (chat), context);
    } catch (e) {
        warn('Dry-Run Preview outgoing rewrite failed:', e);
    }
}
/**
 * @param {unknown[]} chat - Expanded chat.
 */
function countImageParts(chat) {
    let images = 0;
    for (const message of chat) {
        const content = /** @type {{ content?: unknown }} */ (message)?.content;
        if (!Array.isArray(content)) {
            continue;
        }
        for (const part of content) {
            if (part && typeof part === 'object' && part.type === 'image_url') {
                images++;
            }
        }
    }
    return images;
}

/**
 * @param {{ chat: unknown[], unresolvedMarkers: (number | string)[] }} input - Expanded prompt.
 * @returns {DryRunPromptView} View model.
 */
export function describeDryRunPrompt({ chat, unresolvedMarkers }) {
    return { chat, imageParts: countImageParts(chat), unresolvedMarkers };
}

/**
 * @typedef {{ kind: 'text', text: string } | { kind: 'image', url: string } | { kind: 'raw', json: string }} RenderablePart
 */

/**
 * @param {unknown} content - Message content.
 * @returns {RenderablePart[]} Renderable parts.
 */
function renderableParts(content) {
    if (typeof content === 'string') {
        return [{ kind: 'text', text: content }];
    }
    if (!Array.isArray(content)) {
        return [{ kind: 'raw', json: JSON.stringify(content) ?? '' }];
    }
    /** @type {RenderablePart[]} */
    const parts = [];
    for (const part of content) {
        const entry = /** @type {Record<string, unknown>} */ (part);
        if (entry?.type === 'text' && typeof entry.text === 'string') {
            parts.push({ kind: 'text', text: entry.text });
            continue;
        }
        if (entry?.type === 'image_url') {
            const image = /** @type {{ url?: unknown }} */ (entry.image_url);
            parts.push({ kind: 'image', url: String(image?.url ?? '') });
            continue;
        }
        parts.push({ kind: 'raw', json: JSON.stringify(part) ?? '' });
    }
    return parts;
}

/**
 * Render one message block.
 * @param {unknown} message - Captured chat message.
 * @param {number} index - Index within the captured array.
 * @returns {object} jQuery element.
 */
function buildMessageBlock(message, index) {
    const entry = /** @type {{ role?: unknown, name?: unknown, content?: unknown }} */ (message);
    const role = typeof entry?.role === 'string' ? entry.role : 'unknown';
    const parts = renderableParts(entry?.content);

    const $block = $('<section class="sc-dryrun-message"></section>')
        .attr('data-sc-dryrun-message', '')
        .attr('data-sc-dryrun-index', String(index))
        .attr('data-sc-dryrun-role', role);

    const $header = $('<header class="sc-dryrun-message-header"></header>');
    $header.append($('<span class="sc-dryrun-index"></span>').text(`#${index}`));
    $header.append($('<span class="sc-dryrun-role"></span>').text(role));
    if (typeof entry?.name === 'string' && entry.name !== '') {
        $header.append($('<span class="sc-dryrun-name"></span>').text(entry.name));
    }
    const imageCount = parts.filter((part) => part.kind === 'image').length;
    $header.append(
        $('<span class="sc-dryrun-parts"></span>').text(
            `${parts.length} part${parts.length === 1 ? '' : 's'}`,
        ),
    );
    if (imageCount > 0) {
        $header.append($('<span class="sc-dryrun-chip"></span>').text(`${imageCount} image(s)`));
    }
    $block.append($header);

    const $body = $('<div class="sc-dryrun-message-body"></div>');
    let textIndex = 0;
    for (const part of parts) {
        if (part.kind === 'text') {
            $body.append(buildTextPart(part.text, textIndex++));
            continue;
        }
        if (part.kind === 'image') {
            $body.append(buildImagePart(part.url));
            continue;
        }
        $body.append(
            $('<pre class="sc-dryrun-raw" data-sc-dryrun-part="raw"></pre>').text(part.json),
        );
    }
    $block.append($body);
    return $block;
}

/**
 * @param {string} text
 * @param {number} index - Text part index within the message.
 * @returns {object} jQuery `<details>` element.
 */
function buildTextPart(text, index) {
    const $part = $('<details class="sc-dryrun-text"></details>')
        .attr('data-sc-dryrun-part', 'text')
        .attr('data-sc-dryrun-text-index', String(index));
    $part.append(
        $('<summary class="sc-dryrun-text-summary"></summary>').text(`text · ${text.length} chars`),
    );
    $part.append($('<pre class="sc-dryrun-text-body"></pre>').text(text));
    return $part;
}

/**
 * @param {string} url - Image data URL.
 * @returns {object} jQuery figure wrapping the enlargeable image.
 */
function buildImagePart(url) {
    const $figure = $('<figure class="sc-dryrun-image-wrap"></figure>').attr(
        'data-sc-dryrun-part',
        'image',
    );
    $figure.append(
        $('<img class="sc-dryrun-image" data-sc-dryrun-image alt="Microfiche page"></img>').attr(
            'src',
            url,
        ),
    );
    return $figure;
}

/**
 * @param {DryRunPromptView} view
 * @returns {object} jQuery root element.
 */
function buildDryRunView(view) {
    const $root = $('<div class="sc-dryrun"></div>');

    const $header = $('<div class="sc-dryrun-header"></div>');
    $header.append($('<h3 class="sc-dryrun-title"></h3>').text('Dry-Run Preview'));

    if (view.unresolvedMarkers.length > 0) {
        $header.append(
            $(
                '<div class="sc-dryrun-note sc-dryrun-note_warn" data-sc-dryrun-unresolved=""></div>',
            ).text(`Unresolved markers left literal: page ${view.unresolvedMarkers.join(', ')}.`),
        );
    }

    $header.append(
        $('<button type="button" class="menu_button sc-dryrun-copy"></button>')
            .attr('data-sc-dryrun-copy', '')
            .append('<i class="fa-solid fa-clipboard"></i>')
            .append($('<span></span>').text('Copy JSON')),
    );
    $root.append($header);

    const $messages = $('<div class="sc-dryrun-messages"></div>');
    view.chat.forEach((message, index) => $messages.append(buildMessageBlock(message, index)));
    $root.append($messages);

    $root.on('click', '[data-sc-dryrun-image]', function () {
        $(this).toggleClass('sc-dryrun-image_zoomed');
    });
    $root.on('click', '[data-sc-dryrun-copy]', () => {
        void copyPromptChat(view.chat);
    });
    return $root;
}

/**
 * Copy exactly the captured chat array as JSON. Header metadata never leaves
 * the screen.
 * @param {unknown[]} chat - Expanded captured chat.
 */
export async function copyPromptChat(chat) {
    const payload = JSON.stringify(chat);
    try {
        const clipboard = globalThis.navigator?.clipboard;
        if (typeof clipboard?.writeText === 'function') {
            await clipboard.writeText(payload);
            toastr.success('Prompt JSON copied.', TOAST_TITLE);
            return payload;
        }
    } catch (e) {
        warn('Dry-Run Preview clipboard write failed:', e);
    }
    copyWithTextarea(payload);
    return payload;
}

/**
 * Legacy clipboard fallback for browsers without the async API.
 * @param {string} payload - Text to copy.
 */
function copyWithTextarea(payload) {
    try {
        const area = document.createElement('textarea');
        area.value = payload;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        const copied = document.execCommand('copy');
        area.remove();
        if (copied) {
            toastr.success('Prompt JSON copied.', TOAST_TITLE);
        }
    } catch (e) {
        warn('Dry-Run Preview clipboard fallback failed:', e);
    }
}

/**
 * Fire the host dry-run generate and resolve with the chat it emits. The
 * listener arms before the trigger so no prompt-ready event is missed, and it
 * detaches itself on the first event, the timeout, or a trigger failure.
 * @param {{ trigger: () => Promise<unknown>, timeoutMs?: number }} options - Trigger and timeout.
 * @returns {Promise<unknown[] | null>} Captured chat, or null.
 */
export async function captureHostDryRun({ trigger, timeoutMs = CAPTURE_TIMEOUT_MS }) {
    const eventSource = getEventSource();
    const eventTypes = getEventTypes();
    const eventName = eventTypes?.CHAT_COMPLETION_PROMPT_READY;
    if (!eventSource || !eventName) {
        warn('Dry-Run Preview cannot listen: CHAT_COMPLETION_PROMPT_READY is unavailable.');
        return null;
    }
    return await new Promise((resolve) => {
        let settled = false;
        const detach = () => {
            if (typeof eventSource.removeListener === 'function') {
                eventSource.removeListener(eventName, handler);
                return;
            }
            eventSource.off?.(eventName, handler);
        };
        const settle = (value) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            detach();
            resolve(value);
        };
        /** @param {unknown} eventData - Prompt-ready payload. */
        const handler = (eventData) => {
            const chat = /** @type {{ chat?: unknown }} */ (eventData)?.chat;
            if (!Array.isArray(chat)) {
                settle(null);
                return;
            }
            settle(chat);
        };
        const timer = setTimeout(() => settle(null), timeoutMs);
        eventSource.on(eventName, handler);
        Promise.resolve()
            .then(trigger)
            .catch((e) => {
                warn('Dry-Run Preview generate failed:', e);
                settle(null);
            });
    });
}

/**
 * Show the read-only prompt modal through the host Popup, or the injected
 * renderer in tests.
 * @param {DryRunPromptView} view
 * @param {DryRunViewerDeps} deps - Capture deps.
 */
async function showDryRunView(view, deps) {
    if (typeof deps.showView === 'function') {
        deps.showView(view);
        return;
    }
    const popupApi = getPopupApi();
    if (!popupApi) {
        warn('Dry-Run Preview cannot open: host Popup is unavailable.');
        return;
    }
    const PopupCtor =
        /** @type {new (content: unknown, type: number, inputValue?: string, options?: Record<string, unknown>) => { show: () => Promise<unknown> }} */ (
            popupApi.Popup
        );
    const popup = new PopupCtor(buildDryRunView(view), popupApi.popupType.TEXT, '', {
        wide: true,
        large: true,
        allowVerticalScrolling: true,
        okButton: 'Close',
        cancelButton: null,
    });
    await popup.show();
}

/**
 * Shared capture path behind the slash command and the Status button.
 */
export async function openDryRunPreview() {
    const deps = viewerDeps;
    if (!deps) {
        warn('Dry-Run Preview is not wired; skipping capture.');
        return;
    }
    if (previewBlocked(deps)) {
        return;
    }
    await warmPreviewPages(deps);
    const writer = deps.writer ?? null;
    const captured = await captureHostDryRun({
        trigger: deps.triggerDryRun ?? runDryRunGenerate,
    });
    if (!captured) {
        toastr.warning(
            'Dry run produced no prompt. Check the character and chat-completion settings.',
            TOAST_TITLE,
        );
        return;
    }
    const view = buildPreviewView(captured, deps, writer);
    debug(
        `Dry-Run Preview captured ${view.chat.length} messages, ${view.imageParts} image part(s).`,
    );
    await showDryRunView(view, deps);
}

/**
 * Gate the preview behind the host API and live work. True means the caller
 * returns early; each refusal tells the user why.
 * @param {DryRunViewerDeps} deps - Capture dependencies.
 */
function previewBlocked(deps) {
    if (getMainApi() !== CHAT_COMPLETION_API) {
        toastr.warning('Dry-Run Preview needs a Chat Completion connection.', TOAST_TITLE);
        return true;
    }
    if (deps.gate?.isFrozen()) {
        toastr.warning('Wait for the current generation to finish.', TOAST_TITLE);
        return true;
    }
    if (deps.queue?.isBusy()) {
        toastr.warning('Summarization is running. Wait for it to finish.', TOAST_TITLE);
        return true;
    }
    return false;
}

/**
 * @param {DryRunViewerDeps} deps - Capture dependencies.
 */
async function warmPreviewPages(deps) {
    try {
        await deps.warmPages?.();
    } catch (e) {
        warn('Dry-Run Preview page warm-up failed:', e);
    }
}

/**
 * Expand the clone and run the shared rewrite once.
 * @param {unknown[]} captured - Captured host chat.
 * @param {DryRunViewerDeps} deps - Capture dependencies.
 * @param {import('./outgoing-context.js').OutgoingContextWriter | null} writer - Shared writer.
 * @returns {DryRunPromptView} View model.
 */
function buildPreviewView(captured, deps, writer) {
    const settings = deps.getSettings?.() ?? getEffectiveSettings();
    const resolvePage =
        deps.resolveMicrofichePage ?? writer?.resolveMicrofichePage ?? (() => undefined);
    const expanded = expandCapturedChat(captured, resolvePage);
    applyOutgoingRewriteToPreview(expanded.chat, writer, settings);
    return describeDryRunPrompt(expanded);
}

/**
 * Status-tab button trigger; the slash command calls openDryRunPreview directly.
 */
export function bindDryRunPreviewButton() {
    $(document).on('click', '#sc_dryrun_preview', () => {
        void openDryRunPreview();
    });
}
