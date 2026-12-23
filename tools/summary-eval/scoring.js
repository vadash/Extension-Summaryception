import { strategy } from './variants.js';
import { processSummarizerResponse } from '../../src/core/summarizer-output.js';
import {
    extractDeclinedReason,
    findRefusalPattern,
    findPassageShapeRefusal,
} from '../../src/core/refusal-guard.js';
import { parseSnippet } from '../../src/core/snippet-metadata.js';
import {
    stripLeadingThinkRegion,
    parseNarrativeEnvelope,
} from '../../src/core/structural-headers.js';
import { estimateTextTokens } from '../../src/core/token-count.js';

function unpack(text, mode, promo, keys) {
    if (mode.format === 'prose') return { text };
    const raw = text.replace(/^```(?:json|xml)?\s*\n([\s\S]*?)\n```$/i, '$1');
    let rows, time, output;
    if (mode.format === 'json') {
        const item = JSON.parse(raw);
        rows = item.beats;
        time = item.current_date_time;
    } else if (mode.format === 'ledger') {
        const match = /^<beats>\s*([\s\S]*?)\s*<\/beats>\s*([\s\S]+)$/.exec(raw);
        if (!match) return null;
        rows = JSON.parse(match[1]);
        output = match[2];
    } else {
        const match =
            /^<grounded>\s*([\s\S]*?)\s*<\/grounded>\s*(?:current_date_time:\s*([^\n]+))?$/.exec(
                raw,
            );
        if (!match) return null;
        rows = match[1]
            .split(/\r?\n/)
            .filter((l) => l.trim())
            .map((line) => {
                const parts = line.split('|').map((v) => v.trim());
                if (parts.length !== 4) return null;
                const [k, t, c, s] = parts;
                return { k, t, c, s };
            });
        time = match[2];
    }
    const fields = mode.format === 'ledger' ? 'ktce' : mode.keys;
    if (
        !Array.isArray(rows) ||
        !rows.length ||
        rows.some(
            (row) =>
                !row ||
                [...fields].some((field) =>
                    field === 'k'
                        ? !keys.includes(String(row.k))
                        : typeof row[field] !== 'string' || !row[field].trim(),
                ),
        )
    )
        return null;
    if (output === undefined) {
        if (!promo && (typeof time !== 'string' || !time.trim())) return null;
        output =
            `<narrative>${rows.map((r) => r.s.trim()).join(' ')}</narrative>` +
            (promo ? '' : `\ncurrent_date_time: ${time}`);
    }
    return {
        text: output,
        rows: rows.length,
        ordered: rows.every((row) => Object.keys(row).join('') === fields),
        cueErrors: rows.filter((r) => r.c && !/^(?:\S+\s+){1,4}\S+$/.test(r.c.trim())).length,
    };
}

function grams(text) {
    const words = text.toLowerCase().match(/[\p{L}\d]+/gu) ?? [];
    return words.slice(4).map((_, i) => words.slice(i, i + 5).join(' '));
}

export async function score(record) {
    const { wire, id, profile, keys, level, prior } = record;
    if (wire.status !== 'received') return { status: wire.status };
    const raw = stripLeadingThinkRegion(wire.text).text.trim();
    const body = parseNarrativeEnvelope(raw)?.body ?? raw;
    if (extractDeclinedReason(raw) !== null) return { status: 'declined' };
    if (findRefusalPattern(body)) return { status: 'refusal' };
    if (
        !level &&
        findPassageShapeRefusal(
            body,
            (profile.provenance.passageNames ?? '').split(',').filter(Boolean),
        )
    )
        return { status: 'meta' };
    let unpacked;
    try {
        unpacked = unpack(raw, strategy(id), level > 0, keys);
    } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
    }
    if (!unpacked)
        return {
            status: 'schema',
            feedback:
                'Use the specified output format with all fields and only source keys from the passage.',
        };
    const { text, ...shape } = unpacked;
    const result = await processSummarizerResponse(text, profile);
    const { narrative, currentDateTime } = parseSnippet(result.text);
    const tokens = estimateTextTokens(narrative);
    const spans = grams(narrative),
        seen = new Set(grams(prior));
    const leaked = /<\/?(?:beats|grounded)>|"[ktcs]"\s*:|\[\d+\]/i.test(narrative);
    const status =
        record.promotionAccepted === false
            ? 'promotion-rejected'
            : result.status === 'success' && leaked
              ? 'leak'
              : result.status;
    return {
        status,
        narrative,
        currentDateTime,
        feedback: result.repairFeedback,
        tokens,
        ...shape,
        envelope: Boolean(parseNarrativeEnvelope(result.text)),
        validTime: /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]) [A-Z][a-z]{2}$/.test(
            currentDateTime ?? '',
        ),
        sentences: narrative.split(/(?<=[.!?])\s+/).filter(Boolean).length,
        repeated: spans.length ? 1 - new Set(spans).size / spans.length : 0,
        overlap: spans.filter((g) => seen.has(g)).length / Math.max(1, spans.length),
        compression: tokens / Math.max(1, profile.provenance.sourceTokensBefore),
    };
}

const mean = (values) =>
    values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
export function report(records) {
    const groups = Map.groupBy(records, (r) => `${r.run} ${r.variant} L${r.level}`);
    const rows = [];
    for (const [name, group] of groups) {
        const counts = {};
        for (const r of group) counts[r.score.status] = (counts[r.score.status] ?? 0) + 1;
        const valid = group.filter((r) => r.score.status === 'success');
        const first = group.filter((r) => !r.attempt);
        const costs = group.map((r) => r.wire.usage?.completion_tokens);
        rows.push({
            name,
            first: first.length,
            pass: first.filter((r) => r.score.status === 'success').length,
            ok: valid.length,
            attempts: group.length,
            recovered: valid.filter((r) => r.attempt > 0).length,
            keptTotal: valid.reduce((sum, r) => sum + r.score.tokens, 0),
            perAccepted:
                valid.length && costs.every(Number.isFinite)
                    ? Math.round(costs.reduce((a, b) => a + b, 0) / valid.length)
                    : null,
            stored: mean(valid.map((r) => r.score.tokens)),
            input: mean(group.map((r) => r.wire.usage?.prompt_tokens).filter(Number.isFinite)),
            output: mean(group.map((r) => r.wire.usage?.completion_tokens).filter(Number.isFinite)),
            reason: mean(
                group
                    .map((r) => r.wire.usage?.completion_tokens_details?.reasoning_tokens)
                    .filter(Number.isFinite),
            ),
            ms: mean(group.map((r) => r.wire.ms)),
            failures: Object.entries(counts)
                .filter(([k]) => k !== 'success')
                .map(([k, v]) => `${k}:${v}`)
                .join(' '),
        });
    }
    console.table(rows.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })));
}
