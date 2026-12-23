import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    isRegenerationCandidate,
    regenerateSnippetAt,
    updateSnippetTextAt,
} from '../src/features/snippet-manager.js';
import { resolveCallProfile } from '../src/core/call-profile.js';
import {
    installSummaryContext,
    makeForegroundGate,
    makeMessage,
    makeSummarySettings,
    makeSummaryStore,
    makeUsageLedger,
    makeMessages,
} from './test-helpers.js';
import {
    buildPromotedSnippetMetadata,
    buildSnippetMetadataFromText,
    extractSnippetMetadata,
    formatSnippetAnchor,
    getSnippetDisplayMeta,
    parseSnippet,
    stripLeadingSnippetAnchor,
} from '../src/core/snippet-metadata.js';
import {
    collectSnippetSourceIds,
    getCurrentSummarizedBoundary,
} from '../src/core/snippet-provenance.js';

const usageLedger = await makeUsageLedger();

describe('snippet-manager', () => {
    const gate = makeForegroundGate().gate;
    const queue = {
        isBusy: vi.fn(() => false),
        beginRun: vi.fn(() => ({ end: vi.fn(), isStopped: vi.fn(() => false) })),
    };
    /** The dispatch stand-in; returns the outcome the real request layer would. */
    const dispatch = vi.fn();

    /**
     * Completed regeneration outcome carrying the profile the real request layer
     * resolves from the dispatch metadata snippet-manager builds.
     */
    function completedRegeneration(text) {
        return async ({ metadata }) => ({
            status: 'completed',
            text,
            profile: resolveCallProfile(makeSummarySettings(), metadata),
        });
    }

    /**
     * @returns {{ store: object, snippet: object }}
     */
    function installReadySnippet() {
        const chat = [
            makeMessage({ isUser: true, scId: 'user-id', mes: 'User scene.' }),
            makeMessage({ scId: 'assistant-id', mes: 'Assistant scene.' }),
        ];
        const snippet = {
            text: 'old summary',
            sourceMessageIds: ['user-id', 'assistant-id'],
            timestamp: 0,
        };
        const store = makeSummaryStore({ layers: [[snippet]] });
        installSummaryContext({ chat, metadata: { summaryception: store } });
        return { store, snippet };
    }

    describe('updateSnippetTextAt', () => {
        afterEach(() => {
            vi.restoreAllMocks();
            dispatch.mockReset();
        });

        it('returns the updated status after an applied edit', async () => {
            installReadySnippet();

            await expect(updateSnippetTextAt(0, 0, 'new text', { gate })).resolves.toEqual({
                status: 'updated',
            });
        });
    });

    describe('isRegenerationCandidate', () => {
        it('is true for a contiguous Layer 0 source range', () => {
            installReadySnippet();
            expect(isRegenerationCandidate(0, 0, queue)).toBe(true);
        });

        it('is false for a deeper-layer snippet', () => {
            installReadySnippet();
            expect(isRegenerationCandidate(1, 0, queue)).toBe(false);
        });

        it('is false for a missing snippet', () => {
            installReadySnippet();
            expect(isRegenerationCandidate(0, 5, queue)).toBe(false);
        });

        it('is false for non-contiguous source ids', () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'user-id', mes: 'User scene.' }),
                makeMessage({ scId: 'gap-id', mes: 'Gap scene.' }),
                makeMessage({ scId: 'assistant-id', mes: 'Assistant scene.' }),
            ];
            const store = makeSummaryStore({
                layers: [[{ text: 'summary', sourceMessageIds: ['user-id', 'assistant-id'] }]],
            });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            expect(isRegenerationCandidate(0, 0, queue)).toBe(false);
        });

        it('is false when a source identity is preserved', () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'user-id', mes: 'User scene.' }),
                makeMessage({ scId: 'assistant-id', mes: 'Assistant scene.' }),
            ];
            const store = makeSummaryStore({
                layers: [[{ text: 'summary', sourceMessageIds: ['user-id', 'assistant-id'] }]],
                preservedMessages: [
                    { id: 'assistant-id', text: 'Assistant: exact', handedOff: false },
                ],
            });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            expect(isRegenerationCandidate(0, 0, queue)).toBe(false);
        });
    });

    describe('snippet regeneration request outcomes', () => {
        afterEach(() => {
            vi.restoreAllMocks();
            dispatch.mockReset();
        });

        it('writes the regenerated snippet when the outcome is completed', async () => {
            const { store, snippet } = installReadySnippet();
            dispatch.mockImplementation(
                completedRegeneration(
                    '<narrative>\nA fresh summary.\n</narrative>\n\ncurrent_date_time: 2024-07-04 16 Thu',
                ),
            );

            await expect(
                regenerateSnippetAt(0, 0, { gate, queue, dispatch, withRun: usageLedger.withRun }),
            ).resolves.toEqual({
                status: 'regenerated',
                range: [0, 1],
            });

            expect(snippet.text).toContain('A fresh summary.');
            expect(snippet.regenerated).toBe(true);
            // Ghost step acquires snippet ownership (bump) + the Snippet Commit's own bump.
            expect(store.mutationEpoch).toBe(2);
        });

        it('returns aborted without mutating the store when the outcome is aborted', async () => {
            const { store, snippet } = installReadySnippet();
            dispatch.mockResolvedValue({ status: 'aborted' });

            await expect(
                regenerateSnippetAt(0, 0, { gate, queue, dispatch, withRun: usageLedger.withRun }),
            ).resolves.toEqual({
                status: 'aborted',
            });

            expect(snippet.text).toBe('old summary');
            expect(store.mutationEpoch).toBe(0);
        });

        it('returns blocked without mutating the store when the outcome is blocked', async () => {
            const { store, snippet } = installReadySnippet();
            dispatch.mockResolvedValue({ status: 'blocked' });

            await expect(
                regenerateSnippetAt(0, 0, { gate, queue, dispatch, withRun: usageLedger.withRun }),
            ).resolves.toEqual({
                status: 'blocked',
            });

            expect(snippet.text).toBe('old summary');
            expect(store.mutationEpoch).toBe(0);
        });

        it('regenerates a fully ghosted Layer 0 range from its owned source turns', async () => {
            const chat = [
                makeMessage({
                    isUser: true,
                    scId: 'user-id',
                    isSystem: true,
                    isHidden: true,
                    mes: 'User scene.',
                }),
                makeMessage({
                    scId: 'assistant-id',
                    isSystem: true,
                    isHidden: true,
                    mes: 'Assistant scene.',
                }),
            ];
            const snippet = {
                text: 'old summary',
                sourceMessageIds: ['user-id', 'assistant-id'],
                timestamp: 0,
            };
            const store = makeSummaryStore({
                layers: [[snippet]],
                ghostedMessageIds: ['user-id', 'assistant-id'],
            });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            dispatch.mockImplementation(completedRegeneration('A fresh summary.'));

            await expect(
                regenerateSnippetAt(0, 0, { gate, queue, dispatch, withRun: usageLedger.withRun }),
            ).resolves.toEqual({
                status: 'regenerated',
                range: [0, 1],
            });
            expect(snippet.text).toContain('A fresh summary.');
        });

        it('still reports empty-source when a user-hidden range has no live ownership', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'user-id', isHidden: true, mes: 'User scene.' }),
                makeMessage({ scId: 'assistant-id', isHidden: true, mes: 'Assistant scene.' }),
            ];
            const store = makeSummaryStore({
                layers: [[{ text: 'summary', sourceMessageIds: ['user-id', 'assistant-id'] }]],
            });
            installSummaryContext({ chat, metadata: { summaryception: store } });

            await expect(
                regenerateSnippetAt(0, 0, { gate, queue, dispatch, withRun: usageLedger.withRun }),
            ).resolves.toEqual({
                status: 'empty-source',
            });
            expect(dispatch).not.toHaveBeenCalled();
        });
    });
});

