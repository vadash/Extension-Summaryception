import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    clearAllGhosting,
    countGhostedMessages,
    ghostMessagesInRange,
    syncGhosting,
} from '../src/core/ghosting.js';
import {
    installSummaryContext,
    makeForegroundGate,
    makeMessage,
    makeMessages,
    makeNotifyRecorder,
    makeSummaryStore,
    makeMemoryInjectionWriter,
} from './test-helpers.js';
import { onAppReady, onGenerationEnded } from '../src/entry/events.js';
import {
    initRefreshPort,
    refreshFull,
    refreshPreview,
    refreshUi,
} from '../src/foundation/refresh.js';

describe('ghosting', () => {
    /** @type {import('../src/core/foreground-gate.js').ForegroundGate} */
    let gate;

    beforeEach(() => {
        gate = makeForegroundGate().gate;
    });

    /**
     * Gap-hide contract: text-less messages inside the summarized range (images,
     * tool calls) must be hidden together with the text around them, so the model
     * does not see a perforated range that still costs context. On by default,
     * off by setting.
     */
    describe('hide non-text messages in summarized range', () => {
        function buildChat() {
            return [
                makeMessage({ mes: 'turn zero', scId: 'message-0' }),
                makeMessage({ mes: 'turn one', scId: 'message-1' }),
                // Stands in for an image or tool-call message, which carries no summary text.
                makeMessage({ mes: '', name: 'Image', scId: 'message-2' }),
                makeMessage({ mes: 'turn three', scId: 'message-3' }),
            ];
        }

        function makeSummarydStore() {
            return makeSummaryStore({
                ghostedMessageIds: [],
                layers: [
                    [
                        {
                            text: 'summary snippet',
                            sourceMessageIds: ['message-0', 'message-1', 'message-2', 'message-3'],
                        },
                    ],
                ],
            });
        }

        async function runWith({ hideNonTextMessages }) {
            const calls = [];
            installSummaryContext({
                chat: buildChat(),
                metadata: { summaryception: makeSummarydStore() },
                settings: { hideNonTextMessages },
                executeSlashCommandsWithOptions: async (command) => {
                    calls.push(String(command));
                },
            });
            await syncGhosting({ gate });
            return calls;
        }

        function isHidden(calls, index) {
            return calls.some((cmd) => {
                if (!cmd.startsWith('/hide')) {
                    return false;
                }
                const spec = cmd.slice('/hide '.length).trim();
                const dash = spec.indexOf('-');
                const lo = Number(dash < 0 ? spec : spec.slice(0, dash));
                const hi = Number(dash < 0 ? spec : spec.slice(dash + 1));
                return index >= lo && index <= hi && !Number.isNaN(lo) && !Number.isNaN(hi);
            });
        }

        it('hides text-less messages alongside the text around them', async () => {
            const calls = await runWith({ hideNonTextMessages: true });
            expect(isHidden(calls, 0)).toBe(true);
            expect(isHidden(calls, 1)).toBe(true);
            expect(isHidden(calls, 2)).toBe(true);
            expect(isHidden(calls, 3)).toBe(true);
        });

        it('skips text-less messages when the setting is disabled', async () => {
            const calls = await runWith({ hideNonTextMessages: false });
            expect(isHidden(calls, 2)).toBe(false);
            expect(isHidden(calls, 0)).toBe(true);
            expect(isHidden(calls, 1)).toBe(true);
            expect(isHidden(calls, 3)).toBe(true);
        });

        it('repairs only contiguous surviving UUID ranges and ignores a missing ID', async () => {
            const calls = [];
            const chat = Array.from({ length: 11 }, (_value, index) =>
                makeMessage({ mes: `turn ${index}`, scId: `message-${index}` }),
            );
            installSummaryContext({
                chat,
                metadata: {
                    summaryception: makeSummaryStore({
                        layers: [
                            [
                                {
                                    text: 'summary snippet',
                                    sourceMessageIds: [
                                        ...Array.from(
                                            { length: 5 },
                                            (_value, index) => `message-${index + 1}`,
                                        ),
                                        'missing-message',
                                        ...Array.from(
                                            { length: 4 },
                                            (_value, index) => `message-${index + 7}`,
                                        ),
                                    ],
                                },
                            ],
                        ],
                    }),
                },
                executeSlashCommandsWithOptions: async (command) => calls.push(String(command)),
            });

            await syncGhosting({ gate });

            expect(calls).toEqual(['/hide 1-5', '/hide 7-10']);
        });
    });

    /**
     * Ghosting reports its hide/unhide lifecycle through the notify adapter
     * (ADR-0019). Tests assert the structured events, never toast text.
     */
    describe('ghosting notify adapter events', () => {
        it('emits structured hide progress events for manual range ghosting', async () => {
            const recorder = makeNotifyRecorder();
            installSummaryContext({ chat: makeMessages(4) });

            await ghostMessagesInRange(0, 3, { showProgress: true, notify: recorder, gate });

            const progress = recorder.events.filter((event) => event.type === 'progress');
            expect(progress).toHaveLength(1);
            expect(progress[0].label).toBe('ghost-hide');
            expect(progress[0].total).toBe(4);
            const updates = recorder.events.filter((event) => event.type === 'update');
            expect(updates.map((event) => event.processed)).toEqual([4]);
            expect(updates[0].handle).toBe(progress[0].handle);
            const clears = recorder.events.filter((event) => event.type === 'clear');
            expect(clears).toHaveLength(1);
            expect(clears[0].handle).toBe(progress[0].handle);
        });

        it('opens no progress handle for background ghosting even with an injected adapter', async () => {
            const recorder = makeNotifyRecorder();
            installSummaryContext({ chat: makeMessages(4) });

            await ghostMessagesInRange(0, 3, { notify: recorder, gate });

            expect(recorder.events.filter((event) => event.type === 'progress')).toHaveLength(0);
            expect(recorder.events.filter((event) => event.type === 'update')).toHaveLength(0);
            expect(recorder.events.filter((event) => event.type === 'clear')).toHaveLength(0);
        });
    });
    /**
     * Ownership sync: the desired ghost set is every Snippet provenance id across
     * all layers. syncGhosting hides desired messages that are not covered yet and
     * releases owned messages no longer referenced by any layer, ending with
     * ownership equal to the desired set.
     */
    describe('syncGhosting ownership sync', () => {
        function installWith(chat, store) {
            const calls = [];
            const runtime = installSummaryContext({
                chat,
                metadata: { summaryception: store },
                executeSlashCommandsWithOptions: async (command) => calls.push(String(command)),
            });
            return { calls, runtime };
        }

        it('releases owned ids no longer referenced by any layer', async () => {
            const chat = [
                makeMessage({ scId: 'message-0', isHidden: true }),
                makeMessage({ scId: 'message-1', isHidden: true }),
            ];
            const store = makeSummaryStore({
                ghostedMessageIds: ['message-0', 'message-1'],
                layers: [[{ text: 'summary', sourceMessageIds: ['message-0'] }]],
            });
            const { calls, runtime } = installWith(chat, store);

            const outcome = await syncGhosting({ gate });

            expect(calls).toEqual(['/unhide 1']);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual(['message-0']);
            expect(outcome).toEqual({ hidden: 0, unhidden: 1 });
        });

        it('hides missing desired messages and reports both direction counts', async () => {
            const chat = [
                makeMessage({ scId: 'message-0', isHidden: true }),
                makeMessage({ scId: 'message-1', isHidden: true }),
                makeMessage({ scId: 'message-2', isHidden: true }),
                makeMessage({ scId: 'message-3' }),
            ];
            const store = makeSummaryStore({
                ghostedMessageIds: ['message-0', 'message-1', 'message-2'],
                layers: [
                    [
                        {
                            text: 'summary',
                            sourceMessageIds: ['message-0', 'message-1', 'message-3'],
                        },
                    ],
                ],
            });
            const { calls, runtime } = installWith(chat, store);

            const outcome = await syncGhosting({ gate });

            expect(calls).toEqual(['/unhide 2', '/hide 3']);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([
                'message-0',
                'message-1',
                'message-3',
            ]);
            expect(outcome).toEqual({ hidden: 1, unhidden: 1 });
        });

        it('keeps desired ids whose messages no longer resolve inert in ownership', async () => {
            const chat = [makeMessage({ scId: 'message-0', isHidden: true })];
            const store = makeSummaryStore({
                ghostedMessageIds: ['message-0', 'gone-id'],
                layers: [[{ text: 'summary', sourceMessageIds: ['message-0', 'gone-id'] }]],
            });
            const { calls, runtime } = installWith(chat, store);

            const outcome = await syncGhosting({ gate });

            expect(calls).toEqual([]);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([
                'message-0',
                'gone-id',
            ]);
            expect(outcome).toEqual({ hidden: 0, unhidden: 0 });
        });

        it('emits no notify events for a background sync with nothing to do', async () => {
            const recorder = makeNotifyRecorder();
            installSummaryContext({
                chat: [makeMessage({ scId: 'message-0', isHidden: true })],
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: ['message-0'],
                        layers: [[{ text: 'summary', sourceMessageIds: ['message-0'] }]],
                    }),
                },
            });

            await syncGhosting({ notify: recorder, gate });

            expect(recorder.events).toEqual([]);
        });

        it('keeps pre-handoff preserved messages visible and unowned', async () => {
            const chat = [makeMessage({ scId: 'preserved', mes: 'anchor' })];
            const store = makeSummaryStore({
                preservedMessages: [
                    { id: 'preserved', text: 'Assistant: anchor', handedOff: false },
                ],
            });
            const { calls, runtime } = installWith(chat, store);

            const outcome = await syncGhosting({ gate });

            expect(calls).toEqual([]);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([]);
            expect(outcome).toEqual({ hidden: 0, unhidden: 0 });
        });

        it('hides handed-off preserved messages without snippet provenance', async () => {
            const chat = [makeMessage({ scId: 'preserved', mes: 'anchor' })];
            const store = makeSummaryStore({
                preservedMessages: [
                    { id: 'preserved', text: 'Assistant: anchor', handedOff: true },
                ],
            });
            const { calls, runtime } = installWith(chat, store);

            const outcome = await syncGhosting({ gate });

            expect(calls).toEqual(['/hide 0']);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual(['preserved']);
            expect(outcome).toEqual({ hidden: 1, unhidden: 0 });
        });
    });
    /**
     * Ghost ownership clearing and counting live beside the Ghosting engine so
     * every call site reads ownership through one module.
     */
    describe('clearAllGhosting', () => {
        it('unhides the full chat range and wipes ownership', async () => {
            const calls = [];
            const runtime = installSummaryContext({
                chat: makeMessages(3),
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: ['message-0', 'message-2'],
                        layers: [[{ text: 'summary', sourceMessageIds: ['message-0'] }]],
                    }),
                },
                executeSlashCommandsWithOptions: async (command) => calls.push(String(command)),
            });

            await clearAllGhosting();

            expect(calls).toEqual(['/unhide 0-2']);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([]);
        });

        it('skips the slash command for an empty chat but still wipes ownership', async () => {
            const calls = [];
            const runtime = installSummaryContext({
                chat: [],
                metadata: {
                    summaryception: makeSummaryStore({ ghostedMessageIds: ['gone-id'] }),
                },
                executeSlashCommandsWithOptions: async (command) => calls.push(String(command)),
            });

            await clearAllGhosting();

            expect(calls).toEqual([]);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([]);
        });
    });

    describe('countGhostedMessages', () => {
        it('counts owned ids that still resolve in the chat', () => {
            installSummaryContext({
                chat: makeMessages(3),
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: ['message-0', 'message-2', 'gone-id'],
                    }),
                },
            });

            expect(countGhostedMessages()).toBe(2);
        });

        it('returns 0 when no chat context is installed', () => {
            const stub = globalThis.SillyTavern;
            delete globalThis.SillyTavern;
            try {
                expect(countGhostedMessages()).toBe(0);
            } finally {
                globalThis.SillyTavern = stub;
            }
        });
    });

    /**
     * Ghosting owns its ownership-array mutation epoch bump: any ownership change
     * bumps, an assignment that changes nothing must not (ADR-0003).
     */
    describe('ghosting mutation epoch', () => {
        it('bumps the epoch when ownership sync picks up changed provenance', async () => {
            const runtime = installSummaryContext({
                chat: [makeMessage({ scId: 'message-0', isHidden: true })],
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: ['message-0'],
                        mutationEpoch: 2,
                        layers: [[{ text: 'summary', sourceMessageIds: ['message-0', 'gone-id'] }]],
                    }),
                },
            });

            await syncGhosting({ gate });

            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([
                'message-0',
                'gone-id',
            ]);
            expect(runtime.chatMetadata.summaryception.mutationEpoch).toBe(3);
        });

        it('does not bump the epoch when ownership already matches provenance', async () => {
            const runtime = installSummaryContext({
                chat: [makeMessage({ scId: 'message-0', isHidden: true })],
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: ['message-0'],
                        mutationEpoch: 2,
                        layers: [[{ text: 'summary', sourceMessageIds: ['message-0'] }]],
                    }),
                },
            });

            await syncGhosting({ gate });

            expect(runtime.chatMetadata.summaryception.mutationEpoch).toBe(2);
        });

        it('bumps the epoch when range ghosting takes ownership', async () => {
            const runtime = installSummaryContext({ chat: makeMessages(2) });

            await ghostMessagesInRange(0, 1, { gate });

            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([
                'message-0',
                'message-1',
            ]);
            expect(runtime.chatMetadata.summaryception.mutationEpoch).toBe(1);
        });

        it('bumps the epoch when clearing releases owned ids', async () => {
            const runtime = installSummaryContext({
                chat: makeMessages(1),
                metadata: {
                    summaryception: makeSummaryStore({
                        ghostedMessageIds: ['message-0'],
                        mutationEpoch: 2,
                    }),
                },
            });

            await clearAllGhosting();

            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([]);
            expect(runtime.chatMetadata.summaryception.mutationEpoch).toBe(3);
        });

        it('does not bump the epoch when clearing an already-empty ownership list', async () => {
            const runtime = installSummaryContext({
                chat: makeMessages(1),
                metadata: { summaryception: makeSummaryStore({ mutationEpoch: 2 }) },
            });

            await clearAllGhosting();

            expect(runtime.chatMetadata.summaryception.mutationEpoch).toBe(2);
        });
    });
});

