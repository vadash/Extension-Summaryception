import { readFile } from 'node:fs/promises';
import {
    formatMessageSpeakerLine,
    isSummarizerConversationMessage,
} from '../../src/core/chatutils.js';
import { unmaskGuardText } from '../../src/core/guard-mask.js';

// A uniform prose benchmark, not an emulation of a particular SillyTavern preset.
// Keep bracketed scene clocks, ordinary dialogue and text inside inline styling.
const AUXILIARY =
    /<(details|style|script|svg|template|think|thinking|reasoning|analysis|internal_states|[\w-]*(?:_hud|_board|_matrix|engine))\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function clean(text) {
    return text
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(AUXILIARY, '\n')
        .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|blockquote|hr)\b[^<>]*>/gi, '\n')
        .replace(/<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/gi, '')
        .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, key) => ENTITIES[key])
        .replace(/\r\n?/g, '\n')
        .replace(/\n(?:[ \t]*\n)+/g, '\n\n')
        .trim();
}

export async function loadBatches(path, { mode = 'clean', turns = 8 } = {}) {
    if (!['clean', 'raw', 'rendered'].includes(mode) || !Number.isInteger(turns) || turns < 1) {
        throw new RangeError(
            'Expected clean/raw/rendered and a positive integer assistant turn count.',
        );
    }
    const rows = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/);
    const messages = [];
    let header;
    for (const [i, row] of rows.entries()) {
        if (!row.trim()) continue;
        let record;
        try {
            record = JSON.parse(row);
        } catch {
            throw new SyntaxError(`Invalid chat JSONL at line ${i + 1}`);
        }
        if (!header && !messages.length && record.chat_metadata && !('mes' in record)) {
            header = record;
        } else {
            messages.push(record);
        }
    }
    const store = {
        preservedMessages: header?.chat_metadata?.summaryception?.preservedMessages ?? [],
    };
    const batches = [];
    let player;
    let lines = [];
    let assistants = 0;
    function flush() {
        batches.push({
            id: `B${String(batches.length + 1).padStart(2, '0')}`,
            start: lines[0].index,
            end: lines.at(-1).index,
            lines,
            assistants,
        });
        lines = [];
        assistants = 0;
    }
    for (const [index, message] of messages.entries()) {
        if (!isSummarizerConversationMessage(message, store)) continue;
        if (message.is_user && !player) player = message.name?.trim();
        const raw = message.mes.trim();
        const body = mode === 'clean' ? clean(unmaskGuardText(raw)) : raw;
        if (body) lines.push({ index, text: formatMessageSpeakerLine(message, body) });
        if (!message.is_user && ++assistants === turns) {
            if (!lines.length) throw new Error(`No visible content through chat index ${index}`);
            flush();
        }
    }
    if (assistants && lines.length) flush();
    if (!batches.length) throw new Error('No assistant passages in chat');
    return { player: player || header?.user_name || 'Player', batches };
}
