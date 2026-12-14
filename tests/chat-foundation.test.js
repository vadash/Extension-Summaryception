import { describe, expect, it, afterEach, vi, beforeEach } from 'vitest';
import {
    bumpSummaryStoreMutationEpoch,
    getChatStore,
    getSummaryStoreMutationEpoch,
    saveChatStore,
} from '../src/foundation/chat-store.js';
import {
    installSummaryContext,
    makeMessage,
    makeSummaryStore,
    makeMessages,
    makeChatPersistence,
} from './test-helpers.js';
import { clearChatData } from '../src/core/chat-data.js';
import { initRefreshPort } from '../src/foundation/refresh.js';
import {
    buildPassageFromRangeWithStats,
    findLastMessage,
    getAssistantTurns,
    getPromptDepthsByChatIndex,
    isSummarizerConversationMessage,
    isSummarizerPassageMessage,
    iterateChatRange,
} from '../src/core/chatutils.js';
import {
    createUuid,
    ensureChatScIds,
    ensureMessageScId,
    getMessageIndexByScId,
    rangesFromSortedIndices,
    removeMessageIdentities,
    resolveScIdsToIndices,
} from '../src/foundation/message-identity.js';
import { flushPendingChatSave, persistChatState } from '../src/core/persist-state.js';
import { warn } from '../src/foundation/logger.js';

describe('chat-store', () => {
    /**
     * The per-chat summary store as metadata holds it, and the Mutation Epoch
     * consumers key their derived caches by (ADR-0003).
     */
    describe('getChatStore', () => {
        it('creates a normalized default store on a fresh context', () => {
            const store = getChatStore();
            expect(store).toMatchObject({
                layers: [],
                ghostedMessageIds: [],
                preservedMessages: [],
                mutationEpoch: 0,
            });
        });

        it('normalizes direct mutations when saving an already-read store', async () => {
            const store = getChatStore();
            store.layers = [[{ text: 'imported', sourceMessageIds: [' a ', 'a', '', 'b'] }]];
            await saveChatStore();
            expect(getChatStore().layers).toEqual([
                [{ text: 'imported', sourceMessageIds: ['a', 'b'] }],
            ]);
        });

        it('normalizes UUID arrays and rejects source-less snippets', () => {
            installSummaryContext({
                metadata: {
                    summaryception: {
                        layers: [
                            [
                                { text: 'valid', sourceMessageIds: ['a', '', 'a', 'b'] },
                                { text: 'source-less' },
                            ],
                        ],
                        ghostedMessageIds: ['b', '', 'b', 'a'],
                        mutationEpoch: NaN,
                    },
                },
            });

            const store = getChatStore();
            expect(store.layers).toEqual([[{ text: 'valid', sourceMessageIds: ['a', 'b'] }]]);
            expect(store.ghostedMessageIds).toEqual(['b', 'a']);
            expect(store.mutationEpoch).toBe(0);
        });
    });

    describe('summary store mutation epoch', () => {
        it('counts up from a normalized baseline on each bump', () => {
            const store = getChatStore();
            expect(bumpSummaryStoreMutationEpoch(store)).toBe(1);
            expect(store.mutationEpoch).toBe(1);
            expect(bumpSummaryStoreMutationEpoch(store)).toBe(2);
        });

        it('normalizes a bad epoch value to 0 without throwing', () => {
            expect(getSummaryStoreMutationEpoch({ mutationEpoch: 'bad' })).toBe(0);
            expect(getSummaryStoreMutationEpoch(undefined)).toBe(0);
        });
    });
});

