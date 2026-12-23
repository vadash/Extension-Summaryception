import { defaultSettings } from '../foundation/constants.js';
import { debug } from '../foundation/logger.js';
import {
    buildRepairDiagnostics,
    buildStructuralRepairFeedback,
    countSentences,
    formatRepairDiagnostics,
} from './repair-diagnostics.js';
import { parseNarrativeEnvelope } from './structural-headers.js';
import {
    LAYER0_BUDGET_HINT,
    buildSizeTargetLine,
    computeSentenceCap,
    getSourceTokenCount,
    SUBSTANTIAL_SOURCE_TOKEN_THRESHOLD,
    LAYER_HARD_MAX_RATIO,
    LAYER0_REPAIR_RATIO,
} from './token-budget.js';
import { countTextTokens } from './token-count.js';

const MIN_LAYER0_TARGET_TOKENS = 80;
const MIN_LAYER0_OUTPUT_TOKENS = 50;
const MAX_LAYER0_TARGET_TOKENS = 700;

/** After the close tag only whitespace or one scene-time key line is legal. */
const SCENE_TIME_TAIL_LINE_RE = /^[^\S\r\n]*current_date_time[^\S\r\n]*[:=][^\S\r\n]*\S/i;
/** Bare tail date line with required hour, optional minutes, optional weekday. */
const BARE_SCENE_TIME_TAIL_LINE_RE =
    /^[^\S\r\n]*\d{4}-\d{2}-\d{2}[^\S\r\n]+\d{2}(?::\d{2})?(?:[^\S\r\n]+[A-Za-z]{3})?[^\S\r\n]*$/;

/**
 * Normalize the configured Layer 0 summary target.
 * @param {Partial<ExtensionSettings>} [settings]
 */
export function getLayer0SummaryTokenTarget(settings = {}) {
    const parsed = Number(settings.layer0SummaryTokenTarget);
    const fallback = defaultSettings.layer0SummaryTokenTarget;
    const value = Number.isFinite(parsed) ? Math.round(parsed) : fallback;
    return Math.min(MAX_LAYER0_TARGET_TOKENS, Math.max(MIN_LAYER0_TARGET_TOKENS, value));
}

/**
 * Compute the accepted Layer 0 output-size band for a configured target.
 * @param {Partial<ExtensionSettings>} [settings]
 */
export function getLayer0SummaryTokenBounds(settings = {}) {
    const target = getLayer0SummaryTokenTarget(settings);
    return {
        target,
        min: MIN_LAYER0_OUTPUT_TOKENS,
        max: Math.round(target * LAYER_HARD_MAX_RATIO.l0),
    };
}

/**
 * Compute the narrow narrative grace ceiling used to avoid retrying near-miss
 * outputs from slow providers. The model-facing hard maximum remains the
 * normal Layer 0 bound.
 * @param {Partial<ExtensionSettings>} [settings]
 */
export function getLayer0SummaryRepairCeiling(settings = {}) {
    return Math.round(getLayer0SummaryTokenTarget(settings) * LAYER0_REPAIR_RATIO);
}

/**
 * Build attempt-local repair feedback for a rejected Layer 0 output.
 * @param {object} p
 * @param {object} [p.diagnostics]
 * @param {'too-short' | 'too-long'} [p.reason]
 * @param {number} [p.outputTokens]
 * @param {{ target: number, min: number, max: number }} [p.bounds]
 */
export function buildLayer0SizeRepairFeedback({ diagnostics, reason, outputTokens, bounds }) {
    const resolvedDiagnostics =
        diagnostics ||
        buildRepairDiagnostics({
            scope: 'Layer 0',
            totalTokens: outputTokens ?? 0,
            sections: [
                {
                    id: 'narrative',
                    label: '<narrative>',
                    actualTokens: outputTokens ?? 0,
                    targetTokens: bounds?.target ?? 0,
                    hardMaxTokens: bounds?.max ?? 0,
                    minimumTokens: reason === 'too-short' ? (bounds?.min ?? 0) : 0,
                },
            ],
        });
    const tooShort = resolvedDiagnostics.violations.some(
        (section) => section.reason === 'below-minimum',
    );
    return formatRepairDiagnostics(resolvedDiagnostics, {
        instructions: [
            tooShort
                ? 'repair: restore omitted changes, causes and open obligations from the passage.'
                : 'target: stay under the <narrative> target and hard maximum.',
        ],
    });
}

