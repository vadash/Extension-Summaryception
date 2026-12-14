// Microfiche policy: mode readiness, the one owner of cap reconciliation and
// oldest-first pagination, the Raw Seal slice, the raw region's whole-message
// keep-text tail, and the slot markers readers consume. Readers build one plan,
// so the preview count and the injected split always agree.

import {
    MEMORY_MODES,
    MICROFICHE_GEOMETRY_PRESETS,
    NOTIFY_EVENTS,
} from '../foundation/constants.js';
import { formatMessageSpeakerLine, isSummarizerConversationMessage } from './chatutils.js';
import { buildMicrofichePageTexts, resolveMicroficheShape } from './microfiche-layout.js';
import { formatMicroficheMarker, formatMicroficheRawMarker } from './microfiche-transport.js';
import { getCurrentSummarizedBoundary } from './snippet-provenance.js';
import { resolveRawChatBucketTokens } from './token-budget.js';
import { estimateTextTokens } from './token-count.js';

/**
 * The sealed region plan fields memory and raw pages share. Each region keeps
 * its own list so the same page index never crosses regions (ADR-0045).
 * @typedef {object} MicroficheRegionPlan
 * @property {import('./microfiche-layout.js').MicroficheShape} shape - Resolved render shape.
 * @property {number} effectiveCap - Cap input before the bucket fit; kept images are `imageTexts.length`.
 * @property {string[]} imageTexts - Page texts bound for image frames.
 * @property {string[]} rawTexts - Page and whole-message texts that stay text, oldest first.
 * @property {number} frameTokenEstimate - Image-token estimate per frame, or 0 for custom.
 */

/**
 * @typedef {{ kind: 'image' } | { kind: 'text', text: string, preserved?: boolean }} MicroficheMemorySegment
 */

/**
 * The memory region plan: image pages plus literal barriers in source order.
 * @typedef {MicroficheRegionPlan & { segments: MicroficheMemorySegment[] }} MicrofichePlan
 */

/**
 * The raw-chat region plan: the shared region fields plus the over-cap flag and
 * the page-overflow count. The count excludes the Keep Raw whole-message tail,
 * so a slots-full reason reports pages that wait, not chat that stays text.
 * @typedef {MicroficheRegionPlan & { overCap: boolean, overflowPages: number }} MicroficheRawPlan
 */

/**
 * @param {ExtensionSettings | null | undefined} settings
 * @returns {boolean}
 */
export function isMicroficheMode(settings) {
    return settings?.memoryMode === MEMORY_MODES.MICROFICHE;
}

/**
 * @param {ExtensionSettings | null | undefined} settings
 * @returns {Array<string>}
 */
export function resolveMicroficheReaders(settings) {
    if (!isMicroficheMode(settings)) {
        return [];
    }
    const preset =
        MICROFICHE_GEOMETRY_PRESETS[
            /** @type {'anthropic' | 'google' | 'openai' | 'custom'} */ (
                settings?.microficheGeometry
            )
        ];
    return [...(preset?.readers ?? [])];
}

/**
 * @param {{ settings?: ExtensionSettings | null, host?: { canInlineImages?: unknown, imageBudget?: unknown } | null }} [input]
 * @returns {{ ok: true } | { ok: false, reason: 'no-readers' | 'no-vision' }}
 */
export function checkMicroficheReadiness({ settings = null, host = null } = {}) {
    if (!isMicroficheMode(settings)) {
        return { ok: true };
    }
    if (resolveMicroficheReaders(settings).length === 0) {
        return { ok: false, reason: 'no-readers' };
    }
    if (host?.canInlineImages === true) {
        return { ok: true };
    }
    return { ok: false, reason: 'no-vision' };
}

/**
 * @param {{ settings?: ExtensionSettings | null, host?: { canInlineImages?: unknown, imageBudget?: unknown } | null, notify?: import('./notify.js').NotifyAdapter | null }} [input]
 * @returns {{ ok: true } | { ok: false, reason: 'no-readers' | 'no-vision' }}
 */
