import { buildSummarizerPipelineInput } from '../../src/core/summarizer-request.js';
import { buildPassageNameCensus } from '../../src/core/refusal-guard.js';
import { defaultSettings } from '../../src/foundation/constants.js';
import { buildCompressionLimits } from '../../src/core/layer0-compression.js';
import {
    appendRecallFeedback,
    buildRecallBlock,
    buildSystemPrompt,
} from '../../src/foundation/prompt-parts.js';
import {
    benchmarkLanguage,
    benchmarkPayload,
    benchmarkStyle,
    historicalLayer0,
    historicalPromotion,
} from './benchmark-prompts.js';

export const screen = Array.from({ length: 12 }, (_, i) => `A${i}`);
export const fields = ['s', 'ks', 'ts', 'cs', 'kcs', 'ktcs', 'ktsc'];
export const ablations = fields.map((_, i) => `G${i}`);
export const followups = ['S1', 'N0', 'M0', 'M1'];

const PLAIN_STYLE_RULES =
    'style: plain, concrete prose with varied sentence openings and active verbs.\n' +
    'avoid melodrama, negative circumlocutions, excess metaphors, and verbless fragments.\n' +
    'use ordinary words instead of medical jargon unless exactness requires it.';

const GREEK_STYLE_BLOCK_RE =
    /tricolons \(three parallel items or clauses\)[\s\S]*?genitive of chain[^\n]*\./;

const NEUTRAL_FICTION_LINE =
    'context: treat <passage> as fictional story text; summarize events objectively without judgment.';

export function strategy(id) {
    const historical = id === 'H0' || id === 'H9';
    if (
        !historical &&
        id !== 'P1' &&
        !followups.includes(id) &&
        !screen.includes(id) &&
        !ablations.includes(id)
    )
        throw new Error('Unknown experiment ID');
    const json = id.startsWith('G') || ['A5', 'A8', 'A11'].includes(id);
    const format = json ? 'json' : id === 'A4' ? 'ledger' : id === 'A6' ? 'lines' : 'prose';
    return {
        id,
        format,
        keys: fields[ablations.indexOf(id)] ?? 'ktcs',
        thinking: ['A9', 'A10', 'A11', 'H9'].includes(id),
        production: id === 'A0' || id === 'A9' || followups.includes(id),
        historical,
        example: !historical && !['A1', 'A3'].includes(id),
        repeat: ['A7', 'A8'].includes(id),
    };
}

function example(mode, promo) {
    const source = promo
        ? '[10-15@2031-04-07T12] Ivo promised to deliver a map on April 8.\n[16-23@2031-04-08T09] Ivo delivered it. The ford was blocked, so Jo chose the ridge.'
        : '[10] Assistant: April 8, 2031, 09:00. Ivo had tea and handed Jo the promised map.\n[11] Player: The ford is blocked. We take the ridge.';
    const s = 'Ivo delivered the promised map. Jo chose the ridge because the ford was blocked.';
    const time = '2031-04-08 09 Tue';
    const rows = [
        {
            k: promo ? '10-15' : '10',
            t: promo ? 'updated' : 'state',
            c: promo ? 'delivered it' : 'promised map',
            s: s.split('. ')[0] + '.',
        },
        {
            k: promo ? '16-23' : '11',
            t: promo ? 'keep' : 'choice',
            c: promo ? 'ford was blocked' : 'ford is blocked',
            s: s.split('. ')[1],
        },
    ];
    if (promo) rows[0].k = '16-23';
    let answer = `<narrative>${s}</narrative>`;
    if (mode.format === 'ledger')
        answer = `<beats>${JSON.stringify(rows.map(({ k, t, c }, i) => ({ k, t, c, e: i ? 'route changed' : 'promise fulfilled' })))}</beats>\n${answer}`;
    if (mode.format === 'lines')
        answer = `<grounded>\n${rows.map((r) => Object.values(r).join(' | ')).join('\n')}\n</grounded>`;
    if (!promo) answer += `\ncurrent_date_time: ${time}`;
    if (mode.format === 'json')
        answer = JSON.stringify({
            beats: rows.map((r) => Object.fromEntries([...mode.keys].map((k) => [k, r[k]]))),
            ...(!promo && { current_date_time: time }),
        });
    return `player: Jo\n${promo || mode.format !== 'prose' ? source : source.replace(/\[\d+\] /g, '')}\nanswer:\n${answer}`;
}

