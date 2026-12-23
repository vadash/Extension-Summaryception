import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { hash } from './provider.js';
import { prepare, strategy } from './variants.js';
import { score } from './scoring.js';
import { estimateTextTokens } from '../../src/core/token-count.js';
import { formatCompactAnchor } from '../../src/core/snippet-metadata.js';

export const local = fileURLToPath(new URL('./local/', import.meta.url));
export const synthetic = fileURLToPath(new URL('./fixtures/synthetic/', import.meta.url));
export function safe(id) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id ?? '')) throw new Error('Expected a run or dataset ID');
    return id;
}
export async function readJson(path) {
    try {
        return JSON.parse(await readFile(path, 'utf8'));
    } catch (e) {
        if (e instanceof SyntaxError) throw new Error('Invalid local JSON');
        throw e;
    }
}
export async function resolveDataset(dataset) {
    const id = safe(dataset);
    let datasets = {};
    try {
        datasets = await readJson(join(local, 'datasets.json'));
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
    if (datasets[id]) {
        return { ...datasets[id], golden: join(local, `${id}.golden.json`) };
    }
    const chat = join(synthetic, `${id}.jsonl`);
    const golden = join(synthetic, `${id}.golden.json`);
    const fallbackEnv = Object.values(datasets).find((entry) => entry?.env)?.env;
    try {
        await readFile(chat, 'utf8');
        return { chat, golden, env: fallbackEnv };
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
    }
}
export async function save(path, record) {
    await writeFile(path + '.tmp', JSON.stringify(record), { mode: 0o600 });
    await rename(path + '.tmp', path);
}
export async function readRun(run) {
    const dir = join(local, 'runs', safe(run));
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
    return Promise.all(files.map((f) => readJson(join(dir, f))));
}
export async function parallel(jobs, concurrency) {
    let i = 0;
    async function work() {
        while (i < jobs.length) await jobs[i++]();
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, work));
}
export function anchored(record) {
    return `${formatCompactAnchor([record.start, record.end], record.score.currentDateTime)} ${record.score.narrative}`;
}
export async function runner({
    pool,
    run,
    dataset,
    mode,
    turns,
    target,
    player,
    lastIndex,
    timeout,
}) {
    const dir = join(local, 'runs', safe(run));
    await mkdir(dir, { recursive: true });
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const context = {
        name1: player,
        chat: Array.from({ length: lastIndex + 1 }, (_, i) => ({ sc_id: `eval-${i}` })),
        chatMetadata: {},
        extensionSettings: {},
    };
    globalThis.SillyTavern = { getContext: () => context };
    const version = hash(
        await Promise.all(
            [
                'runner',
                'provider',
                'variants',
                'benchmark-prompts',
                'scoring',
                'fixtures',
                'recursive',
            ].map((name) => readFile(new URL(`./${name}.js`, import.meta.url), 'utf8')),
        ),
    );
    const config = {
        dataset,
        mode,
        turns,
        target,
        model: pool.model,
        provider: pool.provider,
        maxOutput: pool.maxOutput,
        temperature: 0,
        timeout,
    };
    const results = [];
    async function capture({
        variant,
        id = variant,
        batch,
        prior = '',
        attempt = 0,
        feedback = '',
        metadata,
        level = 0,
        repeat = 0,
    }) {
        const { messages, profile } = await prepare({
            batch,
            id,
            prior,
            target,
            feedback,
            metadata,
        });
        const path = join(dir, `${safe(variant)}-${safe(batch.id)}-${repeat}-${attempt}.json`);
        const inputs = {
            ...config,
            run,
            variant,
            id,
            batch: batch.id,
            start: batch.start,
            end: batch.end,
            level,
            repeat,
            attempt,
            thinking: strategy(id).thinking,
            sourceHash: hash(batch.lines),
            promptHash: hash(messages),
        };
        const fingerprint = hash(inputs);
        let record;
        try {
            record = await readJson(path);
        } catch (e) {
            if (e.code !== 'ENOENT') throw e;
        }
        if (record && record.fingerprint !== fingerprint)
            throw new Error(`Inputs changed for ${variant} ${batch.id}; use a new run ID`);
        if (!record) {
            const inputEstimate = estimateTextTokens(messages.map((m) => m.content).join('\n'));
            const wire =
                inputEstimate > pool.maxInput
                    ? { status: 'context-limit', ms: 0 }
                    : await pool.send(messages, inputs.thinking, timeout);
            record = {
                ...inputs,
                revision,
                version,
                fingerprint,
                profile,
                prior,
                messages,
                wire,
                inputEstimate,
                keys: batch.lines.map((l) => String(l.index)),
            };
            record.score = await score(record);
            await save(path, record);
            console.log(run, variant, batch.id, repeat, attempt, record.score.status, wire.ms);
        }
        results.push(record);
        return record;
    }
    return { capture, results, context };
}

export async function runWindows(
    session,
    { variants, batches, concurrency, repeats, rolling, retries, fallback, frozen = {} },
) {
    const jobs = [];
    for (let repeat = 0; repeat < repeats; repeat++)
        for (const variant of variants) {
            const history = [];
            async function window(batch) {
                const prior = rolling ? history.join('\n\n') : (frozen[batch.id] ?? '');
                let result;
                for (let attempt = 0; attempt <= retries + (fallback ? 1 : 0); attempt++) {
                    const id = attempt > retries ? fallback : variant;
                    result = await session.capture({
                        variant,
                        id,
                        batch,
                        prior,
                        attempt,
                        repeat,
                        feedback: attempt > retries ? '' : result?.score.feedback,
                    });
                    if (result.score.status === 'success') {
                        if (rolling) history.push(anchored(result));
                        return true;
                    }
                }
                return false;
            }
            if (rolling)
                jobs.push(async () => {
                    for (const batch of batches) if (!(await window(batch))) break;
                });
            else for (const batch of batches) jobs.push(() => window(batch));
        }
    await parallel(jobs, concurrency);
}
