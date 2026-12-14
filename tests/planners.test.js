import { describe, expect, it, vi } from 'vitest';
import {
    MEMORY_MODES,
    defaultSettings,
    INTERNAL_MAX_LAYER_DEPTH,
} from '../src/foundation/constants.js';
import { buildChatWindowPlan } from '../src/core/chat-window-planner.js';
import {
    installSummaryContext,
    makeMemoryInjectionWriter,
    makeMessage,
    makeSizedChat,
    makeSummaryStore,
    messageLineTokens,
    windowSettings,
    makeSummarySettings,
    makeForegroundGate,
} from './test-helpers.js';
import { buildLayer0Partitions, countSourceRangeTokens } from '../src/core/partition-planner.js';
import {
    buildHypotheticalLayersAfterPromotion,
    buildPromotionPlan,
} from '../src/core/promotion-planner.js';
import { buildMicroficheRawSlice } from '../src/core/microfiche-policy.js';
import { getSlopBreakerPlan } from '../src/core/slop-breaker.js';
import {
    buildForceSummaryRoutePlan,
    buildSlopSummaryRoutePlan,
} from '../src/core/summarization-routes.js';
import { runLayer0 } from '../src/core/layer0-run.js';
import { syncGhosting } from '../src/core/ghosting.js';
import { deleteSnippetAt } from '../src/features/snippet-manager.js';
import { buildPassageFromRangeWithStats, getAssistantTurns } from '../src/core/chatutils.js';

describe('chat-window-planner', () => {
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
            const sealed = writer.getSealedPlans();
            expect(sealed.microficheRaw.overCap).toBe(true);
            expect(sealed.microficheRaw.imageTexts).toHaveLength(5);

            const plan = await buildChatWindowPlan(chat, store, settings, { sealedPlans: sealed });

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
            const sealed = writer.getSealedPlans();
            const imageTokens =
                sealed.microficheRaw.imageTexts.length * sealed.microficheRaw.frameTokenEstimate;
            expect(sealed.microficheRaw.overCap).toBe(false);
            // Page Split ends the first page at the last newline before capacity,
            // so the span needs two pages.
            expect(imageTokens).toBe(2240);

            const plan = await buildChatWindowPlan(chat, store, settings, { sealedPlans: sealed });

            // The raw span plus its frames would cross the bucket, but each frame
            // holds 3479 tokens of that span, so the billed frames stay below it
            // (ADR-0049).
            expect(plan.liveTokens).toBe(live);
            expect(live + imageTokens).toBeGreaterThanOrEqual(live);
            expect(plan.tokenBudgetExceeded).toBe(false);
            expect(plan.reason).toBe('none');
        });
    });
});