export function gateMicroficheMode({ settings = null, host = null, notify = null } = {}) {
    const result = checkMicroficheReadiness({ settings, host });
    if (result.ok) {
        return result;
    }
    notify?.transient?.({
        kind:
            result.reason === 'no-readers'
                ? NOTIFY_EVENTS.MICROFICHE_GEOMETRY_BLOCKED
                : NOTIFY_EVENTS.MICROFICHE_READER_BLOCKED,
    });
    return result;
}

/**
 * Fewest images the slider, host, and preset budgets all allow. Absent
 * budgets read as unbounded, garbage reads as zero so overflow stays text.
 * @param {unknown} sliderCap - Slider images-per-injection cap.
 * @param {unknown} hostBudget - Host adapter image budget, if any.
 * @param {unknown} presetBudget - Preset image budget, if any.
 * @returns {number} Effective image cap, floored at zero.
 */
export function resolveMicroficheEffectiveCap(sliderCap, hostBudget, presetBudget) {
    const candidates = [sliderCap, hostBudget, presetBudget]
        .filter((value) => value !== undefined && value !== null)
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value))
        .map((value) => Math.max(0, Math.floor(value)));
    if (candidates.length === 0) {
        return 0;
    }
    return Math.min(...candidates);
}

/**
 * Split oldest-first raw chat texts: the oldest paginate to images, the newest
 * K stay whole as raw text. keepRaw 0 means all-to-images; keepRaw past the
 * input length keeps every message raw.
 * @param {string[]} textsOldestFirst - Raw chat message texts in chronological order.
 * @param {number} keepRaw - Newest whole messages kept as raw text.
 * @returns {{ imageTexts: string[], rawTexts: string[] }} Image-bound and raw text lists.
 */
export function splitMicroficheTexts(textsOldestFirst, keepRaw) {
    const texts = Array.isArray(textsOldestFirst) ? textsOldestFirst : [];
    const count = normalizeKeepRaw(keepRaw);
    const boundary = Math.max(0, texts.length - count);
    return { imageTexts: texts.slice(0, boundary), rawTexts: texts.slice(boundary) };
}

/**
 * One plan every Microfiche reader consumes: shape, cap, pagination, and the
 * per-frame image-token estimate. Imageable entries paginate in chronological
 * runs separated by literal barriers. Literal text never enters a page or the
 * raw image bucket, and segments keep its exact position among markers and
 * overflow text.
 * @param {Array<string | { text: string, literal?: boolean }>} entriesOldestFirst - Snippet text and literal preserved blocks in chronological order.
 * @param {Record<string, unknown>} settings - Settings carrying knobs, slider cap, and preset name.
 * @param {{ imageBudget?: unknown } | null} [host] - Injected host adapter budget, if any.
 * @returns {MicrofichePlan} Built plan.
 */
export function buildMicrofichePlan(entriesOldestFirst, settings, host = null) {
    const source = settings ?? {};
    const { shape, effectiveCap, frameTokenEstimate } = resolvePlanBase(source, host);
    const runs = buildMicroficheRuns(entriesOldestFirst);
    for (const run of runs) {
        if (run.literal === null) {
            run.pages = buildMicrofichePageTexts(run.texts, shape).imageTexts;
        }
    }
    const pages = runs.flatMap((run) => run.pages);
    const budgeted = fitImagesToBucket(pages.slice(0, effectiveCap), pages.slice(effectiveCap), {
        frameTokenEstimate,
        bucketTokens: Math.max(0, resolveRawChatBucketTokens(source)),
    });
    const imageCount = budgeted.imageTexts.length;
    const imageTexts = pages.slice(0, imageCount);
    const rawTexts = pages.slice(imageCount);
    return {
        shape,
        effectiveCap,
        imageTexts,
        rawTexts,
        frameTokenEstimate,
        segments: buildMicroficheSegments(runs, imageCount),
    };
}

/**
 * @param {unknown} entries
 * @returns {Array<{ texts: string[], pages: string[], literal: string | null, preserved: boolean }>}
 */
