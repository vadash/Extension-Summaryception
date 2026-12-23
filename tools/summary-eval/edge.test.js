import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadBatches } from './fixtures.js';
import { parseMessages, parseResponse } from './provider.js';
import { prepare } from './variants.js';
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