describe('partition-planner', () => {
    function turnsAt(chat, indices) {
        return indices.map((index) => ({
            index,
            mes: chat[index].mes,
            name: chat[index].name,
        }));
    }

    describe('buildLayer0Partitions', () => {
        it('returns no partitions when there are no assistant turns', async () => {
            const partitions = await buildLayer0Partitions({
                chat: makeSizedChat(2),
                sourceStartIdx: 0,
                assistantTurns: [],
                settings: makeSummarySettings(),
            });

            expect(partitions).toEqual([]);
        });

        it('filters out turns before sourceStartIdx', async () => {
            const chat = makeSizedChat(1);
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 2,
                assistantTurns: turnsAt(chat, [1]),
                settings: makeSummarySettings(),
            });

            expect(partitions).toEqual([]);
        });

        it('keeps a single partition when the source fits the target', async () => {
            const chat = makeSizedChat(2, { userLength: 500, assistantLength: 2000 });
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3]),
                settings: makeSummarySettings({ minSummaryBudget: 6000, maxL0SourceTokens: 24000 }),
            });

            expect(partitions.length).toBe(1);
            expect(partitions[0].sourceStartIdx).toBe(0);
            expect(partitions[0].sourceEndIdx).toBe(3);
            expect(partitions[0].turns.length).toBe(2);
            expect(partitions[0].stats.finalTokens).toBe(
                2 * messageLineTokens(true, 500) + 2 * messageLineTokens(false, 2000),
            );
        });

        it('splits oversized sources into balanced partitions on turn boundaries', async () => {
            const chat = makeSizedChat(6, { userLength: 500, assistantLength: 2000 });
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3, 5, 7, 9, 11]),
                settings: makeSummarySettings({ minSummaryBudget: 6000, maxL0SourceTokens: 24000 }),
            });
            const turnTokens = messageLineTokens(true, 500) + messageLineTokens(false, 2000);

            expect(partitions.length).toBe(3);
            for (const partition of partitions) {
                expect(partition.turns.length).toBe(2);
                expect(partition.stats.finalTokens).toBe(2 * turnTokens);
                expect(partition.sourceEndIdx).toBe(
                    partition.turns[partition.turns.length - 1].index,
                );
            }
            expect(partitions[0].sourceStartIdx).toBe(0);
            expect(partitions[0].sourceEndIdx).toBe(3);
            expect(partitions[1].sourceStartIdx).toBe(4);
            expect(partitions[1].sourceEndIdx).toBe(7);
            expect(partitions[2].sourceStartIdx).toBe(8);
            expect(partitions[2].sourceEndIdx).toBe(11);
            expect(partitions[1].sourceStartIdx).toBe(partitions[0].sourceEndIdx + 1);
            expect(partitions[2].sourceStartIdx).toBe(partitions[1].sourceEndIdx + 1);
        });

        it('gives an oversized single turn its own partition beyond the cap', async () => {
            const chat = [
                makeMessage({ isUser: true, mes: 'x'.repeat(500) }),
                makeMessage({ mes: 'x'.repeat(30000) }),
                makeMessage({ isUser: true, mes: 'x'.repeat(500) }),
                makeMessage({ mes: 'x'.repeat(2000) }),
                makeMessage({ isUser: true, mes: 'x'.repeat(500) }),
                makeMessage({ mes: 'x'.repeat(2000) }),
            ];
            const maxL0SourceTokens = 8000;
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3, 5]),
                settings: makeSummarySettings({ minSummaryBudget: 6000, maxL0SourceTokens }),
            });

            expect(partitions.length).toBe(2);
            expect(partitions[0].turns.length).toBe(1);
            expect(partitions[0].stats.finalTokens).toBeGreaterThan(maxL0SourceTokens);
            expect(partitions[1].turns.length).toBe(2);
            expect(partitions[1].stats.finalTokens).toBeLessThanOrEqual(
                Math.ceil(maxL0SourceTokens * 1.15),
            );
        });

        it('keeps token-driven cuts when turns stay within maxSummaryTurns', async () => {
            const chat = makeSizedChat(6, { userLength: 500, assistantLength: 2000 });
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3, 5, 7, 9, 11]),
                settings: makeSummarySettings({
                    minSummaryBudget: 6000,
                    maxL0SourceTokens: 24000,
                    maxSummaryTurns: 20,
                }),
            });

            expect(partitions.length).toBe(3);
            for (const partition of partitions) {
                expect(partition.turns.length).toBe(2);
            }
            expect(partitions[0].sourceStartIdx).toBe(0);
            expect(partitions[0].sourceEndIdx).toBe(3);
            expect(partitions[1].sourceStartIdx).toBe(4);
            expect(partitions[1].sourceEndIdx).toBe(7);
            expect(partitions[2].sourceStartIdx).toBe(8);
            expect(partitions[2].sourceEndIdx).toBe(11);
        });

        it('applies the turn cap while oversized turns still cut on tokens', async () => {
            const chat = [
                makeMessage({ isUser: true, mes: 'x'.repeat(500) }),
                makeMessage({ mes: 'x'.repeat(30000) }),
            ];
            for (let i = 0; i < 9; i++) {
                chat.push(makeMessage({ isUser: true, mes: 'x'.repeat(100) }));
                chat.push(makeMessage({ mes: 'x'.repeat(100) }));
            }
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3, 5, 7, 9, 11, 13, 15, 17, 19]),
                settings: makeSummarySettings({
                    minSummaryBudget: 6000,
                    maxL0SourceTokens: 24000,
                    maxSummaryTurns: 3,
                }),
            });

            expect(partitions.length).toBe(4);
            expect(partitions[0].turns.length).toBe(1);
            expect(partitions[0].stats.finalTokens).toBeGreaterThan(24000);
            for (const partition of partitions.slice(1)) {
                expect(partition.turns.length).toBe(3);
            }
        });

        it('caps partitions at maxSummaryTurns when turns are short', async () => {
            const chat = makeSizedChat(12, { userLength: 100, assistantLength: 100 });
            const turnTokens = messageLineTokens(true, 100) + messageLineTokens(false, 100);
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23]),
                settings: makeSummarySettings({
                    minSummaryBudget: 6000,
                    maxL0SourceTokens: 24000,
                    maxSummaryTurns: 3,
                }),
            });

            expect(partitions.length).toBe(4);
            for (const partition of partitions) {
                expect(partition.turns.length).toBe(3);
                expect(partition.stats.finalTokens).toBe(3 * turnTokens);
            }
        });

        it('extends the final segment to finalSourceEndIdx', async () => {
            const chat = [
                ...makeSizedChat(2, { userLength: 500, assistantLength: 2000 }),
                makeMessage({ isUser: true, mes: 'x'.repeat(500) }),
            ];
            const partitions = await buildLayer0Partitions({
                chat,
                sourceStartIdx: 0,
                assistantTurns: turnsAt(chat, [1, 3]),
                settings: makeSummarySettings({ minSummaryBudget: 6000, maxL0SourceTokens: 24000 }),
                finalSourceEndIdx: 4,
            });

            expect(partitions.length).toBe(1);
            expect(partitions[0].sourceEndIdx).toBe(4);
            expect(partitions[0].stats.finalTokens).toBe(
                2 * messageLineTokens(true, 500) +
                    2 * messageLineTokens(false, 2000) +
                    messageLineTokens(true, 500),
            );
        });
    });

    describe('countSourceRangeTokens', () => {
        it('counts only visible conversation messages', async () => {
            const chat = [
                makeMessage({ mes: 'x'.repeat(100) }),
                makeMessage({ mes: 'x'.repeat(100), isHidden: true }),
                makeMessage({ mes: 'x'.repeat(100), isSystem: true }),
                { ...makeMessage({ mes: 'x'.repeat(100) }), extra: { type: 'tool' } },
            ];
            installSummaryContext({ chat });

            const stats = await countSourceRangeTokens(chat, 0, 3, {
                settings: makeSummarySettings(),
            });

            expect(stats.finalTokens).toBe(messageLineTokens(false, 100));
        });
    });
});

