// Microfiche engine: mode readiness, plan and cap reconciliation, the Raw
// Seal slice, the plan formats readers consume, and the page source that owns
// page pixels behind one seam.

import {
    MEMORY_MODES,
    MICROFICHE_GEOMETRY_PRESETS,
    NOTIFY_EVENTS,
} from '../foundation/constants.js';
import { fetchTextAsset } from '../foundation/context.js';
import { formatMessageSpeakerLine, isSummarizerConversationMessage } from './chatutils.js';
import {
    MICROFICHE_FONT_FILES,
    buildMicrofichePageTexts,
    drawMicrofichePage,
    installMicroficheFonts,
    parseMicroficheFont,
    resolveMicroficheShape,
} from './microfiche-raster.js';
import {
    formatMicroficheMarker,
    formatMicroficheRawMarker,
    resolveMicroficheRegion,
} from './microfiche-transport.js';
import { getCurrentSummarizedBoundary } from './snippet-provenance.js';
import { resolveRawChatBucketTokens } from './token-budget.js';
import { estimateTextTokens } from './token-count.js';

// Microfiche policy: mode readiness, the one owner of cap reconciliation and
// oldest-first pagination, the Raw Seal slice, the raw region's whole-message
// keep-text tail, and the slot markers readers consume. Readers build one plan,
// so the preview count and the injected split always agree.
/**
 * The sealed region plan fields memory and raw pages share. Each region keeps
 * its own list so the same page index never crosses regions (ADR-0045).
 * @typedef {object} MicroficheRegionPlan
 * @property {import('./microfiche-raster.js').MicroficheShape} shape - Resolved render shape.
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
 */
export function isMicroficheMode(settings) {
    return settings?.memoryMode === MEMORY_MODES.MICROFICHE;
}

/**
 * @param {ExtensionSettings | null | undefined} settings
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
 */
function resolveMicrofichePresetRecord(settings) {
    const name = String(settings.microficheGeometry ?? '');
    const preset = MICROFICHE_GEOMETRY_PRESETS[name] ?? null;
    return /** @type {Record<string, unknown>} */ (preset ?? {});
}

/**
 * @param {Record<string, unknown>} presetRecord - Preset record, possibly empty.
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
 * @param {Record<string, unknown>} settings
 * @param {MicrofichePlan | null} memoryPlan - Built memory plan, if any.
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
 */
function estimateRawTextTokens(texts) {
    return texts.reduce((sum, text) => sum + estimateTextTokens(text), 0);
}

/**
 * @param {number} keepRaw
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
 */
export function formatMicroficheRaw(plan) {
    return (
        plan?.imageTexts.map((_text, index) => formatMicroficheRawMarker(index)).join('\n') ?? ''
    );
}

// Microfiche page source: the one page-owning module. Consumers bind the plan,
// then read page N by index; the Raw Seal, the per-page cache, its per-epoch
// clear, and canvas capture stay behind this seam.
// Geometry keys only: a key change always means new pixels. Billing or
// provider hints never land here.
const SHAPE_HASH_KEYS = [
    'font',
    'cellWidth',
    'cellHeight',
    'variant',
    'stopwordDim',
    'columns',
    'lineRepeat',
    'frameSize',
];

/**
 * @typedef {object} MicrofichePage
 * @property {string} dataUrl - PNG data URL for the rendered page.
 * @property {string} text - Page text identifying the sealed page (never shipped beside the image).
 */

/**
 * @typedef {object} MicrofichePageSourceInput
 * @property {import('./microfiche-engine.js').MicrofichePlan | null} plan - Memory plan owning its page list and render shape.
 * @property {import('./microfiche-engine.js').MicroficheRawPlan | null} [rawPlan] - Frozen raw-chat plan owning its own page list and index namespace.
 * @property {number} epoch - Mutation Epoch the sealed pages belong to.
 */

/**
 * @typedef {object} MicroficheSealedPlans
 * @property {import('./microfiche-engine.js').MicrofichePlan | null} microfiche - Sealed memory plan.
 * @property {import('./microfiche-engine.js').MicroficheRawPlan | null} microficheRaw - Sealed frozen raw-chat plan.
 */

/**
 * @typedef {object} MicroficheRawSealInput
 * @property {ChatMessage[]} chat - Live chat array carrying the candidate span.
 * @property {SummaryceptionStore} store - Store owning the summarized boundary and mutation epoch.
 * @property {object | null} settings - Settings carrying the frozen-raw toggle and budgets.
 * @property {number} epoch - Mutation Epoch being sealed.
 */