/**
 * Validate exact Layer 0 output size after structural validation.
 * @param {string} text - Cleaned summarizer output
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 * @returns {Promise<{ valid: true, error: null, repairFeedback: '' } | { valid: false, error: Error & { retryable?: boolean }, repairFeedback: string, diagnostics: object, oversizedNarrative?: string }>}
 */
export async function validateLayer0OutputSize(text, profile) {
    const guard = profile?.policy?.sizeGuard;
    if (!guard) {
        return { valid: true, error: null, repairFeedback: '' };
    }

    const narrative = extractLayer0Narrative(text);
    const [outputTokens, narrativeTokens] = await Promise.all([
        countTextTokens(text),
        countTextTokens(narrative),
    ]);

    const diagnostics = buildLayer0SizeDiagnostics({
        text,
        bounds: guard,
        narrativeRepairCeiling: guard.repairCeiling,
        provenance: profile.provenance,
        outputTokens: outputTokens.count,
        narrative,
        narrativeTokenCount: narrativeTokens.count,
    });

    if (diagnostics.violations.length > 0) {
        return rejectLayer0Size(diagnostics, {
            targetTokens: guard.target,
            layer: 'l0',
        });
    }

    if (narrativeTokens.count > guard.max && narrativeTokens.count <= guard.repairCeiling) {
        debug(
            `Accepted Layer 0 narrative within repair grace: ${narrativeTokens.count} tokens (prompt maximum ${guard.max}, repair ceiling ${guard.repairCeiling})`,
        );
    }

    return { valid: true, error: null, repairFeedback: '' };
}

/**
 * Build structured size diagnostics for a Layer 0 draft. Section specs mirror
 * the promotion diagnostics shape from buildRepairDiagnostics but keep their
 * own gating: the narrative minimum applies only to substantial sources and
 * hard maximums apply only past the repair ceilings.
 * @param {object} p
 * @param {string} p.text - Cleaned draft, reported as the rejected draft
 * @param {{ target: number, min: number, max: number }} p.bounds - Layer 0 token bounds
 * @param {number} p.narrativeRepairCeiling - Narrative token ceiling eligible for repair
 * @param {import('./call-profile.js').CallProvenance} p.provenance
 * @param {number} p.outputTokens - Total draft tokens
 * @param {string} p.narrative - Narrative section text
 * @param {number} p.narrativeTokenCount - Narrative section token count
 * @returns {object} From buildRepairDiagnostics
 */
function buildLayer0SizeDiagnostics({
    text,
    bounds,
    narrativeRepairCeiling,
    provenance,
    outputTokens,
    narrative,
    narrativeTokenCount,
}) {
    const sourceTokens = getSourceTokenCount(provenance);
    const narrativeTooLong = narrativeTokenCount > narrativeRepairCeiling;
    return buildRepairDiagnostics({
        scope: 'Layer 0',
        totalTokens: outputTokens,
        sections: [
            {
                id: 'narrative',
                label: '<narrative>',
                actualTokens: narrativeTokenCount,
                targetTokens: bounds.target,
                hardMaxTokens: narrativeTooLong ? bounds.max : 0,
                minimumTokens: sourceTokens > SUBSTANTIAL_SOURCE_TOKEN_THRESHOLD ? bounds.min : 0,
                text: narrative,
                repairInstruction: narrativeTooLong
                    ? 'remove scene replay, repeated dialogue, micro-actions, and transient detail while preserving durable chronology'
                    : '',
                preservationInstruction:
                    'keep the accepted event chronology and wording exactly as written',
            },
        ],
        rejectedDraft: text,
    });
}

/**
 * Isolate the enveloped narrative body of a Layer 0 draft: the prose between
 * the <narrative> open and close tags.
 * @param {string} text - Cleaned summarizer output
 */
function extractLayer0Narrative(text) {
    const envelope = parseNarrativeEnvelope(text);
    return envelope ? envelope.body.trim() : '';
}

/**
 * Check the structural Output Envelope contract shared by Layer 0 and
 * promotion drafts: one <narrative> envelope starting the output, a non-empty
 * body, and no duplicate close tags. Layer 0 allows at most one trailing
 * scene-time line; promotion allows no trailing text at all.
 * @param {string} text - Cleaned summarizer output
 * @param {{ allowSceneTimeTail: boolean }} options
 */
