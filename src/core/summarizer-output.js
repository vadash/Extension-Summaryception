import { NOTIFY_EVENTS } from '../foundation/constants.js';
import { debug, warn } from '../foundation/logger.js';
import {
    validateLayer0OutputSize,
    validateLayer0Structure,
    validatePromotionStructure,
} from './layer0-compression.js';
import {
    extractDeclinedReason,
    findPassageShapeRefusal,
    findRefusalPattern,
} from './refusal-guard.js';
import { silentAdapter } from './notify.js';
import {
    normalizeStructuralHeaderLines,
    parseNarrativeEnvelope,
    stripLeadingThinkRegion,
} from './structural-headers.js';
import { getSourceTokenCount, SUBSTANTIAL_SOURCE_TOKEN_THRESHOLD } from './token-budget.js';
import { countChineseIdeographs, stripChineseIdeographs } from './cn-text.js';

// ─── Output Cleaning ─────────────────────────────────────────────────

const VISIBLE_CHARACTER_REGEX = /\S/gu;
const OUTPUT_DASH_REGEX = /[\u2014\u2015]/g;
const HORIZONTAL_WHITESPACE_RUN_REGEX = /[^\S\r\n]+/g;
const OUTER_CODE_FENCE_REGEX = /^```[a-z0-9_-]*[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/i;
const MAX_CHINESE_IDEOGRAPH_RATIO = 0.05;
const MIN_OUTPUT_TOKENS_FOR_SUBSTANTIAL_SOURCE = 30;
const MIN_OUTPUT_CHARS_FOR_SUBSTANTIAL_SOURCE = 150;

/**
 * Strip reasoning tags, thinking blocks, and other model artifacts from the
 * summarizer output. The configured strip patterns arrive frozen on the call
 * policy, so this module never reads the settings store.
 * @param {string} raw
 * @param {import('./call-profile.js').CallProfilePolicy} [policy] - Frozen policy resolved at dispatch
 */
function cleanSummarizerOutput(raw, policy) {
    let text = raw;

    const thinkRegion = stripLeadingThinkRegion(text);
    if (thinkRegion.stripped) {
        // A leaked reasoning step is reported, not rejected: the envelope
        // after it is the answer the model actually settled on.
        debug('Stripped one leading think region from the summarizer response.');
        text = thinkRegion.text;
    }

    text = unwrapOuterCodeFence(text);

    // Normalize before stripping configured patterns: a legacy bracket header
    // must become the envelope the rest of the chain parses, and a strip
    // pattern must never see the pre-normalization spelling.
    text = normalizeStructuralHeaderLines(text);

    const blockPatterns = [
        /<\|channel>thought[\s\S]*?<channel\|>/gi,
        /<thinking>[\s\S]*?<\/thinking>/gi,
        /<output>([\s\S]*?)<\/output>/gi,
        /<reasoning>[\s\S]*?<\/reasoning>/gi,
        /<thought>[\s\S]*?<\/thought>/gi,
        /<reflect>[\s\S]*?<\/reflect>/gi,
        /<inner_monologue>[\s\S]*?<\/inner_monologue>/gi,
    ];

    for (const regex of blockPatterns) {
        // For <output> tags, keep the content inside
        if (regex.source.includes('output')) {
            text = text.replace(regex, '$1');
        } else {
            text = text.replace(regex, '');
        }
    }

    for (const pattern of policy?.stripPatterns || []) {
        while (text.includes(pattern)) {
            text = text.replace(pattern, '');
        }
    }

    if (policy?.stripChineseIdeographs) {
        text = text.replace(OUTPUT_DASH_REGEX, ' ').replace(HORIZONTAL_WHITESPACE_RUN_REGEX, ' ');
    }

    text = cleanWhitespace(text);

    return text;
}

/**
 * @param {string} cleanedResult - Output after standard artifact cleanup
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 */
function applyChineseOutputPolicy(cleanedResult, profile) {
    if (!profile?.policy?.stripChineseIdeographs) {
        return { text: cleanedResult, error: null, percent: null, repairFeedback: '' };
    }

    const stats = getChineseIdeographStats(cleanedResult);
    if (stats.chineseIdeographs > 0 && stats.ratio > MAX_CHINESE_IDEOGRAPH_RATIO) {
        const percent = (stats.ratio * 100).toFixed(1);
        const error = /** @type {Error & { retryable?: boolean }} */ (
            new Error(`CN ideograph ratio ${percent}% exceeds 5%`)
        );
        error.retryable = true;
        return {
            text: '',
            error,
            percent,
            repairFeedback:
                `CN ideographs were ${percent}% of visible characters, above the 5% limit. ` +
                'Rewrite in English without Han characters. Convey facts from Han text without quoting it.',
        };
    }

    return {
        text: cleanWhitespace(stripChineseIdeographs(cleanedResult)),
        error: null,
        percent: null,
        repairFeedback: '',
    };
}

/**
 * Validate cleaned summarizer output before it can be committed: the Refusal
 * Guard (declined marker, then the layer0-family envelope, lexical, and
 * passage-shape checks) and the minimum-output rule for substantial sources.
 * @param {string} text - Cleaned summarizer output
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 * @returns {{ valid: true, error: null } | { valid: false, error: Error & { retryable?: boolean }, tooShort: boolean, refusal: boolean }}
 */
function validateSummarizerOutputIntegrity(text, profile) {
    const output = String(text || '').trim();

    // A confessed Refusal short-circuits every further analysis: the model
    // said it declined, and the reason is the diagnosis.
    const declined = declinedRejection(output);
    if (declined) {
        return rejectIntegrity(declined, { refusal: true });
    }

    const policyRejection = compressionPolicyRejection(output, profile);
    if (policyRejection) {
        return rejectIntegrity(policyRejection.reason, { refusal: policyRejection.refusal });
    }

    const sourceTokens = getSourceTokenCount(profile?.provenance);
    const tooShort = tooShortRejection(output, sourceTokens);
    if (tooShort) {
        return rejectIntegrity(tooShort, { tooShort: true });
    }

    return { valid: true, error: null };
}

/**
 * @param {string} output - Cleaned summarizer output
 */
function declinedRejection(output) {
    const declinedReason = extractDeclinedReason(output);
    if (declinedReason === null) {
        return '';
    }
    return declinedReason
        ? `declined the summarization task: ${declinedReason}`
        : 'declined the summarization task';
}

/**
 * @param {string} output - Cleaned summarizer output
 * @param {number} sourceTokens - Source token count from the call's provenance
 */
function tooShortRejection(output, sourceTokens) {
    if (sourceTokens <= SUBSTANTIAL_SOURCE_TOKEN_THRESHOLD || !isOutputTooShortForSource(output)) {
        return '';
    }
    const stats = getApproximateOutputStats(output);
    return (
        `output too short for ${sourceTokens} source tokens ` +
        `(${stats.tokens} tokens, ${stats.characters} characters)`
    );
}

/**
 * @param {string} output - Cleaned summarizer output
 * @param {import('./call-profile.js').CallProfilePolicy | undefined} policy
 */
function structuralContractRejection(output, policy) {
    if (policy?.sizeGuard) {
        return validateLayer0Structure(output);
    }
    if (policy?.promotionConstraints) {
        return validatePromotionStructure(output);
    }
    return '';
}

/**
 * The compression-call policy contract: envelope structure for both Layer 0
 * and promotion calls, the lexical refusal net for every compression call,
 * and the passage-shape signal for the layer0 family on a substantial source.
 * @param {string} output - Cleaned summarizer output
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 * @returns {{ reason: string, refusal: boolean } | null}
 */
function compressionPolicyRejection(output, profile) {
    const policy = profile?.policy;
    const structuralError = structuralContractRejection(output, policy);
    if (structuralError) {
        return { reason: structuralError, refusal: false };
    }

    // The lexical net runs for every compression call, Layer 0 family and
    // promotion alike. Patterns require refusal or meta-text framing so
    // in-story narration inside the envelope stays inert.
    if (policy?.compression) {
        const refusalKind = findRefusalPattern(narrativeBodyOf(output));
        if (refusalKind) {
            return { reason: `refusal pattern (${refusalKind}) in narrative body`, refusal: true };
        }
    }

    if (policy?.sizeGuard) {
        const shapeRejection = findPassageShapeRejection(output, profile);
        if (shapeRejection) {
            return { reason: shapeRejection, refusal: true };
        }
    }
    return null;
}

/**
 * @param {string} output - Cleaned summarizer output
 */
function narrativeBodyOf(output) {
    const envelope = parseNarrativeEnvelope(output);
    return envelope ? envelope.body : output;
}

/**
 * The passage-shape signal for a substantial Layer 0 source: a body that
 * names none of the passage's recurring characters while describing the text
 * itself is a meta-describing Refusal.
 * @param {string} output - Cleaned summarizer output
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 */
function findPassageShapeRejection(output, profile) {
    const sourceTokens = getSourceTokenCount(profile?.provenance);
    if (sourceTokens <= SUBSTANTIAL_SOURCE_TOKEN_THRESHOLD) {
        return '';
    }
    const censusNames = String(profile?.provenance?.passageNames || '')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
    if (findPassageShapeRefusal(narrativeBodyOf(output), censusNames)) {
        return (
            'passage-shape refusal: body names none of the passage names ' +
            `(${censusNames.join(', ')}) while describing the text itself`
        );
    }
    return '';
}

/**
 * @param {string} text
 */
function getChineseIdeographStats(text) {
    const source = String(text || '');
    const chineseIdeographs = countChineseIdeographs(source);
    const visibleCharacters = countMatches(source, VISIBLE_CHARACTER_REGEX);
    return {
        chineseIdeographs,
        visibleCharacters,
        ratio: visibleCharacters > 0 ? chineseIdeographs / visibleCharacters : 0,
    };
}

/**
 * Unwrap a single outer markdown code fence so fenced envelopes pass
 * structural validation without wasting a retry. Separate fenced blocks stay
 * untouched so prose between them is never fused.
 * @param {string} text
 */
function unwrapOuterCodeFence(text) {
    const match = OUTER_CODE_FENCE_REGEX.exec(text.trim());
    if (!match || /^```/m.test(match[1])) {
        return text;
    }
    return match[1];
}