describe('chat-data', () => {
    /**
     * One chat carrying the message extras and Chat Store shapes the extension
     * clears, plus a foreign extra that happens to start with `sc_` and an
     * unrelated chat-metadata key. The foreign extra is the pin on the retired
     * prefix sweep (ADR-0027).
     */
    function installDirtyChat() {
        const commands = [];
        const saveMetadata = vi.fn();
        const saveChat = vi.fn();
        const chat = [
            {
                ...makeMessage({ isUser: true, scId: 'user-id' }),
                extra: {
                    api: 'keep',
                    sc_ghosted: true,
                    sc_token_count: { textLength: 5, rawTokens: 5, finalTokens: 5 },
                },
            },
            {
                ...makeMessage({ scId: 'assistant-id' }),
                extra: { reasoning: 'keep' },
            },
        ];
        const store = makeSummaryStore({
            layers: [[{ text: 'summary', sourceMessageIds: ['user-id', 'assistant-id'] }]],
            ghostedMessageIds: ['user-id', 'assistant-id'],
            preservedMessages: [
                { id: 'assistant-id', text: 'Assistant: approved', handedOff: true },
            ],
        });
        const ctx = installSummaryContext({
            chat,
            metadata: { summaryception: store, unrelated: { keep: true } },
            executeSlashCommandsWithOptions: async (command) => commands.push(command),
            saveMetadata,
            saveChat,
        });
        return { commands, saveMetadata, saveChat, chat, store, ctx };
    }

    afterEach(() => {
        delete globalThis.SillyTavern;
    });

    describe('clearChatData', () => {
        it('removes every shape of Extension Chat Data, unhides the chat, and writes the file once', async () => {
            const { commands, saveMetadata, saveChat, chat, store, ctx } = installDirtyChat();

            await clearChatData();

            // Ghosting: the host full-range unhide ran and ownership was released.
            expect(commands).toEqual(['/unhide 0-1']);
            // The Chat Store is emptied in place, never deleted and recreated.
            expect(ctx.chatMetadata.summaryception).toBe(store);
            expect(store.layers).toEqual([]);
            expect(store.preservedMessages).toEqual([]);
            expect(store.mutationEpoch).toBeGreaterThan(0);
            expect(ctx.chatMetadata.unrelated).toEqual({ keep: true });
            expect(chat.every((message) => !Object.hasOwn(message, 'sc_id'))).toBe(true);
            expect(chat[0].extra).toEqual({ api: 'keep', sc_ghosted: true });
            expect(chat[1].extra).toEqual({ reasoning: 'keep' });
            // One chat-file write, from the one writer.
            expect(saveChat).toHaveBeenCalledTimes(1);
            expect(saveMetadata).toHaveBeenCalled();
        });

        it('is idempotent: a re-run over the emptied chat leaves it clean', async () => {
            const { commands, chat, store, ctx } = installDirtyChat();

            await clearChatData();
            await clearChatData();

            expect(commands).toEqual(['/unhide 0-1', '/unhide 0-1']);
            expect(ctx.chatMetadata.summaryception).toBe(store);
            expect(store.layers).toEqual([]);
            expect(store.preservedMessages).toEqual([]);
            expect(chat.every((message) => !Object.hasOwn(message, 'sc_id'))).toBe(true);
            expect(chat[1].extra).toEqual({ reasoning: 'keep' });
        });

        it('re-renders the visible state and the injections from the wiped chat', async () => {
            installDirtyChat();
            const port = {
                updateInjection: vi.fn(),
                updateUI: vi.fn(),
                updatePreview: vi.fn(),
            };
            initRefreshPort(port);

            await clearChatData();

            expect(port.updateInjection).toHaveBeenCalled();
            expect(port.updateUI).toHaveBeenCalled();
        });
    });
});

