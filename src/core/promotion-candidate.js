import { NOTIFY_EVENTS } from '../foundation/constants.js';
import { warn } from '../foundation/logger.js';
import { getChatStore } from '../foundation/chat-store.js';
import { buildInjection, measureInjection } from './memory-injection.js';
import { getLayer0SummaryTokenTarget } from './layer0-compression.js';
import {
    buildHypotheticalLayersAfterPromotion,
    getPromotionSummaryTokenHardMax,
    getPromotionSummaryTokenTarget,
} from './promotion-planner.js';
import { buildRepairDiagnostics } from './repair-diagnostics.js';
import {
    formatSnippetAnchor,
    parseSnippet,
    stripLeadingSnippetAnchor,
} from './snippet-metadata.js';
import { countTextTokens, formatTokenValue } from './token-count.js';

/**
 * Generate one validated promotion snippet: request the merge, validate size
 * and integrity, run at most one section-aware repair pass, and require the
 * result to compress the live store's memory.
 * @param {object} prepared - Request-facing promotion fields (no snapshot).
 * @param {number} prepared.layerIndex - Promotion SOURCE layer.
 * @param {number} prepared.mergeCount
 * @param {ExtensionSettings} prepared.settings
 * @param {Array<object>} prepared.toMerge
 * @param {string} prepared.sourceNarrativeText
 * @param {{ count: number, estimated: boolean }} prepared.memoryTokensBefore
 * @param {string} prepared.storyTxt
 * @param {string} prepared.contextStr
 * @param {object} prepared.promotedMetadata
 * @param {object} prepared.promotionMetadata
 * @param {object} p
 * @param {import('./notify.js').NotifyAdapter} [p.notify] - Notify adapter; runs without one stay silent.
 * @param {import('./summarizer-request.js').SummarizerDispatch['call']} p.dispatch - Summarizer Dispatch both requests go through.
 * @returns {Promise<object | null>} The promoted snippet, or null when rejected.
 */
export async function generateValidatedPromotion(prepared, { notify, dispatch }) {
    notify?.transient({
        kind: NOTIFY_EVENTS.PROMOTION_STARTED,
        mergedCount: prepared.toMerge.length,
        fromLayer: prepared.layerIndex,
        toLayer: prepared.layerIndex + 1,
    });

    if (!prepared.storyTxt) {
        return null;
    }

    const metaOutcome = await dispatch({
        storyTxt: prepared.storyTxt,
        contextStr: prepared.contextStr,
        metadata: prepared.promotionMetadata,
        notify,
    });
    if (metaOutcome.status !== 'completed') {
        return null;
    }

    return await buildValidatedPromotionSnippet({
        prepared,
        narrative: metaOutcome.text,
        notify,
        dispatch,
    });
}

async function buildValidatedPromotionSnippet({ prepared, narrative, notify, dispatch }) {
    const {
        layerIndex,
        mergeCount,
        settings,
        sourceNarrativeText,
        memoryTokensBefore: sourceTokens,
        storyTxt,
        contextStr,
        promotionMetadata: metadata,
        promotedMetadata,
    } = prepared;
    const firstCandidate = buildPromotionCandidate(narrative, promotedMetadata);
    if (!firstCandidate) {
        return null;
    }

    const firstValidation = await validatePromotionCandidate({
        layerIndex,
        mergeCount,
        promotedSnippet: firstCandidate,
        settings,
        sourceNarrativeText,
        sourceTokens,
    });
    if (firstValidation.valid) {
        return firstCandidate;
    }

    if (
        (firstValidation.reason !== 'compression-ratio' &&
            firstValidation.reason !== 'too-short') ||
        !firstValidation.outputTokens ||
        !firstValidation.sourceTokens
    ) {
        return null;
    }

    const repairOutcome = await dispatch({
        storyTxt,
        contextStr,
        metadata: {
            ...metadata,
            promotionRepair: {
                reason: firstValidation.reason,
                outputTokens: firstValidation.outputTokens.count,
                targetTokens: firstValidation.targetTokens,
                hardMaxTokens: firstValidation.hardMaxTokens,
                requiredMaxTokens: firstValidation.requiredMaxTokens,
                sourceTokens: firstValidation.sourceTokens.count,
                rejectedSummary: firstCandidate.text,
                diagnostics: firstValidation.diagnostics,
            },
        },
        notify,
    });
    if (repairOutcome.status !== 'completed') {
        return null;
    }
    const repairedCandidate = buildPromotionCandidate(repairOutcome.text, promotedMetadata);
    if (!repairedCandidate) {
        return null;
    }

    const repairedValidation = await validatePromotionCandidate({
        layerIndex,
        mergeCount,
        promotedSnippet: repairedCandidate,
        settings,
        sourceNarrativeText,
        sourceTokens,
    });
    return repairedValidation.valid ? repairedCandidate : null;
}

function buildPromotionCandidate(narrative, promotedMetadata) {
    const metaSummary = parseSnippet(narrative).narrative.trim();
    if (!metaSummary) {
        return null;
    }
    const cleanSummary = formatSnippetAnchor(promotedMetadata)
        ? stripLeadingSnippetAnchor(metaSummary)
        : metaSummary;
    if (!cleanSummary) {
        return null;
    }
    return { text: cleanSummary, ...promotedMetadata };
}