function validateNarrativeStructure(text, { allowSceneTimeTail }) {
    const envelope = parseNarrativeEnvelope(text);
    if (!envelope) {
        return 'missing <narrative> envelope';
    }
    if (envelope.tail.toLowerCase().includes('</narrative>')) {
        return 'duplicate </narrative>';
    }
    if (!envelope.body.trim()) {
        return 'empty <narrative> body';
    }
    const tailLines = envelope.tail
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (tailLines.length === 0) {
        return '';
    }
    const sceneTimeLines = tailLines.filter(
        (line) => SCENE_TIME_TAIL_LINE_RE.test(line) || BARE_SCENE_TIME_TAIL_LINE_RE.test(line),
    );
    if (!allowSceneTimeTail) {
        return sceneTimeLines.length > 0
            ? 'unexpected trailer after </narrative>'
            : 'prose after </narrative>';
    }
    if (tailLines.length !== sceneTimeLines.length || sceneTimeLines.length > 1) {
        return 'prose after </narrative>';
    }
    return '';
}

/**
 * Check the structural contract for a Layer 0 draft: one <narrative> envelope
 * starting the output, a non-empty body between the tags, and after the close
 * tag only whitespace or one trailing scene-time line. The close tag is the
 * document-level contract: whatever prose follows it, the draft is rejected.
 * @param {string} text - Cleaned summarizer output
 */
export function validateLayer0Structure(text) {
    return validateNarrativeStructure(text, { allowSceneTimeTail: true });
}

/**
 * Check the structural contract for a promotion draft: one <narrative>
 * envelope starting the output, a non-empty body, and no trailing text or
 * scene-time trailer after the close tag.
 * @param {string} text - Cleaned summarizer output
 */
export function validatePromotionStructure(text) {
    return validateNarrativeStructure(text, { allowSceneTimeTail: false });
}

/**
 * @param {object} diagnostics - From buildRepairDiagnostics
 * @param {{ targetTokens?: number, layer?: 'l0' | 'l1' | 'l2' }} [sourceBudget]
 * @returns {{ valid: false, error: Error & { retryable?: boolean }, repairFeedback: string, diagnostics: object, oversizedNarrative?: string }}
 */
function rejectLayer0Size(diagnostics, sourceBudget = {}) {
    const details = diagnostics.violations
        .map((violation) => {
            if (violation.reason === 'below-minimum') {
                return `${violation.label} ${violation.actualTokens} tokens below minimum ${violation.minimumTokens}`;
            }
            return (
                `${violation.label} ${violation.actualTokens} tokens above hard maximum ` +
                `${violation.hardMaxTokens} (target ${violation.targetTokens})`
            );
        })
        .join('; ');
    const error = /** @type {Error & { retryable?: boolean }} */ (
        new Error(`Summarizer response failed L0 section size validation: ${details}`)
    );
    error.retryable = true;
    const tokenFeedback = buildLayer0SizeRepairFeedback({ diagnostics });
    const structuralFeedback = buildStructuralRepairFeedback(diagnostics, sourceBudget);
    return {
        valid: false,
        error,
        repairFeedback: structuralFeedback
            ? `${tokenFeedback}\n${structuralFeedback}`
            : tokenFeedback,
        diagnostics,
        oversizedNarrative: diagnostics.violations.find(
            (section) => section.reason === 'above-hard-maximum',
        )?.text,
    };
}

/**
 * Build the payload-side provenance fragments for a compression call: the
 * budget hint and the source-range lines. Numbers stay out of these; the
 * sentence cap belongs to the recall limits.
 * @param {Partial<ExtensionSettings>} settings
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 */
export function buildCompressionPayloadFragments(settings, profile) {
    if (!profile?.policy?.compression || profile.policy.promotionConstraints) {
        return '';
    }

    const sizeGuard = profile.policy.sizeGuard;
    if (!sizeGuard) {
        return '';
    }

    return [LAYER0_BUDGET_HINT, buildLayer0SourceRangeLine(profile.provenance)]
        .filter(Boolean)
        .join('\n\n');
}

/**
 * Build the volatile lines of the recall `limits:` section: the sentence cap
 * for both families, and the promotion repair reason when the attempt carries
 * one. Everything here changes per call; the system message never does.
 * @param {Partial<ExtensionSettings>} settings
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 */
export function buildCompressionLimits(settings, profile) {
    if (!profile?.policy?.compression) {
        return [];
    }

    if (profile.policy.promotionConstraints) {
        return buildPromotionLimits(settings, profile.provenance);
    }

    const sizeGuard = profile.policy.sizeGuard;
    if (!sizeGuard) {
        return [];
    }
    return [
        buildSizeTargetLine({
            label: '<narrative>',
            verb: 'write',
            cap: computeSentenceCap('l0', sizeGuard.target),
            unit: 'sentences',
        }),
    ];
}