describe('snippet-metadata', () => {
    describe('extractSnippetMetadata', () => {
        it('extracts source IDs and a known datetime', () => {
            expect(
                extractSnippetMetadata({
                    sourceMessageIds: ['a', 'b'],
                    currentDateTime: '2024-01-02 14',
                }),
            ).toEqual({ sourceMessageIds: ['a', 'b'], currentDateTime: '2024-01-02 14' });
        });

        it.each([
            'unknown',
            'UNKNOWN',
            'N/A',
            'none',
            '[omitted]',
            'April 8',
            '2024-02-30 06 Sat',
            '2024-07-04 25 Thu',
            '',
        ])('drops placeholder or invalid datetime (%s)', (currentDateTime) => {
            expect(
                extractSnippetMetadata({ sourceMessageIds: ['a'], currentDateTime }),
            ).not.toHaveProperty('currentDateTime');
        });
    });

    describe('buildPromotedSnippetMetadata', () => {
        it('unions source IDs in child order', () => {
            expect(
                buildPromotedSnippetMetadata([
                    { sourceMessageIds: ['a', 'b'] },
                    { sourceMessageIds: ['b', 'c'] },
                ]).sourceMessageIds,
            ).toEqual(['a', 'b', 'c']);
        });

        it('takes the last known datetime', () => {
            expect(
                buildPromotedSnippetMetadata([
                    { currentDateTime: '2024-01-01 09' },
                    { currentDateTime: '2024-01-03 20' },
                ]).currentDateTime,
            ).toBe('2024-01-03 20');
        });
    });

    describe('live metadata anchors', () => {
        it('resolves source IDs to current indices', () => {
            installSummaryContext({ chat: makeMessages(8) });
            const snippet = {
                sourceMessageIds: ['message-2', 'message-7'],
                currentDateTime: '2024-01-02 14',
            };

            expect(formatSnippetAnchor(snippet)).toBe('[2-7@2024-01-02T14]');
        });

        it('omits anchors when no source ID resolves', () => {
            installSummaryContext({ chat: makeMessages(1) });
            expect(formatSnippetAnchor({ sourceMessageIds: ['missing'] })).toBe('');
        });
    });

    describe('stripLeadingSnippetAnchor', () => {
        it.each([
            ['[12-34@2024-01-02T14] She left.', 'She left.'],
            ['[msgs 12-34; current 2024-01-02 14] She left.', 'She left.'],
            ['[12-34] [45-60@2024-01-03T09] She left.', 'She left.'],
        ])('strips %s', (text, expected) => {
            expect(stripLeadingSnippetAnchor(text)).toBe(expected);
        });

        it('leaves prose without an anchor untouched', () => {
            expect(stripLeadingSnippetAnchor('She left.')).toBe('She left.');
        });
    });

    describe('getSnippetDisplayMeta', () => {
        it('derives counts from a source snippet', () => {
            expect(getSnippetDisplayMeta({ sourceMessageIds: ['a', 'b', 'c'] })).toEqual({
                sourceCount: 3,
                mergedCount: 0,
                fromLayer: undefined,
                promoted: false,
            });
        });

        it('derives merge provenance and promotion from a merged snippet', () => {
            expect(getSnippetDisplayMeta({ mergedCount: 4, fromLayer: 1, promoted: 1 })).toEqual({
                sourceCount: 0,
                mergedCount: 4,
                fromLayer: 1,
                promoted: true,
            });
        });

        it('derives safe defaults from a bare snippet', () => {
            expect(getSnippetDisplayMeta({})).toEqual({
                sourceCount: 0,
                mergedCount: 0,
                fromLayer: undefined,
                promoted: false,
            });
        });
    });

    describe('parseSnippet', () => {
        it('reads an enveloped snippet: body between the tags, scene time after the close tag', () => {
            const parsed = parseSnippet(
                '<narrative>\nScene.\n</narrative>\ncurrent_date_time: 2024-07-04 16 Thu',
            );
            expect(parsed.narrative).toBe('Scene.');
            expect(parsed.currentDateTime).toBe('2024-07-04 16 Thu');
        });

        it('keeps multi-line enveloped prose intact', () => {
            const parsed = parseSnippet(
                '<narrative>\nScene one.\nScene two.\n</narrative>\ncurrent_date_time: 2024-07-04 16 Thu',
            );
            expect(parsed.narrative).toBe('Scene one.\nScene two.');
            expect(parsed.currentDateTime).toBe('2024-07-04 16 Thu');
        });

        it('keeps enveloped prose without a scene time whole', () => {
            const parsed = parseSnippet('<narrative>\nScene.\n</narrative>');
            expect(parsed.narrative).toBe('Scene.');
            expect(parsed.currentDateTime).toBeUndefined();
        });

        it('still strips the legacy [NARRATIVE] header from snippets stored before the envelope', () => {
            const parsed = parseSnippet(
                '[NARRATIVE]\nScene.\n\ncurrent_date_time: 2024-07-04 16 Thu',
            );
            expect(parsed.narrative).toBe('Scene.');
            expect(parsed.currentDateTime).toBe('2024-07-04 16 Thu');
        });

        it('corrects a hallucinated weekday against the ISO date', () => {
            const parsed = parseSnippet(
                '[NARRATIVE]\nScene.\n\ncurrent_date_time: 2024-12-03 06 Fri',
            );
            expect(parsed.currentDateTime).toBe('2024-12-03 06 Tue');
        });

        it('inserts the weekday when the model omitted it', () => {
            const parsed = parseSnippet('[NARRATIVE]\nScene.\n\ncurrent_date_time: 2024-07-07 06');
            expect(parsed.currentDateTime).toBe('2024-07-07 06 Sun');
        });

        it('drops stray minutes and re-derives the weekday', () => {
            const parsed = parseSnippet(
                '[NARRATIVE]\nScene.\n\ncurrent_date_time: 2024-07-04 16:32 Wed',
            );
            expect(parsed.currentDateTime).toBe('2024-07-04 16 Thu');
        });

        it.each([
            'unknown',
            'N/A',
            'none',
            'someday soon',
            '2024-02-30 06 Sat',
            '2024-07-04 25 Thu',
            '2024-07-04 16:75 Thu',
            'Feb 30, 2024 03 06',
        ])('drops placeholder or invalid scene times (%s)', (value) => {
            const parsed = parseSnippet(
                `<narrative>\nScene.\n</narrative>\ncurrent_date_time: ${value}`,
            );
            expect(parsed.narrative).toBe('Scene.');
            expect(parsed.currentDateTime).toBeUndefined();
        });

        it('keeps the whole text as narrative when no scene-time key line exists', () => {
            const parsed = parseSnippet('Plain prose without any headers.');
            expect(parsed.narrative).toBe('Plain prose without any headers.');
            expect(parsed.currentDateTime).toBeUndefined();
        });

        it('returns an empty narrative for empty input', () => {
            expect(parseSnippet('')).toEqual({ narrative: '', currentDateTime: undefined });
            expect(parseSnippet('   ')).toEqual({ narrative: '', currentDateTime: undefined });
        });
    });

    describe('buildSnippetMetadataFromText', () => {
        it('extracts the normalized scene time from a snippet', () => {
            expect(
                buildSnippetMetadataFromText(
                    '[NARRATIVE]\nScene.\n\ncurrent_date_time: 2024-12-03 06 Fri',
                ),
            ).toEqual({ currentDateTime: '2024-12-03 06 Tue' });
        });

        it('omits currentDateTime when the text carries no scene time', () => {
            expect(buildSnippetMetadataFromText('[NARRATIVE]\nScene.')).toEqual({});
        });

        it('omits currentDateTime when the trailer carries a placeholder or invalid date', () => {
            expect(
                buildSnippetMetadataFromText(
                    '<narrative>\nScene.\n</narrative>\ncurrent_date_time: N/A',
                ),
            ).toEqual({});
            expect(
                buildSnippetMetadataFromText(
                    '<narrative>\nScene.\n</narrative>\ncurrent_date_time: 2024-02-30 06',
                ),
            ).toEqual({});
        });
    });
});

