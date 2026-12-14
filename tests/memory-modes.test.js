import { describe, expect, it, vi } from 'vitest';
import { importSummaryceptionMemory } from '../src/features/memory.js';
import {
    installSummaryContext,
    makeForegroundGate,
    makeNotifyRecorder,
    makeSummaryStore,
    defaultSlotOptions,
    injectedSlotOptions,
    makeMemoryInjectionWriter,
    makeMessages,
    makeSizedChat,
    readySettings,
    makeSummarySettings,
} from './test-helpers.js';
import {
    EXTENSION_PROMPT_POSITIONS,
    MEMORY_MODES,
    MEMORY_POSITIONS,
    defaultSettings,
    applyMemoryModePreset,
    UI_MODES,
} from '../src/foundation/constants.js';
import {
    buildInjection,
    buildMemoryBody,
    buildMemoryInjectionParts,
    measureInjection,
    renderInjectionTemplate,
} from '../src/core/memory-injection.js';
import { formatMicroficheMarker } from '../src/core/microfiche-transport.js';
import { countTextTokens } from '../src/core/token-count.js';
import { resolveCallProfile } from '../src/core/call-profile.js';
import { generateValidatedPromotion } from '../src/core/promotion-candidate.js';
import { buildPromotionPlan } from '../src/core/promotion-planner.js';
import {
    buildAutoSummaryRoutePlan,
    buildForceSummaryRoutePlan,
    buildSlopSummaryRoutePlan,
    SUMMARY_COMMIT_MODES,
    SUMMARY_ROUTES,
    describeAutoWork,
} from '../src/core/summarization-routes.js';
import {
    readOperationMode,
    repairOperationMode,
    selectOff,
    setComplexity,
    setEnabled,
} from '../src/foundation/operation-mode.js';

describe('memory', () => {
    const gate = makeForegroundGate().gate;

    describe('importSummaryceptionMemory', () => {
        const validLayers = [
            [{ text: 'l0', sourceMessageIds: ['a-1'] }],
            [
                { text: 'l1a', sourceMessageIds: ['b-1'] },
                { text: 'l1b', sourceMessageIds: ['b-2'] },
            ],
        ];

        function installStore(storeOverrides = {}) {
            const store = makeSummaryStore(storeOverrides);
            installSummaryContext({
                metadata: { summaryception: store, unrelated: { keep: true } },
            });
            return store;
        }

        it('imports valid layers through the commit seam and reports the snippet count', async () => {
            const store = installStore();
            const notify = makeNotifyRecorder();

            const result = await importSummaryceptionMemory(
                { layers: validLayers, ghostedMessageIds: ['a-1'] },
                { notify, gate },
            );

            expect(result).toEqual({ status: 'imported', count: 3 });
            expect(store.layers).toEqual(validLayers);
            expect(store.mutationEpoch).toBeGreaterThan(0);
            expect(store.ghostedMessageIds).toEqual(['a-1', 'b-1', 'b-2']);
        });

        it('normalizes imported provenance before syncing Ghosting ownership', async () => {
            const store = installStore();
            const result = await importSummaryceptionMemory(
                {
                    layers: [[{ text: 'imported', sourceMessageIds: [' a ', 'a', '', 'b'] }]],
                    ghostedMessageIds: [],
                },
                { gate },
            );
            expect(result).toEqual({ status: 'imported', count: 1 });
            expect(store.layers[0][0].sourceMessageIds).toEqual(['a', 'b']);
            expect(store.ghostedMessageIds).toEqual(['a', 'b']);
        });

        it('rejects a payload without layer arrays and leaves the store untouched', async () => {
            const sentinel = [{ text: 'keep', sourceMessageIds: ['keep-1'] }];
            const store = installStore({ layers: [sentinel], ghostedMessageIds: ['keep-1'] });
            const notify = makeNotifyRecorder();

            const result = await importSummaryceptionMemory(
                { ghostedMessageIds: [] },
                { notify, gate },
            );

            expect(result).toEqual({ status: 'invalid' });
            expect(store.layers).toEqual([sentinel]);
            expect(store.mutationEpoch).toBe(0);
        });

        it('rejects a payload without ghosted IDs and leaves the store untouched', async () => {
            const sentinel = [{ text: 'keep', sourceMessageIds: ['keep-1'] }];
            const store = installStore({ layers: [sentinel], ghostedMessageIds: ['keep-1'] });
            const notify = makeNotifyRecorder();

            const result = await importSummaryceptionMemory(
                { layers: validLayers },
                { notify, gate },
            );

            expect(result).toEqual({ status: 'invalid' });
            expect(store.layers).toEqual([sentinel]);
            expect(store.mutationEpoch).toBe(0);
        });

        it('rejects a payload whose snippets fail validation and leaves the store untouched', async () => {
            const sentinel = [{ text: 'keep', sourceMessageIds: ['keep-1'] }];
            const store = installStore({ layers: [sentinel], ghostedMessageIds: ['keep-1'] });
            const notify = makeNotifyRecorder();

            const result = await importSummaryceptionMemory(
                { layers: [[{ text: 'no provenance' }]], ghostedMessageIds: [] },
                { notify, gate },
            );

            expect(result).toEqual({ status: 'invalid' });
            expect(store.layers).toEqual([sentinel]);
            expect(store.mutationEpoch).toBe(0);
        });

        it('reports failure and rolls the store back when the commit fails', async () => {
            const snapshot = [[{ text: 'keep', sourceMessageIds: ['keep-1'] }]];
            const store = installStore({ layers: snapshot, ghostedMessageIds: ['keep-1'] });
            const notify = makeNotifyRecorder();
            const failure = new Error('disk full');
            const saveMetadata = vi.fn().mockRejectedValueOnce(failure);
            installSummaryContext({ metadata: { summaryception: store }, saveMetadata });

            const result = await importSummaryceptionMemory(
                { layers: validLayers, ghostedMessageIds: ['a-1'] },
                { notify, gate },
            );

            expect(result).toEqual({ status: 'failed', cause: failure });
            expect(store.layers).toEqual(snapshot);
            expect(store.ghostedMessageIds).toEqual(['keep-1']);
            expect(store.mutationEpoch).toBe(0);
        });
    });
});