describe('chat-load-ghosting', () => {
    /** @type {import('../src/core/foreground-gate.js').ForegroundGate} */
    let gate;

    // The composition root registers the renderers into the Refresh Port; these
    // tests pin the same wiring so reconcile's refreshPreview reaches them.
    beforeEach(() => {
        const writer = makeMemoryInjectionWriter();
        initRefreshPort({ updateInjection: writer.update });
        gate = makeForegroundGate().gate;
    });

    /**
     * Chat-load seam: onAppReady() runs the serialized ownership sync over the
     * loaded chat. Ghosting (ownership sync) is the sole owner of hidden-state
     * mutations, so hidden messages outside Summaryception ownership survive a
     * load untouched, while desired ids whose visual hide was lost are re-hidden.
     */
    describe('Ghosting ownership sync across chat load', () => {
        function installLoadedChat({ chat, store }) {
            gate = makeForegroundGate().gate;
            const calls = [];
            const saves = { chat: 0, metadata: 0 };
            const runtime = installSummaryContext({
                chat,
                metadata: { summaryception: store },
                executeSlashCommandsWithOptions: async (command) => calls.push(String(command)),
                saveChat: async () => {
                    saves.chat += 1;
                },
                saveMetadata: async () => {
                    saves.metadata += 1;
                },
            });
            return { calls, saves, runtime };
        }

        it('leaves hidden messages outside ownership untouched during the load sync', async () => {
            const chat = [
                makeMessage({ scId: 'message-0', isHidden: true, isSystem: true }),
                makeMessage({ scId: 'message-1' }),
            ];
            const store = makeSummaryStore();
            const { calls, saves, runtime } = installLoadedChat({ chat, store });

            await onAppReady({ gate });

            expect(calls).toEqual([]);
            expect(chat[0]).toMatchObject({ is_system: true, is_hidden: true });
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([]);
            expect(saves).toEqual({ chat: 0, metadata: 0 });
        });

        it('re-issues the hide for a desired id whose hidden flag was lost', async () => {
            const chat = [
                makeMessage({ scId: 'message-0', isHidden: true }),
                makeMessage({ scId: 'message-1' }),
            ];
            const store = makeSummaryStore({
                ghostedMessageIds: ['message-0', 'message-1'],
                layers: [[{ text: 'summary', sourceMessageIds: ['message-0', 'message-1'] }]],
            });
            const { calls, runtime } = installLoadedChat({ chat, store });

            await onAppReady({ gate });

            expect(calls).toEqual(['/hide 1']);
            expect(runtime.chatMetadata.summaryception.ghostedMessageIds).toEqual([
                'message-0',
                'message-1',
            ]);
        });
    });
});

