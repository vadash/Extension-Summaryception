import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadBatches } from './fixtures.js';
import { parseMessages, parseResponse } from './provider.js';
import { readJson, resolveDataset } from './runner.js';
import { ablations, prepare, screen } from './variants.js';
import { defaultSettings } from '../../src/foundation/constants.js';
import { score } from './scoring.js';

const batch = {
    start: 1,
    end: 2,
    lines: [
        { index: 1, text: 'Player: Have you told Ada?' },
        { index: 2, text: 'Assistant: Mara refused to discuss the letter.' },
    ],
};
const sentence = 'Mara refused to discuss the letter.';
const time = '2032-02-29 13 Sun';
async function evaluate(text, id = 'A0') {
    globalThis.SillyTavern = { getContext: () => ({ name1: 'Ira' }) };
    const { profile } = await prepare({ id, batch });
    return score({
        id,
        profile,
        keys: ['1', '2'],
        level: 0,
        prior: '',
        wire: { status: 'received', text },
    });
}

for (const promotion of [false, true]) {
    const metadata = promotion ? { kind: 'promotion', layerIndex: 1 } : undefined;
    test(`${promotion ? 'promotion' : 'Layer 0'} controls isolate examples and every example matches its output schema`, async () => {
        globalThis.SillyTavern = { getContext: () => ({ name1: 'Ira' }) };
        const ids = [...screen, ...ablations, 'H0', 'H9'];
        if (promotion) ids.push('P1');
        for (const id of ids) {
            const { messages, profile } = await prepare({ batch, id, metadata });
            const system = messages[0].content;
            const example = !['H0', 'H9', 'A1', 'A3'].includes(id);
            const topLevel = system.split('\n<example>\n')[0];
            const sections = [...topLevel.matchAll(/^<\/?(?:inv|out|task|rules)>$/gm)].map(
                ([tag]) => tag,
            );
            assert.deepEqual(
                sections,
                ['<inv>', '</inv>', '<out>', '</out>', '<task>', '</task>', '<rules>', '</rules>'],
                id,
            );
            assert.equal(system.includes('\n<example>\n'), example, id);
            if (id === 'A0' || id === 'A9') {
                assert.equal(
                    system,
                    promotion
                        ? defaultSettings.promotionSystemPrompt
                        : defaultSettings.summarizerSystemPrompt,
                );
            }
            if (!example) continue;
            const exampleBlock = system.split('\n<example>\n')[1].split('\n</example>')[0];
            const outs = [...exampleBlock.matchAll(/<out>\n([\s\S]*?)\n<\/out>/g)].map((m) => m[1]);
            const answers = outs.length ? outs : [exampleBlock.split('\nanswer:\n')[1]];
            assert.equal(answers[0].includes('current_date_time'), !promotion, id);
            if (!promotion && (id === 'A0' || id === 'A9')) {
                assert.equal(answers.length, 2, id);
                assert.equal(answers[1].includes('current_date_time'), false, id);
            }
            for (const [idx, answer] of answers.entries()) {
                const result = await score({
                    id,
                    profile,
                    prior: '',
                    level: Number(promotion),
                    keys: promotion ? ['10-15', '16-23'] : ['10', '11'],
                    wire: { status: 'received', text: answer },
                });
                assert.equal(result.status, 'success', `${id}#${idx}`);
                if (idx === 0) assert.match(result.narrative, /Jo chose the ridge/, id);
                if (result.rows) assert.equal(result.ordered, true, id);
            }
        }
    });
}

test('built-in synthetic multi-genre fixture resolves 9 eight-turn batches matching its golden indices', async () => {
    const data = await resolveDataset('multi-genre');
    assert.ok(data?.chat && data?.golden);
    const { player, batches } = await loadBatches(data.chat, { mode: 'clean', turns: 8 });
    const golden = await readJson(data.golden);
    assert.equal(player, 'Darin');
    assert.equal(batches.length, 9);
    for (const batch of batches) {
        const entry = golden[batch.id];
        assert.ok(entry?.facts?.length >= 3, batch.id);
        for (const fact of entry.facts) {
            for (const index of fact.source) {
                assert.ok(
                    index >= batch.start && index <= batch.end,
                    `${batch.id} ${fact.id} source ${index} outside [${batch.start}, ${batch.end}]`,
                );
            }
        }
    }
});

test('follow-up variants S1, N0, and M1 isolate single variables against live production A0', async () => {
    globalThis.SillyTavern = { getContext: () => ({ name1: 'Ira' }) };
    const base = await prepare({ id: 'A0', batch });
    const s1 = await prepare({ id: 'S1', batch });
    assert.deepEqual(s1.messages.slice(1), base.messages.slice(1));
    assert.doesNotMatch(s1.messages[0].content, /tricolons|apophasis|litotes/);
    assert.match(s1.messages[0].content, /plain, concrete prose/);
    assert.match(s1.messages[0].content, /<example>/);

    const n0 = await prepare({ id: 'N0', batch });
    assert.deepEqual(n0.messages.slice(1), base.messages.slice(1));
    assert.match(n0.messages[0].content, /fictional story text/);

    await assert.rejects(prepare({ id: 'M1', batch }), /promotion/i);
    const l1 = await prepare({
        id: 'M1',
        batch,
        target: 280,
        metadata: { kind: 'promotion', layerIndex: 0 },
    });
    const l2 = await prepare({
        id: 'M1',
        batch,
        target: 280,
        metadata: { kind: 'promotion', layerIndex: 1 },
    });
    assert.match(l1.messages[2].content, /merge into at most 10 sentences/);
    assert.match(l2.messages[2].content, /merge into at most 9 sentences/);
});