function buildMicroficheRuns(entries) {
    /** @type {Array<{ texts: string[], pages: string[], literal: string | null, preserved: boolean }>} */
    const runs = [];
    let texts = [];
    const flush = () => {
        if (texts.length > 0) {
            runs.push({ texts, pages: [], literal: null, preserved: false });
            texts = [];
        }
    };
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (typeof entry === 'string') {
            texts.push(entry);
            continue;
        }
        if (!entry || typeof entry.text !== 'string') {
            continue;
        }
        if (entry.literal === true) {
            flush();
            runs.push({ texts: [], pages: [], literal: entry.text, preserved: true });
            continue;
        }
        texts.push(entry.text);
    }
    flush();
    return runs;
}

/**
 * @param {Array<{ pages: string[], literal: string | null }>} runs
 * @param {number} imageCount
 * @returns {MicroficheMemorySegment[]}
 */
function buildMicroficheSegments(runs, imageCount) {
    /** @type {MicroficheMemorySegment[]} */
    const segments = [];
    let imageIndex = 0;
    for (const run of runs) {
        if (run.literal !== null) {
            segments.push({ kind: 'text', text: run.literal, preserved: true });
            continue;
        }
        for (const page of run.pages) {
            segments.push(
                imageIndex < imageCount ? { kind: 'image' } : { kind: 'text', text: page },
            );
            imageIndex++;
        }
    }
    return segments;
}

/**
 * Build the frozen-raw plan entry from an oldest-first raw slice. The slice is
 * the Raw Seal (verbatim window + queued span) selected by the writer. The
 * newest `microficheKeepRaw` messages stay whole text before pagination, so
 * the tail slides each generation while older messages image. Pagination and
 * the bucket gate match the memory region's rules while page indexes stay in
 * their own list. Tail growth is never in this slice: it ships as text until
 * the next Mutation Epoch (ADR-0040).
 * @param {string[]} rawTextsOldestFirst - Frozen raw-chat texts in chronological order.
 * @param {Record<string, unknown>} settings - Settings carrying knobs, cap, preset, keep count, and the region toggle.
 * @param {{ imageBudget?: unknown } | null} [host] - Injected host adapter budget, if any.
 * @param {MicrofichePlan | null} [memoryPlan] - Memory plan whose images spend the same raw bucket.
 * @returns {MicroficheRawPlan | null} Raw plan, or null when the region is off or has no raw text.
 */
export function buildMicroficheRawPlan(
    rawTextsOldestFirst,
    settings,
    host = null,
    memoryPlan = null,
) {
    const source = settings ?? {};
    if (source.microficheFrozenRawImages !== true) {
        return null;
    }
    const texts = (Array.isArray(rawTextsOldestFirst) ? rawTextsOldestFirst : []).filter(
        (text) => typeof text === 'string' && text.length > 0,
    );
    if (texts.length === 0) {
        return null;
    }
    const { shape, effectiveCap: baseCap, frameTokenEstimate } = resolvePlanBase(source, host);
    const { imageTexts: paginatedTexts, rawTexts: keptTail } = splitMicroficheTexts(
        texts,
        Number(source.microficheKeepRaw),
    );
    const pages = buildMicrofichePageTexts(paginatedTexts, shape);
    const bucketTokens = resolveRawPlanBucketTokens(source, memoryPlan);
    const effectiveCap = Math.min(
        baseCap,
        resolveRawBucketImageCap(bucketTokens, frameTokenEstimate),
    );
    const imageTexts = pages.imageTexts.slice(0, effectiveCap);
    const rawTexts = [...pages.imageTexts.slice(effectiveCap), ...keptTail];
    const budgeted = fitImagesToBucket(imageTexts, rawTexts, {
        frameTokenEstimate,
        bucketTokens,
    });
    return {
        shape,
        effectiveCap,
        imageTexts: budgeted.imageTexts,
        rawTexts: budgeted.rawTexts,
        frameTokenEstimate,
        // The cap or the bucket can leave a page unimaged, and either case
        // requests the memory update.
        overCap: budgeted.imageTexts.length < pages.imageTexts.length,
        overflowPages: pages.imageTexts.length - budgeted.imageTexts.length,
    };
}