describe('refresh', () => {
    describe('refresh port', () => {
        let updateInjection;
        let updateUI;
        let updatePreview;

        beforeEach(() => {
            updateInjection = vi.fn();
            updateUI = vi.fn();
            updatePreview = vi.fn();
            initRefreshPort({ updateInjection, updateUI, updatePreview });
        });

        it.each([false, true])(
            'refreshes once after generation settlement, rejected queue=%s',
            async (reject) => {
                onGenerationEnded({
                    gate: { isFrozen: () => true, endGeneration: async () => {} },
                    queue: {
                        isRequestLive: () => false,
                        request: async () => {
                            if (reject) throw new Error('queue failed');
                        },
                    },
                });
                await vi.waitFor(() => expect(updateUI).toHaveBeenCalledTimes(1));
                expect(updateInjection).toHaveBeenCalledTimes(1);
            },
        );

        it('refreshUi fires only the UI effect', () => {
            refreshUi();

            expect(updateUI).toHaveBeenCalledTimes(1);
            expect(updateInjection).not.toHaveBeenCalled();
            expect(updatePreview).not.toHaveBeenCalled();
        });

        it('refreshFull fires injection before the UI render that reads injection-derived state', () => {
            refreshFull();

            expect(updateInjection).toHaveBeenCalledTimes(1);
            expect(updateUI).toHaveBeenCalledTimes(1);
            expect(updateInjection.mock.invocationCallOrder[0]).toBeLessThan(
                updateUI.mock.invocationCallOrder[0],
            );
            expect(updatePreview).not.toHaveBeenCalled();
        });

        it('refreshPreview fires injection then the preview without the full UI render', () => {
            refreshPreview();

            expect(updateInjection).toHaveBeenCalledTimes(1);
            expect(updatePreview).toHaveBeenCalledTimes(1);
            expect(updateInjection.mock.invocationCallOrder[0]).toBeLessThan(
                updatePreview.mock.invocationCallOrder[0],
            );
            expect(updateUI).not.toHaveBeenCalled();
        });
    });

    describe('unregistered refresh port', () => {
        it('treats unregistered and missing port effects as silent no-ops', async () => {
            vi.resetModules();
            const unregistered = await import('../src/foundation/refresh.js');

            expect(() => unregistered.refreshUi()).not.toThrow();
            expect(() => unregistered.refreshFull()).not.toThrow();
            expect(() => unregistered.refreshPreview()).not.toThrow();

            // A partially registered port still runs the effects it has.
            const updateUI = vi.fn();
            unregistered.initRefreshPort({ updateUI });

            expect(() => unregistered.refreshFull()).not.toThrow();
            expect(updateUI).toHaveBeenCalledTimes(1);
        });
    });
});
