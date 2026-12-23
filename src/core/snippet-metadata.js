import { getChat } from '../foundation/context.js';
import { resolveScIdsToIndices } from '../foundation/message-identity.js';
import { LEADING_NARRATIVE_HEADER_RE, parseNarrativeEnvelope } from './structural-headers.js';
import { collectSnippetSourceIds } from './snippet-provenance.js';
import { unmaskGuardText } from './guard-mask.js';

const COMPACT_CURRENT_DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2})(?:\s+[a-z]{3})?$/i;
// The compact form is what the pipeline writes; the `msgs …; current …` form
// is read-side compatibility only, so stored Snippets and model echoes written
// before the one-form rule still strip cleanly.
const LEADING_SNIPPET_ANCHORS_RE =
    /^\s*(?:(?:[-*]\s*)?\[(?:\d+\s*-\s*\d+(?:@[^\]]*)?|msgs\s+(?:unknown|\d+\s*-\s*\d+)(?:\s*;[^\]]*)?)\]\s*)+/i;
const WEEKDAY_NAMES = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const CURRENT_DATE_TIME_RE =
    /^\s*(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2})(?::[0-5]\d)?)?(?:\s+([A-Za-z]{3}))?\s*$/;
const SCENE_TIME_LINE_RE = /^[^\S\r\n]*current_date_time[^\S\r\n]*[:=][^\S\r\n]*(.+)$/i;
const BARE_SCENE_TIME_LINE_RE =
    /^[^\S\r\n]*\d{4}-\d{2}-\d{2}[^\S\r\n]+\d{2}(?::\d{2})?(?:[^\S\r\n]+[A-Za-z]{3})?[^\S\r\n]*$/;

/**
 * Parse a generated Layer 0 snippet into its narrative prose and scene time.
 * Narrative-only: the Output Envelope or a legacy [NARRATIVE] header comes
 * off, and a trailing `current_date_time:` key line is lifted out of the prose
 * and normalized; everything else stays narrative text.
 * @param {string} text
 */
export function parseSnippet(text) {
    const envelope = parseNarrativeEnvelope(text);
    if (envelope) {
        return {
            narrative: stripTrailingSceneTime(envelope.body.trim()),
            currentDateTime: readSceneTime(envelope.tail || envelope.body),
        };
    }
    const source = String(text || '').trim();
    if (!source) {
        return { narrative: '', currentDateTime: undefined };
    }
    const body = source.replace(LEADING_NARRATIVE_HEADER_RE, '').trim();
    return {
        narrative: stripTrailingSceneTime(body),
        currentDateTime: readSceneTime(body),
    };
}

/**
 * Split a trailing `current_date_time:` key line off narrative prose.
 * @param {string} body - Narrative prose, wrapper already removed
 */
function stripTrailingSceneTime(body) {
    const lines = String(body || '').split(/\r?\n/);
    const lastLine = lines[lines.length - 1] || '';
    if (SCENE_TIME_LINE_RE.test(lastLine) || BARE_SCENE_TIME_LINE_RE.test(lastLine)) {
        return lines.slice(0, -1).join('\n').trimEnd();
    }
    return body;
}

/**
 * Read the `current_date_time:` key line off the last line of a text span.
 * @param {string} span - Tail after the envelope close tag, or the legacy body
 */
function readSceneTime(span) {
    const lines = String(span || '').split(/\r?\n/);
    const lastLine = lines[lines.length - 1] || '';
    const sceneTimeMatch = SCENE_TIME_LINE_RE.exec(lastLine);
    if (sceneTimeMatch) {
        return normalizeCurrentDateTime(sceneTimeMatch[1].trim());
    }
    if (BARE_SCENE_TIME_LINE_RE.test(lastLine)) {
        return normalizeCurrentDateTime(lastLine.trim());
    }
    return undefined;
}

/**
 * Derives the weekday from the ISO date in UTC, so the result never depends
 * on the host timezone, and rewrites the value's weekday token when it is
 * missing or wrong. Stored scene time keeps hour precision, so minutes are
 * dropped. Returns `undefined` when no valid ISO calendar date and hour are
 * present, so placeholders and malformed values never pollute anchors.
 * @param {string | undefined | null} value - raw current_date_time value
 */
export function normalizeCurrentDateTime(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    const match = text.match(CURRENT_DATE_TIME_RE);
    if (!match) {
        return undefined;
    }
    const [, yStr, mStr, dStr, hStr] = match;
    const year = Number(yStr);
    const month = Number(mStr);
    const day = Number(dStr);
    const hour = hStr === undefined ? 0 : Number(hStr);
    if (
        !Number.isInteger(year) ||
        !Number.isInteger(month) ||
        !Number.isInteger(day) ||
        !Number.isInteger(hour) ||
        hour < 0 ||
        hour > 23
    ) {
        return undefined;
    }
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
        Number.isNaN(date.getTime()) ||
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
    ) {
        return undefined;
    }
    const correctWeekday = WEEKDAY_NAMES[date.getUTCDay()];
    const normalizedHour = hStr || '00';
    return `${yStr}-${mStr}-${dStr} ${normalizedHour} ${correctWeekday}`;
}

/**
 * Build optional snippet metadata from generated snippet text.
 * @param {string} text
 */
export function buildSnippetMetadataFromText(text) {
    return compactMetadata({
        currentDateTime: knownStateValue(parseSnippet(text).currentDateTime),
    });
}

