import { parseArgs } from 'node:util';
import { judge } from './judge.js';
import { fold } from './recursive.js';
import { loadBatches } from './fixtures.js';
import { loadPool, loadZProxy } from './provider.js';
import { ablations, screen, strategy } from './variants.js';
import { readJson, readRun, resolveDataset, runner, runWindows, safe } from './runner.js';
import { report, score } from './scoring.js';
import { estimateTextTokens } from '../../src/core/token-count.js';

const strings =
    'dataset chat env model suite variant batches turns target mode run runs concurrency repeats retries fallback timeout prior'.split(
        ' ',
    );
const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        ...Object.fromEntries(strings.map((s) => [s, { type: 'string' }])),
        rolling: { type: 'boolean' },
        span: { type: 'boolean' },
        first: { type: 'boolean' },
        source: { type: 'string' },
        route: { type: 'string' },
        'fallback-route': { type: 'string' },
        merge: { type: 'string' },
    },
});
const [command] = positionals;
function number(key, def, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const n = Number(args[key] ?? def);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid --${key}`);
    return n;
}
async function main() {
    if (command === 'judge' || command === 'grades') {
        const route = args.route;
        const fallbackRoute = args['fallback-route'];
        const maxConcurrency = route || fallbackRoute ? 3 : 8;
        const defaultConcurrency = route || fallbackRoute ? 2 : 4;
        return judge({
            runs: (args.runs ?? args.run ?? '').split(',').map(safe),
            concurrency: number('concurrency', defaultConcurrency, 1, maxConcurrency),
            model: args.model ?? (route ? 'glm-5.3-flash' : undefined),
            route,
            fallbackRoute,
            timeout: number('timeout', fallbackRoute ? 75 : 240) * 1000,
            offline: command === 'grades',
            span: args.span,
            first: args.first,
            include: args.batches?.split(','),
        });
    }
    if (command === 'score' || command === 'compare') {
        const all = [];
        for (const id of (args.runs ?? args.run ?? '').split(','))
            for (const r of await readRun(id)) {
                if (command === 'score') r.score = await score(r);
                all.push(r);
            }
        return report(all);
    }
    if (!['inspect', 'run'].includes(command))
        throw new Error('Use inspect, run, score, compare, judge or grades');
    const dataset = safe(args.dataset ?? 'external');
    const config = args.chat ? {} : await resolveDataset(dataset);
    if (!config) throw new Error('Unknown dataset');
    const mode = args.mode ?? 'clean',
        turns = number('turns', 8);
    const { player, batches } = await loadBatches(args.chat ?? config.chat, { mode, turns });
    if (command === 'inspect') {
        return console.table(
            batches.map(({ id, start, end, assistants, lines }) => {
                const text = lines.map((l) => l.text).join('\n');
                return {
                    id,
                    start,
                    end,
                    assistants,
                    messages: lines.length,
                    estimate: estimateTextTokens(text),
                    tags: text.match(/<\/?[a-z][^>]*>/gi)?.length ?? 0,
                    clocks: text.match(/\b\d{1,2}:\d{2}\b/g)?.length ?? 0,
                };
            }),
        );
    }
    const suite = args.suite ?? 'smoke';
    const variants =
        args.variant?.split(',') ??
        { smoke: ['A0', 'A5'], ablation: screen, fields: ablations, recursive: ['A2', 'A5'] }[
            suite
        ];
    if (!variants || new Set(variants).size !== variants.length)
        throw new Error('Unknown suite or duplicate variants');
    for (const promoOnly of ['P1', 'M0', 'M1'])
        if (variants.includes(promoOnly) || args.fallback === promoOnly)
            throw new Error(`Use ${promoOnly} only with --suite recursive --merge ${promoOnly}`);
    variants.forEach(strategy);
    if (args.fallback) strategy(args.fallback);
    const requested = args.batches ?? (suite === 'smoke' ? 'B01' : 'B01,B04,B06,B09');
    const selected =
        requested === 'all'
            ? batches
            : requested.split(',').map((id) => batches.find((b) => b.id === id));
    if (selected.includes(undefined) || new Set(selected).size !== selected.length)
        throw new Error('Missing or duplicate batch');
    const target = number('target', 280, 80, 700);
    const run = safe(args.run);
    const pool = args.route
        ? loadZProxy(args.route, args.model)
        : await loadPool(args.env ?? config.env, args.model);
    const session = await runner({
        pool,
        run,
        dataset,
        mode,
        turns,
        target,
        player,
        lastIndex: batches.at(-1).end,
        timeout: number('timeout', 240) * 1000,
    });
    if (suite === 'recursive') {
        const merges = (args.merge ?? 'A2,A5').split(',');
        merges.forEach(strategy);
        await fold(session, {
            source: safe(args.source),
            variants,
            merges,
            batches,
            rolling: args.rolling,
            target,
            dataset,
            mode,
        });
        return report(session.results);
    }
    const frozen = args.prior ? await readJson(args.prior) : {};
    await runWindows(session, {
        variants,
        batches: selected,
        frozen,
        rolling: args.rolling,
        concurrency: args.route ? number('concurrency', 2, 1, 3) : number('concurrency', 4, 1, 8),
        repeats: number('repeats', 1),
        retries: number('retries', 0, 0, 4),
        fallback: args.fallback,
    });
    report(session.results);
}
await main();
