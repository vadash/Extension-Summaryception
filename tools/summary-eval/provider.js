import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function loadPool(path, model) {
    const entries = [];
    for (const line of (await readFile(path, 'utf8')).split(/\r?\n/)) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        let entry;
        try {
            entry = JSON.parse(line.trim());
        } catch {
            throw new Error('Invalid provider JSONL');
        }
        if (entry.type !== 'openai' || !entry.url || !entry.key || !entry.model) continue;
        if (!model) model = entry.model;
        if (entry.model === model) entries.push(entry);
    }
    if (!entries.length) throw new Error('No matching OpenAI entries');
    let next = 0;
    return {
        model,
        size: entries.length,
        provider: hash(entries.map((e) => e.url)),
        maxInput: Math.min(...entries.map((e) => e.max_input_tokens)),
        maxOutput: Math.min(...entries.map((e) => e.max_output_tokens)),
        send(messages, thinking, timeout = 240000) {
            const index = next++ % entries.length;
            return request(entries[index], index, messages, thinking, this.maxOutput, timeout);
        },
    };
}

export function parseResponse(body) {
    let text = '',
        finish = null,
        usage = null,
        reasoningChars = 0;
    const json = body.trimStart().startsWith('{');
    for (const line of json ? [body] : body.split(/\r?\n/)) {
        if (!json && !line.startsWith('data:')) continue;
        const part = json ? line : line.slice(5).trim();
        if (part === '[DONE]') break;
        if (!part) continue;
        const event = JSON.parse(part);
        if (event.error) return { status: 'stream-error', text };
        const choice = event.choices?.[0];
        const delta = choice?.delta ?? choice?.message;
        text += delta?.content ?? '';
        reasoningChars += (delta?.reasoning_content ?? delta?.reasoning ?? '').length;
        finish = choice?.finish_reason ?? finish;
        usage = event.usage ?? usage;
    }
    const status =
        finish === 'length'
            ? 'truncated'
            : finish === 'content_filter'
              ? 'filtered'
              : !finish && !json
                ? 'incomplete'
                : text.trim()
                  ? 'received'
                  : 'empty';
    return { status, text, finish, usage, reasoningChars };
}

async function request(entry, index, messages, thinking, maxTokens, timeout) {
    const started = performance.now();
    let url = entry.url.replace(/\/+$/, '');
    if (!/\/chat\/completions$/i.test(url)) url += '/chat/completions';
    const options = {
        model: entry.model,
        temperature: 0,
        max_tokens: maxTokens,
        stream: true,
        stream_options: { include_usage: true },
        chat_template_kwargs: { ...entry.chat_template_kwargs, enable_thinking: thinking },
        ...(thinking ? { reasoning_effort: 'low' } : {}),
    };
    let result;
    try {
        const response = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(timeout),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${entry.key}` },
            body: JSON.stringify({ ...options, messages }),
        });
        const body = await response.text();
        if (!response.ok) {
            const status = /content[_ ]filter|moderation_blocked/i.test(body)
                ? 'filtered'
                : `http-${response.status}`;
            result = { status, http: response.status };
        } else result = parseResponse(body);
    } catch (error) {
        result = {
            status:
                error.name === 'TimeoutError'
                    ? 'timeout'
                    : error.name === 'SyntaxError'
                      ? 'invalid-wire'
                      : 'network',
            code: error.cause?.code,
        };
    }
    return { ...result, route: index, ms: Math.round(performance.now() - started) };
}