describe('snippet-provenance', () => {
    /**
     * The Snippet provenance read models: which stable message identifiers the
     * committed Snippets own, and how far into the chat that ownership reaches.
     * Both read models are pure: the store and the chat are the whole fixture.
     */
    describe('collectSnippetSourceIds', () => {
        it('flattens provenance across all layers, deduping in first-seen order', () => {
            const layers = [
                [
                    { text: 'a', sourceMessageIds: ['m-2', 'm-1'] },
                    { text: 'b', sourceMessageIds: ['m-1', 'm-3'] },
                ],
                [{ text: 'c', sourceMessageIds: ['m-3', 'm-4'] }],
                [],
            ];
            expect(collectSnippetSourceIds(layers)).toEqual(['m-2', 'm-1', 'm-3', 'm-4']);
        });

        it('skips non-string and blank ids and dedupes on the raw value', () => {
            const layers = [
                [{ text: 'a', sourceMessageIds: ['', '   ', 7, null, ' m-1 ', ' m-1 '] }],
            ];
            expect(collectSnippetSourceIds(layers)).toEqual([' m-1 ']);
        });

        it('reads only the requested layer when layerIndex is given', () => {
            const layers = [
                [{ text: 'a', sourceMessageIds: ['m-1'] }],
                [{ text: 'b', sourceMessageIds: ['m-2', 'm-1'] }],
            ];
            expect(collectSnippetSourceIds(layers, { layerIndex: 0 })).toEqual(['m-1']);
            expect(collectSnippetSourceIds(layers, { layerIndex: 1 })).toEqual(['m-2', 'm-1']);
        });

        it('tolerates missing layers and snippets without provenance', () => {
            expect(collectSnippetSourceIds(undefined)).toEqual([]);
            expect(
                collectSnippetSourceIds([[{ text: 'no ids' }], null], { layerIndex: 1 }),
            ).toEqual([]);
        });
    });

    describe('getCurrentSummarizedBoundary', () => {
        it('returns -1 when no Layer 0 source ID resolves', () => {
            expect(getCurrentSummarizedBoundary(makeMessages(2), makeSummaryStore())).toBe(-1);
        });

        it('tracks surviving source IDs after a live message deletion shifts indices', () => {
            const chat = makeMessages(5);
            const store = makeSummaryStore({
                layers: [[{ text: 'summary', sourceMessageIds: ['message-1', 'message-4'] }]],
            });

            expect(getCurrentSummarizedBoundary(chat, store)).toBe(4);
            chat.splice(2, 1);
            expect(getCurrentSummarizedBoundary(chat, store)).toBe(3);
        });
    });
});