describe('promotion-planner', () => {
    /**
     * The setup context installs a length-based test tokenizer, so the expected
     * token counts below are string lengths of the assembled chronology.
     */

    function snip(text) {
        return { text };
    }

    function totalTokens(layers) {
        const active = layers.filter((layer) => Array.isArray(layer) && layer.length > 0);
        return active.map((layer) => layer.map((s) => s.text.trim()).join('\n')).join('\n').length;
    }

    describe('buildPromotionPlan', () => {
        it('builds quotas for active non-empty layers at the initial ratios', async () => {
            const shallow = [snip('x'.repeat(40)), snip('x'.repeat(40))];
            const deep = [snip('x'.repeat(40))];
            const store = makeSummaryStore({ layers: [shallow, deep] });
            const settings = makeSummarySettings({ memoryTokenBudget: 10000 });

            await expect(buildPromotionPlan(store, settings)).resolves.toEqual({
                quotas: [
                    {
                        layerIndex: 0,
                        quota: 6000,
                        tokens: 81,
                        count: 2,
                        totalTokens: 122,
                        tokenBudgetExceeded: false,
                    },
                    {
                        layerIndex: 1,
                        quota: 3000,
                        tokens: 40,
                        count: 1,
                        totalTokens: 122,
                        tokenBudgetExceeded: false,
                    },
                ],
                mergeCount: 3,
                candidate: null,
                retentionFloorViolated: false,
            });
            expect(totalTokens([shallow, deep])).toBe(122);
        });

        it('drops the Layer 0 quota and skips empty layers when deep layers are active', async () => {
            const shallow = [snip('x'.repeat(40))];
            const deepest = [snip('x'.repeat(40))];
            const store = makeSummaryStore({ layers: [shallow, [], deepest] });
            const settings = makeSummarySettings({ memoryTokenBudget: 10000 });

            await expect(buildPromotionPlan(store, settings)).resolves.toEqual({
                quotas: [
                    {
                        layerIndex: 0,
                        quota: 5000,
                        tokens: 40,
                        count: 1,
                        totalTokens: 81,
                        tokenBudgetExceeded: false,
                    },
                    {
                        layerIndex: 2,
                        quota: 2000,
                        tokens: 40,
                        count: 1,
                        totalTokens: 81,
                        tokenBudgetExceeded: false,
                    },
                ],
                mergeCount: 3,
                candidate: null,
                retentionFloorViolated: false,
            });
            expect(totalTokens([shallow, [], deepest])).toBe(81);
        });

        it('returns no quotas for an empty store', async () => {
            const store = makeSummaryStore();

            await expect(buildPromotionPlan(store, makeSummarySettings())).resolves.toEqual({
                quotas: [],
                mergeCount: 3,
                candidate: null,
                retentionFloorViolated: false,
            });
        });

        it('clamps a non-finite merge count to the minimum', async () => {
            const store = makeSummaryStore();
            const settings = makeSummarySettings({ snippetsPerPromotion: Number.NaN });

            await expect(buildPromotionPlan(store, settings)).resolves.toMatchObject({
                mergeCount: 3,
            });
        });

        it('rounds and clamps the merge count into the 3..4 band', async () => {
            const store = makeSummaryStore();

            await expect(
                buildPromotionPlan(store, makeSummarySettings({ snippetsPerPromotion: 2 })),
            ).resolves.toMatchObject({ mergeCount: 3 });
            await expect(
                buildPromotionPlan(store, makeSummarySettings({ snippetsPerPromotion: 3.6 })),
            ).resolves.toMatchObject({ mergeCount: 4 });
            await expect(
                buildPromotionPlan(store, makeSummarySettings({ snippetsPerPromotion: 99 })),
            ).resolves.toMatchObject({ mergeCount: 4 });
        });

        it('selects the shallowest over-limit layer as the candidate', async () => {
            const long = 'x'.repeat(2000);
            const layer0 = Array.from({ length: 25 }, () => snip('x'.repeat(200)));
            const layer1 = Array.from({ length: 5 }, () => snip(long));
            const store = makeSummaryStore({ layers: [layer0, layer1] });
            const settings = makeSummarySettings({ memoryTokenBudget: 10000 });

            // Layer 0 exceeds the count limit (25 > 24). Layer 1 exceeds its token quota (10004 > 3000).
            await expect(buildPromotionPlan(store, settings)).resolves.toEqual({
                quotas: [
                    {
                        layerIndex: 0,
                        quota: 6000,
                        tokens: 5024,
                        count: 25,
                        totalTokens: 15029,
                        tokenBudgetExceeded: true,
                    },
                    {
                        layerIndex: 1,
                        quota: 3000,
                        tokens: 10004,
                        count: 5,
                        totalTokens: 15029,
                        tokenBudgetExceeded: true,
                    },
                ],
                mergeCount: 3,
                candidate: { layerIndex: 0, quota: 6000, tokens: 5024, count: 25 },
                retentionFloorViolated: false,
            });
        });

        it('selects a deeper layer when every shallow layer fits', async () => {
            const layer0 = [snip('x'.repeat(200)), snip('x'.repeat(200))];
            const layer1 = Array.from({ length: 5 }, () => snip('x'.repeat(2000)));
            const store = makeSummaryStore({ layers: [layer0, layer1] });
            const settings = makeSummarySettings({ memoryTokenBudget: 10000 });

            await expect(buildPromotionPlan(store, settings)).resolves.toEqual({
                quotas: [
                    {
                        layerIndex: 0,
                        quota: 6000,
                        tokens: 401,
                        count: 2,
                        totalTokens: 10406,
                        tokenBudgetExceeded: true,
                    },
                    {
                        layerIndex: 1,
                        quota: 3000,
                        tokens: 10004,
                        count: 5,
                        totalTokens: 10406,
                        tokenBudgetExceeded: true,
                    },
                ],
                mergeCount: 3,
                candidate: { layerIndex: 1, quota: 3000, tokens: 10004, count: 5 },
                retentionFloorViolated: false,
            });
        });

        it('skips an over-limit layer at the internal depth cap', async () => {
            const layers = Array.from({ length: INTERNAL_MAX_LAYER_DEPTH }, () => []);
            layers[0] = [snip('x'.repeat(200)), snip('x'.repeat(200))];
            layers[INTERNAL_MAX_LAYER_DEPTH - 1] = Array.from({ length: 5 }, () =>
                snip('x'.repeat(2000)),
            );
            const store = makeSummaryStore({ layers });
            const settings = makeSummarySettings({ memoryTokenBudget: 10000 });

            const plan = await buildPromotionPlan(store, settings);

            expect(plan.candidate).toBeNull();
            expect(plan.retentionFloorViolated).toBe(false);
            expect(plan.quotas.at(-1)).toMatchObject({
                layerIndex: INTERNAL_MAX_LAYER_DEPTH - 1,
                quota: 2000,
                count: 5,
            });
        });

        it('keeps a token-exceeded layer as the candidate when it holds enough snippets', async () => {
            const heavy = 'memory detail '.repeat(20);
            const layer0 = Array.from({ length: 4 }, () => snip(heavy));
            const store = makeSummaryStore({ layers: [layer0] });
            const settings = makeSummarySettings({ memoryTokenBudget: 40 });

            await expect(buildPromotionPlan(store, settings)).resolves.toEqual({
                quotas: [
                    {
                        layerIndex: 0,
                        quota: 24,
                        tokens: 1119,
                        count: 4,
                        totalTokens: 1119,
                        tokenBudgetExceeded: true,
                    },
                ],
                mergeCount: 3,
                candidate: { layerIndex: 0, quota: 24, tokens: 1119, count: 4 },
                retentionFloorViolated: false,
            });
        });

        it('returns a null candidate when a token-heavy layer lacks the minimum merge count', async () => {
            const heavy = 'memory detail '.repeat(20);
            const layer0 = [snip(heavy), snip(heavy)];
            const store = makeSummaryStore({ layers: [layer0] });
            const settings = makeSummarySettings({ memoryTokenBudget: 40 });

            await expect(buildPromotionPlan(store, settings)).resolves.toEqual({
                quotas: [
                    {
                        layerIndex: 0,
                        quota: 24,
                        tokens: 559,
                        count: 2,
                        totalTokens: 559,
                        tokenBudgetExceeded: true,
                    },
                ],
                mergeCount: 3,
                candidate: null,
                retentionFloorViolated: false,
            });
        });

        it('flags the retention floor only for a Layer 0 candidate that would breach it', async () => {
            // Removing 3 of 25 snippets leaves 22 x 200 chars = 4421 tokens >= floor 2400.
            const keeping = Array.from({ length: 25 }, () => snip('x'.repeat(200)));
            const settled = await buildPromotionPlan(
                makeSummaryStore({ layers: [keeping] }),
                makeSummarySettings({ memoryTokenBudget: 10000 }),
            );
            expect(settled.candidate).toMatchObject({ layerIndex: 0, count: 25 });
            expect(settled.retentionFloorViolated).toBe(false);

            // Removing 3 of 5 snippets leaves 401 tokens < floor 2400.
            const breaching = Array.from({ length: 5 }, () => snip('x'.repeat(200)));
            const breached = await buildPromotionPlan(
                makeSummaryStore({ layers: [breaching] }),
                makeSummarySettings({ memoryTokenBudget: 10000, snippetsPerLayer: 4 }),
            );
            expect(breached.candidate).toEqual({
                layerIndex: 0,
                quota: 6000,
                tokens: 1004,
                count: 5,
            });
            expect(breached.retentionFloorViolated).toBe(true);
        });
    });

    describe('buildHypotheticalLayersAfterPromotion', () => {
        const a = { text: 'a' };
        const b = { text: 'b' };
        const c = { text: 'c' };
        const d = { text: 'd' };
        const existing = { text: 'older' };
        const promoted = { text: 'promoted' };

        it('splices the merged snippets and pushes the promotion into the next layer', () => {
            const layers = [[a, b, c, d], [existing]];

            const result = buildHypotheticalLayersAfterPromotion(layers, 0, 2, promoted);

            expect(result).toEqual([
                [c, d],
                [existing, promoted],
            ]);
            expect(layers).toEqual([[a, b, c, d], [existing]]);
            expect(result[0]).not.toBe(layers[0]);
            expect(result[1]).not.toBe(layers[1]);
        });

        it('splices without appending when no promoted snippet is given', () => {
            const layers = [[a, b, c, d], [existing]];

            expect(buildHypotheticalLayersAfterPromotion(layers, 0, 2)).toEqual([
                [c, d],
                [existing],
            ]);
        });

        it('creates the destination layer when it does not exist yet', () => {
            const layers = [[a, b, c]];

            expect(buildHypotheticalLayersAfterPromotion(layers, 0, 2, promoted)).toEqual([
                [c],
                [promoted],
            ]);
        });

        it('returns a fresh structure for a non-array layers input', () => {
            expect(buildHypotheticalLayersAfterPromotion(null, 0, 2, promoted)).toEqual([
                [],
                [promoted],
            ]);
        });
    });
});