/**
 * @typedef {object} MicroficheRawSeal
 * @property {number} epoch - Epoch this slice was sealed for.
 * @property {string[]} texts - Oldest-first raw slice.
 * @property {number} chatLength - Chat length the slice sealed.
 */

/**
 * @typedef {object} MicrofichePageSource
 * @property {(input: MicrofichePageSourceInput) => MicroficheSealedPlans} update - Seal both region plans for the epoch, then warm every sealed page.
 * @property {(input: MicroficheRawSealInput) => string[] | null} sealRaw - Seal or reuse the Raw Seal slice for the epoch; null when the region is off.
 * @property {(pageIndex: number, region?: 'memory' | 'raw') => MicrofichePage | undefined} readPage - Read one page by region and index.
 * @property {() => MicroficheSealedPlans | null} getSealedPlans - Read the plans the last update sealed, or null before the first update.
 * @property {() => number} size - Cached page count.
 * @property {() => void} reset - Drop the sealed plans, every cached page, and the Raw Seal, for a chat switch where the epoch can repeat.
 */

/**
 * Pick the sealed regions to bill and place. Microfiche always images memory,
 * so the memory plan ships whenever the writer sealed one; the Old Chat Photos
 * toggle alone can drop the raw region.
 * @param {MicroficheSealedPlans | null} sealed - Writer-sealed plans, if any.
 * @param {{ microficheFrozenRawImages?: unknown } | null | undefined} settings - Effective settings carrying the raw region toggle.
 */
export function selectSealedRegions(sealed, settings) {
    if (sealed === null || sealed === undefined) {
        return { microfiche: null, microficheRaw: null };
    }
    return {
        microfiche: sealed.microfiche,
        microficheRaw: settings?.microficheFrozenRawImages === true ? sealed.microficheRaw : null,
    };
}

/**
 * Canonical string over geometry keys only, so equal reading geometry
 * hashes equal even when billing extras ride along.
 * @param {import('./microfiche-raster.js').MicroficheShape & Record<string, unknown>} shape - Render shape.
 */
export function hashMicroficheShape(shape) {
    return SHAPE_HASH_KEYS.map((key) => `${key}=${String(shape?.[key])}`).join('|');
}
/**
 * @param {import('./microfiche-engine.js').MicroficheRegionPlan | null | undefined} plan - Region plan, if any.
 */
function hashRegionShape(plan) {
    return plan === null || plan === undefined ? '' : hashMicroficheShape(plan.shape);
}

/**
 * @template {import('./microfiche-engine.js').MicroficheRegionPlan} T
 * @param {T | null | undefined} plan - Region plan to copy; the copy owns its page list.
 * @returns {T | null} Copy, or null.
 */
function sealPlan(plan) {
    if (plan === null || plan === undefined) {
        return null;
    }
    return {
        ...plan,
        imageTexts: Array.isArray(plan.imageTexts) ? [...plan.imageTexts] : [],
    };
}

// Bundled font URLs follow the installed extension folder because each one
// resolves from this module's own location.
const FONT_ASSET_URLS = Object.freeze(
    Object.fromEntries(
        Object.entries(MICROFICHE_FONT_FILES).map(([name, file]) => [
            name,
            new URL(`../../fonts/${file}`, import.meta.url).href,
        ]),
    ),
);

/**
 * Fetch and parse every bundled bitmap font, then install the set for the
 * synchronous draw and normalize paths. Entry init awaits this once before it
 * builds the Microfiche page source.
 */
export async function loadMicroficheFonts() {
    const entries = await Promise.all(
        Object.entries(FONT_ASSET_URLS).map(async ([name, url]) => {
            const text = await fetchTextAsset(url);
            return /** @type {[string, import('./microfiche-raster.js').MicroficheFont]} */ ([
                name,
                parseMicroficheFont(name, text),
            ]);
        }),
    );
    installMicroficheFonts(Object.fromEntries(entries));
}

/**
 * Render ordered page strings into transport pages. The draw runs on one
 * injected canvas per page, and toDataURL runs on that same canvas, so the
 * image matches the laid-out text. Input order in, page order out.
 * @param {string[]} imageTexts - Page strings in chronological order.
 * @param {import('./microfiche-raster.js').MicroficheShape} shape - Render shape.
 * @param {(width: number, height: number) => { canvas: { width: number, height: number, toDataURL: (mime?: string) => string }, ctx: { fillStyle: string, fillRect: (x: number, y: number, w: number, h: number) => void } }} canvasFactory - Injected canvas source.
 */