function cleanWhitespace(text) {
    return String(text || '')
        .replace(/\n{3,}/g, '\n')
        .trim();
}

function countMatches(text, regex) {
    return text.match(regex)?.length || 0;
}

function isOutputTooShortForSource(text) {
    const stats = getApproximateOutputStats(text);
    return (
        stats.tokens < MIN_OUTPUT_TOKENS_FOR_SUBSTANTIAL_SOURCE &&
        stats.characters < MIN_OUTPUT_CHARS_FOR_SUBSTANTIAL_SOURCE
    );
}

function getApproximateOutputStats(text) {
    const source = String(text || '').trim();
    return {
        tokens: source ? source.split(/\s+/).filter(Boolean).length : 0,
        characters: source.length,
    };
}

/**
 * @param {string} reason
 * @param {{ tooShort?: boolean, refusal?: boolean }} [flags]
 */
function rejectIntegrity(reason, { tooShort = false, refusal = false } = {}) {
    const error = /** @type {Error & { retryable?: boolean }} */ (
        new Error(`Summarizer response failed integrity validation: ${reason}`)
    );
    error.retryable = true;
    return { valid: /** @type {const} */ (false), error, tooShort, refusal };
}

// ─── Response Processing ──────────────────────────────────────────────

/**
 * @param {string} rawResult - Raw provider output
 * @param {import('./call-profile.js').CallProfile} profile - Call profile resolved at dispatch
 * @param {import('./notify.js').NotifyAdapter} [notify] - Notify adapter for the language-mix rejection; defaults to the silent adapter
 * @returns {Promise<{ status: 'success', text: string, error: null, repairFeedback: '' } | { status: 'empty' | 'cn-rejected' | 'integrity-rejected' | 'size-rejected', text: string, error: Error & { retryable?: boolean }, repairFeedback: string, oversizedNarrative?: string, refusal?: boolean }>} Rejected attempts keep the cleaned LLM output in `text` for the attempt log; only `empty` has none.
 */