/**
 * @param {Record<string, unknown>} settings - Image geometry and cap settings.
 * @param {{ imageBudget?: unknown } | null} host - Host image budget.
 * @returns {{ shape: import('./microfiche-layout.js').MicroficheShape, effectiveCap: number, frameTokenEstimate: number }} Shared region policy.
 */
function resolvePlanBase(settings, host) {
    const preset = resolveMicrofichePresetRecord(settings);
    return {
        shape: resolveMicroficheShape(settings),
        effectiveCap: resolveMicroficheEffectiveCap(
            settings.microficheImageCap,
            host?.imageBudget,
            preset.imageBudget,
        ),
        frameTokenEstimate: resolveFrameTokenEstimate(preset),
    };
}

/**
 * @param {Record<string, unknown>} settings - Settings carrying the geometry name.
 * @returns {Record<string, unknown>} Preset record, or an empty record for custom.
 */
function resolveMicrofichePresetRecord(settings) {
    const name = String(settings.microficheGeometry ?? '');
    const preset = MICROFICHE_GEOMETRY_PRESETS[name] ?? null;
    return /** @type {Record<string, unknown>} */ (preset ?? {});
}

/**
 * @param {Record<string, unknown>} presetRecord - Preset record, possibly empty.
 * @returns {number} Frame token estimate, or 0 when unknown.
 */
function resolveFrameTokenEstimate(presetRecord) {
    const estimate = Number(presetRecord.frameTokenEstimate);
    return Number.isFinite(estimate) && estimate > 0 ? estimate : 0;
}

/**
 * The raw bucket the raw region may spend: the configured raw-chat bucket,
 * less the memory region's image tokens and the overflow page text it keeps
 * raw, so both regions debit one figure. Microfiche always images memory, so a
 * memory plan always debits this bucket. The memory plan already charged that
 * text to the same bucket, so leaving it out would let the raw region spend it
 * twice.
 * @param {Record<string, unknown>} settings - Settings carrying raw budgets.
 * @param {MicrofichePlan | null} memoryPlan - Built memory plan, if any.
 * @returns {number} Bucket tokens available to raw images.
 */
function resolveRawPlanBucketTokens(settings, memoryPlan) {
    const bucket = resolveRawChatBucketTokens(settings);
    if (memoryPlan === null || memoryPlan === undefined) {
        return bucket;
    }
    const memorySpend =
        memoryPlan.imageTexts.length * memoryPlan.frameTokenEstimate +
        estimateRawTextTokens(memoryPlan.rawTexts);
    return Math.max(0, bucket - memorySpend);
}

/**
 * Budget-derived image cap for the raw region: each image bills one frame from
 * the raw bucket, so the bucket holds floor(bucket / frameCost) frames.
 * @param {number} bucketTokens - Raw bucket available to this region.
 * @param {number} frameTokenEstimate - Image-token cost per frame, or 0 when unknown.
 * @returns {number} Budget cap; Infinity when the frame cost is unknown.
 */
function resolveRawBucketImageCap(bucketTokens, frameTokenEstimate) {
    if (frameTokenEstimate <= 0) {
        return Infinity;
    }
    return Math.max(0, Math.floor(bucketTokens / frameTokenEstimate));
}

/**
 * Bill the minimum over all newest-to-text demotions: keep demoting while the
 * newest page's text costs less than a frame. A page whose text costs at least
 * one frame is never demoted, because demoting it raises the bill and no split
 * can fit; the kept maximum then relies on overCap to trigger a memory update.
 * @param {string[]} imageTexts - Image pages, oldest first.
 * @param {string[]} rawTexts - Page and whole-message texts that stay text.
 * @param {{ frameTokenEstimate: number, bucketTokens: number }} budget - Frame cost and bucket size.
 * @returns {{ imageTexts: string[], rawTexts: string[] }} Bucket-fitting split.
 */