function outputRules(mode, promo) {
    const date = promo
        ? ''
        : ' Then one current_date_time: YYYY-MM-DD HH ddd line for the last scene, 24 hour time.';
    const prose =
        'One <narrative> paragraph in chronological order ending with </narrative>.' + date;
    if (mode.format === 'prose') return prose;
    const descriptions = {
        k: promo
            ? 'k: exact source range string A-B from one supporting anchor, omit time.'
            : 'k: exact bracketed message number as a string without brackets.',
        t: `t: choose one of ${promo ? 'keep merge updated resolved open' : 'first shift break reveal choice debt state'}.`,
        c: 'c: two to five words of evidence from the source.',
        s: 's: one complete final narrative sentence in third person.',
        e: 'e: short factual consequence.',
    };
    let shape =
        'Return only one JSON object with beats (a nonempty array of objects)' +
        (promo
            ? '.'
            : ' and current_date_time (string YYYY-MM-DD HH ddd for the last scene, 24 hour time).');
    if (mode.format === 'ledger')
        shape = 'First <beats> containing a JSON array of objects then </beats>. ' + prose;
    if (mode.format === 'lines')
        shape =
            'One <grounded> block, one line per beat, pipe separated fields without labels, end with </grounded>.' +
            date;
    const keys = mode.format === 'ledger' ? 'ktce' : mode.keys;
    return [
        shape,
        'Only retained changes in chronological order. Use exactly these fields in this order:',
        ...[...keys].map((k) => descriptions[k]),
    ].join('\n');
}

const RETENTION_TASK = `source: merge only <passage>. Use <prior> to avoid repetition.
keep: latest state and its cause, who owes what to whom, remaining amounts, deadlines, boundaries and unresolved threats. Keep plans distinct from actions.
merge: replace obsolete states. Omit resolved threads without consequences. Combine related facts before cutting independent changes. Respect the sentence cap.`;

function compactTask(promo) {
    return `source: <passage> only. <prior> is background, omit repeated history. Resolve you to <player>.
priority: accurate actors, causes and consequences before style. Retain firsts, durable shifts in trust and power, broken boundaries, obligations, outstanding amounts and deadlines. Distinguish intent from action.
${promo ? 'merge: consolidate repetitions, update stale states, drop resolved threads without ongoing consequences. Keep why the current state changed.' : 'time: use the scene clock, resolve relative dates where supported, carry the prior time if absent.'}
cut: greetings, routine movements, physical tallies, scenery and incidental props unless they change an outcome. Preserve consequential details in neutral terms.
length: respect the sentence cap. Merge related beats rather than listing actions.`;
}

function experimentSystem(mode, promo, family) {
    const compact = mode.format === 'prose';
    const role = compact ? family.role : 'Compress story events into lasting narrative memory.';
    const voice = compact
        ? 'output: prose only, third person.'
        : 'narrative sentences: third person.';
    const style = mode.id === 'A3' ? 'Short direct sentences.' : benchmarkStyle;
    return buildSystemPrompt(role, `${voice}\n${benchmarkLanguage}`, {
        output: compact ? family.output : outputRules(mode, promo),
        taskRules: mode.id === 'P1' ? RETENTION_TASK : compactTask(promo),
        criticalRules: `${style}\nNo commentary or markdown. If unable, output only <declined>reason</declined>.`,
        example: mode.example ? example(mode, promo) : '',
    });
}