export function renderMicrofichePages(imageTexts, shape, canvasFactory) {
    const texts = Array.isArray(imageTexts) ? imageTexts : [];
    return texts.map((text) => {
        /** @type {{ canvas: { toDataURL: (mime?: string) => string }, ctx: object } | undefined} */
        let drawn;
        const captureFactory = (width, height) => {
            const made = canvasFactory(width, height);
            drawn = made;
            return made;
        };
        drawMicrofichePage(String(text), shape, captureFactory);
        const dataUrl =
            drawn && typeof drawn.canvas.toDataURL === 'function'
                ? drawn.canvas.toDataURL('image/png')
                : 'data:image/png;base64,';
        return { dataUrl, text: String(text) };
    });
}

/**
 * Build the one page source: readers bind a plan with update, then ask for a
 * page index. The cache is tab memory only. Epoch and geometry drift clear it,
 * and a chat switch calls reset because each chat's mutation epoch starts at
 * zero and can repeat the epoch this chat sealed.
 * @param {{
 *   canvasFactory?: ((width: number, height: number) => { canvas: { width: number, height: number, toDataURL: (mime?: string) => string }, ctx: { fillStyle: string, fillRect: (x: number, y: number, w: number, h: number) => void } }) | null,
 *   renderPage?: ((text: string, shape: import('./microfiche-raster.js').MicroficheShape) => MicrofichePage) | null,
 * }} [deps] - Injected canvas source or per-page renderer.
 * @returns {MicrofichePageSource} Page source.
 */
export function createMicrofichePageSource({ canvasFactory = null, renderPage = null } = {}) {
    const renderer =
        typeof renderPage === 'function'
            ? renderPage
            : canvasFactory !== null && canvasFactory !== undefined
              ? (text, shape) => renderMicrofichePages([text], shape, canvasFactory)[0]
              : null;
    /** @type {{ epoch: number, shapeHash: string, plans: { memory: import('./microfiche-engine.js').MicrofichePlan | null, raw: import('./microfiche-engine.js').MicroficheRawPlan | null } } | null} */
    let sealed = null;
    /** @type {Map<string, MicrofichePage>} */
    const pages = new Map();
    const rawSeal = createRawSealSource(clearSealedPlans);

    /**
     * Seal both region plans on the first update of an epoch or a geometry
     * change. Raw-chat growth does not bump the epoch, so a later update inside
     * the same epoch reuses the sealed page lists and their pixels; the raw
     * list is the Raw Seal (ADR-0040). Memory and raw indexes stay in their own
     * lists, so the same number names a different page per region (ADR-0045).
     * @param {MicrofichePageSourceInput} input - Plans and epoch.
     * @returns {MicroficheSealedPlans} The plans this call sealed or reused.
     */
    function update({ plan, rawPlan = null, epoch }) {
        const shapeHash = `${hashRegionShape(plan)}|${hashRegionShape(rawPlan)}`;
        if (sealed === null || sealed.epoch !== epoch || sealed.shapeHash !== shapeHash) {
            pages.clear();
            sealed = {
                epoch,
                shapeHash,
                plans: { memory: sealPlan(plan), raw: sealPlan(rawPlan) },
            };
        }
        warmPages(sealed.plans.memory, 'memory');
        warmPages(sealed.plans.raw, 'raw');
        return { microfiche: sealed.plans.memory, microficheRaw: sealed.plans.raw };
    }

    /**
     * @param {import('./microfiche-engine.js').MicroficheRegionPlan | null | undefined} plan - Sealed region plan, if any.
     * @param {'memory' | 'raw'} region - Page region to warm.
     */
    function warmPages(plan, region) {
        const imageTexts = plan?.imageTexts;
        const pageCount = Array.isArray(imageTexts) ? imageTexts.length : 0;
        for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
            readPage(pageIndex, region);
        }
    }

    /**
     * @param {number} pageIndex - Page index within the sealed region plan.
     * @param {'memory' | 'raw'} [region] - Page region; memory by default.
     * @returns {MicrofichePage | undefined} Cached page or undefined.
     */
    function readPage(pageIndex, region = 'memory') {
        if (sealed === null || renderer === null) {
            return undefined;
        }
        const spec = resolveMicroficheRegion(region);
        const plan = sealed.plans[spec.key];
        if (plan === null || plan === undefined || !Array.isArray(plan.imageTexts)) {
            return undefined;
        }
        if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) {
            return undefined;
        }
        // The sealed page list is the cap: a reader never slices it itself.
        if (pageIndex >= plan.imageTexts.length) {
            return undefined;
        }
        const cacheKey = `${spec.key}:${pageIndex}`;
        const hit = pages.get(cacheKey);
        if (hit !== undefined) {
            return hit;
        }
        const page = renderer(plan.imageTexts[pageIndex], plan.shape);
        pages.set(cacheKey, page);
        return page;
    }

    /**
     * @returns {MicroficheSealedPlans | null}
     */
    function getSealedPlans() {
        if (sealed === null) {
            return null;
        }
        return { microfiche: sealed.plans.memory, microficheRaw: sealed.plans.raw };
    }

    function size() {
        return pages.size;
    }

    /**
     * Drop the sealed plans and every cached page. A chat switch calls this
     * because the next chat's epoch can equal the sealed one, so epoch
     * equality alone cannot prove the pixels belong to the loaded chat.
     */
    function reset() {
        clearSealedPlans();
        rawSeal.reset();
    }

    function clearSealedPlans() {
        sealed = null;
        pages.clear();
    }

    return { update, sealRaw: rawSeal.sealRaw, readPage, getSealedPlans, size, reset };
}