describe('memory-injection', () => {
    describe('Preserved Message injection rendering', () => {
        it('renders the worked example in global source order with one exact block', () => {
            const chat = makeMessages(7);
            installSummaryContext({ chat });
            const layers = [
                [{ sourceMessageIds: ['message-3', 'message-6'], text: 'Late summary.' }],
                [
                    {
                        sourceMessageIds: ['message-0', 'message-1'],
                        text: 'Early summary.',
                        promoted: true,
                    },
                ],
            ];
            const preservedMessages = [
                {
                    id: 'message-2',
                    text: 'Assistant: approved body',
                    currentDateTime: '2024-01-02 14 Tue',
                    handedOff: true,
                },
            ];

            const injection = buildInjection(layers, { injectionTemplate: '{{summary}}' }, null, {
                chat,
                preservedMessages,
            });

            expect(injection.text).toBe(
                '[0-1] Early summary.\n' +
                    '[2-2@2024-01-02T14] <preserved>Assistant: approved body</preserved>\n' +
                    '[3-6] Late summary.',
            );
        });

        it('places preserved text after a covering promoted snippet', () => {
            const chat = makeMessages(8);
            installSummaryContext({ chat });
            const layers = [
                [{ sourceMessageIds: ['message-7'], text: 'Later summary.' }],
                [
                    {
                        sourceMessageIds: ['message-0', 'message-6'],
                        text: 'Covering summary.',
                        promoted: true,
                    },
                ],
            ];

            const injection = buildInjection(layers, { injectionTemplate: '{{summary}}' }, null, {
                chat,
                preservedMessages: [{ id: 'message-2', text: 'Assistant: exact', handedOff: true }],
            });

            expect(injection.text).toBe(
                '[0-6] Covering summary.\n' +
                    '[2-2] <preserved>Assistant: exact</preserved>\n' +
                    '[7-7] Later summary.',
            );
        });

        it('renders only handed-off records whose stable identity still resolves', () => {
            const chat = makeMessages(3);
            installSummaryContext({ chat });
            const injection = buildInjection([], { injectionTemplate: '{{summary}}' }, null, {
                chat,
                preservedMessages: [
                    { id: 'message-0', text: 'Assistant: pending', handedOff: false },
                    { id: 'deleted', text: 'Assistant: deleted', handedOff: true },
                    { id: 'message-1', text: 'Assistant: kept', handedOff: true },
                ],
            });

            expect(injection.text).toBe('[1-1] <preserved>Assistant: kept</preserved>');
        });

        it('puts preserved text in the first placeholder and snippets in later placeholders', () => {
            const chat = makeMessages(3);
            installSummaryContext({ chat });
            const injection = buildInjection(
                [[{ sourceMessageIds: ['message-0'], text: 'Snippet memory.' }]],
                { injectionTemplate: 'A {{summary}} B {{summary}} C' },
                null,
                {
                    chat,
                    preservedMessages: [
                        { id: 'message-1', text: 'Assistant: exact', handedOff: true },
                    ],
                },
            );

            expect(injection.text.split('<preserved>').length - 1).toBe(1);
            expect(injection.text.split('Snippet memory.').length - 1).toBe(2);
            expect(injection.text).toContain('B [0-0] Snippet memory. C');
        });

        it('renders the template for a preserved-only body', () => {
            const chat = makeMessages(2);
            installSummaryContext({ chat });
            const injection = buildInjection(
                [],
                { injectionTemplate: 'Memory: {{summary}}' },
                null,
                {
                    chat,
                    preservedMessages: [{ id: 'message-0', text: 'User: exact', handedOff: true }],
                },
            );

            expect(injection.text).toBe('Memory: [0-0] <preserved>User: exact</preserved>');
        });

        it('keeps Memory Body and snippet-only injection free of preserved text', () => {
            const chat = makeMessages(3);
            installSummaryContext({ chat });
            const layers = [[{ sourceMessageIds: ['message-0'], text: 'Snippet memory.' }]];
            const preservedMessages = [
                { id: 'message-1', text: 'Assistant: exact', handedOff: true },
            ];

            expect(buildMemoryBody(layers)).not.toContain('Assistant: exact');
            expect(buildInjection(layers, { injectionTemplate: '{{summary}}' }).text).not.toContain(
                'Assistant: exact',
            );
            expect(preservedMessages[0].handedOff).toBe(true);
        });

        it('explains the preserved tag in the default legend', () => {
            expect(defaultSettings.injectionTemplate).toContain('<preserved>');
        });

        it('resolves snippet anchors from the passed chat rather than host positions', () => {
            installSummaryContext({ chat: makeMessages(4) });
            const chat = [
                { sc_id: 'source-a', is_user: false, is_system: false, mes: 'a' },
                { sc_id: 'source-b', is_user: false, is_system: false, mes: 'b' },
            ];
            const layers = [[{ sourceMessageIds: ['source-a', 'source-b'], text: 'Snippet.' }]];

            const injection = buildInjection(layers, { injectionTemplate: '{{summary}}' }, null, {
                chat,
            });

            expect(injection.text).toBe('[0-1] Snippet.');
        });
    });

    describe('Preserved Message Microfiche integration', () => {
        const settings = {
            ...defaultSettings,
            injectionTemplate: '{{summary}}',
            memoryMode: MEMORY_MODES.MICROFICHE,
            microficheGeometry: 'custom',
            microficheFont: '8x8',
            microficheCellWidth: 8,
            microficheCellHeight: 22,
            microficheStretch: false,
            microficheVariant: 'bw',
            microficheStopwordDim: false,
            microficheColumns: 1,
            microficheLineRepeat: 1,
            microficheFrameSize: 64,
            microficheImageCap: 8,
            microficheKeepRaw: 0,
        };

        function fixture() {
            const chat = makeMessages(3);
            const layers = [
                [
                    { sourceMessageIds: ['message-0'], text: 'a' },
                    { sourceMessageIds: ['message-2'], text: 'b' },
                ],
            ];
            const preservedMessages = [
                { id: 'message-1', text: 'Assistant: exact body', handedOff: true },
            ];
            return { chat, layers, preservedMessages };
        }

        it('keeps image prose readable while masking preserved slot text', () => {
            const { chat, layers, preservedMessages } = fixture();
            layers[0][0].text = 'She opened the door.';
            installSummaryContext({ chat, getChatCompletionModel: () => 'claude-sonnet' });
            const injection = buildInjection(
                layers,
                { ...settings, guardMask: true, guardMaskMemory: true },
                null,
                {
                    chat,
                    preservedMessages,
                },
            );
            expect(injection.microfiche.imageTexts.join(' ').replace(/ +/g, ' ')).toContain(
                'She opened the door.',
            );
            expect(injection.microfiche.imageTexts.join(' ')).not.toContain('\u2800');
            expect(injection.microfiche.segments).toContainEqual({
                kind: 'text',
                preserved: true,
                text: '[1-1]\u2800<preserved>Assistant:\u2800exact\u2800body</preserved>',
            });
        });

        it('keeps preserved text literal and positioned outside image pages', () => {
            const { chat, layers, preservedMessages } = fixture();
            installSummaryContext({ chat });

            const injection = buildInjection(layers, settings, null, {
                chat,
                preservedMessages,
            });

            expect(injection.microfiche.imageTexts.join('\n')).not.toContain('exact body');
            expect(injection.microfiche.segments).toEqual([
                { kind: 'image' },
                {
                    kind: 'text',
                    text: '[1-1] <preserved>Assistant: exact body</preserved>',
                    preserved: true,
                },
                { kind: 'image' },
            ]);
        });

        it('writes preserved text once between memory markers in the final slot', () => {
            const { chat, layers, preservedMessages } = fixture();
            const setExtensionPrompt = vi.fn();
            installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore({ layers, preservedMessages }) },
                settings: { ...settings, injectionTemplate: 'A {{summary}} B {{summary}} C' },
                setExtensionPrompt,
            });
            const writer = makeMemoryInjectionWriter();

            writer.update();

            const text = setExtensionPrompt.mock.calls[0][1];
            const firstCopyEnd = text.indexOf(' B ');
            const firstMarker = text.indexOf(formatMicroficheMarker(0));
            const preservedAt = text.indexOf('<preserved>Assistant: exact body</preserved>');
            const secondMarker = text.indexOf(formatMicroficheMarker(1));
            expect(text.split('<preserved>').length - 1).toBe(1);
            expect(firstMarker).toBeGreaterThanOrEqual(0);
            expect(preservedAt).toBeGreaterThan(firstMarker);
            expect(secondMarker).toBeGreaterThan(preservedAt);
            expect(firstCopyEnd).toBeGreaterThan(secondMarker);
        });

        it('keeps preserved text literal when the image budget is zero', () => {
            const { chat, layers, preservedMessages } = fixture();
            const setExtensionPrompt = vi.fn();
            installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore({ layers, preservedMessages }) },
                settings: {
                    ...settings,
                    microficheGeometry: 'google',
                    microficheImageCap: 1,
                    verbatimTokenBudget: 1,
                    queuedTokenBudget: 1,
                },
                setExtensionPrompt,
            });
            const writer = makeMemoryInjectionWriter({ host: { imageBudget: 0 } });

            writer.update();

            const text = setExtensionPrompt.mock.calls[0][1];
            expect(text).toContain('<preserved>Assistant: exact body</preserved>');
            expect(text).not.toContain(formatMicroficheMarker(0));
        });

        it('builds UI preview and accounting from the same preserved renderer', async () => {
            const { chat, layers, preservedMessages } = fixture();
            installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore({ layers, preservedMessages }) },
                settings,
            });
            const { buildUiInjection } = await import('../src/entry/ui.js');
            const { getChatStore } = await import('../src/foundation/chat-store.js');

            const injection = buildUiInjection(getChatStore(), settings);
            const usage = await measureInjection(injection);

            expect(injection.text).toContain('[1-1] <preserved>Assistant: exact body</preserved>');
            expect(usage.preserved?.kind).toBe('preserved');
        });
    });

    describe('buildMemoryInjectionParts', () => {
        it('joins per-layer chronology sections with no heading of its own', () => {
            const layers = [
                [{ text: 'The party reached the tavern.' }],
                [{ text: 'The ferry crossed at dawn.' }],
            ];

            const parts = buildMemoryInjectionParts(layers);

            expect(parts.memoryText).toContain('The party reached the tavern.');
            expect(parts.memoryText).toContain('The ferry crossed at dawn.');
            // The injection template legend names the section; the body adds no heading.
            expect(parts.memoryText).toBe(parts.chronologyText);
        });

        it('reports chronology parts tagged by layer index, deepest first', () => {
            const layers = [[{ text: 'First beat.' }], [{ text: 'Second beat.' }]];

            const parts = buildMemoryInjectionParts(layers);

            expect(parts.chronologyParts).toHaveLength(2);
            expect(parts.chronologyParts[0].layerIndex).toBe(1);
            expect(parts.chronologyParts[0].text).toContain('Second beat.');
            expect(parts.chronologyParts[1].layerIndex).toBe(0);
        });

        it('returns empty parts for a missing layer list', () => {
            expect(buildMemoryInjectionParts(undefined)).toEqual({
                chronologyParts: [],
                chronologyText: '',
                memoryText: '',
                snippetText: '',
                preservedText: '',
                entries: [],
            });
        });
    });

    describe('buildInjection', () => {
        it('wraps the memory body in the injection template and tags its parts by layer', () => {
            const layers = [
                [{ text: 'The party reached the tavern.' }],
                [{ text: 'The ferry crossed at dawn.' }],
            ];

            const injection = buildInjection(layers, { injectionTemplate: 'A {{summary}} B' });

            expect(injection.text).not.toContain('{{summary}}');
            expect(injection.text).toContain('A ');
            expect(injection.text).toContain('The party reached the tavern.');
            expect(injection.text).toContain('The ferry crossed at dawn.');
            expect(injection.parts.map((part) => part.layerIndex)).toEqual([1, 0]);
        });

        it('replaces every {{summary}} occurrence in the injection template', () => {
            const layers = [[{ text: 'some memory' }]];
            const injection = buildInjection(layers, {
                injectionTemplate: 'A {{summary}} B {{summary}} C',
            });

            const memoryText = 'some memory';
            const occurrences = injection.text.split(memoryText).length - 1;
            expect(occurrences).toBe(2);
        });

        it('suppresses the template entirely when no memories exist', () => {
            const injection = buildInjection([], { injectionTemplate: 'Memory:\n{{summary}}' });

            expect(injection.text).toBe('');
            expect(injection.parts).toEqual([]);
        });
    });

    describe('measureInjection', () => {
        it('counts preserved text as a separate token category outside layers', async () => {
            const chat = makeMessages(3);
            installSummaryContext({ chat });
            const layers = [[{ sourceMessageIds: ['message-0'], text: 'Snippet memory.' }]];
            const options = {
                chat,
                preservedMessages: [
                    { id: 'message-1', text: 'Assistant: exact preserved body', handedOff: true },
                ],
            };
            const injection = buildInjection(
                layers,
                { injectionTemplate: 'wrap {{summary}}' },
                null,
                options,
            );
            const snippetOnly = buildInjection(layers, { injectionTemplate: 'wrap {{summary}}' });

            const usage = await measureInjection(injection);
            const snippetUsage = await measureInjection(snippetOnly);
            const expectedPreserved = await countTextTokens(injection.preservedParts[0].text);

            expect(usage.preserved).toMatchObject({
                label: 'Preserved',
                kind: 'preserved',
                count: expectedPreserved.count,
                estimated: expectedPreserved.estimated,
            });
            expect(usage.layers).toEqual(snippetUsage.layers);
            expect(usage.parts.some((part) => part.kind === 'preserved')).toBe(true);
            expect(usage.parts.reduce((sum, part) => sum + part.count, 0)).toBe(usage.total.count);
            expect(usage.total.count).toBe((await countTextTokens(injection.text)).count);
            expect(snippetUsage.preserved).toBeNull();
        });

        it('counts the text it was handed, not the current layers', async () => {
            const injection = buildInjection([[{ text: 'recall the ferry' }]], {
                injectionTemplate: 'wrap {{summary}} here',
            });

            const usage = await measureInjection(injection);
            const expected = await countTextTokens(injection.text);

            expect(usage.total.count).toBe(expected.count);
        });

        it('reports layer parts aligned to the measured total', async () => {
            const layers = [[{ text: 'First beat.' }], [{ text: 'Second beat.' }]];
            const injection = buildInjection(layers, { injectionTemplate: 'A {{summary}} B' });

            const usage = await measureInjection(injection);
            const partTotal = usage.parts.reduce((sum, part) => sum + part.count, 0);

            expect(usage.layers.map((part) => part.layerIndex)).toEqual([1, 0]);
            expect(partTotal).toBe(usage.total.count);
        });

        it('returns an empty usage for an empty injection', async () => {
            const usage = await measureInjection({ text: '', parts: [] });

            expect(usage.total).toEqual({ count: 0, estimated: false });
            expect(usage.parts).toEqual([]);
        });

        it('carries no text of its own — the caller holds what it measured', async () => {
            const injection = buildInjection([[{ text: 'some memory' }]], {});

            const usage = await measureInjection(injection);

            expect(usage).not.toHaveProperty('text');
        });
    });

    describe('buildMemoryBody', () => {
        it('returns the bare memory text with no template wrapping', () => {
            const body = buildMemoryBody([[{ text: 'The party reached the tavern.' }]]);

            expect(body).toBe('The party reached the tavern.');
        });

        it('anchors with the one compact form, the same as the injection', () => {
            installSummaryContext({ chat: makeMessages(8) });
            const layers = [
                [
                    {
                        sourceMessageIds: ['message-2', 'message-5'],
                        currentDateTime: '2024-01-02 14',
                        text: 'She left.',
                    },
                ],
            ];

            expect(buildMemoryBody(layers)).toBe('[2-5@2024-01-02T14] She left.');
            expect(buildInjection(layers, { injectionTemplate: '{{summary}}' }).text).toBe(
                '[2-5@2024-01-02T14] She left.',
            );
        });

        it('is the memory body of the same parts builder', () => {
            const layers = [[{ text: 'First beat.' }], [{ text: 'Second beat.' }]];

            expect(buildMemoryBody(layers)).toBe(buildMemoryInjectionParts(layers).memoryText);
        });
    });

    describe('renderInjectionTemplate', () => {
        it('inserts memory text containing $-sequences literally', () => {
            const result = renderInjectionTemplate(
                { memoryText: 'price is $& and $1 special' },
                { injectionTemplate: 'A {{summary}} B {{summary}} C' },
            );

            expect(result).not.toContain('{{summary}}');
            expect(result).toContain('price is $& and $1 special');
            const occurrences = result.split('price is $& and $1 special').length - 1;
            expect(occurrences).toBe(2);
        });
    });

    describe('memory injection placement', () => {
        // The default depth is the host maximum, so the slot clamps to the first
        // chat-history message: after every preset block, before chat text.
        it('places the default slot at the start of chat history', () => {
            const writer = makeMemoryInjectionWriter();

            expect(writer.options(defaultSettings)).toEqual(defaultSlotOptions());
        });

        it('writes the default slot with that placement', () => {
            const setExtensionPrompt = vi.fn();
            installSummaryContext({
                chat: makeMessages(4),
                settings: { ...defaultSettings },
                setExtensionPrompt,
            });
            const writer = makeMemoryInjectionWriter();

            writer.update();

            expect(injectedSlotOptions(setExtensionPrompt)).toEqual(defaultSlotOptions());
        });

        it('keeps every explicit placement choice', () => {
            const writer = makeMemoryInjectionWriter();
            const options = (customMemoryPosition, customMemoryDepth = 0) =>
                writer.options({ ...defaultSettings, customMemoryPosition, customMemoryDepth });

            expect(options(MEMORY_POSITIONS.BEFORE_PROMPT)).toMatchObject({
                position: EXTENSION_PROMPT_POSITIONS.BEFORE_PROMPT,
                depth: 0,
            });
            expect(options(MEMORY_POSITIONS.IN_PROMPT)).toMatchObject({
                position: EXTENSION_PROMPT_POSITIONS.IN_PROMPT,
                depth: 0,
            });
            expect(options(MEMORY_POSITIONS.IN_CHAT, 3)).toMatchObject({
                position: EXTENSION_PROMPT_POSITIONS.IN_CHAT,
                depth: 3,
            });
            expect(options(MEMORY_POSITIONS.MACRO_ONLY)).toMatchObject({
                position: EXTENSION_PROMPT_POSITIONS.NONE,
                depth: 0,
            });
        });
    });

    describe('memory injection slot facts', () => {
        it('exposes the committed text, placement, presence, and injection key', () => {
            const chat = makeMessages(4);
            const layers = [[{ sourceMessageIds: ['message-0'], text: 'Snippet memory.' }]];
            installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore({ layers }) },
                settings: { ...defaultSettings, enabled: true },
                setExtensionPrompt: vi.fn(),
            });
            const writer = makeMemoryInjectionWriter();

            writer.update();
            const facts = writer.getSlotFacts();

            expect(typeof facts.text).toBe('string');
            expect(facts.text).not.toBe('');
            expect(facts.hasSlot).toBe(true);
            expect(facts.options).toEqual(defaultSlotOptions());
            expect(JSON.parse(facts.lastInjectionKey)).toEqual({
                text: facts.text,
                options: facts.options,
            });
        });

        it('keeps the injection key as the freshness fact for the last write', () => {
            const chat = makeMessages(4);
            const layers = [[{ sourceMessageIds: ['message-1'], text: 'Second memory.' }]];
            const setExtensionPrompt = vi.fn();
            installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore({ layers }) },
                settings: { ...defaultSettings, enabled: true },
                setExtensionPrompt,
            });
            const writer = makeMemoryInjectionWriter();

            writer.update();
            const first = writer.getSlotFacts();
            writer.update();
            const second = writer.getSlotFacts();

            expect(second.lastInjectionKey).toBe(first.lastInjectionKey);
            expect(second.text).toBe(first.text);
            expect(setExtensionPrompt).toHaveBeenCalled();
        });

        it('reports absent presence for empty, Macro-only, and disabled placements', () => {
            installSummaryContext({
                chat: makeMessages(2),
                metadata: { summaryception: makeSummaryStore({ layers: [] }) },
                settings: { ...defaultSettings, enabled: true },
                setExtensionPrompt: vi.fn(),
            });
            const emptyWriter = makeMemoryInjectionWriter();
            emptyWriter.update();
            expect(emptyWriter.getSlotFacts().hasSlot).toBe(false);
            expect(emptyWriter.getSlotFacts().text).toBe('');

            installSummaryContext({
                chat: makeMessages(2),
                metadata: {
                    summaryception: makeSummaryStore({
                        layers: [[{ sourceMessageIds: ['message-0'], text: 'Snippet memory.' }]],
                    }),
                },
                settings: {
                    ...defaultSettings,
                    enabled: true,
                    customMemoryPosition: MEMORY_POSITIONS.MACRO_ONLY,
                },
                setExtensionPrompt: vi.fn(),
            });
            const macroWriter = makeMemoryInjectionWriter();
            macroWriter.update();
            const macroFacts = macroWriter.getSlotFacts();
            expect(macroFacts.hasSlot).toBe(false);
            expect(macroFacts.options.position).toBe(EXTENSION_PROMPT_POSITIONS.NONE);

            installSummaryContext({
                chat: makeMessages(2),
                settings: { ...defaultSettings, enabled: false },
                setExtensionPrompt: vi.fn(),
            });
            const offWriter = makeMemoryInjectionWriter();
            offWriter.update();
            expect(offWriter.getSlotFacts().hasSlot).toBe(false);
        });

        it('returns a frozen copy that cannot mutate committed state', () => {
            const chat = makeMessages(4);
            const layers = [[{ sourceMessageIds: ['message-0'], text: 'Snippet memory.' }]];
            installSummaryContext({
                chat,
                metadata: { summaryception: makeSummaryStore({ layers }) },
                settings: { ...defaultSettings, enabled: true },
                setExtensionPrompt: vi.fn(),
            });
            const writer = makeMemoryInjectionWriter();
            writer.update();

            const facts = writer.getSlotFacts();
            expect(Object.isFrozen(facts)).toBe(true);
            expect(Object.isFrozen(facts.options)).toBe(true);
            const before = writer.getSlotFacts().text;
            try {
                /** @type {{ text?: unknown }} */ (facts).text = 'mutated';
            } catch {
                // Frozen facts reject mutation.
            }
            expect(writer.getSlotFacts().text).toBe(before);
        });
    });
});