describe('chatutils', () => {
    describe('getAssistantTurns', () => {
        it('collects non-system assistant turns with their indices and preserved text', () => {
            const chat = [
                makeMessage({ isUser: true, mes: 'hi' }),
                makeMessage({ mes: 'I am assistant one.' }),
                makeMessage({ isSystem: true, mes: 'system note' }),
                makeMessage({ mes: 'I am assistant two.' }),
            ];
            installSummaryContext({ chat });
            const turns = getAssistantTurns(chat);
            expect(turns).toHaveLength(2);
            expect(turns[0].index).toBe(1);
            expect(turns[0].mes).toBe('I am assistant one.');
            expect(turns[1].index).toBe(3);
            expect(turns[1].mes).toBe('I am assistant two.');
        });

        it('excludes hidden and system records from assistant turns', () => {
            const hidden = makeMessage({ isHidden: true, mes: 'hidden' });
            const system = makeMessage({ isSystem: true, mes: 'system' });
            installSummaryContext({ chat: [hidden, system] });

            expect(getAssistantTurns([hidden, system])).toEqual([]);
        });

        it('skips empty/whitespace messages and defaults a missing name', () => {
            installSummaryContext({ chat: [] });
            const whitespace = getAssistantTurns([makeMessage({ mes: '   ' })]);
            expect(whitespace).toHaveLength(0);

            const bare = getAssistantTurns([{ is_user: false, is_system: false, mes: 'hi' }]);
            expect(bare).toHaveLength(1);
            expect(bare[0].name).toBe('Assistant');
        });
    });

    describe('isSummarizerConversationMessage', () => {
        it('includes only visible user and assistant conversation records', () => {
            const records = [
                makeMessage({ isUser: true, mes: 'user' }),
                makeMessage({ mes: 'assistant' }),
                { ...makeMessage({ mes: 'tool' }), extra: { type: 'tool' } },
                makeMessage({ isSystem: true, mes: 'system' }),
                makeMessage({ isHidden: true, mes: 'hidden' }),
                makeMessage({ mes: '   ' }),
            ];

            const store = getChatStore();
            expect(
                records.filter((message) => isSummarizerConversationMessage(message, store)),
            ).toEqual(records.slice(0, 2));
        });
    });

    describe('iterateChatRange', () => {
        it('iterates forward across an inclusive mid-array range yielding {index, message} pairs', () => {
            const chat = makeMessages(5);
            const out = [...iterateChatRange(chat, 1, 3)];
            expect(out.map((e) => e.index)).toEqual([1, 2, 3]);
            // The yielded message is the exact array element, not a copy.
            expect(out[1].message).toBe(chat[2]);
        });

        it('iterates backward when start exceeds end', () => {
            const chat = makeMessages(5);
            const indices = [...iterateChatRange(chat, 3, 1)].map((e) => e.index);
            expect(indices).toEqual([3, 2, 1]);
        });

        it('clamps bounds into the valid index range', () => {
            const chat = makeMessages(4);
            const allForward = [...iterateChatRange(chat, 0, 99)].map((e) => e.index);
            expect(allForward).toEqual([0, 1, 2, 3]);
            const clampedLow = [...iterateChatRange(chat, -5, 2)].map((e) => e.index);
            expect(clampedLow).toEqual([0, 1, 2]);
        });

        it('yields nothing for empty/non-array chats or non-finite bounds, and one entry for a single-point range', () => {
            expect([...iterateChatRange([], 0, 3)]).toHaveLength(0);
            const chat = makeMessages(3);
            expect([...iterateChatRange(chat, NaN, 2)]).toHaveLength(0);
            expect([...iterateChatRange(chat, 2, 2)]).toHaveLength(1);
        });
    });

    describe('getPromptDepthsByChatIndex', () => {
        it('skips system messages and assigns depth by distance from the last non-system message', () => {
            const chat = [
                makeMessage({ mes: 'a' }),
                makeMessage({ isSystem: true, mes: 'sys' }),
                makeMessage({ mes: 'b' }),
                makeMessage({ mes: 'c' }),
            ];
            const depths = getPromptDepthsByChatIndex(chat);
            expect(depths.has(1)).toBe(false);
            expect([...depths.keys()].sort((x, y) => x - y)).toEqual([0, 2, 3]);
            expect(depths.get(3)).toBe(0);
            expect(depths.get(2)).toBe(1);
            expect(depths.get(0)).toBe(2);
        });
    });

    describe('findLastMessage', () => {
        it('scans backward for the latest matching message and respects the minIndex floor', () => {
            const chat = [
                makeMessage({ mes: 'a' }),
                makeMessage({ isUser: true, mes: 'u1' }),
                makeMessage({ mes: 'b' }),
                makeMessage({ isUser: true, mes: 'u2' }),
                makeMessage({ mes: 'c' }),
            ];
            const isUser = (m) => m.is_user;

            expect(findLastMessage(chat, 4, isUser)?.index).toBe(3);
            expect(findLastMessage(chat, 4, isUser, 2)?.index).toBe(3);
            expect(findLastMessage(chat, 4, isUser, 4)).toBeNull();
            expect(findLastMessage(chat, 1, isUser, 3)).toBeNull();
            expect(findLastMessage(chat, 0, () => false)).toBeNull();
        });
    });

    describe('isSummarizerPassageMessage', () => {
        it('retains owned ghosted turns and rejects user-hidden or non-conversation records', () => {
            const ghosted = makeMessage({ isSystem: true, isHidden: true, mes: 'old turn' });
            const userHidden = makeMessage({ isHidden: true, mes: 'user hid me' });
            const note = makeMessage({ isSystem: true, isHidden: true, mes: 'note' });
            note.extra.type = 'note';
            const ownedBlank = makeMessage({ isSystem: true, isHidden: true, mes: '   ' });
            const ownedNote = makeMessage({ isSystem: true, isHidden: true, mes: 'note' });
            ownedNote.extra.type = 'note';
            installSummaryContext({
                chat: [ghosted],
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: [ghosted.sc_id, ownedBlank.sc_id, ownedNote.sc_id],
                    }),
                },
            });
            expect(isSummarizerPassageMessage(ghosted)).toBe(true);
            expect(isSummarizerPassageMessage(userHidden)).toBe(false);
            expect(isSummarizerPassageMessage(note)).toBe(false);
            expect(isSummarizerPassageMessage(makeMessage({ mes: '   ' }))).toBe(false);
            expect(isSummarizerPassageMessage(ownedBlank)).toBe(false);
            expect(isSummarizerPassageMessage(ownedNote)).toBe(false);
        });
    });

    describe('buildPassageFromRangeWithStats', () => {
        it('renders owned ghosted and live turns while skipping user-hidden or non-conversation records', async () => {
            const ghosted = makeMessage({ isSystem: true, isHidden: true, mes: 'ghosted turn' });
            const userHidden = makeMessage({ isHidden: true, mes: 'user hid me' });
            const note = makeMessage({ isSystem: true, isHidden: true, mes: 'note' });
            note.extra.type = 'note';
            const live = makeMessage({ mes: 'live turn' });
            const chat = [ghosted, userHidden, note, live];
            installSummaryContext({
                chat,
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: [ghosted.sc_id, note.sc_id],
                    }),
                },
            });

            const passage = await buildPassageFromRangeWithStats(chat, 0, 3);
            expect(passage.text).toContain('ghosted turn');
            expect(passage.text).toContain('live turn');
            expect(passage.text).not.toContain('user hid me');
            expect(passage.text).not.toContain('note');
        });

        it('decodes braille blanks and echoed double horizontal bars in summarizer passages', async () => {
            const chat = [makeMessage({ mes: `The${'\u2800'}garlic═hits═the═pan.` })];
            installSummaryContext({ chat });

            const passage = await buildPassageFromRangeWithStats(chat, 0, 0);

            expect(passage.text).toBe('Assistant: The garlic hits the pan.');
        });
    });
});

