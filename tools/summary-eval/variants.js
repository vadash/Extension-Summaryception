import { buildSummarizerPipelineInput } from '../../src/core/summarizer-request.js';
import { buildPassageNameCensus } from '../../src/core/refusal-guard.js';
import { defaultSettings } from '../../src/foundation/constants.js';
import { appendRecallFeedback } from '../../src/foundation/prompt-parts.js';

export const screen = Array.from({ length: 12 }, (_, i) => `A${i}`);
export const fields = ['s', 'ks', 'ts', 'cs', 'kcs', 'ktcs', 'ktsc'];
export const ablations = fields.map((_, i) => `G${i}`);

export function strategy(id) {
    if (![...screen, ...ablations].includes(id)) throw new Error('Unknown experiment ID');
    const json = id.startsWith('G') || ['A5', 'A8', 'A11'].includes(id);
    const format = json ? 'json' : id === 'A4' ? 'ledger' : id === 'A6' ? 'lines' : 'prose';
    return {
        id,
        format,
        keys: fields[ablations.indexOf(id)] ?? 'ktcs',
        thinking: ['A9', 'A10', 'A11'].includes(id),
        production: ['A0', 'A9'].includes(id),
        example: !['A0', 'A1', 'A3', 'A9'].includes(id),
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
    return `\n\n<example>\nplayer: Jo\n${promo || mode.format !== 'prose' ? source : source.replace(/\[\d+\] /g, '')}\nanswer:\n${answer}\n</example>`;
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

function customize(req, mode, promo, feedback) {
    const compact = mode.format === 'prose';
    const task = `source: <passage> only. <prior> is background, omit repeated history. Resolve you to <player>.
priority: accurate actors, causes and consequences before style. Retain firsts, durable shifts in trust and power, broken boundaries, obligations, outstanding amounts and deadlines. Distinguish intent from action.
${promo ? 'merge: consolidate repetitions, update stale states, drop resolved threads without ongoing consequences. Keep why the current state changed.' : 'time: use the scene clock, resolve relative dates where supported, carry the prior time if absent.'}
cut: greetings, routine movements, physical tallies, scenery and incidental props unless they change an outcome. Preserve consequential details in neutral terms.
length: respect the sentence cap. Merge related beats rather than listing actions.`;
    const style =
        mode.id === 'A3'
            ? 'Short direct sentences.'
            : req.systemPrompt
                  .split('<rules>\n')[1]
                  .split('sentence shape:')[1]
                  ?.split('preamble,')[0];
    const rules = `${mode.id === 'A3' ? style : 'sentence shape:' + style}\nNo commentary or markdown. If unable, output only <declined>reason</declined>.`;
    let system = req.systemPrompt
        .replace(/<task>[\s\S]*?<\/task>/, `<task>\n${task}\n</task>`)
        .replace(/<rules>[\s\S]*?<\/rules>/, `<rules>\n${rules}\n</rules>`);
    if (!compact)
        system = system
            .replace(
                /<role>[\s\S]*?<\/role>/,
                '<role>Compress story events into lasting narrative memory.</role>',
            )
            .replace('output: prose only, third person.', 'narrative sentences: third person.')
            .replace(/<out>[\s\S]*?<\/out>/, `<out>\n${outputRules(mode, promo)}\n</out>`);
    if (mode.example) system += example(mode, promo);
    const limits = req.recall
        .slice(req.recall.indexOf('limits:'), req.recall.lastIndexOf('</recall>'))
        .trim();
    const recall = `<recall>\nCheck actors, lasting changes, unresolved threads, chronology and duplicates.\n${feedback ? feedback + '\n' : ''}${compact ? limits : limits.replaceAll('<narrative>', 'final prose')}\n</recall>\nReturn only the <out> format now.`;
    return { system, recall };
}

export async function prepare({ batch, id, prior = '', target = 280, feedback = '', metadata }) {
    const mode = strategy(id);
    const promo = metadata?.kind === 'promotion';
    const storyTxt = batch.lines
        .map(({ index, text }) => (!promo && mode.format !== 'prose' ? `[${index}] ${text}` : text))
        .join(promo ? '\n\n' : '\n');
    const settings = { ...defaultSettings, layer0SummaryTokenTarget: target };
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
    const { system, recall } = mode.production
        ? {
              system: request.systemPrompt,
              recall: feedback
                  ? appendRecallFeedback(request.repairRecall, feedback)
                  : request.recall,
          }
        : customize(request, mode, promo, feedback);
    const user = { role: 'user', content: request.prompt };
    return {
        profile: request.profile,
        messages: [
            { role: 'system', content: system },
            user,
            ...(mode.repeat ? [user] : []),
            { role: 'user', content: recall },
        ],
    };
}