describe('mode-parity', () => {
    const MODES = [MEMORY_MODES.BALANCED, MEMORY_MODES.PREFIX_CACHE, MEMORY_MODES.MICROFICHE];

    // One shared chat and store, so every mode plans from byte-identical inputs.
    // Snippet ids stay outside the chat range, so the summarized boundary is -1.
    const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });

    function paritySnippet(index, length) {
        return { text: 'x'.repeat(length), sourceMessageIds: [`msg-a-${index}`] };
    }

    const layers = [
        Array.from({ length: 4 }, (_, index) => paritySnippet(index, 1000)),
        Array.from({ length: 5 }, (_, index) => paritySnippet(100 + index, 2000)),
    ];
    const store = makeSummaryStore({ layers });

    // Ready route budgets plus a promotion size band; every mode starts here.
    const baseSettings = { ...readySettings(MEMORY_MODES.BALANCED), layer0SummaryTokenTarget: 100 };

    // The preset stamps the mode label with its retention budgets. Parity compares
    // retention behavior, so restore the shared budgets and keep only the label different.
    function settingsFor(mode) {
        const settings = { ...baseSettings, memoryMode: null };
        applyMemoryModePreset(settings, mode);
        settings.verbatimTokenBudget = baseSettings.verbatimTokenBudget;
        settings.queuedTokenBudget = baseSettings.queuedTokenBudget;
        settings.atomicPartitions = true;
        return settings;
    }

    const modeSettings = Object.fromEntries(MODES.map((mode) => [mode, settingsFor(mode)]));

    // The mode label and the microfiche render split are render-only, outside the
    // parity boundary, so drop them before comparing.
    function stripRenderOnly(value) {
        if (Array.isArray(value)) {
            return value.map(stripRenderOnly);
        }
        if (value && typeof value === 'object') {
            return Object.fromEntries(
                Object.entries(value)
                    .filter(([key]) => key !== 'memoryMode' && key !== 'microfiche')
                    .map(([key, entry]) => [key, stripRenderOnly(entry)]),
            );
        }
        return value;
    }

    function expectParity(values) {
        expect(values).toHaveLength(MODES.length);
        const [first, ...rest] = values.map(stripRenderOnly);
        for (const value of rest) {
            expect(value).toEqual(first);
        }
    }

    const GOOD_NARRATIVE = 'word '.repeat(30).trim();
    const toMerge = layers[0].slice(0, 3);
    const storyTxt = toMerge.map((snippet) => snippet.text).join('\n\n');

    function preparedFor(mode) {
        const memoryTokensBefore = { count: 400, estimated: false };
        return {
            layerIndex: 0,
            settings: modeSettings[mode],
            mergeCount: 3,
            toMerge,
            sourceNarrativeText: storyTxt,
            memoryTokensBefore,
            storyTxt,
            contextStr: 'context',
            promotedMetadata: { sourceMessageIds: ['msg-0', 'msg-2'] },
            promotionMetadata: {
                kind: 'promotion',
                layerIndex: 0,
                memoryTokensBefore: memoryTokensBefore.count,
                memoryTokensBeforeEstimated: memoryTokensBefore.estimated,
            },
        };
    }

    function makeDispatch() {
        return vi.fn(async ({ metadata }) => ({
            status: 'completed',
            text: GOOD_NARRATIVE,
            profile: resolveCallProfile(baseSettings, metadata),
        }));
    }

    describe('mode parity', () => {
        it('builds identical promotion plans across modes', async () => {
            const plans = [];
            for (const mode of MODES) {
                plans.push(await buildPromotionPlan(store, modeSettings[mode]));
            }
            expectParity(plans);
            expect(plans[0].candidate).not.toBeNull();
        });

        it('validates identical promotion candidates across modes', async () => {
            installSummaryContext({ metadata: { summaryception: store } });
            const outcomes = [];
            for (const mode of MODES) {
                const recorder = makeNotifyRecorder();
                const result = await generateValidatedPromotion(preparedFor(mode), {
                    notify: recorder,
                    dispatch: makeDispatch(),
                });
                outcomes.push({ result, events: recorder.events });
            }
            expectParity(outcomes);
            expect(outcomes[0].result).not.toBeNull();
        });

        it('builds identical injections with identical token costs across modes', async () => {
            const injections = [];
            for (const mode of MODES) {
                const injection = buildInjection(layers, modeSettings[mode]);
                injections.push({ injection, usage: await measureInjection(injection) });
            }
            expectParity(injections);
            expect(injections[0].injection.text).not.toBe('');
            expect(injections[0].usage.total.count).toBeGreaterThan(0);
        });

        it('builds identical route plans across modes', async () => {
            const auto = [];
            const force = [];
            const slop = [];
            for (const mode of MODES) {
                auto.push(await buildAutoSummaryRoutePlan(chat, store, modeSettings[mode]));
                force.push(await buildForceSummaryRoutePlan(chat, store, modeSettings[mode]));
                slop.push(await buildSlopSummaryRoutePlan(chat, store, modeSettings[mode]));
            }
            expectParity(auto);
            expectParity(force);
            expectParity(slop);
            expect(auto[0].ready).toBe(true);
            expect(force[0].ready).toBe(true);
            expect(slop[0].ready).toBe(true);
        });
    });
});