describe('message-identity', () => {
    describe('message identity', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it('assigns missing IDs and preserves top-level identity across extra replacement', () => {
            vi.spyOn(globalThis.crypto, 'randomUUID')
                .mockReturnValueOnce('message-1')
                .mockReturnValueOnce('message-2');
            const first = makeMessage({ scId: undefined });
            const second = makeMessage({ scId: '' });
            const chat = [first, second, null];

            expect(ensureChatScIds(chat)).toBe(true);
            expect(first.sc_id).toBe('message-1');
            expect(second.sc_id).toBe('message-2');

            first.extra = { replacedBySwipe: true };
            expect(ensureMessageScId(first)).toBe('message-1');
            expect(ensureChatScIds(chat)).toBe(false);
        });

        it('keeps the first duplicate ID and resolves unique current indices in order', () => {
            const chat = [
                makeMessage({ scId: 'duplicate' }),
                makeMessage({ scId: 'message-1' }),
                makeMessage({ scId: 'duplicate' }),
                makeMessage({ scId: 'message-3' }),
            ];

            expect(ensureChatScIds(chat)).toBe(true);
            expect(chat[0].sc_id).toBe('duplicate');
            expect(chat[2].sc_id).not.toBe('duplicate');
            expect(ensureChatScIds(chat)).toBe(false);

            expect(getMessageIndexByScId(chat)).toEqual(
                new Map([
                    ['duplicate', 0],
                    ['message-1', 1],
                    [chat[2].sc_id, 2],
                    ['message-3', 3],
                ]),
            );
            expect(
                resolveScIdsToIndices(chat, ['message-3', 'missing', 'duplicate', 'message-3']),
            ).toEqual([0, 3]);
            expect(rangesFromSortedIndices([0, 1, 3])).toEqual([
                [0, 1],
                [3, 3],
            ]);
        });

        it('ignores non-message inputs', () => {
            expect(ensureMessageScId(null)).toBeNull();
            expect(ensureMessageScId([])).toBeNull();
            expect(ensureChatScIds('not-chat')).toBe(false);
        });

        it('prefers native crypto.randomUUID through createUuid', () => {
            vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('native-uuid');

            expect(createUuid()).toBe('native-uuid');
        });

        it('falls back to distinct v4 UUIDs when crypto.randomUUID is unavailable', () => {
            const nativeRandomUUID = globalThis.crypto.randomUUID;
            globalThis.crypto.randomUUID = undefined;
            const uuidPattern =
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
            try {
                const first = ensureMessageScId(makeMessage({ scId: undefined }));
                const second = ensureMessageScId(makeMessage({ scId: '' }));

                expect(first).toMatch(uuidPattern);
                expect(second).toMatch(uuidPattern);
                expect(first).not.toBe(second);
            } finally {
                globalThis.crypto.randomUUID = nativeRandomUUID;
            }
        });
    });

    describe('removeMessageIdentities', () => {
        it('drops the identifier from every message and ignores non-messages', () => {
            const chat = [
                makeMessage({ scId: 'message-1' }),
                null,
                makeMessage({ scId: 'message-2' }),
                'not-a-message',
            ];

            removeMessageIdentities(chat);

            expect(Object.hasOwn(chat[0], 'sc_id')).toBe(false);
            expect(Object.hasOwn(chat[2], 'sc_id')).toBe(false);
            expect(() => removeMessageIdentities('not-chat')).not.toThrow();
        });

        it('leaves a wiped chat ready for reconciliation to re-mint identifiers', () => {
            const chat = [makeMessage({ scId: 'message-1' })];
            removeMessageIdentities(chat);

            expect(ensureChatScIds(chat)).toBe(true);
            expect(typeof chat[0].sc_id).toBe('string');
        });
    });
});