/**
 * Build the Raw Seal state machine. It owns the sealed slice and its epoch, so
 * the page source only asks for the slice and drops pixels when a memory-less
 * chat re-seals inside the same epoch.
 * @param {() => void} clearPages - Drops the sealed plans and their cached pixels.
 */
function createRawSealSource(clearPages) {
    /** @type {MicroficheRawSeal | null} */
    let seal = null;

    /**
     * Seal the Raw Seal slice for the epoch, or reuse the current seal verbatim
     * (ADR-0040). A memory-less chat follows growth: a same-epoch rebuild drops
     * the sealed plans and pixels so the next update renders the new slice.
     * @param {MicroficheRawSealInput} input - Chat, store, settings, and epoch.
     * @returns {string[] | null} Oldest-first raw slice, or null when the region is off.
     */
    function sealRaw({ chat, store, settings, epoch }) {
        if (!isFrozenRawEnabled(settings)) {
            return null;
        }
        const chatLength = Array.isArray(chat) ? chat.length : 0;
        const memoryless = !hasStoredMemory(store);
        if (needsRawReseal(seal, epoch, memoryless, chatLength)) {
            rebuild({ chat, store, settings, epoch, chatLength, memoryless });
        }
        return seal?.texts ?? null;
    }

    /**
     * @param {MicroficheRawSealInput & { chatLength: number, memoryless: boolean }} input - Rebuild inputs.
     */
    function rebuild({ chat, store, settings, epoch, chatLength, memoryless }) {
        const epochDrift = seal === null || seal.epoch !== epoch;
        const texts = buildMicroficheRawSlice(chat, store, settings);
        if (!shouldReplaceRawSeal(epochDrift, texts, seal)) {
            return;
        }
        if (!epochDrift && memoryless) {
            clearPages();
        }
        seal = { epoch, texts, chatLength };
    }

    function reset() {
        seal = null;
    }

    return { sealRaw, reset };
}

/**
 * @param {object | null} settings - Settings carrying the frozen-raw toggle.
 */
function isFrozenRawEnabled(settings) {
    return Boolean(
        settings?.enabled &&
        settings.memoryMode === MEMORY_MODES.MICROFICHE &&
        settings.microficheFrozenRawImages === true,
    );
}

/**
 * @param {SummaryceptionStore} store - Store owning the memory layers.
 */
function hasStoredMemory(store) {
    return (
        Array.isArray(store?.layers) &&
        store.layers.some((layer) => Array.isArray(layer) && layer.length > 0)
    );
}

/**
 * A seal survives an epoch unless it is empty or the chat grew while no
 * memory exists; only the first snippet gives the epoch something to freeze.
 * @param {MicroficheRawSeal | null} seal - Current seal.
 * @param {number} epoch - Mutation Epoch being sealed.
 * @param {boolean} memoryless - Whether the store holds no snippets.
 * @param {number} chatLength - Current chat length.
 */
function needsRawReseal(seal, epoch, memoryless, chatLength) {
    if (seal === null || seal.epoch !== epoch) {
        return true;
    }
    if (!memoryless) {
        return false;
    }
    return seal.chatLength !== chatLength || seal.texts.length === 0;
}

/**
 * @param {boolean} epochDrift - Whether the epoch changed.
 * @param {string[]} texts - Freshly built raw slice.
 * @param {MicroficheRawSeal | null} seal - Current seal.
 */
function shouldReplaceRawSeal(epochDrift, texts, seal) {
    if (epochDrift) {
        return true;
    }
    if (texts.length > 0) {
        return true;
    }
    return (seal?.texts.length ?? 0) === 0;
}