describe('operation-mode', () => {
    function makeSettings(overrides = {}) {
        return {
            uiMode: UI_MODES.EASY,
            configMode: UI_MODES.EASY,
            enabled: true,
            ...overrides,
        };
    }

    describe('readOperationMode', () => {
        it('reports On with the selected Complexity Mode', () => {
            expect(
                readOperationMode(
                    makeSettings({ uiMode: UI_MODES.ADVANCED, configMode: UI_MODES.ADVANCED }),
                ),
            ).toEqual({ mode: 'on', complexity: 'advanced', enabled: true });
        });

        it('reports Off with the remembered Complexity Mode as the visible panel', () => {
            expect(
                readOperationMode(
                    makeSettings({
                        uiMode: UI_MODES.OFF,
                        configMode: UI_MODES.ADVANCED,
                        enabled: false,
                    }),
                ),
            ).toEqual({ mode: 'off', complexity: 'advanced', enabled: false });
        });

        it('folds an unusable Complexity Mode to Easy', () => {
            expect(readOperationMode(makeSettings({ uiMode: 'nonsense' })).complexity).toBe('easy');
        });
    });

    describe('mode intents', () => {
        it('setComplexity turns the extension On and remembers the panel', () => {
            const settings = makeSettings({ uiMode: UI_MODES.OFF, enabled: false });

            setComplexity(settings, UI_MODES.ADVANCED);

            expect(settings).toMatchObject({
                uiMode: 'advanced',
                configMode: 'advanced',
                enabled: true,
            });
        });

        it('setEnabled(true) restores the remembered Complexity Mode', () => {
            const settings = makeSettings({
                uiMode: UI_MODES.OFF,
                configMode: UI_MODES.ADVANCED,
                enabled: false,
            });

            setEnabled(settings, true);

            expect(settings).toMatchObject({ uiMode: 'advanced', enabled: true });
        });

        it('setEnabled(false) turns Off and keeps the Complexity Mode memory', () => {
            const settings = makeSettings({
                uiMode: UI_MODES.ADVANCED,
                configMode: UI_MODES.ADVANCED,
            });

            setEnabled(settings, false);

            expect(settings).toMatchObject({
                uiMode: 'off',
                configMode: 'advanced',
                enabled: false,
            });
        });

        it('selectOff keeps the Complexity Mode memory', () => {
            const settings = makeSettings({
                uiMode: UI_MODES.ADVANCED,
                configMode: UI_MODES.ADVANCED,
            });

            selectOff(settings);

            expect(settings).toMatchObject({
                uiMode: 'off',
                configMode: 'advanced',
                enabled: false,
            });
        });
    });

    describe('repairOperationMode', () => {
        it('uses the current default when the mode is missing', () => {
            const settings = makeSettings({ uiMode: undefined, enabled: false });

            expect(repairOperationMode(settings)).toBe(true);
            expect(settings.uiMode).toBe(UI_MODES.EASY);
            expect(settings.enabled).toBe(true);
        });

        it('forces the stored gate to follow the mode', () => {
            const settings = makeSettings({ uiMode: UI_MODES.OFF, enabled: true });

            expect(repairOperationMode(settings)).toBe(true);
            expect(settings.enabled).toBe(false);
        });

        it('repairs an unusable stored mode to the default without moving the gate', () => {
            const settings = makeSettings({ uiMode: 'nonsense' });

            expect(repairOperationMode(settings)).toBe(false);
            expect(settings.uiMode).toBe(UI_MODES.EASY);
            expect(settings.enabled).toBe(true);
        });

        it('repairs an unusable Complexity Mode memory to the default', () => {
            const settings = makeSettings({ configMode: 'nonsense' });

            repairOperationMode(settings);

            expect(settings.configMode).toBe(UI_MODES.EASY);
        });

        it('reports no change when the trio already agrees', () => {
            expect(
                repairOperationMode(
                    makeSettings({ uiMode: UI_MODES.ADVANCED, configMode: 'advanced' }),
                ),
            ).toBe(false);
        });
    });
});

