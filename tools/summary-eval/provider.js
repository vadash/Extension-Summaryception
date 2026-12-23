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

export function parseMessages(body) {
    const json = body.trimStart().startsWith('{');
    let text = '',
        reasoningChars = 0,
        finish = null,
        complete = false;
    const usage = {};
    function append(block) {
        if (block.type === 'text' || block.type === 'text_delta') text += block.text;
        if (block.type === 'thinking' || block.type === 'thinking_delta')
            reasoningChars += block.thinking?.length ?? 0;
    }
    for (const line of json ? [body] : body.split(/\r?\n/)) {
        if (!json && !line.startsWith('data:')) continue;
        const part = json ? line : line.slice(5).trim();
        if (!part || part === '[DONE]') continue;
        const event = JSON.parse(part);
        if (event.error) return { status: 'stream-error' };
        Object.assign(usage, event.message?.usage, event.usage);
        if (event.type === 'message') {
            for (const block of event.content) append(block);
            finish = event.stop_reason;
            complete = true;
        } else if (event.type === 'content_block_start') append(event.content_block);
        else if (event.type === 'content_block_delta') append(event.delta);
        else if (event.type === 'message_delta') finish = event.delta.stop_reason;
        else if (event.type === 'message_stop') complete = true;
    }
    let status = 'incomplete';
    if (finish === 'max_tokens' || finish === 'model_context_window_exceeded') status = 'truncated';
    else if (finish === 'refusal') status = 'filtered';
    else if (complete && (finish === 'end_turn' || finish === 'stop_sequence'))
        status = text.trim() ? 'received' : 'empty';
    return {
        status,
        text,
        finish,
        reasoningChars,
        usage: {
            prompt_tokens:
                usage.input_tokens == null
                    ? null
                    : usage.input_tokens +
                      (usage.cache_read_input_tokens ?? 0) +
                      (usage.cache_creation_input_tokens ?? 0),
            completion_tokens: usage.output_tokens,
        },
    };
}

export function loadZProxy(route, model = 'glm-5.3-flash') {
    if (!['z0', 'z1'].includes(route)) throw new Error('Use --route z0 or z1');
    const { ZPROXY_URL, ZPROXY_KEY } = process.env;
    if (!ZPROXY_URL || !ZPROXY_KEY) throw new Error('Set ZPROXY_URL and ZPROXY_KEY');
    const stream = route === 'z1';
    const url = ZPROXY_URL.replace(/\/+$/, '') + (stream ? '' : '/buffered') + '/v1/messages';
    const headers = { 'x-api-key': ZPROXY_KEY, 'anthropic-version': '2023-06-01' };
    return {
        model,
        provider: hash([url, 'adaptive-high']),
        maxInput: 268000,
        maxOutput: 32000,
        send([system, ...messages], thinking, timeout) {
            const options = {
                model,
                stream,
                system: system.content,
                messages,
                max_tokens: this.maxOutput,
                temperature: 0,
                ...(thinking
                    ? { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } }
                    : { thinking: { type: 'disabled' } }),
            };
            return post(url, headers, options, parseMessages, route, timeout);
        },
    };
}

async function request(entry, index, messages, thinking, maxTokens, timeout) {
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
    return post(
        url,
        { Authorization: `Bearer ${entry.key}` },
        { ...options, messages },
        parseResponse,
        index,
        timeout,
    );
}

async function post(url, headers, options, parse, index, timeout) {
    const started = performance.now();
    let result;
    try {
        const response = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(timeout),
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(options),
        });
        const body = await response.text();
        if (!response.ok) {
            const status = /content[_ ]filter|moderation_blocked/i.test(body)
                ? 'filtered'
                : `http-${response.status}`;
            result = { status, http: response.status };
        } else result = parse(body);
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