/**
 * @param {Partial<ExtensionSettings>} settings
 * @param {import('./call-profile.js').SummarizerCallMetadata} metadata
 */
function buildPromotionLimits(settings, metadata = {}) {
    const targetTokens = getLayer0SummaryTokenTarget(settings);
    const layerIndex = Number(metadata.layerIndex);
    const sentenceCap = computeSentenceCap(layerIndex >= 1 ? 'l2' : 'l1', targetTokens);
    const targetLine = buildSizeTargetLine({
        label: '<narrative>',
        verb: 'merge into',
        cap: sentenceCap,
        unit: 'sentences',
        extra: buildPromotionTargetExtra(metadata),
    });
    return splitLimitLines([targetLine, buildPromotionRepairLine(metadata, targetTokens)]);
}

/**
 * @param {Array<string>} lines
 */
function splitLimitLines(lines) {
    return lines
        .flatMap((line) => String(line || '').split('\n'))
        .map((line) => line.trimEnd())
        .filter(Boolean);
}

function buildLayer0SourceRangeLine(metadata = {}) {
    const range = metadata.sourceRange;
    if (!Array.isArray(range) || range.length < 2) {
        return '';
    }
    return (
        `passage range: chat messages ${range[0]}-${range[1]}.\n` +
        'current_date_time: scene time at the end of the passage if known; omit if unknown.\n'
    );
}

/**
 * Build the trailing clause of the promotion target line: an L1+-specific
 * "compress-harder" reminder for deep-layer folds.
 * @param {object} metadata
 */
function buildPromotionTargetExtra(metadata) {
    return Number(metadata.layerIndex) >= 1
        ? 'deep fold: whole scenes merge into single outcome sentences, beat replay -> omit.'
        : '';
}

function buildPromotionRepairLine(metadata = {}, sliderTargetTokens) {
    if (!metadata.promotionRepair) {
        return '';
    }

    const repair = metadata.promotionRepair;
    const outputTokens = Number(repair.outputTokens);
    const hardMaxTokens = Number(repair.hardMaxTokens ?? repair.requiredMaxTokens);
    const tooShort = repair.reason === 'too-short';
    const rejected = String(repair.rejectedSummary || '').trim();
    const diagnostics =
        repair.diagnostics ||
        buildRepairDiagnostics({
            scope: 'Layer 1 and deeper promotion',
            totalTokens: outputTokens,
            sections: [
                {
                    id: 'draft',
                    label: '<narrative>',
                    actualTokens: outputTokens,
                    targetTokens: Number(repair.targetTokens),
                    hardMaxTokens,
                    minimumTokens: tooShort ? Number(repair.targetTokens) : 0,
                    text: rejected,
                    repairInstruction: tooShort
                        ? 'over-merged fold -> expand, restore dropped durable beats'
                        : 'rejected narrative -> macro-level prose; dialogue, scene replay, micro-actions, transient detail -> omit',
                    preservationInstruction:
                        'retain only macro-level durable chronology and continuity',
                },
            ],
            rejectedDraft: rejected,
        });
    const feedback = formatRepairDiagnostics(diagnostics);

    if (tooShort) {
        return (
            'repair: over-merged draft -> expand to restore dropped events, agreements, positions, and open hooks in macro prose.\n' +
            feedback +
            '\n'
        );
    }

    const layerIndex = Number(metadata.layerIndex);
    const sentenceCap = computeSentenceCap(layerIndex >= 1 ? 'l2' : 'l1', sliderTargetTokens);
    const sentences = countSentences(rejected);
    const overMsg =
        Number.isFinite(outputTokens) &&
        Number.isFinite(hardMaxTokens) &&
        outputTokens > hardMaxTokens &&
        sentences > 0
            ? `draft: ${sentences} sentences, limit ${sentenceCap}. cut: at least ${Math.max(1, sentences - sentenceCap)} of them. output: at most ${sentenceCap} sentences total.`
            : '';
    return (
        'repair: rejected narrative -> macro-level rewrite toward the sentence cap.\n' +
        (overMsg ? overMsg + '\n' : '') +
        'keep: macro-level durable chronology, current position, relationship and state changes, permanent rules, and unresolved hooks.\n' +
        feedback +
        '\n'
    );
}