describe('summarization-routes', () => {
    describe('buildAutoSummaryRoutePlan', () => {
        it.each([
            [MEMORY_MODES.BALANCED, SUMMARY_ROUTES.STANDARD_AUTO, SUMMARY_COMMIT_MODES.TURNS],
            [
                MEMORY_MODES.PREFIX_CACHE,
                SUMMARY_ROUTES.CACHE_AUTO,
                SUMMARY_COMMIT_MODES.ATOMIC_PARTITIONS,
            ],
        ])('uses one recent/queued readiness result for %s', async (mode, route, commitMode) => {
            const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });
            const plan = await buildAutoSummaryRoutePlan(
                chat,
                makeSummaryStore(),
                readySettings(mode),
            );
            expect(plan.route).toBe(route);
            expect(plan.commitMode).toBe(commitMode);
            expect(plan.reason).toBe('ready');
            expect(plan.ready).toBe(true);
        });

        it('Balanced routes only the first partition', async () => {
            const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });
            const plan = await buildAutoSummaryRoutePlan(
                chat,
                makeSummaryStore(),
                readySettings(MEMORY_MODES.BALANCED),
            );
            expect(plan.partitions).toHaveLength(2);
            expect(plan.batchTurns).toBe(plan.partitions[0].turns);
            expect(plan.batchTurns.length).toBeLessThan(plan.overflowCount);
            expect(plan.totalBatches).toBe(1);
        });

        it.each([MEMORY_MODES.PREFIX_CACHE])(
            '%s routes one oldest partition per run',
            async (mode) => {
                const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });
                const plan = await buildAutoSummaryRoutePlan(
                    chat,
                    makeSummaryStore(),
                    readySettings(mode),
                );
                expect(plan.partitions).toHaveLength(1);
                expect(plan.totalBatches).toBe(1);
                expect(plan.partitions[0].turns.length).toBeLessThan(plan.overflowCount);
            },
        );

        it('stays idle below Recent + Queued despite max turns', async () => {
            const chat = makeSizedChat(8, { userLength: 20, assistantLength: 60 });
            const plan = await buildAutoSummaryRoutePlan(
                chat,
                makeSummaryStore(),
                makeSummarySettings({
                    memoryMode: MEMORY_MODES.BALANCED,
                    verbatimTokenBudget: 10000,
                    queuedTokenBudget: 10000,
                    maxSummaryTurns: 2,
                }),
            );
            expect(plan.reason).toBe('none');
            expect(plan.ready).toBe(false);
        });
    });

    describe('buildForceSummaryRoutePlan', () => {
        it('summarizes the queued block while preserving Recent Chat', async () => {
            const settings = readySettings(MEMORY_MODES.BALANCED);
            const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });
            const plan = await buildForceSummaryRoutePlan(chat, makeSummaryStore(), settings);
            expect(plan.reason).toBe('force');
            expect(plan.ready).toBe(true);
            expect(plan.targetIndex).toBeGreaterThan(0);
            expect(plan.batchTurns.every((turn) => turn.index < plan.targetIndex)).toBe(true);
            expect(plan.batchTurns.length).toBeLessThan(plan.visibleTurnCount);
            expect(plan.visibleTurnCount).toBeGreaterThan(0);
            expect(plan.tokenStats.partitionCount).toBe(plan.partitions.length);
            expect(plan.tokenStats.verbatimBudget).toBe(settings.verbatimTokenBudget);
            expect(plan.tokenStats.queuedBudget).toBe(settings.queuedTokenBudget);
        });

        it('stays idle on empty chat', async () => {
            const plan = await buildForceSummaryRoutePlan(
                [],
                makeSummaryStore(),
                makeSummarySettings(),
            );
            expect(plan.reason).toBe('none');
            expect(plan.ready).toBe(false);
        });
    });
    describe('describeAutoWork', () => {
        it('reports ready backlog and token scalars for eligible work', async () => {
            const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });
            const work = await describeAutoWork(
                chat,
                makeSummaryStore(),
                readySettings(MEMORY_MODES.BALANCED),
            );
            expect(work.ready).toBe(true);
            expect(work.backlog).toBeGreaterThan(0);
            expect(work.verbatimTokens).toBeGreaterThan(0);
            expect(work.queuedTokens).toBeGreaterThan(0);
        });

        it('reports zero backlog and zero tokens without eligible work', async () => {
            const work = await describeAutoWork([], makeSummaryStore(), makeSummarySettings());
            expect(work.ready).toBe(false);
            expect(work.backlog).toBe(0);
            expect(work.verbatimTokens).toBe(0);
            expect(work.verbatimEstimated).toBe(false);
            expect(work.queuedTokens).toBe(0);
            expect(work.queuedEstimated).toBe(false);
        });
    });
});