/**
 * Build persisted metadata for a promoted snippet.
 * @param {Array<SummaryceptionSnippet>} snippets
 */
export function buildPromotedSnippetMetadata(snippets = []) {
    const sourceMessageIds = collectSnippetSourceIds([snippets]);
    const currentDateTime = lastKnown(
        snippets.map((snippet) => knownStateValue(snippet?.currentDateTime)),
    );
    return /** @type {{ sourceMessageIds: string[], currentDateTime?: string }} */ (
        compactMetadata({ sourceMessageIds, currentDateTime })
    );
}

/**
 * Extract persisted snippet metadata.
 * @param {object} snippet
 */
export function extractSnippetMetadata(snippet = {}) {
    return /** @type {{ sourceMessageIds: string[], currentDateTime?: string }} */ (
        compactMetadata({
            sourceMessageIds: Array.isArray(snippet.sourceMessageIds)
                ? [...snippet.sourceMessageIds]
                : [],
            currentDateTime: knownStateValue(snippet.currentDateTime),
        })
    );
}

/**
 * Derive structured display metadata for a snippet. Entry layers compose
 * user-facing strings from these fields. This module returns data only.
 * @param {object} snippet
 * @param {string[]} [snippet.sourceMessageIds] - Stable source message identifiers.
 * @param {number} [snippet.mergedCount] - How many child snippets were merged in.
 * @param {number} [snippet.fromLayer] - Layer the merged children came from.
 * @param {boolean} [snippet.promoted] - Whether promotion created this snippet.
 */
export function getSnippetDisplayMeta(snippet) {
    return {
        sourceCount: snippet.sourceMessageIds?.length || 0,
        mergedCount: snippet.mergedCount || 0,
        fromLayer: snippet.fromLayer,
        promoted: Boolean(snippet.promoted),
    };
}

/**
 * Format a snippet as anchored narrative for chronology or promotion input.
 * Parses the snippet, strips any stored leading anchor from the narrative when
 * an anchor was produced, and joins anchor + narrative with single spaces.
 * @param {object} snippet
 * @param {(snippet: object) => string} [formatAnchor] - Anchor formatter; defaults to the persisted anchor
 */
export function formatAnchoredSnippetNarrative(snippet = {}, formatAnchor = formatSnippetAnchor) {
    const parsed = parseSnippet(unmaskGuardText(snippet?.text || ''));
    const anchor = formatAnchor(snippet);
    const narrative = anchor
        ? stripLeadingSnippetAnchor(parsed.narrative)
        : parsed.narrative.trim();
    return [anchor, narrative].filter(Boolean).join(' ');
}

/**
 * Format the one deterministic source/time anchor a Snippet carries in a
 * prompt: `[A-B@YYYY-MM-DDTHH]`, or `[A-B]` without a known Scene Time. One
 * form serves the summarizer context, the promotion input, and the injection,
 * so a model reads the same shape everywhere.
 * @param {object} snippet
 */
export function formatSnippetAnchor(snippet = {}) {
    const meta = extractSnippetMetadata(snippet);
    const range = resolveSnippetRange(meta.sourceMessageIds);
    if (!range) {
        return '';
    }

    return formatCompactAnchor(range, meta.currentDateTime);
}

/**
 * @param {number[]} indices - Resolved source indexes in ascending order.
 * @param {string} [currentDateTime] - Stored scene time, if known.
 */
export function formatCompactAnchor(indices, currentDateTime) {
    if (indices.length === 0) {
        return '';
    }
    const rangeText = `${indices[0]}-${indices.at(-1)}`;
    const current = formatCompactCurrentDateTime(currentDateTime);
    return current ? `[${rangeText}@${current}]` : `[${rangeText}]`;
}

/**
 * Strip a stored/generated leading chronology anchor from snippet prose.
 * @param {string} text
 */
export function stripLeadingSnippetAnchor(text) {
    let cleaned = String(text || '')
        .replace(LEADING_NARRATIVE_HEADER_RE, '')
        .trim();
    while (LEADING_SNIPPET_ANCHORS_RE.test(cleaned)) {
        cleaned = cleaned.replace(LEADING_SNIPPET_ANCHORS_RE, '').trim();
    }
    return cleaned;
}

function resolveSnippetRange(sourceMessageIds) {
    let chat;
    try {
        chat = getChat();
    } catch (_error) {
        return null;
    }
    const indices = resolveScIdsToIndices(chat, sourceMessageIds);
    if (indices.length === 0) {
        return null;
    }
    return [indices[0], indices[indices.length - 1]];
}

function knownStateValue(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || !normalizeCurrentDateTime(text)) {
        return undefined;
    }
    return text;
}

function formatCompactCurrentDateTime(value) {
    const current = knownStateValue(value);
    if (!current) {
        return '';
    }
    const match = COMPACT_CURRENT_DATE_TIME_RE.exec(current);
    return match ? `${match[1]}T${match[2]}` : current;
}

function lastKnown(values) {
    for (let i = values.length - 1; i >= 0; i--) {
        if (values[i]) {
            return values[i];
        }
    }
    return undefined;
}

function compactMetadata(metadata) {
    return Object.fromEntries(
        Object.entries(metadata).filter(([, value]) => value !== undefined && value !== ''),
    );
}
