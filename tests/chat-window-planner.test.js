import { describe, expect, it } from 'vitest';

import { MEMORY_MODES, defaultSettings } from '../src/foundation/constants.js';
import { buildChatWindowPlan } from '../src/core/chat-window-planner.js';
import { readSealedMicrofichePlans } from '../src/core/microfiche-pages.js';
import {
    installSummaryContext,
    makeMemoryInjectionWriter,
    makeMessage,
    makeSizedChat,
    makeSummaryStore,
    messageLineTokens,
    windowSettings,
} from './test-helpers.js';

describe('buildChatWindowPlan', () => {
    it('stays idle below Recent + Queued and is ready at equality', async () => {
        const chat = makeSizedChat(2, { userLength: 40, assistantLength: 40 });
        const total = 2 * messageLineTokens(true, 40) + 2 * messageLineTokens(false, 40);
        const idle = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget: total / 2,
                queuedTokenBudget: total / 2 + 1,
            }),
        );
        const ready = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget: total / 2,
                queuedTokenBudget: total / 2,
            }),
        );
        expect(idle.reason).toBe('none');
        expect(ready.reason).toBe('ready');
        expect(ready.tokenBudgetExceeded).toBe(true);
    });

    it('keeps complete messages in A and ends B inside its budget', async () => {
        const chat = makeSizedChat(3, { userLength: 40, assistantLength: 60 });
        const verbatimTokenBudget = messageLineTokens(false, 60) + 1;
        const plan = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget,
                queuedTokenBudget: 1,
            }),
        );
        expect(plan.verbatimStartIdx).toBe(5);
        expect(plan.queuedEndIdx).toBe(3);
        expect(plan.eligibleTurns.map((turn) => turn.index)).toEqual([1, 3]);
        expect(plan.verbatimTokens).toBeLessThanOrEqual(verbatimTokenBudget);
    });

    it('stays idle when the latest conversation message is a user message', async () => {
        const chat = [...makeSizedChat(2), makeMessage({ isUser: true, mes: 'x'.repeat(500) })];
        const plan = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget: 50,
                queuedTokenBudget: 50,
            }),
        );
        expect(plan.reason).toBe('none');
    });

    it('starts after the committed summary cursor', async () => {
        const chat = makeSizedChat(4, { userLength: 50, assistantLength: 50 });
        const store = makeSummaryStore({
            layers: [[{ text: 'old', sourceMessageIds: [chat[3].sc_id] }]],
        });
        const plan = await buildChatWindowPlan(
            chat,
            store,
            windowSettings({ verbatimTokenBudget: 100, queuedTokenBudget: 100 }),
        );
        expect(plan.sourceStartIdx).toBe(4);
        expect(plan.eligibleTurns.every((turn) => turn.index > 3)).toBe(true);
    });

    it('enforces min turns and does not trigger early from max turns', async () => {
        const chat = makeSizedChat(4, { userLength: 20, assistantLength: 20 });
        const gated = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget: 20,
                queuedTokenBudget: 20,
                minSummaryTurns: 4,
            }),
        );
        const below = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget: 10000,
                queuedTokenBudget: 10000,
                maxSummaryTurns: 2,
            }),
        );
        expect(gated.reason).toBe('none');
        expect(below.reason).toBe('none');
    });

    it('repairs full user-only overflow and force requires queued assistant turns', async () => {
        const users = [
            makeMessage({ isUser: true, mes: 'x'.repeat(100) }),
            makeMessage({ isUser: true, mes: 'x'.repeat(100) }),
        ];
        const repair = await buildChatWindowPlan(
            users,
            makeSummaryStore(),
            windowSettings({ verbatimTokenBudget: 50, queuedTokenBudget: 50 }),
        );
        const forceChat = makeSizedChat(2, { userLength: 10, assistantLength: 10 });
        const force = await buildChatWindowPlan(
            forceChat,
            makeSummaryStore(),
            windowSettings({ verbatimTokenBudget: 10000, queuedTokenBudget: 10000 }),
            { ignoreReadiness: true },
        );
        expect(repair.reason).toBe('repair');
        expect(force.reason).toBe('none');
        expect(force.eligibleTurns).toHaveLength(0);
    });

    it('wires the queued window into partitions covering every eligible turn', async () => {
        const chat = makeSizedChat(8, { userLength: 400, assistantLength: 400 });
        const plan = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({
                verbatimTokenBudget: 100,
                queuedTokenBudget: 500,
                minSummaryBudget: 3000,
                maxL0SourceTokens: 4000,
            }),
        );
        // Partition balancing has its own coverage; this test only proves the
        // wider seam produces non-empty, fully covering partitions.
        expect(plan.partitions.length).toBeGreaterThan(0);
        expect(plan.partitions.flatMap((part) => part.turns)).toHaveLength(
            plan.eligibleTurns.length,
        );
    });

    it('excludes non-conversation records from recent/queued accounting', async () => {
        const chat = makeSizedChat(2, { userLength: 40, assistantLength: 40 });
        chat.splice(2, 0, makeMessage({ mes: 'x'.repeat(1000), isSystem: true }));
        const plan = await buildChatWindowPlan(
            chat,
            makeSummaryStore(),
            windowSettings({ verbatimTokenBudget: 10000, queuedTokenBudget: 10000 }),
        );
        expect(plan.liveTokens).toBe(
            2 * messageLineTokens(true, 40) + 2 * messageLineTokens(false, 40),
        );
    });

    it('requests a memory update when a raw page misses the image cap', async () => {
        const settings = {
            ...defaultSettings,
            ...windowSettings({
                memoryMode: MEMORY_MODES.MICROFICHE,
                microficheGeometry: 'google',
                microficheFrameSize: 512,
                microficheImageCap: 5,
                microficheKeepRaw: 0,
                microficheFrozenRawImages: true,
                verbatimTokenBudget: 20000,
                queuedTokenBudget: 16000,
                minSummaryTurns: 1,
            }),
        };
        const chat = makeSizedChat(10, { userLength: 1000, assistantLength: 1000 });
        const store = makeSummaryStore();
        installSummaryContext({ chat, metadata: { summaryception: store }, settings });
        const writer = makeMemoryInjectionWriter();
        writer.update();
        const sealed = readSealedMicrofichePlans();
        expect(sealed.microficheRaw.overCap).toBe(true);
        expect(sealed.microficheRaw.imageTexts).toHaveLength(5);

        const plan = await buildChatWindowPlan(chat, store, settings);

        // Text alone stays below the shared bucket; only the over-cap image
        // spend makes the trigger fire.
        expect(plan.liveTokens).toBeLessThan(36000);
        expect(plan.tokenBudgetExceeded).toBe(true);
        expect(plan.reason).toBe('ready');
    });

    it('bills the sealed frames plus the tail instead of the full raw span', async () => {
        const chat = makeSizedChat(6, { userLength: 2000, assistantLength: 2000 });
        const live = 6 * messageLineTokens(true, 2000) + 6 * messageLineTokens(false, 2000);
        const settings = {
            ...defaultSettings,
            ...windowSettings({
                memoryMode: MEMORY_MODES.MICROFICHE,
                microficheGeometry: 'google',
                microficheCellWidth: 8,
                microficheCellHeight: 22,
                microficheFrameSize: 1568,
                microficheImageCap: 5,
                microficheKeepRaw: 0,
                microficheFrozenRawImages: true,
                verbatimTokenBudget: live / 2,
                queuedTokenBudget: live / 2,
                minSummaryTurns: 1,
            }),
        };
        const store = makeSummaryStore();
        installSummaryContext({ chat, metadata: { summaryception: store }, settings });
        const writer = makeMemoryInjectionWriter();
        writer.update();
        const sealed = readSealedMicrofichePlans();
        const imageTokens =
            sealed.microficheRaw.imageTexts.length * sealed.microficheRaw.frameTokenEstimate;
        expect(sealed.microficheRaw.overCap).toBe(false);
        // Page Split ends the first page at the last newline before capacity,
        // so the span needs two pages.
        expect(imageTokens).toBe(2240);

        const plan = await buildChatWindowPlan(chat, store, settings);

        // The raw span plus its frames would cross the bucket, but each frame
        // holds 3479 tokens of that span, so the billed frames stay below it
        // (ADR-0049).
        expect(plan.liveTokens).toBe(live);
        expect(live + imageTokens).toBeGreaterThanOrEqual(live);
        expect(plan.tokenBudgetExceeded).toBe(false);
        expect(plan.reason).toBe('none');
    });
});