function fitImagesToBucket(imageTexts, rawTexts, { frameTokenEstimate, bucketTokens }) {
    if (frameTokenEstimate <= 0) {
        return { imageTexts, rawTexts };
    }
    const images = imageTexts.slice();
    const text = rawTexts.slice();
    while (images.length > 0) {
        const billed = images.length * frameTokenEstimate + estimateRawTextTokens(text);
        if (billed <= bucketTokens) {
            break;
        }
        const newest = /** @type {string} */ (images[images.length - 1]);
        if (estimateTextTokens(newest) >= frameTokenEstimate) {
            break;
        }
        text.unshift(/** @type {string} */ (images.pop()));
    }
    return { imageTexts: images, rawTexts: text };
}

/**
 * @param {string[]} texts - Text that ships as text.
 * @returns {number} Approximate token count.
 */
function estimateRawTextTokens(texts) {
    return texts.reduce((sum, text) => sum + estimateTextTokens(text), 0);
}

/**
 * @param {number} keepRaw
 * @returns {number} Integer at or above zero.
 */
function normalizeKeepRaw(keepRaw) {
    return Number.isFinite(keepRaw) ? Math.max(0, Math.floor(keepRaw)) : 0;
}

// The Raw Seal slice: the oldest-first raw-chat span the frozen-raw region
// pages. It starts just after the summarized boundary and takes whole messages
// until the combined Recent + Queued budget fills, so everything the epoch did
// not seal keeps shipping as the text tail. The page source seals the result
// for the epoch; the writer re-runs this only while the chat has no memory,
// because there is no epoch bump to thaw an underfilled first seal.

/**
 * Select the Raw Seal slice: the verbatim window plus queued span, oldest
 * first. Messages after the summarized boundary are the candidate; whole
 * messages are taken in order until the combined raw-chat budget fills, so
 * later chat growth stays text. An absent or zero budget reads as unbounded,
 * so a sparse settings bag still yields a slice.
 * @param {ChatMessage[]} chat - Live chat array.
 * @param {SummaryceptionStore} store - Store carrying Layer 0 provenance.
 * @param {object | null} settings - Settings carrying the raw-chat budgets.
 * @returns {string[]} Speaker lines in chronological order.
 */
export function buildMicroficheRawSlice(chat, store, settings) {
    if (!Array.isArray(chat) || chat.length === 0) {
        return [];
    }
    const boundary = getCurrentSummarizedBoundary(chat, store);
    const bucket = resolveRawChatBucketTokens(settings);
    const bounded = Number.isFinite(bucket) && bucket > 0;
    /** @type {string[]} */
    const lines = [];
    let tokens = 0;
    for (let index = boundary + 1; index < chat.length; index += 1) {
        const message = chat[index];
        if (!isSummarizerConversationMessage(message)) {
            continue;
        }
        const text = String(message.mes || '').trim();
        if (!text) {
            continue;
        }
        const line = formatMessageSpeakerLine(message, text);
        const lineTokens = estimateTextTokens(line);
        if (bounded && lines.length > 0 && tokens + lineTokens > bucket) {
            break;
        }
        lines.push(line);
        tokens += lineTokens;
    }
    return lines;
}

/**
 * @param {MicrofichePlan | null} plan - Sealed memory plan.
 * @param {boolean} [includePreserved] - Keep literal barriers only in the first recall copy.
 * @returns {string | null} Marker body, or null without a memory plan.
 */
export function formatMicroficheMemory(plan, includePreserved = true) {
    if (!plan) {
        return null;
    }
    let pageIndex = 0;
    return plan.segments
        .filter((segment) => includePreserved || segment.kind !== 'text' || !segment.preserved)
        .map((segment) =>
            segment.kind === 'image' ? formatMicroficheMarker(pageIndex++) : segment.text,
        )
        .join('\n');
}

/**
 * @param {MicroficheRawPlan | null} plan - Sealed raw plan.
 * @returns {string} Raw image markers; the chat already carries the raw text tail.
 */
export function formatMicroficheRaw(plan) {
    return (
        plan?.imageTexts.map((_text, index) => formatMicroficheRawMarker(index)).join('\n') ?? ''
    );
}