export async function processSummarizerResponse(rawResult, profile, notify = silentAdapter) {
    const cleanedResult = cleanSummarizerOutput((rawResult || '').trim(), profile?.policy);
    const chinesePolicyResult = applyChineseOutputPolicy(cleanedResult, profile);

    if (chinesePolicyResult.error) {
        notifyLanguageMixRejection(chinesePolicyResult.percent, notify);
        return {
            status: 'cn-rejected',
            text: cleanedResult,
            error: chinesePolicyResult.error,
            repairFeedback: chinesePolicyResult.repairFeedback,
        };
    }

    if (!chinesePolicyResult.text) {
        return {
            status: 'empty',
            text: '',
            error: new Error('Empty response from summarizer'),
            repairFeedback: '',
        };
    }

    const integrityResult = validateSummarizerOutputIntegrity(chinesePolicyResult.text, profile);
    if (!integrityResult.valid) {
        warn(integrityResult.error.message);
        const contract = profile.policy.promotionConstraints
            ? 'contract: output only one <narrative> envelope. No trailer or source anchors.'
            : 'contract: output one <narrative> envelope. Only if the final scene date and hour are known, add current_date_time: YYYY-MM-DD HH ddd.';
        return {
            status: 'integrity-rejected',
            text: chinesePolicyResult.text,
            error: integrityResult.error,
            refusal: integrityResult.refusal,
            repairFeedback: integrityResult.tooShort
                ? `repair: restore omitted changes, causes and open obligations from the passage.\n${contract}`
                : contract,
        };
    }

    const sizeResult = await validateLayer0OutputSize(chinesePolicyResult.text, profile);
    if (!sizeResult.valid) {
        warn(sizeResult.error.message);
        return {
            status: 'size-rejected',
            text: chinesePolicyResult.text,
            error: sizeResult.error,
            repairFeedback: sizeResult.repairFeedback,
            oversizedNarrative: sizeResult.oversizedNarrative,
        };
    }

    return {
        status: 'success',
        text: chinesePolicyResult.text,
        error: null,
        repairFeedback: '',
    };
}

/**
 * Emit the structured language-mix event without coupling the output module to
 * UI side effects.
 * @param {string | null} percent
 * @param {import('./notify.js').NotifyAdapter} notify - Notify adapter threaded from the response processing
 */
function notifyLanguageMixRejection(percent, notify) {
    const displayPercent = percent || '?';
    warn(
        `Summarizer response rejected: CN ideographs were ${displayPercent}% of visible characters.`,
    );
    notify.transient({
        kind: NOTIFY_EVENTS.LANGUAGE_MIX_RETRY,
        percent: displayPercent,
    });
}