describe('persist-state', () => {
    let saveChat;
    let saveMetadata;

    beforeEach(() => {
        vi.useFakeTimers();
        ({ saveChat, saveMetadata } = makeChatPersistence());
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('Chat Persistence init seam', () => {
        it('saves metadata and chat immediately without advancing timers', async () => {
            await persistChatState();

            expect(saveMetadata).toHaveBeenCalledOnce();
            expect(saveChat).toHaveBeenCalledOnce();
        });

        it('defers the chat write past the debounce window', async () => {
            await persistChatState({ chatSave: 'deferred' });

            expect(saveMetadata).toHaveBeenCalledOnce();
            expect(saveChat).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1499);
            expect(saveChat).not.toHaveBeenCalled();

            await vi.runAllTimersAsync();
            expect(saveChat).toHaveBeenCalledOnce();
        });

        it('coalesces back-to-back deferred persists into one chat write', async () => {
            await persistChatState({ chatSave: 'deferred' });
            await persistChatState({ chatSave: 'deferred' });

            expect(saveMetadata).toHaveBeenCalledTimes(2);

            await vi.runAllTimersAsync();
            expect(saveChat).toHaveBeenCalledOnce();
        });

        it('flushes a pending chat write once', async () => {
            await persistChatState({ chatSave: 'deferred' });

            await flushPendingChatSave();
            expect(saveChat).toHaveBeenCalledOnce();

            await flushPendingChatSave();
            expect(saveChat).toHaveBeenCalledOnce();
        });

        it('treats a flush with nothing pending as a no-op', async () => {
            await flushPendingChatSave();

            expect(saveChat).not.toHaveBeenCalled();
        });

        it('swallows a rejecting chat write through the warn log', async () => {
            const boom = new Error('boom');
            saveChat.mockRejectedValue(boom);
            await persistChatState({ chatSave: 'deferred' });

            await expect(flushPendingChatSave()).resolves.toBeUndefined();
            expect(warn).toHaveBeenCalledWith('Could not save chat:', boom);

            await vi.runAllTimersAsync();
        });
    });
});