async function validatePromotionCandidate({
    layerIndex,
    mergeCount,
    promotedSnippet,
    settings,
    sourceNarrativeText,
    sourceTokens: providedSourceTokens,
}) {
    const sourceTokens = providedSourceTokens || (await countTextTokens(sourceNarrativeText));
    const sizeValidation = await validatePromotionSize({
        layerIndex,
        mergeCount,
        promotedSnippet,
        settings,
        sourceTokens,
    });
    if (!sizeValidation.valid) {
        return sizeValidation;
    }
    return validatePromotionCompressesMemory({ layerIndex, mergeCount, promotedSnippet, settings });
}

async function validatePromotionSize({
    layerIndex,
    mergeCount,
    promotedSnippet,
    settings,
    sourceTokens,
}) {
    const outputTokens = await countTextTokens(promotedSnippet.text);
    const sliderTarget = getLayer0SummaryTokenTarget(settings);
    // Merged sources smaller than one slider-sized summary shrink the
    // acceptance floor with them, so a faithful fold is not rejected as
    // over-merged (issue #44).
    const effectiveTarget = Math.min(sliderTarget, sourceTokens.count / mergeCount);
    const minTokens = getPromotionSummaryTokenTarget({ layerIndex, targetTokens: effectiveTarget });
    const hardMaxTokens = getPromotionSummaryTokenHardMax({
        layerIndex,
        targetTokens: sliderTarget,
    });
    const tooShort = outputTokens.count < minTokens;
    if (outputTokens.count > hardMaxTokens || tooShort) {
        return rejectPromotionSize({
            layerIndex,
            promotedSnippet,
            sourceTokens,
            outputTokens,
            minTokens,
            hardMaxTokens,
            tooShort,
        });
    }
    return { valid: true };
}

async function validatePromotionCompressesMemory({
    layerIndex,
    mergeCount,
    promotedSnippet,
    settings,
}) {
    const store = getChatStore();
    const memoryTokensBefore = await measureInjection(
        buildInjection(store.layers, settings, null, { sealedPlans: null }),
    );
    const nextLayers = buildHypotheticalLayersAfterPromotion(
        store.layers,
        layerIndex,
        mergeCount,
        promotedSnippet,
    );
    const memoryTokensAfter = await measureInjection(
        buildInjection(nextLayers, settings, null, { sealedPlans: null }),
    );
    if (memoryTokensAfter.total.count < memoryTokensBefore.total.count) {
        return { valid: true };
    }
    warn(
        `Promotion L${layerIndex} rejected: memory did not compress ` +
            `(${formatTokenValue(
                memoryTokensBefore.total.count,
                memoryTokensBefore.total.estimated,
            )}->` +
            `${formatTokenValue(
                memoryTokensAfter.total.count,
                memoryTokensAfter.total.estimated,
            )} tokens).`,
    );
    return { valid: false, reason: 'memory-total' };
}

function rejectPromotionSize({
    layerIndex,
    promotedSnippet,
    sourceTokens,
    outputTokens,
    minTokens,
    hardMaxTokens,
    tooShort,
}) {
    const diagnostics = buildRepairDiagnostics({
        scope: 'Layer 1 and deeper promotion',
        totalTokens: outputTokens.count,
        sections: [
            {
                id: 'draft',
                label: '<narrative>',
                actualTokens: outputTokens.count,
                targetTokens: minTokens,
                hardMaxTokens,
                ...(tooShort ? { minimumTokens: minTokens } : {}),
                text: promotedSnippet.text,
                repairInstruction: tooShort
                    ? 'over-merged fold -> expand, restore dropped durable beats'
                    : 'rejected narrative -> macro-level prose; dialogue, scene replay, micro-actions, transient detail -> omit',
                preservationInstruction:
                    'retain only macro-level durable chronology and continuity',
            },
        ],
        rejectedDraft: promotedSnippet.text,
    });
    warn(
        tooShort
            ? `Promotion L${layerIndex} rejected: output under the over-merge floor ` +
                  `(${formatTokenValue(sourceTokens.count, sourceTokens.estimated)}->` +
                  `${formatTokenValue(outputTokens.count, outputTokens.estimated)} tokens; ` +
                  `minimum ${formatTokenValue(minTokens, sourceTokens.estimated)}).`
            : `Promotion L${layerIndex} rejected: output exceeded the compression hard maximum ` +
                  `(${formatTokenValue(sourceTokens.count, sourceTokens.estimated)}->` +
                  `${formatTokenValue(outputTokens.count, outputTokens.estimated)} tokens; ` +
                  `target ${formatTokenValue(minTokens, sourceTokens.estimated)}, ` +
                  `hard maximum ${formatTokenValue(hardMaxTokens, sourceTokens.estimated)}).`,
    );
    return {
        valid: false,
        reason: tooShort ? 'too-short' : 'compression-ratio',
        sourceTokens,
        outputTokens,
        targetTokens: minTokens,
        hardMaxTokens,
        requiredMaxTokens: hardMaxTokens,
        diagnostics,
    };
}