describe('call-profile', () => {
    describe('resolveCallProfile prompts', () => {
        const promptSettings = makeSummarySettings({
            summarizerSystemPrompt: 'L0-SYS',
            summarizerUserPrompt: 'L0-USER',
            promotionSystemPrompt: 'PROMO-SYS',
            promotionUserPrompt: 'PROMO-USER',
        });

        it('routes each call family to its own prompt settings', () => {
            const layer0 = resolveCallProfile(promptSettings, { kind: 'layer0' }).policy;
            expect(layer0.systemPrompt).toBe('L0-SYS');
            expect(layer0.userPromptTemplate).toBe('L0-USER');

            const regenerate = resolveCallProfile(promptSettings, { kind: 'regenerate' }).policy;
            expect(regenerate.systemPrompt).toBe('L0-SYS');
            expect(regenerate.userPromptTemplate).toBe('L0-USER');

            const promotion = resolveCallProfile(promptSettings, { kind: 'promotion' }).policy;
            expect(promotion.systemPrompt).toBe('PROMO-SYS');
            expect(promotion.userPromptTemplate).toBe('PROMO-USER');
        });

        it('keeps the promotion user prompt for a promotion repair dispatch', () => {
            const policy = resolveCallProfile(promptSettings, {
                kind: 'promotion',
                promotionRepair: { rejectedSummary: 'draft' },
            }).policy;
            expect(policy.userPromptTemplate).toBe('PROMO-USER');

            const plain = resolveCallProfile(promptSettings, { kind: 'promotion' }).policy;
            expect(plain.userPromptTemplate).toBe('PROMO-USER');
        });

        it('falls back to the default prompts for malformed non-string settings', () => {
            const broken = makeSummarySettings({
                summarizerSystemPrompt: 42,
                summarizerUserPrompt: null,
            });
            expect(resolveCallProfile(broken, { kind: 'layer0' }).policy.systemPrompt).toBe(
                defaultSettings.summarizerSystemPrompt,
            );
            expect(resolveCallProfile(broken, { kind: 'layer0' }).policy.userPromptTemplate).toBe(
                defaultSettings.summarizerUserPrompt,
            );
        });

        it('carries an intentionally empty prompt string through without substituting the default', () => {
            const policy = resolveCallProfile(makeSummarySettings({ summarizerUserPrompt: '' }), {
                kind: 'layer0',
            }).policy;
            expect(policy.userPromptTemplate).toBe('');
        });

        it('freezes the resolved recall body into the policy', () => {
            const settings = makeSummarySettings({
                layer0RecallBody: 'L0-RECALL',
                promotionRecallBody: 'PROMO-RECALL',
            });

            expect(resolveCallProfile(settings, { kind: 'layer0' }).policy.recallBody).toBe(
                'L0-RECALL',
            );
            expect(resolveCallProfile(settings, { kind: 'promotion' }).policy.recallBody).toBe(
                'PROMO-RECALL',
            );
            // A promotion repair dispatch keeps its frozen repair tasks.
            const repair = resolveCallProfile(settings, {
                kind: 'promotion',
                promotionRepair: { rejectedSummary: 'draft' },
            }).policy;
            expect(repair.recallBody).toBe(repair.repairRecallBody);
        });

        it('falls back to the shipped recall body for a malformed setting', () => {
            const broken = makeSummarySettings({ layer0RecallBody: 42, promotionRecallBody: null });

            expect(resolveCallProfile(broken, { kind: 'layer0' }).policy.recallBody).toBe(
                defaultSettings.layer0RecallBody,
            );
            expect(resolveCallProfile(broken, { kind: 'promotion' }).policy.recallBody).toBe(
                defaultSettings.promotionRecallBody,
            );
        });
    });

    describe('resolveCallProfile route timeouts', () => {
        it('reads each route from its own settings field and applies the full window', () => {
            const settings = makeSummarySettings({
                requestTimeoutSeconds: 30,
                mergeRequestTimeoutSeconds: 40,
                fallbackConnectionSource: 'profile',
                fallbackRequestTimeoutSeconds: 50,
            });
            const layer0 = resolveCallProfile(settings, { kind: 'layer0' }).policy.routes;
            expect(layer0[0].timeoutMs).toBe(30000);
            expect(layer0[1].timeoutMs).toBe(50000);

            const promotion = resolveCallProfile(settings, { kind: 'promotion' }).policy.routes;
            expect(promotion[0].timeoutMs).toBe(40000);
            expect(promotion[1].timeoutMs).toBe(50000);
        });

        it('applies the per-family hard fallback when the setting is not a positive number', () => {
            for (const overrides of [
                {},
                { requestTimeoutSeconds: 0 },
                { mergeRequestTimeoutSeconds: -5 },
                { fallbackRequestTimeoutSeconds: Number.NaN },
            ]) {
                const settings = makeSummarySettings({
                    fallbackConnectionSource: 'profile',
                    ...overrides,
                });
                const layer0 = resolveCallProfile(settings, { kind: 'layer0' }).policy.routes;
                expect(layer0[0].timeoutMs).toBe(120000);
                expect(layer0[1].timeoutMs).toBe(120000);

                const promotion = resolveCallProfile(settings, { kind: 'promotion' }).policy.routes;
                expect(promotion[0].timeoutMs).toBe(90000);
                expect(promotion[1].timeoutMs).toBe(90000);
            }
        });
    });

    describe('resolveCallProfile health bucket', () => {
        it('splits promotion from the layer0 family so retries never influence each other', () => {
            const settings = makeSummarySettings();
            expect(resolveCallProfile(settings, { kind: 'promotion' }).policy.healthBucket).toBe(
                'l1plus',
            );
            expect(resolveCallProfile(settings, { kind: 'layer0' }).policy.healthBucket).toBe(
                'layer0',
            );
            expect(resolveCallProfile(settings, { kind: 'regenerate' }).policy.healthBucket).toBe(
                'layer0',
            );
        });
    });

    describe('resolveCallProfile connections', () => {
        it('keeps the settings object as the primary connection for plain calls', () => {
            const settings = makeSummarySettings();
            expect(
                resolveCallProfile(settings, { kind: 'layer0' }).policy.routes[0].connection,
            ).toBe(settings);
        });

        it('folds the promotion merge route into the primary connection', () => {
            const settings = makeSummarySettings({
                mergeConnectionSource: 'profile',
                mergeConnectionProfileId: 'deep-merge',
            });
            const primary = resolveCallProfile(settings, { kind: 'promotion' }).policy.routes[0]
                .connection;
            expect(primary).not.toBe(settings);
            expect(primary.connectionSource).toBe('profile');
            expect(primary.connectionProfileId).toBe('deep-merge');

            const layer0 = resolveCallProfile(settings, { kind: 'layer0' }).policy.routes[0]
                .connection;
            expect(layer0).toBe(settings);
        });

        it('resolves a configured distinct fallback route and drops an unconfigured one', () => {
            const configured = makeSummarySettings({
                fallbackConnectionSource: 'profile',
                fallbackConnectionProfileId: 'backup',
            });
            const fallback = resolveCallProfile(configured, { kind: 'layer0' }).policy.routes[1]
                .connection;
            expect(fallback?.connectionSource).toBe('profile');
            expect(fallback?.connectionProfileId).toBe('backup');

            expect(
                resolveCallProfile(makeSummarySettings(), { kind: 'layer0' }).policy.routes,
            ).toHaveLength(1);
            expect(
                resolveCallProfile(makeSummarySettings({ fallbackConnectionSource: 'disabled' }), {
                    kind: 'layer0',
                }).policy.routes,
            ).toHaveLength(1);
        });

        it('folds the fallback away when it matches the already-merged promotion route', () => {
            const settings = makeSummarySettings({
                mergeConnectionSource: 'profile',
                mergeConnectionProfileId: 'same-1',
                fallbackConnectionSource: 'profile',
                fallbackConnectionProfileId: 'same-1',
            });
            const promotion = resolveCallProfile(settings, { kind: 'promotion' }).policy.routes;
            expect(promotion[0].connection.connectionProfileId).toBe('same-1');
            expect(promotion).toHaveLength(1);

            const layer0 = resolveCallProfile(settings, { kind: 'layer0' }).policy.routes;
            expect(layer0[1].connection.connectionProfileId).toBe('same-1');
        });
    });

    describe('resolveCallProfile guard flags', () => {
        it.each([
            ['layer0', true, true],
            ['regenerate', true, true],
            ['promotion', true, false],
        ])('resolves compression and the frozen size band for %s', (kind, compression, guarded) => {
            const policy = resolveCallProfile(
                makeSummarySettings({ layer0SummaryTokenTarget: 300 }),
                {
                    kind,
                },
            ).policy;
            expect(policy.compression).toBe(compression);
            if (guarded) {
                expect(policy.sizeGuard).toEqual({
                    target: 300,
                    min: 50,
                    max: 450,
                    repairCeiling: 495,
                });
            } else {
                expect(policy.sizeGuard).toBeNull();
            }
        });

        it('leaves compression and the size band unset for uncategorized calls', () => {
            const policy = resolveCallProfile(makeSummarySettings(), {}).policy;
            expect(policy.compression).toBe(false);
            expect(policy.sizeGuard).toBeNull();
        });

        it('freezes the Easy context limit only for Easy mode with a positive finite cap', () => {
            const easy = resolveCallProfile(
                makeSummarySettings({ uiMode: UI_MODES.EASY, advancedModelContext: 4000 }),
                { kind: 'layer0' },
            ).policy;
            expect(easy.easyContextLimit).toBe(4000);

            const advanced = resolveCallProfile(
                makeSummarySettings({ uiMode: UI_MODES.ADVANCED, advancedModelContext: 4000 }),
                { kind: 'layer0' },
            ).policy;
            expect(advanced.easyContextLimit).toBeNull();

            const off = resolveCallProfile(
                makeSummarySettings({ uiMode: UI_MODES.OFF, advancedModelContext: 4000 }),
                { kind: 'layer0' },
            ).policy;
            expect(off.easyContextLimit).toBeNull();
        });

        it('leaves the Easy context limit unset for malformed caps', () => {
            for (const cap of [0, -5, 'abc']) {
                const policy = resolveCallProfile(
                    makeSummarySettings({ uiMode: UI_MODES.EASY, advancedModelContext: cap }),
                    { kind: 'layer0' },
                ).policy;
                expect(policy.easyContextLimit).toBeNull();
            }
        });

        it('carries the CN ideograph policy verbatim', () => {
            const on = resolveCallProfile(makeSummarySettings({ stripChineseIdeographs: true }), {
                kind: 'layer0',
            }).policy;
            expect(on.stripChineseIdeographs).toBe(true);

            const off = resolveCallProfile(makeSummarySettings(), { kind: 'layer0' }).policy;
            expect(off.stripChineseIdeographs).toBe(false);
        });

        it('freezes the configured output-strip patterns as a copy', () => {
            const settings = makeSummarySettings({ stripPatterns: ['<tag>', 'noise'] });
            const policy = resolveCallProfile(settings, { kind: 'layer0' }).policy;
            expect(policy.stripPatterns).toEqual(['<tag>', 'noise']);
            expect(policy.stripPatterns).not.toBe(settings.stripPatterns);

            const fallback = resolveCallProfile(makeSummarySettings(), { kind: 'layer0' }).policy;
            expect(fallback.stripPatterns).toEqual(defaultSettings.stripPatterns);
            expect(fallback.stripPatterns).not.toBe(defaultSettings.stripPatterns);
        });
    });

    describe('resolveCallProfile label', () => {
        const settings = makeSummarySettings();

        it('builds one human label per call family', () => {
            expect(
                resolveCallProfile(settings, { kind: 'layer0', sourceRange: [3, 7] }).policy.label,
            ).toBe('L0 turns 3-7');
            expect(
                resolveCallProfile(settings, { kind: 'regenerate', sourceRange: [3, 7] }).policy
                    .label,
            ).toBe('regenerate turns 3-7');
            expect(
                resolveCallProfile(settings, {
                    kind: 'promotion',
                    layerIndex: 1,
                    mergedSnippetCount: 2,
                }).policy.label,
            ).toBe('promotion L1 -> L2 (2 snippets)');
        });

        it('falls back to the raw category and the generic summarizer label', () => {
            expect(resolveCallProfile(settings, { kind: 'ghost-repair' }).policy.label).toBe(
                'ghost-repair',
            );
            expect(resolveCallProfile(settings, {}).policy.label).toBe('summarizer');
        });

        it('degrades missing range and count data without throwing', () => {
            expect(resolveCallProfile(settings, { kind: 'layer0' }).policy.label).toBe(
                'L0 turns ?',
            );
            expect(resolveCallProfile(settings, { kind: 'promotion' }).policy.label).toBe(
                'promotion L? -> L? (? snippets)',
            );
        });
    });

    describe('resolveCallProfile provenance', () => {
        it('carries the dispatch provenance verbatim', () => {
            const regexStats = { rawTokens: 10, finalTokens: 8 };
            const call = {
                kind: 'layer0',
                sourceRange: [1, 2],
                regexStats,
                sourceTokensBefore: 55,
                sourceTokensBeforeEstimated: true,
            };
            const { provenance } = resolveCallProfile(makeSummarySettings(), call);
            expect(provenance.sourceRange).toBe(call.sourceRange);
            expect(provenance.regexStats).toBe(regexStats);
            expect(provenance.sourceTokensBefore).toBe(55);
            expect(provenance.sourceTokensBeforeEstimated).toBe(true);
        });

        it('keeps promotion overflow and repair payloads verbatim', () => {
            const promotionRepair = { rejectedSummary: 'draft', outputTokens: 200 };
            const { provenance } = resolveCallProfile(makeSummarySettings(), {
                kind: 'promotion',
                layerIndex: 2,
                mergedSnippetCount: 4,
                memoryTokensBefore: 900,
                memoryTokensBeforeEstimated: false,
                overflowLayerIndex: 2,
                overflowMemoryCount: 30,
                overflowMemoryLimit: 24,
                overflowTokens: 4000,
                overflowTokenQuota: 3000,
                promotionRepair,
            });
            expect(provenance.layerIndex).toBe(2);
            expect(provenance.mergedSnippetCount).toBe(4);
            expect(provenance.memoryTokensBefore).toBe(900);
            expect(provenance.overflowLayerIndex).toBe(2);
            expect(provenance.overflowMemoryCount).toBe(30);
            expect(provenance.overflowMemoryLimit).toBe(24);
            expect(provenance.overflowTokens).toBe(4000);
            expect(provenance.overflowTokenQuota).toBe(3000);
            expect(provenance.promotionRepair).toBe(promotionRepair);
        });

        it('carries provenance keys and never leaks route or repair flags', () => {
            const { provenance } = resolveCallProfile(makeSummarySettings(), {
                kind: 'layer0',
                useFallback: true,
                layer0Repair: true,
            });
            expect('useFallback' in provenance).toBe(false);
            expect('layer0Repair' in provenance).toBe(false);
            expect('kind' in provenance).toBe(false);
        });
    });
});