test('the retention experiment changes only promotion instructions, independently of the budget', async () => {
    globalThis.SillyTavern = { getContext: () => ({ name1: 'Ira' }) };
    await assert.rejects(prepare({ id: 'P1', batch }), /promotion/i);
    const metadata = { kind: 'promotion', layerIndex: 1 };
    const render = async (id, target) => (await prepare({ id, batch, metadata, target })).messages;
    const original = await render('A2', 280);
    const retention = await render('P1', 280);
    const larger = await render('P1', 420);
    assert.deepEqual(original.slice(1), retention.slice(1));
    assert.match(retention[0].content, /who owes what to whom/);
    assert.deepEqual(retention.slice(0, 2), larger.slice(0, 2));
    assert.match(retention[2].content, /at most 7 sentences/);
    assert.match(larger[2].content, /at most 11 sentences/);
});

test('grounded repairs retain limits and do not ask for a narrative envelope', async () => {
    globalThis.SillyTavern = { getContext: () => ({ name1: 'Ira' }) };
    const { messages } = await prepare({
        batch,
        id: 'A5',
        feedback: 'contract: output one <narrative> envelope.',
    });
    const recall = messages.at(-1).content;
    assert.doesNotMatch(recall, /<narrative>|envelope/);
    assert.match(recall, /JSON/);
    assert.match(recall, /at most 10 sentences/);
});

test('chat indices survive hidden messages and cleanup; player lines do not consume assistant turns', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'summary-eval-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'case.jsonl');
    await writeFile(
        file,
        [
            { chat_metadata: {} },
            { mes: 'Opening' },
            { mes: 'Aside', is_hidden: true },
            { is_user: true, mes: 'Who?' },
            { mes: '[July 7, 13:00]\n<details>panel</details><i>Mara</i> left.' },
            { is_user: true, mes: 'Why?' },
            { mes: 'She owed Ada a favor.' },
        ]
            .map((v) => JSON.stringify(v))
            .join('\n'),
    );
    const { batches } = await loadBatches(file, { turns: 2 });
    assert.deepEqual(
        batches.map((b) => b.lines.map((l) => l.index)),
        [
            [0, 2, 3],
            [4, 5],
        ],
    );
    assert.match(batches[0].lines[2].text, /^Assistant: \[July 7, 13:00\]\s+Mara left\.$/);
});

test('explicit refusal is not a failed JSON parse and in-story refusal remains valid', async () => {
    assert.equal(
        (await evaluate('<declined>Unable to summarize.</declined>', 'A5')).status,
        'declined',
    );
    assert.equal((await evaluate('I cannot summarize this text.')).status, 'refusal');
    assert.equal(
        (await evaluate(`<narrative>${sentence}</narrative>\ncurrent_date_time: ${time}`)).status,
        'success',
    );
});

test('all grounding formats discard scaffolding and reject invented source keys', async () => {
    const row = { k: '2', t: 'choice', c: 'refused to discuss', s: sentence };
    const formats = {
        A5: JSON.stringify({ beats: [row], current_date_time: time }),
        A4: `<beats>[{"k":"2","t":"choice","c":"refused to discuss","e":"silence"}]</beats>\n<narrative>${sentence}</narrative>\ncurrent_date_time: ${time}`,
        A6: `<grounded>2 | choice | refused to discuss | ${sentence}</grounded>\ncurrent_date_time: ${time}`,
    };
    for (const [id, text] of Object.entries(formats)) {
        const result = await evaluate(text, id);
        assert.equal(result.status, 'success');
        assert.equal(result.narrative, sentence);
        assert.equal(result.currentDateTime, time);
        assert.equal((await evaluate(text.replace('2', '9'), id)).status, 'schema');
    }
});

test('a stream with partial output must not be treated as a completed summary', () => {
    const partial = 'data: {"choices":[{"delta":{"content":"one"}}]}\r\n\r\n';
    assert.equal(parseResponse(partial).status, 'incomplete');
    assert.equal(
        parseResponse(`${partial}data: {"choices":[{"finish_reason":"length"}]}`).status,
        'truncated',
    );
    const result = parseResponse(
        `${partial}data: {"choices":[{"delta":{"content":" two"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"completion_tokens":9}}\n\ndata: [DONE]`,
    );
    assert.equal(result.text, 'one two');
    assert.equal(result.usage.completion_tokens, 9);
});

test('Messages SSE keeps only final prose and requires a complete response', () => {
    const events = [
        {
            type: 'message_start',
            message: { usage: { input_tokens: 20, cache_read_input_tokens: 5 } },
        },
        { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'draft' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Ada' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: ' left.' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 11 } },
    ];
    const stream = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    assert.equal(parseMessages(stream).status, 'incomplete');
    const result = parseMessages(stream + 'data: {"type":"message_stop"}\n\n');
    assert.equal(result.status, 'received');
    assert.equal(result.text, 'Ada left.');
    assert.equal(result.reasoningChars, 5);
    assert.deepEqual(result.usage, { prompt_tokens: 25, completion_tokens: 11 });
});

test('buffered Messages separates refusals and truncated replies from usable prose', () => {
    const parse = (stop_reason) =>
        parseMessages(
            JSON.stringify({
                type: 'message',
                stop_reason,
                content: [
                    { type: 'thinking', thinking: 'draft' },
                    { type: 'text', text: sentence },
                ],
            }),
        );
    assert.equal(parse('end_turn').text, sentence);
    assert.equal(parse('max_tokens').status, 'truncated');
    assert.equal(parse('refusal').status, 'filtered');
});