describe('preserved-planning', () => {
    const VALID_SUMMARY =
        '<narrative>\nA concise summary.\n</narrative>\n\ncurrent_date_time: 2024-07-04 16 Thu';

    function preserved(id, overrides = {}) {
        return { id, text: `Approved ${id}`, handedOff: false, ...overrides };
    }

    function workedChat() {
        return [
            makeMessage({ isUser: true, scId: 'm0', mes: 'zero' }),
            makeMessage({ scId: 'm1', mes: 'one' }),
            makeMessage({ isUser: true, scId: 'm2', mes: 'ANCHOR exact body' }),
            makeMessage({ isUser: true, scId: 'm3', mes: 'three' }),
            makeMessage({ scId: 'm4', mes: 'four' }),
            makeMessage({ isUser: true, scId: 'm5', mes: 'five' }),
            makeMessage({ scId: 'm6', mes: 'six' }),
            makeMessage({ isUser: true, scId: 'm7', mes: 'recent tail' }),
        ];
    }

    function forceSettings() {
        return makeSummarySettings({
            verbatimTokenBudget: 1,
            queuedTokenBudget: 1,
            minSummaryTurns: 10,
            minSummaryBudget: 100000,
            maxL0SourceTokens: 100000,
            maxSummaryTurns: 20,
        });
    }

    describe('Preserved Message exclusion and segmentation', () => {
        it('excludes preserved users and assistants from every source read model', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'u0', mes: 'eligible user' }),
                makeMessage({ scId: 'a1', mes: 'eligible assistant' }),
                makeMessage({ isUser: true, scId: 'u2', mes: 'PRESERVED USER' }),
                makeMessage({ scId: 'a3', mes: 'PRESERVED ASSISTANT' }),
                makeMessage({ scId: 'a4', mes: 'later assistant' }),
            ];
            const store = makeSummaryStore({
                preservedMessages: [preserved('u2'), preserved('a3')],
            });
            installSummaryContext({ chat, metadata: { summaryception: store } });

            const passage = await buildPassageFromRangeWithStats(chat, 0, 4);
            const stats = await countSourceRangeTokens(chat, 0, 4, {
                settings: makeSummarySettings(),
            });

            expect(getAssistantTurns(chat).map((turn) => turn.index)).toEqual([1, 4]);
            expect(passage.text).not.toContain('PRESERVED');
            expect(stats.finalTokens).toBe(
                messageLineTokens(true, 'eligible user'.length) +
                    messageLineTokens(false, 'eligible assistant'.length) +
                    messageLineTokens(false, 'later assistant'.length),
            );
            expect(
                buildMicroficheRawSlice(chat, store, makeSummarySettings()).join('\n'),
            ).not.toContain('PRESERVED');
        });

        it('splits interleaved preserved users into contiguous oldest-first partitions', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'u0', mes: 'first user' }),
                makeMessage({ scId: 'a1', mes: 'first assistant' }),
                makeMessage({ isUser: true, scId: 'u2', mes: 'preserved user' }),
                makeMessage({ scId: 'a3', mes: 'second assistant' }),
                makeMessage({ isUser: true, scId: 'u4', mes: 'recent user' }),
            ];
            const store = makeSummaryStore({ preservedMessages: [preserved('u2')] });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            const settings = forceSettings();

            const plan = await buildChatWindowPlan(chat, store, settings, {
                ignoreReadiness: true,
            });

            expect(plan.partitions.map((part) => [part.sourceStartIdx, part.sourceEndIdx])).toEqual(
                [
                    [0, 1],
                    [3, 3],
                ],
            );
            expect(plan.batchTurns.map((turn) => turn.index)).toEqual([1]);
        });

        it('waives only min turns for a closed segment while retaining token and latest-assistant gates', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'u0', mes: 'x'.repeat(100) }),
                makeMessage({ scId: 'a1', mes: 'x'.repeat(100) }),
                makeMessage({ isUser: true, scId: 'u2', mes: 'x'.repeat(100) }),
                makeMessage({ scId: 'a3', mes: 'x'.repeat(100) }),
                makeMessage({ isUser: true, scId: 'u4', mes: 'x'.repeat(10000) }),
                makeMessage({ isUser: true, scId: 'u5', mes: 'x'.repeat(100) }),
                makeMessage({ scId: 'a6', mes: 'x'.repeat(100) }),
            ];
            const store = makeSummaryStore({ preservedMessages: [preserved('u4')] });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            const recentTokens = messageLineTokens(true, 100) + messageLineTokens(false, 100);
            const settings = makeSummarySettings({
                verbatimTokenBudget: recentTokens,
                queuedTokenBudget: 1,
                minSummaryTurns: 5,
            });

            const plan = await buildChatWindowPlan(chat, store, settings);

            expect(plan.reason).toBe('ready');
            expect(plan.batchTurns.map((turn) => turn.index)).toEqual([1, 3]);
            expect(plan.partitions[0].sourceEndIdx).toBe(3);
            expect(plan.liveTokens).toBe(3 * recentTokens);
        });

        it('keeps Force below the automatic trigger and excludes preserved backlog', async () => {
            const chat = workedChat();
            const store = makeSummaryStore({ preservedMessages: [preserved('m2')] });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            const settings = makeSummarySettings({
                verbatimTokenBudget: 20,
                queuedTokenBudget: 100000,
                minSummaryTurns: 10,
            });

            const automatic = await buildChatWindowPlan(chat, store, settings);
            const force = await buildForceSummaryRoutePlan(chat, store, settings);

            expect(automatic.reason).toBe('none');
            expect(force.reason).toBe('force');
            expect(force.ready).toBe(true);
            expect(force.overflowCount).toBe(3);
            expect(force.batchTurns.map((turn) => turn.index)).toEqual([1]);
        });

        it('does not waive min turns for an open segment after a preserved barrier', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'u0', mes: 'x'.repeat(100) }),
                makeMessage({ isUser: true, scId: 'u1', mes: 'preserved' }),
                makeMessage({ isUser: true, scId: 'u2', mes: 'x'.repeat(100) }),
                makeMessage({ scId: 'a3', mes: 'x'.repeat(100) }),
                makeMessage({ isUser: true, scId: 'u4', mes: 'x'.repeat(100) }),
                makeMessage({ scId: 'a5', mes: 'x'.repeat(100) }),
            ];
            const store = makeSummaryStore({ preservedMessages: [preserved('u1')] });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            const recentTokens = messageLineTokens(true, 100) + messageLineTokens(false, 100);

            const plan = await buildChatWindowPlan(
                chat,
                store,
                makeSummarySettings({
                    verbatimTokenBudget: recentTokens,
                    queuedTokenBudget: 1,
                    minSummaryTurns: 5,
                }),
            );

            expect(plan.reason).toBe('none');
        });

        it('summarizes the first assistant segment when a preserved side has no turn', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'u0', mes: 'user only' }),
                makeMessage({ isUser: true, scId: 'u1', mes: 'PRESERVED' }),
                makeMessage({ isUser: true, scId: 'u2', mes: 'next user' }),
                makeMessage({ scId: 'a3', mes: 'next assistant' }),
                makeMessage({ isUser: true, scId: 'u4', mes: 'recent' }),
            ];
            const store = makeSummaryStore({ preservedMessages: [preserved('u1')] });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            const plan = await buildForceSummaryRoutePlan(chat, store, forceSettings());
            const dispatch = vi.fn(async () => ({ status: 'completed', text: VALID_SUMMARY }));

            await expect(
                runLayer0(plan, { gate: makeForegroundGate().gate, dispatch }),
            ).resolves.toEqual({ status: 'completed', completed: 1 });

            expect(plan.sourceStartIdx).toBe(2);
            expect(store.layers[0][0].sourceMessageIds).toEqual(['u2', 'a3']);
            expect(dispatch.mock.calls[0][0].storyTxt).not.toContain('PRESERVED');
        });

        it.each(['window', 'partitions', 'slop'])(
            'keeps %s planning read-only with deleted preservation sources',
            async (kind) => {
                const chat = workedChat();
                const store = makeSummaryStore({
                    preservedMessages: [preserved('m2'), preserved('deleted')],
                    mutationEpoch: 4,
                });
                installSummaryContext({ chat, metadata: { summaryception: store } });
                const before = structuredClone(store);
                const records = store.preservedMessages;
                const settings = forceSettings();
                let partitions;
                if (kind === 'window') {
                    partitions = (
                        await buildChatWindowPlan(chat, store, settings, { ignoreReadiness: true })
                    ).partitions;
                } else if (kind === 'slop') {
                    partitions = (await getSlopBreakerPlan(chat, store, settings)).partitions;
                } else {
                    partitions = await buildLayer0Partitions({
                        chat,
                        store,
                        settings,
                        sourceStartIdx: 0,
                        assistantTurns: getAssistantTurns(chat, store),
                    });
                }

                expect(partitions.map((part) => [part.sourceStartIdx, part.sourceEndIdx])).toEqual([
                    [0, 1],
                    [3, 6],
                ]);
                expect(store).toEqual(before);
                expect(store.preservedMessages).toBe(records);
            },
        );

        it('prunes deleted sources during reconciliation and bumps the Mutation Epoch', async () => {
            const chat = [makeMessage({ scId: 'live', mes: 'live' })];
            const store = makeSummaryStore({
                preservedMessages: [preserved('live'), preserved('deleted')],
                mutationEpoch: 4,
            });
            const saveMetadata = vi.fn(async () => {});
            installSummaryContext({
                chat,
                metadata: { summaryception: store },
                saveMetadata,
            });

            await syncGhosting({ gate: makeForegroundGate().gate });

            expect(store.preservedMessages).toEqual([preserved('live')]);
            expect(store.mutationEpoch).toBe(5);
            expect(saveMetadata).toHaveBeenCalled();
        });
    });

    describe('Preserved Message Layer 0 handoff', () => {
        it('lets Slop process closed below-trigger segments oldest-first', async () => {
            const chat = [
                makeMessage({ isUser: true, scId: 'm0', mes: 'zero' }),
                makeMessage({ scId: 'm1', mes: 'one' }),
                makeMessage({ isUser: true, scId: 'm2', mes: 'PRESERVED' }),
                makeMessage({ isUser: true, scId: 'm3', mes: 'three' }),
                makeMessage({ scId: 'm4', mes: 'four' }),
                makeMessage({ isUser: true, scId: 'm5', mes: 'five' }),
                makeMessage({ scId: 'm6', mes: 'six' }),
            ];
            const store = makeSummaryStore({ preservedMessages: [preserved('m2')] });
            installSummaryContext({ chat, metadata: { summaryception: store } });
            const gate = makeForegroundGate().gate;
            const dispatch = vi.fn(async () => ({ status: 'completed', text: VALID_SUMMARY }));
            const settings = makeSummarySettings({
                verbatimTokenBudget: 100000,
                queuedTokenBudget: 100000,
                minSummaryTurns: 10,
            });

            const first = await buildSlopSummaryRoutePlan(chat, store, settings);
            expect(first.batchTurns.map((turn) => turn.index)).toEqual([1]);
            expect(first.sourceEndIdx).toBe(1);
            await expect(runLayer0(first, { gate, dispatch })).resolves.toEqual({
                status: 'completed',
                completed: 1,
            });
            expect(store.preservedMessages[0].handedOff).toBe(false);

            const second = await buildSlopSummaryRoutePlan(chat, store, settings, {
                targetIndex: 6,
            });
            expect(second.sourceStartIdx).toBe(3);
            expect(second.batchTurns.map((turn) => turn.index)).toEqual([4, 6]);
            await expect(runLayer0(second, { gate, dispatch })).resolves.toEqual({
                status: 'completed',
                completed: 1,
            });

            expect(store.layers[0].map((snippet) => snippet.sourceMessageIds)).toEqual([
                ['m0', 'm1'],
                ['m3', 'm4', 'm5', 'm6'],
            ]);
            expect(store.preservedMessages[0].handedOff).toBe(true);
            expect(
                dispatch.mock.calls.every(([request]) => !request.storyTxt.includes('PRESERVED')),
            ).toBe(true);
        });

        it('commits the worked example as two snippets and latches handoff only after the later commit', async () => {
            const chat = workedChat();
            const store = makeSummaryStore({ preservedMessages: [preserved('m2')] });
            const commands = [];
            installSummaryContext({
                chat,
                metadata: { summaryception: store },
                executeSlashCommandsWithOptions: async (command) => commands.push(String(command)),
            });
            const gate = makeForegroundGate().gate;
            const dispatch = vi.fn(async () => ({ status: 'completed', text: VALID_SUMMARY }));
            const settings = forceSettings();

            const firstPlan = await buildForceSummaryRoutePlan(chat, store, settings);
            await expect(runLayer0(firstPlan, { gate, dispatch })).resolves.toEqual({
                status: 'completed',
                completed: 1,
            });

            expect(store.layers[0]).toHaveLength(1);
            expect(store.layers[0][0].sourceMessageIds).toEqual(['m0', 'm1']);
            expect(dispatch.mock.calls[0][0].storyTxt).not.toContain('ANCHOR exact body');
            expect(store.preservedMessages[0].handedOff).toBe(false);
            expect(commands).not.toContain('/hide 2');

            const secondPlan = await buildForceSummaryRoutePlan(chat, store, settings);
            await expect(runLayer0(secondPlan, { gate, dispatch })).resolves.toEqual({
                status: 'completed',
                completed: 1,
            });

            expect(store.layers[0]).toHaveLength(2);
            expect(store.layers[0][1].sourceMessageIds).toEqual(['m3', 'm4', 'm5', 'm6']);
            expect(dispatch.mock.calls[1][0].storyTxt).not.toContain('ANCHOR exact body');
            expect(store.preservedMessages[0].handedOff).toBe(true);
            expect(store.ghostedMessageIds).toContain('m2');
            expect(commands).toContain('/hide 0-6');
            expect(
                store.layers.flat().some((snippet) => snippet.sourceMessageIds.includes('m2')),
            ).toBe(false);

            await deleteSnippetAt(0, 1, { gate });

            expect(store.preservedMessages[0].handedOff).toBe(true);
            expect(store.ghostedMessageIds).toContain('m2');
            expect(commands).not.toContain('/unhide 2');
        });
    });
});