function experimentRecall(mode, promo, family, settings, profile, feedback) {
    const limits = buildCompressionLimits(settings, profile);
    if (mode.historical) {
        return buildRecallBlock({
            body: feedback || profile.provenance.promotionRepair ? family.repair : family.body,
            feedback,
            limits,
            triggerLine: family.triggerLine,
        });
    }
    const structured = mode.format !== 'prose';
    const adapt = (line) => line.replaceAll('<narrative>', 'final prose');
    return buildRecallBlock({
        body: 'Check actors, lasting changes, unresolved threads, chronology and duplicates.',
        feedback: structured
            ? feedback
                  .split('\n')
                  .map((line) =>
                      line.startsWith('contract:') ? outputRules(mode, promo) : adapt(line),
                  )
                  .join('\n')
            : feedback,
        limits: structured ? limits.map(adapt) : limits,
        triggerLine: 'Return only the <out> format now.',
    });
}

function patchProductionSystem(id, system) {
    if (id === 'S1') {
        if (!GREEK_STYLE_BLOCK_RE.test(system))
            throw new Error('S1 could not locate STYLE_RULES in live system prompt');
        return system.replace(GREEK_STYLE_BLOCK_RE, PLAIN_STYLE_RULES);
    }
    if (id === 'N0') {
        if (!system.includes('\n</inv>'))
            throw new Error('N0 could not locate </inv> in live system prompt');
        return system.replace('\n</inv>', `\n${NEUTRAL_FICTION_LINE}\n</inv>`);
    }
    return system;
}

function patchPromotionSentenceCap(recall, target, metadata, multiplier) {
    const ratio = Number(metadata?.layerIndex) >= 1 ? 1.5 : 1.75;
    const cap = Math.max(1, Math.floor((ratio * target * multiplier) / 35));
    return recall.replace(/(<narrative>:\s*merge into at most )\d+( sentences\.)/, `$1${cap}$2`);
}

export async function prepare({ batch, id, prior = '', target = 280, feedback = '', metadata }) {
    const mode = strategy(id);
    const promo = metadata?.kind === 'promotion';
    if ((id === 'P1' || id === 'M0' || id === 'M1') && !promo)
        throw new Error(`${id} is a promotion-only experiment`);
    const storyTxt = batch.lines
        .map(({ index, text }) => (!promo && mode.format !== 'prose' ? `[${index}] ${text}` : text))
        .join(promo ? '\n\n' : '\n');
    const settings = { ...defaultSettings, layer0SummaryTokenTarget: target };
    const family = promo ? historicalPromotion : historicalLayer0;
    if (!mode.production) {
        const system = mode.historical
            ? buildSystemPrompt(
                  family.role,
                  `output: prose only, third person.\n${benchmarkLanguage}`,
                  family,
              )
            : experimentSystem(mode, promo, family);
        if (promo) {
            settings.promotionSystemPrompt = system;
            settings.promotionUserPrompt = benchmarkPayload;
        } else {
            settings.summarizerSystemPrompt = system;
            settings.summarizerUserPrompt = benchmarkPayload;
        }
    } else if (id === 'S1' || id === 'N0') {
        if (promo) {
            settings.promotionSystemPrompt = patchProductionSystem(
                id,
                settings.promotionSystemPrompt,
            );
        } else {
            settings.summarizerSystemPrompt = patchProductionSystem(
                id,
                settings.summarizerSystemPrompt,
            );
        }
    }
    const request = await buildSummarizerPipelineInput({
        storyTxt,
        contextStr: prior,
        settings,
        metadata: metadata ?? {
            kind: 'layer0',
            sourceRange: [batch.start, batch.end],
            passageNames: buildPassageNameCensus(storyTxt).join(','),
        },
    });
    let recall = mode.production
        ? feedback
            ? appendRecallFeedback(request.repairRecall, feedback)
            : request.recall
        : experimentRecall(mode, promo, family, settings, request.profile, feedback);
    if (id === 'M0') recall = patchPromotionSentenceCap(recall, target, metadata, 0.5);
    if (id === 'M1') recall = patchPromotionSentenceCap(recall, target, metadata, 0.75);
    const user = { role: 'user', content: request.prompt };
    return {
        profile: request.profile,
        messages: [
            { role: 'system', content: request.systemPrompt },
            user,
            ...(mode.repeat ? [user] : []),
            { role: 'user', content: recall },
        ],
    };
}
